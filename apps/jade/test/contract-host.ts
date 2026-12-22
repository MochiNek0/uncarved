// 约定一致性测试的宿主（decoupling.md 第 5 节）：真实的 bundled 插件目录，加一个用户层的探针插件。
// 探针 require 被测的服务，在自己的 process 里跑那个服务的检查（src/contracts/*.ts、plugins/*/contract.ts），
// 所以服务经过膜，和真正的消费方拿到的是同一个句柄。模型换成假的（不联网、不读用户的配置）。

import { afterEach } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PluginHost } from "../src/index.ts";

const BUNDLED = path.resolve(import.meta.dir, "../plugins");

/** 用真 jade/models 时清掉宿主环境里的模型 key：契约检查不联网（decoupling.md 第 5 节） */
const PROVIDER_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_COMPAT_API_KEY",
  "OPENAI_COMPAT_BASE_URL",
  "JADE_PROVIDER",
  "JADE_MODEL",
] as const;

let tmp: string[] = [];
afterEach(async () => {
  for (const d of tmp) await rm(d, { recursive: true, force: true });
  tmp = [];
});

const FAKE_MODEL = `export default { process(ctx) {
  const provider = { id: "contract", async complete() { return { model: "c1", content: [{ kind: "text", text: "ok", origin: { by: "model", provider: "contract", model: "c1" }, trust: "trusted" }], stopReason: "end" }; } };
  ctx.provide("provider@1", provider);
  ctx.provide("models@1", { current: () => ({ kind: "contract", model: "c1", via: "a contract check", contextWindow: 100000 }), complete: provider.complete, list: async () => [] });
} };`;

export interface Conformance {
  /** 检查通过时 undefined；否则是违反约定的说明 */
  failure: string | undefined;
  /** 提供这个服务的插件 */
  provider: string | undefined;
  reports: string[];
}

/**
 * 在一个宿主里检查 service：kit 是检查的模块（默认导出 check(service)），flags 选前端（ui@1、frontend@1 由被选中的前端提供），
 * disabled 停用一些 bundled 插件，fakeModel 为 false 时用真的 jade/models
 */
export async function conform(service: string, kit: string, opts: { flags?: string[]; disabled?: string[]; fakeModel?: boolean } = {}): Promise<Conformance> {
  const home = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), "jade-contract-home-")));
  const cwd = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), "jade-contract-cwd-")));
  tmp.push(home, cwd);
  const savedEnv = new Map<string, string | undefined>();
  if (opts.fakeModel === false) {
    for (const k of PROVIDER_ENV) {
      savedEnv.set(k, process.env[k]);
      delete process.env[k];
    }
    // 不联网：真的 jade/models 列模型、发请求时连到本机一个没人听的端口，马上被拒，不去 api.anthropic.com 等超时
    process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:9";
  }
  const user = path.join(home, "plugins");
  const plugin = async (name: string, manifest: object, code: string) => {
    await mkdir(path.join(user, name), { recursive: true });
    await writeFile(path.join(user, name, "plugin.json"), JSON.stringify({ version: "1.0.0", api: "^2", entry: "index.mjs", ...manifest }));
    await writeFile(path.join(user, name, "index.mjs"), code);
  };
  if (opts.fakeModel !== false) await plugin("fake-model", { id: "contract/fake-model", provides: ["provider@1", "models@1"], replaces: ["jade/models"] }, FAKE_MODEL);
  const key = `${home}\0${service}`;
  const g = globalThis as { __jadeContract?: Record<string, string> };
  (g.__jadeContract ??= {})[key] = "not run";
  await plugin(
    "probe",
    { id: "contract/probe", requires: [service, "jade@1"] },
    `export default { async process(ctx) {
      const out = globalThis.__jadeContract;
      out[${JSON.stringify(`${key}\0provider`)}] = ctx.require("jade@1").services().find((s) => s.service === ${JSON.stringify(service)})?.provider;
      try {
        const { default: check } = await import(${JSON.stringify(pathToFileURL(kit).href)});
        await check(ctx.require(${JSON.stringify(service)}));
        out[${JSON.stringify(key)}] = "ok";
      } catch (e) {
        out[${JSON.stringify(key)}] = String(e?.cause?.message ?? e?.message ?? e);
      }
    } };`,
  );
  if (opts.disabled?.length) await writeFile(path.join(home, "plugins.json"), JSON.stringify({ disabled: opts.disabled }));
  const reports: string[] = [];
  let host: PluginHost | undefined;
  try {
    host = await PluginHost.start({
      roots: [
        { layer: "bundled", root: BUNDLED },
        { layer: "user", root: user },
      ],
      home,
      cwd,
      report: (m) => reports.push(m),
      ...(opts.flags ? { flags: opts.flags } : {}),
      // 无会话前端（jade --web）平时只激活自己和依赖；这里要连探针一起激活，按"有子命令"的完整激活走
      subcommand: "contract-check",
    });
    await host.ensureActive("contract/probe");
    const result = g.__jadeContract[key]!;
    const provider = g.__jadeContract[`${key}\0provider`];
    return { failure: result === "ok" ? undefined : result, provider, reports };
  } finally {
    await host?.close();
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    delete g.__jadeContract[key];
    delete g.__jadeContract[`${key}\0provider`];
  }
}
