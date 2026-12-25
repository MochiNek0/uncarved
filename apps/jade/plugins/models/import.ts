// 把旧的 $JADE_HOME/.env 导入：模型记进 models.json（密钥进 .credentials.json），其他两项进 config.json，然后从 .env 里删掉。
// 每次启动都看一下：手放一个 .env 也是配置模型的办法。写得不全的（例如密钥在 shell 里）不动，由 index.ts 照旧当最低一层读。

import { changeConfig, takeFromEnvFile } from "./home-files.ts";
import { hasProvider } from "./config.ts";
import { isBuiltinKind, KEY_KEY, MODEL_KEY, providerInfo, providerKind, URL_KEY, type ProviderKind } from "./provider.ts";
import { serviceId } from "./ref.ts";
import { MODEL_SETTINGS, MODEL_VARS, pick, rememberModel, serviceKeys, type Env, type SavedStore } from "./saved.ts";

const KINDS: ProviderKind[] = ["anthropic", "openai", "openai-compat"];
/** 不跟着模型走的设置：变量 → config.json 里 "jade/models" 的配置项 */
export const GENERAL = { JADE_IDLE_TIMEOUT: "idleTimeout", JADE_REPLAY_REASONING: "replayReasoning" } as const;

/** 返回刚搬进 config.json 的那几项（变量的样子）：ctx.config 在进程启动时就定了，要到下次启动才有它们 */
export async function importEnvFile(envFile: string, configFile: string, store: SavedStore, shell: Env = process.env): Promise<Env> {
  const moved: Env = {};
  await takeFromEnvFile(envFile, async (vars) => {
    const env = Object.fromEntries(Object.entries(vars).filter(([, v]) => v !== "")) as Env;
    const taken: string[] = [];

    const general = Object.entries(GENERAL).filter(([k]) => env[k] !== undefined);
    // config.json 里已经设了的不动
    if (general.length > 0) await changeConfig(configFile, "jade/models", (now) => ({ ...Object.fromEntries(general.map(([k, name]) => [name, env[k]])), ...now }));
    for (const [k] of general) moved[k] = env[k];
    taken.push(...general.map(([k]) => k));

    // 没说用哪个服务，又已经有当前的模型：没有密钥的 openai-compat 多半是上次导入时密钥在 shell 里、留下来的，不是要换成它
    const leftover = env.JADE_PROVIDER === undefined && (await store.read()).some((s) => s.current);
    /** 这个服务在 .env 里写全了：缺的那一半可能在 shell 里，那时不能导入 */
    const complete = (k: ProviderKind) => (k === "openai-compat" ? Boolean(env[URL_KEY[k]] && env[MODEL_KEY[k]]) && (env[KEY_KEY[k]] !== undefined || (!shell[KEY_KEY[k]] && !leftover)) : env[KEY_KEY[k]] !== undefined);
    const main = hasProvider(env) ? providerKind(env) : undefined;
    if (main !== undefined && isBuiltinKind(main) && complete(main)) {
      const kinds = KINDS.filter((k) => k === main || complete(k));
      const of = (k: ProviderKind): Env => ({ ...pick(env, [...serviceKeys(k), MODEL_KEY[k]]), JADE_PROVIDER: k });
      await store.update((all) => {
        // 以前用过的别的服务也留在 .env 里：没保存过的记下来
        for (const k of kinds) {
          const other = of(k);
          const known = all.some((s) => serviceId(s.env) === serviceId(other) && s.models.some((m) => m.name === providerInfo(other).model));
          if (k !== main && !known) rememberModel(all, other);
        }
        rememberModel(all, { ...of(main), ...pick(env, MODEL_SETTINGS) }, { use: true });
      });
      taken.push("JADE_PROVIDER", ...MODEL_SETTINGS, ...kinds.flatMap((k) => [URL_KEY[k], KEY_KEY[k], MODEL_KEY[k]]));
    } else if (main === undefined) {
      // 只有设置：给当前的模型
      const settings = pick(env, MODEL_SETTINGS);
      const done =
        Object.keys(settings).length > 0 &&
        (await store.update((all) => {
          const s = all.find((x) => x.current);
          const m = s?.models.find((x) => x.name === s.current);
          if (m) Object.assign(m.settings, settings);
          return m !== undefined;
        }));
      if (done) taken.push(...Object.keys(settings));
    }
    // 空着的（KEY=）没有内容，存好了别的就一起去掉
    if (taken.length > 0) taken.push(...MODEL_VARS.filter((k) => vars[k] === ""));
    return taken;
  });
  // 手写在 models.json 里的密钥搬进 .credentials.json
  await store.moveKeys();
  return moved;
}
