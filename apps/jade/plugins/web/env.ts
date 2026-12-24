// 搜索服务的 API key：shell 里的环境变量优先，其余在 ctx.secrets（$JADE_HOME/.credentials.json）里，名字就是变量名。
// 旧的 $JADE_HOME/.env 里的 key 和 JADE_SEARCH、JADE_SEARCH_RESULTS 每次开会话时导入，然后从那里删掉。

import path from "node:path";
import type { ScopeContext } from "@uncarved/jade-api";
import { changeConfig, parseEnv, readText, takeFromEnvFile } from "./home-files.ts";
import { SEARCH_PROVIDER_META } from "./providers.ts";

export type Env = Record<string, string | undefined>;

const KEYS = SEARCH_PROVIDER_META.map((p) => p.env);
/** 旧变量 → config.json 里 "jade/web" 的配置项 */
const SETTINGS = { JADE_SEARCH: "search", JADE_SEARCH_RESULTS: "results" } as const;
/** 这次运行里刚搬进 config.json 的设置：ctx.config 在进程启动时就定了，要到下次启动才有它们 */
const moved: Env = {};

export async function loadKeys(ctx: ScopeContext): Promise<Env> {
  const file = path.join(ctx.home, ".env");
  let left: Env = {};
  try {
    await takeFromEnvFile(file, async (vars) => {
      const settings = Object.entries(SETTINGS).filter(([k]) => vars[k] !== undefined);
      const values = settings.filter(([k]) => vars[k] !== "");
      // config.json 里已经设了的不动
      if (values.length > 0) await changeConfig(path.join(ctx.home, "config.json"), "jade/web", (now) => ({ ...Object.fromEntries(values.map(([k, name]) => [name, vars[k]])), ...now }));
      for (const [k] of values) moved[k] = vars[k];
      const keys = KEYS.filter((k) => vars[k] !== undefined);
      for (const k of keys) if (vars[k]) await ctx.secrets.set(k, vars[k]);
      return [...keys, ...settings.map(([k]) => k)];
    });
  } catch (e) {
    ctx.report(`could not move the search settings in ${file} to their new places, they stay there: ${e instanceof Error ? e.message : String(e)}`);
    left = parseEnv((await readText(file).catch(() => undefined)) ?? "");
  }
  const stored: Env = {};
  try {
    for (const k of KEYS) stored[k] = (await ctx.secrets.get(k)) ?? left[k];
  } catch (e) {
    ctx.report(`could not read the search API keys: ${e instanceof Error ? e.message : String(e)}`);
    for (const k of KEYS) stored[k] = left[k];
  }
  return { ...left, ...moved, ...stored, ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) };
}

/** 存一个 key（undefined 去掉它），同时更新 env，让改动在本次运行中生效 */
export async function saveKey(ctx: ScopeContext, env: Env, name: string, value: string | undefined): Promise<void> {
  await ctx.secrets.set(name, value);
  if (value === undefined) delete env[name];
  else env[name] = value;
}
