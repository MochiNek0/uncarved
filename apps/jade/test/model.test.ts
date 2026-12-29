// jade/models 的 /model：切换保存过的模型、改任一模型的设置（不用先切到它）、删掉模型、加一个模型。
// 真实的 bundled 插件，模型服务是 openai-compat（fetch 换成假的），界面换成按脚本回答的假插件。

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Provider } from "uncarved";
import { PluginHost } from "../src/index.ts";
import type { CommandContext, Commands } from "../plugins/commands/types.ts";
import type { Models } from "../plugins/models/types.ts";
import { parseEnv } from "../plugins/models/config.ts";
import { effortIsSet } from "../plugins/models/provider.ts";
import { plain } from "../plugins/tui/screen.ts";
import { currentEnv, parseSavedServices, removeModels, SavedStore } from "../plugins/models/saved.ts";
import { takeFromEnvFile, writeAtomic } from "../plugins/models/home-files.ts";
import { SecretsStore } from "../src/secrets.ts";
import { importEnvFile } from "../plugins/models/import.ts";
import type { ModelRequest, UserInput } from "uncarved";

const BUNDLED = path.resolve(import.meta.dir, "../plugins");
/** 这些测试要用的 bundled 插件；其余的停用 */
const KEEP = new Set(["models", "commands"]);

/** 模型配置相关的环境变量：测试里清掉，只让 .env 说了算 */
const ENV_KEYS = [
  "JADE_PROVIDER",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_MODEL",
  "OPENAI_BASE_URL",
  "OPENAI_COMPAT_BASE_URL",
  "OPENAI_COMPAT_MODEL",
  "OPENAI_COMPAT_API_KEY",
  "OPENAI_COMPAT_EXTRA_BODY",
  "JADE_MAX_TOKENS",
  "JADE_EFFORT",
  "JADE_CONTEXT_WINDOW",
  "JADE_RPM",
  "JADE_VISION",
];

const ENV_A = "JADE_PROVIDER=openai-compat\nOPENAI_COMPAT_BASE_URL=https://a.example/v1\nOPENAI_COMPAT_MODEL=m1\nOPENAI_COMPAT_API_KEY=ka\n";
const SERVICES = {
  services: [
    { env: { JADE_PROVIDER: "openai-compat", OPENAI_COMPAT_BASE_URL: "https://a.example/v1", OPENAI_COMPAT_API_KEY: "ka" }, models: [{ name: "m1", settings: {} }] },
    {
      env: { JADE_PROVIDER: "openai-compat", OPENAI_COMPAT_BASE_URL: "https://b.example/v1", OPENAI_COMPAT_API_KEY: "kb" },
      models: [{ name: "m2", settings: { JADE_MAX_TOKENS: "64000" } }],
    },
  ],
};

interface Shared {
  selects: (string | number | undefined)[];
  inputs: (string | undefined)[];
  asked: string[];
  /** 每次选择给出的选项（value） */
  offered: string[][];
  /** 每次选择给出的选项说明（hint） */
  hints: (string | undefined)[][];
  /** 每次选择给出的选项分组（group） */
  groups: (string | undefined)[][];
  /** 每次选择里标成现在用着的那几项的 value */
  currents: string[][];
  inputsAsked: string[];
  notes: string[];
  /** 会话状态栏上 jade/models 那一段每次的值（undefined 是去掉） */
  statuses: unknown[];
  /** 为 true 时 ui@1.notice 能用；每条 notice 的历次内容（第一项是显示时的） */
  canNotice?: boolean;
  notices: { message: string; level?: string }[][];
}

const FAKE_UI = `export default { process(ctx) {
  const g = () => globalThis.__jadeModelTest;
  ctx.provide("ui@1", {
    interactive: true,
    notify: (m) => void g().notes.push(m),
    notice: (message, level) => {
      if (!g().canNotice) return undefined;
      const history = [{ message, level }];
      g().notices.push(history);
      return { update: (m, l) => void history.push({ message: m, level: l }) };
    },
    select: async (r) => {
      g().asked.push(r.title);
      g().offered.push(r.options.map((o) => o.value));
      g().hints.push(r.options.map((o) => o.hint));
      g().groups.push(r.options.map((o) => o.group));
      g().currents.push(r.options.filter((o) => o.current).map((o) => o.value));
      const a = g().selects.shift();
      if (a === undefined) return undefined;
      return typeof a === "number" ? r.options[a]?.value : a;
    },
    input: async (r) => { g().inputsAsked.push(r.title); return g().inputs.shift(); },
    session: ({ plugin }) => ({
      status: (t) => { if (plugin === "jade/models") g().statuses.push(t); },
      draft: { text: () => "", insert: () => {}, set: () => {}, hint: () => {} },
      dispose() {},
    }),
  });
} };`;

let tmp: string[] = [];
let savedEnv: Record<string, string | undefined> = {};
let urls: string[] = [];
let bodies: unknown[] = [];
let respond: (url: string, init: RequestInit) => Response | Promise<Response>;
const realFetch = globalThis.fetch;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  urls = [];
  bodies = [];
  // 默认：服务不提供模型列表
  respond = () => new Response("not found", { status: 404 });
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    urls.push(String(url));
    if (init?.body) bodies.push(JSON.parse(String(init.body)));
    return respond(String(url), init);
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  delete (globalThis as { __jadeModelTest?: Shared }).__jadeModelTest;
  for (const d of tmp.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(env: string = ENV_A, keep: string[] = [], config?: object) {
  const home = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), "jade-model-")));
  const cwd = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), "jade-model-cwd-")));
  tmp.push(home, cwd);
  await writeFile(path.join(home, ".env"), env);
  if (config) await writeFile(path.join(home, "config.json"), JSON.stringify(config));
  await writeFile(path.join(home, "models.json"), JSON.stringify(SERVICES));
  const plugin = async (name: string, manifest: object, code: string) => {
    const dir = path.join(home, "plugins", name);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "plugin.json"), JSON.stringify({ version: "1.0.0", api: "^2", entry: "index.mjs", ...manifest }));
    await writeFile(path.join(dir, "index.mjs"), code);
  };
  await plugin("fake-ui", { id: "test/fake-ui", provides: ["ui@1"] }, FAKE_UI);
  const disabled: string[] = [];
  for (const name of await readdir(BUNDLED)) {
    if (KEEP.has(name) || keep.includes(name)) continue;
    try {
      disabled.push((JSON.parse(await readFile(path.join(BUNDLED, name, "plugin.json"), "utf8")) as { id: string }).id);
    } catch {
      // 别处正在写的插件目录
    }
  }
  await writeFile(path.join(home, "plugins.json"), JSON.stringify({ disabled }));
  const shared: Shared = { selects: [], inputs: [], asked: [], offered: [], hints: [], groups: [], currents: [], inputsAsked: [], notes: [], statuses: [], notices: [] };
  (globalThis as { __jadeModelTest?: Shared }).__jadeModelTest = shared;
  const reports: string[] = [];
  const host = await PluginHost.start({
    roots: [
      { layer: "bundled", root: BUNDLED },
      { layer: "user", root: path.join(home, "plugins") },
    ],
    home,
    cwd,
    report: (m) => reports.push(m),
  });
  const printed: string[] = [];
  const ui = host.service<{ select: unknown; input: unknown; notify: unknown; interactive: boolean }>("ui@1")!;
  const ctx: CommandContext = { signal: new AbortController().signal, ui: ui as never, sessions: host.sessions, print: (t) => printed.push(plain(t)) };
  const model = host.service<Commands>("commands@1")!.get("model")!;
  const models = host.service<Models>("models@1")!;
  return { home, cwd, host, shared, reports, printed, ctx, command: model.command, models };
}

const storeOf = (home: string) => new SavedStore(path.join(home, "models.json"), new SecretsStore(home).for("jade/models"));
/** 存下来的当前模型（models.json 和 .credentials.json），写成 KEY=value 一行一个，和 ENV_A 的顺序相同 */
const readCurrent = async (home: string) => {
  const env = currentEnv(await storeOf(home).read()) ?? {};
  const order = Object.keys(parseEnv(ENV_A));
  const rank = (k: string) => (order.includes(k) ? order.indexOf(k) : order.length);
  return Object.entries(env)
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([k, v]) => `${k}=${/[\s#"']/.test(v) ? `'${v}'` : v}\n`)
    .join("");
};
/** 保存过的服务，密钥已经填好 */
const readServices = async (home: string) => ({ services: await storeOf(home).read() });

const ID_TITLE = "Service ID (letters, digits and hyphens; cannot be changed later; the API key is saved as <ID>_API_KEY)";
/** 管理菜单里模型子菜单的标题 */
const M1 = "m1 (a)";
const M2 = "m2 (b)";

describe("/model", () => {
  test("switches to a saved model on another service, keeping both in models.json", async () => {
    const { home, host, printed, ctx, command, models } = await setup();
    try {
      expect(models.current()!.model).toBe("m1");
      await command.run("m2", ctx);

      const env = await readCurrent(home);
      expect(env).toContain("OPENAI_COMPAT_BASE_URL=https://b.example/v1");
      expect(env).toContain("OPENAI_COMPAT_MODEL=m2");
      expect(env).toContain("JADE_MAX_TOKENS=64000");
      expect(printed.join("\n")).toContain("Model: m2 (openai-compat, https://b.example/v1)");
      expect(models.current()!.model).toBe("m2");

      // 两个服务都还在：切回去还是好的
      const saved = (await readServices(home)) as unknown as { services: { env: Record<string, string>; models: { name: string; settings: Record<string, string> }[] }[] };
      expect(saved.services.map((s) => s.models.map((m) => m.name))).toEqual([["m2"], ["m1"]]);
      expect(saved.services[0]!.models[0]!.settings).toEqual({ JADE_MAX_TOKENS: "64000" });

      await command.run("m1", ctx);
      expect(models.current()!.model).toBe("m1");
      expect(await readCurrent(home)).not.toContain("JADE_MAX_TOKENS");
    } finally {
      await host.close();
    }
  });

  test("a provider handed out before the switch uses the new service on its next request", async () => {
    const { host, ctx, command } = await setup();
    respond = () =>
      new Response(
        [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ].join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    const request: ModelRequest = { system: [], messages: [], tools: [] };
    try {
      // 会话创建时拿到的就是这个 provider（Runtime 创建时固定了它）
      const given = host.service<Provider>("provider@1")!;
      await command.run("m2", ctx);
      const res = await given.complete(request, { signal: new AbortController().signal });
      expect(res.content.length).toBeGreaterThan(0);
      expect(urls.at(-1)).toContain("b.example/v1");
      expect((bodies.at(-1) as { model?: string }).model).toBe("m2");
    } finally {
      await host.close();
    }
  });

  test("complete with a model name uses that saved model and its settings, or another model on the current service, without switching", async () => {
    const { host, models } = await setup();
    respond = () =>
      new Response([`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" } }] })}\n\n`, "data: [DONE]\n\n"].join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    const request: ModelRequest = { system: [], messages: [], tools: [] };
    const signal = new AbortController().signal;
    try {
      await models.complete(request, { signal, model: "m2" });
      expect(urls.at(-1)).toContain("b.example/v1");
      expect(bodies.at(-1)).toMatchObject({ model: "m2", max_tokens: 64000 });
      expect(models.current()!.model).toBe("m1");

      // 不指定时还是当前的模型
      await models.complete(request, { signal });
      expect(urls.at(-1)).toContain("a.example/v1");
      expect((bodies.at(-1) as { model?: string }).model).toBe("m1");

      // 没保存过的名字：当前服务上的模型，不带 m2 的设置
      await models.complete(request, { signal, model: "m3" });
      expect(urls.at(-1)).toContain("a.example/v1");
      expect((bodies.at(-1) as { model?: string }).model).toBe("m3");
      expect(bodies.at(-1)).not.toMatchObject({ max_tokens: 64000 });
      expect(models.current()!.model).toBe("m1");
    } finally {
      await host.close();
    }
  });

  test("describe tells what complete would use for a model name, without switching", async () => {
    const { host, models } = await setup();
    try {
      // 保存过的：它自己的服务和设置
      expect(models.describe!("m2")).toMatchObject({ model: "m2", via: "an OpenAI-compatible API at b.example", maxTokens: 64000 });
      // 没保存过的名字：当前服务上的，不带 m2 的设置
      const m3 = models.describe!("m3")!;
      expect(m3).toMatchObject({ model: "m3", via: "an OpenAI-compatible API at a.example" });
      expect(m3.maxTokens).toBeUndefined();
      expect(models.describe!("m1")).toEqual(models.current());
      expect(models.current()!.model).toBe("m1");
    } finally {
      await host.close();
    }
  });

  test("withEffort sets the effort of one request, and leaves the user's own setting alone when asked to", async () => {
    const { host, models } = await setup();
    try {
      const request: ModelRequest = { system: [], messages: [], tools: [], ext: { anthropic: { headers: { a: "b" }, body: { top_k: 1 } } } };
      const anthropic = (r: ModelRequest) => r.ext!.anthropic;
      expect(anthropic(models.withEffort!(request, "low", { unlessSet: true }))).toEqual({ headers: { a: "b" }, body: { top_k: 1, output_config: { effort: "low" } } });
      expect(anthropic(models.withEffort!(request, "off"))).toEqual({ headers: { a: "b" }, body: { top_k: 1, thinking: { type: "disabled" }, output_config: undefined } });
      expect(models.withEffort!(request, "default")).toEqual(request);
    } finally {
      await host.close();
    }
    expect(effortIsSet({})).toBe(false);
    expect(effortIsSet({ JADE_EFFORT: "high" })).toBe(true);
    expect(effortIsSet({ JADE_THINKING: "off" })).toBe(true);
    expect(effortIsSet({ JADE_THINKING: "nonsense" })).toBe(false);
  });

  test("saved lists the model names complete accepts", async () => {
    const { host, models } = await setup();
    try {
      expect(await models.saved!()).toEqual(["m1", "m2"]);
    } finally {
      await host.close();
    }
  });

  test("services lists the saved services without their keys; saveService, deleteService and fetchModelList manage them without asking", async () => {
    const { home, host, shared, models } = await setup();
    try {
      const list = await models.services!();
      expect(list.map((s) => [s.label, s.kind, s.baseURL, s.hasKey, s.current, s.models])).toEqual([
        ["a", "openai-compat", "https://a.example/v1", true, true, [{ name: "m1", current: true }]],
        ["b", "openai-compat", "https://b.example/v1", true, false, [{ name: "m2", maxTokens: "64000" }]],
      ]);
      expect(JSON.stringify(list)).not.toContain("ka");
      const [a, b] = list;

      // 新加一个：密钥、模型和它们的设置；不是正在用的，.env 不变
      const id = await models.saveService!({ newId: "Claude", name: "Claude AI", kind: "anthropic", baseURL: "https://c.example", apiKey: "kc", models: [{ name: "c1", contextWindow: "200K", vision: false }, { name: "c2" }] });
      const c = (await models.services!()).find((s) => s.id === id)!;
      expect(id).toBe("claude");
      expect(c).toMatchObject({ label: "Claude AI", kind: "anthropic", hasKey: true, current: false, models: [{ name: "c1", contextWindow: "200K", vision: false }, { name: "c2" }] });
      expect(models.current()!.model).toBe("m1");

      // 改正在用的服务：不给密钥沿用原来的；正在用的模型删掉了，换成它的第一个
      await models.saveService!({ id: a!.id, kind: "openai-compat", baseURL: "https://a.example/v1", models: [{ name: "m9", maxTokens: "32K" }] });
      expect(models.current()!.model).toBe("m9");
      const env = await readCurrent(home);
      expect(env).toContain("OPENAI_COMPAT_API_KEY=ka");
      expect(env).toContain("JADE_MAX_TOKENS=32K");

      // 地址换到别的站点又不给密钥：拒绝，保存的密钥不跟着发出去（经 saveService 存下或经 listService 立刻发）
      await expect(models.saveService!({ id: a!.id, kind: "openai-compat", baseURL: "https://evil.example/v1", models: [{ name: "m9" }] })).rejects.toThrow("enter the API key again");
      await expect(models.listService!({ id: a!.id, kind: "openai-compat", baseURL: "https://evil.example/v1" })).rejects.toThrow("enter the API key again");
      expect(await readCurrent(home)).toContain("https://a.example/v1");

      // 内容不对时什么都不改
      await expect(models.saveService!({ newId: "x", kind: "openai-compat", models: [{ name: "x" }] })).rejects.toThrow("a base URL is required");
      await expect(models.saveService!({ newId: "x", kind: "openai-compat", baseURL: "ftp://x", models: [{ name: "x" }] })).rejects.toThrow("http:// or https://");
      await expect(models.saveService!({ newId: "x", kind: "openai-compat", baseURL: "https://x.example", models: [] })).rejects.toThrow("at least one model");
      await expect(models.saveService!({ newId: "x", kind: "openai-compat", baseURL: "https://x.example", models: [{ name: "x" }, { name: "x" }] })).rejects.toThrow("listed twice");
      await expect(models.saveService!({ newId: "x", kind: "openai-compat", baseURL: "https://x.example", models: [{ name: "x", contextWindow: "lots" }] })).rejects.toThrow("number of tokens");
      await expect(models.saveService!({ newId: "x", kind: "openai-compat", baseURL: "https://b.example/v1", apiKey: "kb", models: [{ name: "x" }] })).rejects.toThrow("already saved as b");
      const ok = { kind: "openai-compat" as const, baseURL: "https://x.example", models: [{ name: "x" }] };
      await expect(models.saveService!(ok)).rejects.toThrow("needs an ID");
      await expect(models.saveService!({ ...ok, newId: "my service" })).rejects.toThrow("is not valid");
      await expect(models.saveService!({ ...ok, newId: "B" })).rejects.toThrow("already used by another service");
      await expect(models.saveService!({ ...ok, id: "claude", newId: "other", apiKey: "kx" })).rejects.toThrow("cannot be changed");
      expect((await models.services!()).length).toBe(3);

      // 列模型：密钥不给时用保存过的
      respond = () => Response.json({ data: [{ id: "m2" }, { id: "m3" }] });
      expect(await models.fetchModelList!({ id: b!.id, kind: "openai-compat", baseURL: "https://b.example/v1" })).toEqual(["m2", "m3"]);
      // 服务在列表里写了上下文窗口、输出上限的，listService 带上
      respond = () => Response.json({ data: [{ id: "m2", context_length: 131072, top_provider: { max_completion_tokens: 8192 } }, { id: "m3" }] });
      expect(await models.listService!({ id: b!.id, kind: "openai-compat", baseURL: "https://b.example/v1" })).toEqual([{ name: "m2", contextWindow: 131072, maxTokens: 8192 }, { name: "m3" }]);
      respond = () => new Response("no", { status: 401 });
      await expect(models.fetchModelList!({ kind: "openai-compat", baseURL: "https://b.example/v1" })).rejects.toThrow("HTTP 401");

      // 正在用的不能删；别的删掉，连同密钥
      const now = (await models.services!()).find((s) => s.current)!;
      await expect(models.deleteService!(now.id)).rejects.toThrow("in use");
      await models.deleteService!(b!.id);
      const saved = await readFile(path.join(home, "models.json"), "utf8");
      expect(saved).not.toContain("kb");
      expect((await models.services!()).map((s) => s.label)).toEqual(["a", "Claude AI"]);
      expect(shared.asked).toEqual([]);
    } finally {
      await host.close();
    }
  });

  test("saveService keeps, sets or removes a model's price with its time-based rules; services gives it back; a bad price changes nothing", async () => {
    const { host, models } = await setup();
    try {
      const b = (await models.services!()).find((s) => !s.current)!;
      const save = (price?: unknown) => models.saveService!({ id: b.id, kind: "openai-compat", baseURL: "https://b.example/v1", models: [{ name: "m2", maxTokens: "64000", ...(price !== undefined ? { price: price as never } : {}) }] });
      const priceOf = async () => (await models.services!()).find((s) => s.id === b.id)!.models[0]!.price;
      // 峰谷价：夜里半价
      const price = { currency: "CNY" as const, input: 2, output: 8, cacheRead: 0.5, rules: [{ times: [{ from: "00:30", to: "08:30" }], tz: "UTC+8", scale: 0.5 }] };
      await save(price);
      expect(await priceOf()).toEqual(price);
      expect(models.price!("m2", new Date("2026-03-04T20:00:00Z"))).toMatchObject({ currency: "CNY", input: 1, output: 4, cacheRead: 0.25 });
      expect(models.price!("m2", new Date("2026-03-04T04:00:00Z"))).toMatchObject({ currency: "CNY", input: 2, output: 8, cacheRead: 0.5 });
      // 不给时沿用
      await save();
      expect(await priceOf()).toEqual(price);
      // 写错的：什么都不改
      await expect(save({ currency: "CNY", input: -1, output: 8 })).rejects.toThrow("m2: the price needs an input and an output price");
      await expect(save({ currency: "EUR", input: 1, output: 8 })).rejects.toThrow("USD or CNY");
      await expect(save({ ...price, rules: [{ times: [{ from: "25:00" }], scale: 0.5 }] })).rejects.toThrow("time-based price is not valid");
      await expect(save({ ...price, rules: [{ days: [6] }] })).rejects.toThrow("needs a share of the base price or a price");
      expect(await priceOf()).toEqual(price);
      // null 删掉
      await save(null);
      expect(await priceOf()).toBeUndefined();
    } finally {
      await host.close();
    }
  });

  test("with no model configured yet, the first saved service is used", async () => {
    const { home, host, models } = await setup("");
    try {
      expect(models.current()).toBeUndefined();
      await models.saveService!({ newId: "x", kind: "openai-compat", baseURL: "https://d.example/v1", apiKey: "kd", models: [{ name: "d1" }] });
      expect(models.current()!.model).toBe("d1");
      expect(await readCurrent(home)).toContain("OPENAI_COMPAT_MODEL=d1");
    } finally {
      await host.close();
    }
  });

  test("catalog groups the saved models by service; choose and setEffort change them without asking", async () => {
    const { home, host, shared, models } = await setup();
    try {
      const services = { services: [...SERVICES.services, { env: { JADE_PROVIDER: "anthropic", ANTHROPIC_BASE_URL: "https://c.example", ANTHROPIC_API_KEY: "kc" }, models: [{ name: "c1", settings: {} }] }] };
      await writeFile(path.join(home, "models.json"), JSON.stringify(services));
      const C = "c";
      expect(await models.catalog!()).toEqual([
        { name: "a", models: [{ name: "m1", current: true }] },
        { name: "b", models: [{ name: "m2" }] },
        { name: C, models: [{ name: "c1", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" }] },
      ]);
      await models.choose!(C, "c1");
      expect(models.current()!.model).toBe("c1");
      await models.setEffort!(C, "c1", "max");
      expect(await readCurrent(home)).toContain("JADE_EFFORT=max");
      expect((await models.catalog!())[2]!.models[0]).toMatchObject({ current: true, effort: "max" });
      // 回到默认；不是当前的模型改在 models.json 里
      await models.setEffort!(C, "c1", undefined);
      expect(await readCurrent(home)).not.toContain("JADE_EFFORT");
      await expect(models.setEffort!(C, "c1", "huge")).rejects.toThrow("must be one of low, medium, high, xhigh, max");
      await expect(models.setEffort!("b", "m2", "low")).rejects.toThrow("no reasoning effort setting");
      await expect(models.choose!(C, "nope")).rejects.toThrow("no saved model nope");
      // 不问人
      expect(shared.asked).toEqual([]);
    } finally {
      await host.close();
    }
  });

  test("the menu changes the current model's settings", async () => {
    const { home, shared, host, ctx, command, models } = await setup();
    try {
      // 主菜单 → 管理 → 当前模型 → 设置 → 输出上限 → 64000 → 回到设置 → Esc → 回到 m1 → Esc → 管理 → Esc → 主菜单 → Esc
      shared.selects.push("manage", "model:0", "settings", "max", undefined, undefined, undefined, undefined);
      shared.inputs.push("64000");
      await command.run("", ctx);
      expect(shared.asked).toEqual(["Switch model", "Manage models", M1, "Settings for m1", "Settings for m1", M1, "Manage models", "Switch model"]);
      expect(shared.inputsAsked).toEqual(["Output limit per reply in tokens, e.g. 32000, 64K (empty for the service default)"]);
      expect(await readCurrent(home)).toContain("JADE_MAX_TOKENS=64000");
      expect(models.current()!.model).toBe("m1");
      // 记进这个模型自己的设置
      const saved = (await readServices(home)) as unknown as { services: { models: { name: string; settings: Record<string, string> }[] }[] };
      expect(saved.services[0]!.models[0]).toEqual({ name: "m1", settings: { JADE_MAX_TOKENS: "64000" } });
    } finally {
      await host.close();
    }
  });

  test("the settings menu stays open to change several settings in a row", async () => {
    const { home, shared, host, ctx, command } = await setup();
    try {
      // 管理 → m2 → 设置 → 输出上限 32000 → 还在设置里 → 限速 20 → 还在设置里 → Esc → m2 → Esc → 管理 → Esc → 主菜单 → Esc
      shared.selects.push("manage", "model:1", "settings", "max", "rpm", undefined, undefined, undefined, undefined);
      shared.inputs.push("32000", "20");
      await command.run("", ctx);
      expect(shared.asked).toEqual(["Switch model", "Manage models", M2, "Settings for m2", "Settings for m2", "Settings for m2", M2, "Manage models", "Switch model"]);
      const saved = (await readServices(home)) as unknown as { services: { models: { name: string; settings: Record<string, string> }[] }[] };
      expect(saved.services[1]!.models[0]).toEqual({ name: "m2", settings: { JADE_MAX_TOKENS: "32000", JADE_RPM: "20" } });
    } finally {
      await host.close();
    }
  });

  test("Esc while editing a setting returns to the settings menu without changing it", async () => {
    const { home, shared, host, ctx, command } = await setup();
    try {
      shared.selects.push("manage", "model:1", "settings", "max", "back", "back", "back", undefined);
      shared.inputs.push(undefined);
      await command.run("", ctx);
      expect(shared.asked).toEqual(["Switch model", "Manage models", M2, "Settings for m2", "Settings for m2", M2, "Manage models", "Switch model"]);
      const saved = (await readServices(home)) as unknown as { services: { models: { name: string; settings: Record<string, string> }[] }[] };
      expect(saved.services[1]!.models[0]!.settings).toEqual({ JADE_MAX_TOKENS: "64000" });
    } finally {
      await host.close();
    }
  });

  test("switching after changing a saved model's settings uses the changed settings", async () => {
    const { home, shared, host, ctx, command, models } = await setup();
    try {
      // 管理 → m2 → 设置 → 输出上限 32000 → Esc → Back → Back → 主菜单里选 m2
      shared.selects.push("manage", "model:1", "settings", "max", undefined, "back", "back", "model:1");
      shared.inputs.push("32000");
      await command.run("", ctx);
      expect(shared.asked).toEqual(["Switch model", "Manage models", M2, "Settings for m2", "Settings for m2", M2, "Manage models", "Switch model"]);
      expect(models.current()!.model).toBe("m2");
      expect(await readCurrent(home)).toContain("JADE_MAX_TOKENS=32000");
    } finally {
      await host.close();
    }
  });

  test("changes another saved model's settings without switching to it", async () => {
    const { home, shared, host, ctx, command, models } = await setup();
    try {
      // 主菜单 → 管理 → m2 → 设置 → 输出上限 → 32000 → 回到设置 → Esc → 回到 m2 → Esc → 管理 → Esc → 主菜单 → Esc；改动写进 m2，当前用的还是 m1
      shared.selects.push("manage", "model:1", "settings", "max", undefined, undefined, undefined, undefined);
      shared.inputs.push("32000");
      await command.run("", ctx);
      expect(shared.asked).toEqual(["Switch model", "Manage models", M2, "Settings for m2", "Settings for m2", M2, "Manage models", "Switch model"]);
      expect(await readCurrent(home)).not.toContain("JADE_MAX_TOKENS");
      expect(models.current()!.model).toBe("m1");
      const saved = (await readServices(home)) as unknown as { services: { models: { name: string; settings: Record<string, string> }[] }[] };
      expect(saved.services.flatMap((s) => s.models.map((m) => ({ name: m.name, settings: m.settings })))).toEqual([
        { name: "m1", settings: {} },
        { name: "m2", settings: { JADE_MAX_TOKENS: "32000" } },
      ]);
    } finally {
      await host.close();
    }
  });

  test("clearing another saved model's setting removes it from that model only", async () => {
    const { home, shared, host, ctx, command, models } = await setup();
    try {
      // m2 的输出上限清空（回到服务的默认值）：只影响 m2，m1 还是原来的样子
      shared.selects.push("manage", "model:1", "settings", "max", undefined, undefined, undefined, undefined);
      shared.inputs.push("");
      await command.run("", ctx);
      expect(shared.asked).toEqual(["Switch model", "Manage models", M2, "Settings for m2", "Settings for m2", M2, "Manage models", "Switch model"]);
      const saved = (await readServices(home)) as unknown as { services: { models: { name: string; settings: Record<string, string> }[] }[] };
      expect(saved.services.flatMap((s) => s.models.map((m) => ({ name: m.name, settings: m.settings })))).toEqual([
        { name: "m1", settings: {} },
        { name: "m2", settings: {} },
      ]);
      expect(models.current()!.model).toBe("m1");
    } finally {
      await host.close();
    }
  });

  test("Back returns to the previous menu without changing anything, Esc exits /model", async () => {
    const { home, shared, host, ctx, command, models } = await setup();
    try {
      // 主菜单 → 管理 → m2 → Back → 管理 → Back → 主菜单（m1 还是当前的）→ Esc
      shared.selects.push("manage", "model:1", "back", "back", undefined);
      await command.run("", ctx);
      expect(shared.asked).toEqual(["Switch model", "Manage models", M2, "Manage models", "Switch model"]);
      expect(models.current()!.model).toBe("m1");
      const saved = (await readServices(home)) as unknown as { services: { models: { name: string; settings: Record<string, string> }[] }[] };
      expect(saved.services.flatMap((s) => s.models.map((m) => m.name))).toEqual(["m1", "m2"]);
    } finally {
      await host.close();
    }
  });

  test("choosing a model in the main menu switches to it and ends /model", async () => {
    const { home, shared, host, ctx, command, models } = await setup();
    try {
      shared.selects.push("model:1");
      await command.run("", ctx);
      expect(shared.asked).toEqual(["Switch model"]);
      expect(shared.offered[0]).toEqual(["model:0", "model:1", "add", "manage"]);
      // 每个服务一组，组的标题是服务
      expect(shared.groups[0]).toEqual(["a", "b", undefined, undefined]);
      expect(shared.currents[0]).toEqual(["model:0"]);
      expect(models.current()!.model).toBe("m2");
      expect(await readCurrent(home)).toContain("OPENAI_COMPAT_MODEL=m2");
    } finally {
      await host.close();
    }
  });

  test("the current model cannot be removed; other saved models can", async () => {
    const { home, shared, host, ctx, command } = await setup();
    try {
      shared.selects.push("manage", "model:0", "back", "model:1", "forget", undefined, undefined);
      await command.run("", ctx);
      expect(shared.asked).toEqual(["Switch model", "Manage models", M1, "Manage models", M2, "Manage models", "Switch model"]);
      expect(shared.offered[2]).toEqual(["settings", "rename", "back"]);
      expect(shared.offered[4]).toEqual(["settings", "rename", "forget", "back"]);
      const saved = (await readServices(home)) as unknown as { services: { models: { name: string }[] }[] };
      expect(saved.services.flatMap((s) => s.models.map((m) => m.name))).toEqual(["m1"]);
    } finally {
      await host.close();
    }
  });

  test("Esc in a model's submenu returns to the list of models", async () => {
    const { shared, host, ctx, command, models } = await setup();
    try {
      shared.selects.push("manage", "model:1", undefined, undefined, undefined);
      await command.run("", ctx);
      expect(shared.asked).toEqual(["Switch model", "Manage models", M2, "Manage models", "Switch model"]);
      expect(models.current()!.model).toBe("m1");
    } finally {
      await host.close();
    }
  });

  test("changing one setting of another saved model keeps its other settings", async () => {
    const { home, shared, host, ctx, command } = await setup();
    try {
      const services = structuredClone(SERVICES);
      services.services[1]!.models[0]!.settings = { JADE_MAX_TOKENS: "64000", JADE_RPM: "20", JADE_VISION: "off" } as never;
      await writeFile(path.join(home, "models.json"), JSON.stringify(services));
      shared.selects.push("manage", "model:1", "settings", "max", undefined, undefined, undefined, undefined);
      shared.inputs.push("32000");
      await command.run("", ctx);
      const saved = (await readServices(home)) as unknown as { services: { models: { name: string; settings: Record<string, string> }[] }[] };
      expect(saved.services[1]!.models[0]!.settings).toEqual({ JADE_MAX_TOKENS: "32000", JADE_RPM: "20", JADE_VISION: "off" });
    } finally {
      await host.close();
    }
  });

  test("setting image support back to the default", async () => {
    const { home, shared, host, ctx, command, printed } = await setup("JADE_VISION=on\n" + ENV_A);
    try {
      shared.selects.push("manage", "model:0", "settings", "vision", "\0default", undefined, undefined, undefined, undefined);
      await command.run("", ctx);
      expect(shared.asked).toEqual(["Switch model", "Manage models", M1, "Settings for m1", "Can this model see images (screenshots, image files)?", "Settings for m1", M1, "Manage models", "Switch model"]);
      expect(await readCurrent(home)).not.toContain("JADE_VISION");
      // openai-compat 默认不发图
      expect(printed.join("\n")).toContain("Images will be replaced with a note.");
    } finally {
      await host.close();
    }
  });

  describe("extra request body (openai-compat, per model)", () => {
    type Saved = { services: { env: Record<string, string>; models: { name: string; settings: Record<string, string> }[] }[] };
    const readSaved = async (home: string) => (await readServices(home)) as unknown as Saved;
    const bodies = (saved: Saved) => Object.fromEntries(saved.services.flatMap((s) => s.models.map((m) => [m.name, m.settings.OPENAI_COMPAT_EXTRA_BODY])));
    const BODY = '{"enable_thinking":true}';

    test("for the current model it goes into .env and that model's saved settings", async () => {
      const { home, shared, host, ctx, command } = await setup();
      try {
        shared.selects.push("manage", "model:0", "settings", "extra", undefined, undefined, undefined, undefined);
        shared.inputs.push(BODY);
        await command.run("", ctx);
        expect(shared.offered[3]).toContain("extra");
        expect(parseEnv(await readCurrent(home)).OPENAI_COMPAT_EXTRA_BODY).toBe(BODY);
        const saved = await readSaved(home);
        expect(bodies(saved)).toEqual({ m1: BODY, m2: undefined });
        expect(saved.services.every((s) => s.env.OPENAI_COMPAT_EXTRA_BODY === undefined)).toBe(true);
      } finally {
        await host.close();
      }
    });

    test("for another saved model it goes into that model only", async () => {
      const { home, shared, host, ctx, command, models } = await setup();
      try {
        shared.selects.push("manage", "model:1", "settings", "extra", undefined, undefined, undefined, undefined);
        shared.inputs.push(BODY);
        await command.run("", ctx);
        expect(await readCurrent(home)).toBe(ENV_A);
        expect(models.current()!.model).toBe("m1");
        expect(bodies(await readSaved(home))).toEqual({ m1: undefined, m2: BODY });
      } finally {
        await host.close();
      }
    });

    test("two models on the same service keep their own, and switching swaps it in .env", async () => {
      const { home, shared, host, ctx, command } = await setup();
      try {
        const services = structuredClone(SERVICES) as unknown as Saved;
        services.services[0]!.models.push({ name: "m3", settings: { OPENAI_COMPAT_EXTRA_BODY: '{"thinking":"off"}' } });
        await writeFile(path.join(home, "models.json"), JSON.stringify(services));
        // m1（没设）→ m3（自己的）→ 回 m1：.env 里跟着换
        await command.run("m3", ctx);
        expect(parseEnv(await readCurrent(home)).OPENAI_COMPAT_EXTRA_BODY).toBe('{"thinking":"off"}');
        await command.run("m1", ctx);
        expect(parseEnv(await readCurrent(home)).OPENAI_COMPAT_EXTRA_BODY).toBeUndefined();
        expect(bodies(await readSaved(home))).toEqual({ m1: undefined, m3: '{"thinking":"off"}', m2: undefined });
        expect(shared.asked).toEqual([]);
      } finally {
        await host.close();
      }
    });

    test("a value saved on the service by an older version is handed to each of its models", async () => {
      const { home, host, ctx, command } = await setup();
      try {
        const services = structuredClone(SERVICES) as unknown as Saved;
        services.services[1]!.env.OPENAI_COMPAT_EXTRA_BODY = BODY;
        await writeFile(path.join(home, "models.json"), JSON.stringify(services));
        await command.run("m2", ctx);
        expect(parseEnv(await readCurrent(home)).OPENAI_COMPAT_EXTRA_BODY).toBe(BODY);
        const saved = await readSaved(home);
        expect(bodies(saved)).toEqual({ m2: BODY, m1: undefined });
        expect(saved.services.every((s) => s.env.OPENAI_COMPAT_EXTRA_BODY === undefined)).toBe(true);
      } finally {
        await host.close();
      }
    });

    test("a new model on another service does not inherit it", async () => {
      const { home, shared, host, ctx, command } = await setup(ENV_A + `OPENAI_COMPAT_EXTRA_BODY=${BODY}\n`);
      try {
        // 主菜单 → 加一个模型 → 另一个服务 → openai-compat → 地址 → 密钥 → 模型名 → 输出上限
        shared.selects.push("add", "provider", "openai-compat", undefined);
        shared.inputs.push("https://c.example/v1", "kc", "c", "m9", "");
        await command.run("", ctx);
        const env = parseEnv(await readCurrent(home));
        expect(env.OPENAI_COMPAT_MODEL).toBe("m9");
        expect(env.OPENAI_COMPAT_EXTRA_BODY).toBeUndefined();
        expect(bodies(await readSaved(home))).toEqual({ m9: undefined, m1: BODY, m2: undefined });
      } finally {
        await host.close();
      }
    });

    test("empty removes it; JSON that is not an object is reported and nothing changes", async () => {
      const { home, shared, host, ctx, command, printed } = await setup();
      try {
        const services = structuredClone(SERVICES) as unknown as Saved;
        services.services[1]!.models[0]!.settings.OPENAI_COMPAT_EXTRA_BODY = BODY;
        await writeFile(path.join(home, "models.json"), JSON.stringify(services));

        shared.selects.push("manage", "model:1", "settings", "extra", undefined, undefined, undefined, undefined);
        shared.inputs.push("[1, 2]");
        await command.run("", ctx);
        expect(printed.join("\n")).toContain("must be a JSON object");
        expect(bodies(await readSaved(home)).m2).toBe(BODY);

        shared.selects.push("manage", "model:1", "settings", "extra", undefined, undefined, undefined, undefined);
        shared.inputs.push("");
        await command.run("", ctx);
        expect(bodies(await readSaved(home)).m2).toBeUndefined();
      } finally {
        await host.close();
      }
    });

    test("other services have no such setting", async () => {
      const { shared, host, ctx, command } = await setup("JADE_PROVIDER=openai\nOPENAI_API_KEY=k\nOPENAI_MODEL=gpt-x\n");
      try {
        shared.selects.push("manage", "model:2", "settings", undefined, undefined, undefined);
        await command.run("", ctx);
        expect(shared.asked[3]).toBe("Settings for gpt-x");
        expect(shared.offered[3]).not.toContain("extra");
      } finally {
        await host.close();
      }
    });
  });

  test("adds a model on another provider and makes it current", async () => {
    const { home, shared, host, ctx, command, models } = await setup();
    try {
      // 主菜单 → 加一个模型 → 另一个服务 → Anthropic → 地址（留空用官方的）→ 密钥 → 模型名
      shared.selects.push("add", "provider", "anthropic");
      shared.inputs.push("", "sk-ant-test", "anthropic", "claude-sonnet-4");
      await command.run("", ctx);
      expect(shared.inputsAsked).toEqual(["Base URL", "API key", ID_TITLE, "Model name"]);
      const env = await readCurrent(home);
      expect(env).toContain("JADE_PROVIDER=anthropic");
      expect(env).not.toContain("ANTHROPIC_BASE_URL");
      expect(env).toContain("ANTHROPIC_MODEL=claude-sonnet-4");
      expect(env).toContain("ANTHROPIC_API_KEY=sk-ant-test");
      expect(models.current()).toMatchObject({ kind: "anthropic", model: "claude-sonnet-4" });
      const saved = (await readServices(home)) as unknown as { services: { models: { name: string }[] }[] };
      expect(saved.services.map((s) => s.models[0]!.name)).toEqual(["claude-sonnet-4", "m1", "m2"]);
    } finally {
      await host.close();
    }
  });

  test("an Anthropic service can use its own base URL", async () => {
    const { home, shared, host, ctx, command } = await setup();
    try {
      shared.selects.push("add", "provider", "anthropic");
      shared.inputs.push("https://proxy.example", "sk-ant-test", "proxy", "claude-sonnet-4");
      await command.run("", ctx);
      const env = parseEnv(await readCurrent(home));
      expect(env.ANTHROPIC_BASE_URL).toBe("https://proxy.example");
    } finally {
      await host.close();
    }
  });

  describe("a new model's settings", () => {
    const SETTINGS = "JADE_MAX_TOKENS=48000\nJADE_RPM=20\nJADE_VISION=off\n";

    test("on another service it starts from that service's defaults", async () => {
      const { home, shared, host, ctx, command } = await setup(ENV_A + SETTINGS);
      try {
        shared.selects.push("add", "provider", "anthropic");
        shared.inputs.push("", "sk-ant-test", "anthropic", "claude-sonnet-4");
        await command.run("", ctx);
        // Claude 不问输出上限（默认 64000）
        expect(shared.inputsAsked).toEqual(["Base URL", "API key", ID_TITLE, "Model name"]);
        const env = parseEnv(await readCurrent(home));
        expect(env.ANTHROPIC_MODEL).toBe("claude-sonnet-4");
        expect([env.JADE_MAX_TOKENS, env.JADE_RPM, env.JADE_VISION]).toEqual([undefined, undefined, undefined]);
      } finally {
        await host.close();
      }
    });

    test("on another openai-compat service it opens the new model's settings, where the output limit and context window can be set", async () => {
      const { home, shared, host, ctx, command } = await setup(ENV_A + SETTINGS);
      try {
        // 加好之后直接进设置菜单：改输出上限、上下文窗口，再 Esc 离开
        shared.selects.push("add", "provider", "openai-compat", "max", "window", undefined);
        shared.inputs.push("https://c.example/v1", "kc", "c", "m9", "16K", "128K");
        await command.run("", ctx);
        expect(shared.asked).toContain("Settings for m9");
        const env = parseEnv(await readCurrent(home));
        expect([env.OPENAI_COMPAT_MODEL, env.JADE_MAX_TOKENS, env.JADE_CONTEXT_WINDOW, env.JADE_RPM, env.JADE_VISION]).toEqual(["m9", "16K", "128K", undefined, undefined]);
      } finally {
        await host.close();
      }
    });

    test("on the same service it starts from the defaults too, with a 32K output limit", async () => {
      const { home, shared, host, ctx, command } = await setup(ENV_A + SETTINGS);
      try {
        // 主菜单 → 加一个模型 → 保存过的服务 a.example → 模型名 → 设置菜单里直接 Esc
        shared.selects.push("add", "service:0");
        shared.inputs.push("m5");
        await command.run("", ctx);
        expect(shared.offered[1]).toEqual(["service:0", "service:1", "provider", "back"]);
        expect(shared.inputsAsked).toEqual(["Model name"]);
        expect(shared.asked.at(-1)).toBe("Settings for m5");
        const env = parseEnv(await readCurrent(home));
        expect([env.OPENAI_COMPAT_MODEL, env.OPENAI_COMPAT_BASE_URL, env.JADE_MAX_TOKENS, env.JADE_RPM, env.JADE_VISION]).toEqual(["m5", "https://a.example/v1", "32K", undefined, undefined]);
      } finally {
        await host.close();
      }
    });

    test("a new model on a saved service other than the current one uses that service", async () => {
      const { home, shared, host, ctx, command, models } = await setup(ENV_A + SETTINGS);
      try {
        shared.selects.push("add", "service:1", "max", undefined);
        shared.inputs.push("m7", "16K");
        await command.run("", ctx);
        const env = parseEnv(await readCurrent(home));
        expect([env.OPENAI_COMPAT_MODEL, env.OPENAI_COMPAT_BASE_URL, env.OPENAI_COMPAT_API_KEY, env.JADE_MAX_TOKENS, env.JADE_RPM]).toEqual(["m7", "https://b.example/v1", "kb", "16K", undefined]);
        expect(models.current()!.model).toBe("m7");
      } finally {
        await host.close();
      }
    });

    test("changing only the API key keeps each model's own settings", async () => {
      const { home, shared, host, ctx, command } = await setup(ENV_A + SETTINGS);
      try {
        shared.selects.push("add", "provider", "openai-compat");
        shared.inputs.push("https://a.example/v1", "ka2", "m1");
        await command.run("", ctx);
        expect(shared.inputsAsked).toEqual(["Base URL", "API key", "Model name"]);
        const env = parseEnv(await readCurrent(home));
        expect([env.OPENAI_COMPAT_MODEL, env.OPENAI_COMPAT_API_KEY, env.JADE_MAX_TOKENS, env.JADE_RPM, env.JADE_VISION]).toEqual(["m1", "ka2", "48000", "20", "off"]);
        // 原来那个密钥的服务归到新的密钥下，不留两份
        const saved = (await readServices(home)) as unknown as { services: { env: Record<string, string> }[] };
        expect(saved.services.map((s) => s.env.OPENAI_COMPAT_API_KEY)).toEqual(["ka2", "kb"]);
      } finally {
        await host.close();
      }
    });

    test("Claude's settings show its default output limit", async () => {
      const { shared, host, ctx, command } = await setup("JADE_PROVIDER=anthropic\nANTHROPIC_API_KEY=k\nANTHROPIC_MODEL=claude-x\n");
      try {
        shared.selects.push("manage", "model:1", "settings");
        await command.run("", ctx);
        expect(shared.asked[3]).toBe("Settings for claude-x");
        expect(shared.hints[3]![0]).toBe("64000 tokens (default)");
      } finally {
        await host.close();
      }
    });

    test("thinking settings can be turned off for a model and back on", async () => {
      const { home, shared, host, ctx, command } = await setup("JADE_PROVIDER=anthropic\nANTHROPIC_API_KEY=k\nANTHROPIC_MODEL=claude-x\n");
      try {
        shared.selects.push("manage", "model:1", "settings", "thinking", "off", undefined, undefined, undefined, undefined);
        await command.run("", ctx);
        expect(shared.asked).toContain("Send thinking and effort settings with each request?");
        expect(await readCurrent(home)).toContain("JADE_THINKING=off");
        shared.selects.push("manage", "model:1", "settings", "thinking", "on", undefined, undefined, undefined, undefined);
        await command.run("", ctx);
        expect(await readCurrent(home)).not.toContain("JADE_THINKING");
      } finally {
        await host.close();
      }
    });

    test("images from tools can be sent in a message of their own for a model, and back", async () => {
      const { home, shared, host, ctx, command } = await setup("JADE_PROVIDER=anthropic\nANTHROPIC_API_KEY=k\nANTHROPIC_MODEL=claude-x\n");
      try {
        shared.selects.push("manage", "model:1", "settings", "tool-images", "message", undefined, undefined, undefined, undefined);
        await command.run("", ctx);
        expect(shared.asked).toContain("Where should images returned by tools go?");
        expect(await readCurrent(home)).toContain("JADE_TOOL_IMAGES=message");
        shared.selects.push("manage", "model:1", "settings", "tool-images", "result", undefined, undefined, undefined, undefined);
        await command.run("", ctx);
        expect(await readCurrent(home)).not.toContain("JADE_TOOL_IMAGES");
      } finally {
        await host.close();
      }
    });
  });

  test("adding a model can back out at each step without changing anything", async () => {
    const { home, shared, host, ctx, command, models } = await setup();
    try {
      // 主菜单 → 加一个模型 → Back → 主菜单 → Esc
      shared.selects.push("add", "back", undefined);
      await command.run("", ctx);
      expect(shared.asked).toEqual(["Switch model", "Add a model from", "Switch model"]);
      expect(models.current()!.model).toBe("m1");
      expect(await readCurrent(home)).toBe(ENV_A);

      // 主菜单 → 加一个模型 → 当前的服务 → 模型名那级按 Esc → 主菜单 → Esc
      // 当前服务不提供模型列表（fetch 返回 404），所以没有 "Choose a model" 选择，直接问模型名
      shared.asked.length = 0;
      shared.selects.push("add", "service:0", undefined);
      await command.run("", ctx);
      expect(shared.asked).toEqual(["Switch model", "Add a model from", "Switch model"]);
      expect(shared.inputsAsked.at(-1)).toBe("Model name");
      expect(models.current()!.model).toBe("m1");
      expect(await readCurrent(home)).toBe(ENV_A);
    } finally {
      await host.close();
    }
  });

  test("while fetching the model list it says so, and when that fails it says why before asking for the name", async () => {
    const { shared, host, printed, ctx, command } = await setup();
    try {
      // 能原地改写的前端：同一条提示从"正在取"改成失败原因
      shared.canNotice = true;
      shared.selects.push("add", "service:0", undefined);
      await command.run("", ctx);
      expect(shared.notices[0]!.map((n) => n.message)).toEqual([
        "Fetching the model list from a.example…",
        "Could not fetch the model list from a.example (HTTP 404); enter the model name yourself.",
      ]);
      expect(shared.notices[0]!.at(-1)!.level).toBe("warning");

      // 不能改写的前端：打在对话里；网络错误说出 fetch 背后的原因
      shared.canNotice = false;
      respond = () => {
        throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND a.example") });
      };
      shared.selects.push("add", "service:0", undefined);
      await command.run("", ctx);
      expect(printed).toContain("Fetching the model list from a.example…");
      expect(printed).toContain("Could not fetch the model list from a.example (getaddrinfo ENOTFOUND a.example); enter the model name yourself.");
    } finally {
      await host.close();
    }
  });

  test("a saved model whose settings cannot build a provider is reported, and the current one keeps working", async () => {
    const { home, host, printed, ctx, command, models } = await setup();
    try {
      // models.json 里的这一条设置写错了（手改过，或者旧版本写的）
      const file = path.join(home, "models.json");
      const saved = JSON.parse(await readFile(file, "utf8")) as { services: unknown[] };
      saved.services.push({
        env: { JADE_PROVIDER: "openai-compat", OPENAI_COMPAT_BASE_URL: "https://c.example/v1", OPENAI_COMPAT_API_KEY: "kc" },
        models: [{ name: "m3", settings: { JADE_MAX_TOKENS: "lots" } }],
      });
      await writeFile(file, JSON.stringify(saved));

      await command.run("m3", ctx);
      expect(printed.join("\n")).toContain("the configuration is incomplete");
      expect(printed.join("\n")).toContain("JADE_MAX_TOKENS must be");
      // 旧的配置继续用：状态栏和请求都还是 m1
      expect(models.current()!.model).toBe("m1");
      respond = () =>
        new Response([`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" } }] })}\n\n`, "data: [DONE]\n\n"].join(""), {
          headers: { "content-type": "text/event-stream" },
        });
      await models.complete({ system: [], messages: [], tools: [] }, { signal: new AbortController().signal });
      expect(urls.at(-1)).toContain("a.example/v1");
      expect((bodies.at(-1) as { model?: string }).model).toBe("m1");
    } finally {
      await host.close();
    }
  });

  test("a configuration that cannot build a provider is not left in .env for the next launch", async () => {
    const { home, host, ctx, command } = await setup();
    try {
      const file = path.join(home, "models.json");
      const saved = JSON.parse(await readFile(file, "utf8")) as { services: unknown[] };
      saved.services.push({
        env: { JADE_PROVIDER: "openai-compat", OPENAI_COMPAT_BASE_URL: "https://c.example/v1", OPENAI_COMPAT_API_KEY: "kc" },
        models: [{ name: "m3", settings: { JADE_MAX_TOKENS: "lots" } }],
      });
      await writeFile(file, JSON.stringify(saved));
      await command.run("m3", ctx);
      expect(await readCurrent(home)).toBe(ENV_A);
    } finally {
      await host.close();
    }
  });

  test("with no model configured, /model starts by choosing a service", async () => {
    const { host, shared, ctx, command } = await setup("");
    try {
      await command.run("", ctx);
      expect(shared.asked[0]).toBe("Which service should jade use?");
    } finally {
      await host.close();
    }
  });
});

// 每个会话用自己的模型：在一个会话里换模型不影响别的会话和正在跑的这一轮，恢复的会话接着用它原来的
describe("each session uses its own model", () => {
  const A = "a";
  const B = "b";
  const sse = (delta: object, finish: string) =>
    new Response(
      [
        `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  const hi: UserInput = { kind: "message", content: [{ kind: "text", text: "hi", origin: { by: "user" }, trust: "trusted" }] };
  /** 发给模型的请求：哪个服务、哪个模型 */
  const sent = () => urls.flatMap((u, i) => (u.endsWith("/chat/completions") ? [`${new URL(u).host} ${(bodies[i] as { model?: string }).model}`] : []));

  test("choosing a model for one session changes it and the default for new sessions; other sessions keep theirs", async () => {
    const { host, models } = await setup();
    respond = () => sse({ content: "ok" }, "stop");
    try {
      const one = await host.sessions.start!();
      const two = await host.sessions.start!();
      await models.choose!(B, "m2", one.id);
      expect(models.current(one.id)!.model).toBe("m2");
      expect(models.current(two.id)!.model).toBe("m1");
      expect(models.current()!.model).toBe("m2");
      // 选择器里标成现在用着的是那个会话的
      expect((await models.catalog!(two.id)).flatMap((g) => g.models.filter((m) => m.current).map((m) => `${g.name} ${m.name}`))).toEqual([`${A} m1`]);
      expect((await models.catalog!(one.id)).flatMap((g) => g.models.filter((m) => m.current).map((m) => `${g.name} ${m.name}`))).toEqual([`${B} m2`]);
      await one.send(hi);
      await two.send(hi);
      const three = await host.sessions.start!();
      await three.send(hi);
      expect(sent()).toEqual(["b.example m2", "a.example m1", "b.example m2"]);
      // 不给会话时只换默认，开着的会话不变
      await models.choose!(A, "m1");
      expect(models.current(one.id)!.model).toBe("m2");
      expect(models.current()!.model).toBe("m1");
      await Promise.all([one.close(), two.close(), three.close()]);
    } finally {
      await host.close();
    }
  }, 20_000);

  test("a turn keeps its model when the session switches models mid-turn; its sub-agent uses it too; the next turn uses the new one", async () => {
    const { host, models } = await setup(ENV_A, ["task"]);
    const picked: unknown[] = [];
    let main = 0;
    let s: Awaited<ReturnType<typeof host.sessions.open>> | undefined;
    respond = async (url, init) => {
      if (!url.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      if (String(init.body).includes("sub-agent for a coding agent")) {
        // 子 Agent 在跑的时候换模型
        await models.choose!(B, "m2", s!.id);
        // 这一轮还是 m1；选择器里两处都是新选的
        expect(models.current(s!.id)!.model).toBe("m1");
        const o = await models.options!(s!.id);
        picked.push(o.current, ...(o.groups ?? []).flatMap((g) => g.models.filter((m) => m.current).map((m) => m.name)));
        return sse({ content: "report" }, "stop");
      }
      if (++main === 1) {
        const call = { index: 0, id: "t1", type: "function", function: { name: "task", arguments: JSON.stringify({ description: "look", prompt: "look around" }) } };
        return sse({ tool_calls: [call] }, "tool_calls");
      }
      return sse({ content: "done" }, "stop");
    };
    try {
      s = await host.sessions.open();
      await s.send(hi);
      expect(models.current(s.id)!.model).toBe("m2");
      // 第一次请求、子 Agent、拿到报告之后的那次请求都是这一轮开始时的模型
      expect(sent()).toEqual(["a.example m1", "a.example m1", "a.example m1"]);
      expect(picked).toEqual(["m2", "m2"]);
      await s.send(hi);
      expect(sent().at(-1)).toBe("b.example m2");
    } finally {
      await host.close();
    }
  }, 20_000);

  test("a resumed session uses the model it used before, written in its log, not the current default", async () => {
    const { home, host, models } = await setup();
    respond = () => sse({ content: "ok" }, "stop");
    try {
      const first = await host.sessions.open();
      await models.choose!(B, "m2", first.id);
      await first.send(hi);
      const id = first.id;
      // 换到另一个会话（原来的离开），默认换回 m1
      const other = await host.sessions.open();
      await models.choose!(A, "m1", other.id);
      const events = await (await host.sessions.open({ resume: id })).history();
      expect(events.some((e) => e.type === "derived.recorded" && JSON.stringify(e.data).includes('"model":"m2"'))).toBe(true);
      const resumed = host.sessions.current!;
      expect(models.current(resumed.id)!.model).toBe("m2");
      await resumed.send(hi);
      expect(sent().at(-1)).toBe("b.example m2");
      // 它的服务删掉了：说清楚，不悄悄换成默认的
      await writeFile(path.join(home, "models.json"), JSON.stringify({ services: [SERVICES.services[0]] }));
      expect(models.current(resumed.id)).toBeUndefined();
      // 前端的选择器据此提示"模型不在了"，不显示默认的
      const opts = await models.options!(resumed.id);
      expect(opts.current).toBeUndefined();
      expect(opts.missing).toBe("m2");
      expect((await models.options!()).missing).toBeUndefined();
      const before = sent().length;
      await expect(resumed.send(hi)).rejects.toThrow("this session uses m2 (b), which is no longer saved");
      expect(sent().length).toBe(before);
    } finally {
      await host.close();
    }
  }, 20_000);

  test("a session logged before services had IDs finds its service after the API key was replaced", async () => {
    const { home, host, models } = await setup();
    respond = () => sse({ content: "ok" }, "stop");
    try {
      const first = await host.sessions.open();
      await models.choose!(B, "m2", first.id);
      await first.send(hi);
      const other = await host.sessions.open();
      await models.choose!(A, "m1", other.id);
      // 旧日志里服务的名字是类型和主机名
      const dir = path.join(home, "sessions");
      let changed = 0;
      for (const f of await readdir(dir, { recursive: true })) {
        if (!f.includes(first.id) || !f.endsWith(".jsonl")) continue;
        const text = await readFile(path.join(dir, f), "utf8");
        const old = text.replaceAll('"group":"b"', '"group":"openai-compat · b.example"');
        if (old !== text) changed++;
        await writeFile(path.join(dir, f), old);
      }
      expect(changed).toBe(1);
      await models.saveService!({ id: "b", kind: "openai-compat", baseURL: "https://b.example/v1", apiKey: "new", models: [{ name: "m2" }] });
      // 恢复的过程中一直问：要么说没打开，要么就是它自己的，不能给出默认的（界面会先显示错的再变）
      const seen = new Set<string | undefined>();
      let opening = true;
      const asking = (async () => {
        while (opening) {
          seen.add(await models.options!(first.id).then((o) => [o.current, ...(o.groups ?? []).flatMap((g) => g.models.filter((m) => m.current).map((m) => m.name))].find((x) => x !== "m2") ?? "m2", (e: Error) => e.message));
          await new Promise((r) => setImmediate(r));
        }
      })();
      const resumed = await host.sessions.open({ resume: first.id });
      opening = false;
      await asking;
      expect([...seen].filter((x) => x !== "m2" && !x?.includes("no open session"))).toEqual([]);
      expect(models.current(resumed.id)!.model).toBe("m2");
      // 选择列表里也标着它
      const marked = (await models.catalog!(resumed.id)).flatMap((x) => x.models.filter((m) => m.current).map((m) => m.name));
      expect(marked).toEqual(["m2"]);
      await resumed.send(hi);
      expect(sent().at(-1)).toBe("b.example m2");
    } finally {
      await host.close();
    }
  }, 20_000);

  test("/model in a session switches that session; picking the default model brings a session back to it", async () => {
    const { host, ctx, command, models } = await setup();
    respond = () => sse({ content: "ok" }, "stop");
    try {
      const s = await host.sessions.open();
      await command.run("m2", ctx);
      expect(models.current(s.id)!.model).toBe("m2");
      // 别的会话把默认换回 m1；这个会话还是 m2，再 /model m1 时换回来
      const other = await host.sessions.start!();
      await models.choose!(A, "m1", other.id);
      expect(models.current(s.id)!.model).toBe("m2");
      await command.run("m1", ctx);
      expect(models.current(s.id)!.model).toBe("m1");
      await other.close();
    } finally {
      await host.close();
    }
  }, 20_000);

  test("/model marks the model the session uses, not the default for new sessions", async () => {
    const { home, host, shared, ctx, command, models } = await setup();
    try {
      const s = await host.sessions.open();
      const other = await host.sessions.start!();
      await models.choose!(B, "m2", s.id);
      await models.choose!(A, "m1", other.id);
      // 主菜单按服务排：model:0 是 a.example 的 m1（默认），model:1 是 b.example 的 m2（这个会话的）
      shared.selects = [undefined];
      await command.run("", ctx);
      expect(shared.currents.at(-1)).toEqual(["model:1"]);
      // 管理菜单也一样
      shared.selects = ["manage", undefined, undefined];
      await command.run("", ctx);
      expect(shared.asked).toContain("Manage models");
      expect(shared.currents.at(-1)).toEqual(["model:1"]);
      // 选标着的那个：会话照旧用它，它也成为默认
      shared.selects = [1];
      await command.run("", ctx);
      expect(models.current(s.id)!.model).toBe("m2");
      expect(await readCurrent(home)).toContain("OPENAI_COMPAT_MODEL=m2");
      await other.close();
    } finally {
      await host.close();
    }
  }, 20_000);

  test("a model written only in .env stays usable for its sessions after another session picks a model in the desktop picker", async () => {
    const { home, host, models } = await setup("JADE_PROVIDER=openai-compat\nOPENAI_COMPAT_BASE_URL=https://c.example/v1\nOPENAI_COMPAT_MODEL=m3\nOPENAI_COMPAT_API_KEY=kc\n");
    respond = () => sse({ content: "ok" }, "stop");
    try {
      const one = await host.sessions.start!();
      const two = await host.sessions.start!();
      await models.choose!(B, "m2", two.id);
      expect(models.current(one.id)?.model).toBe("m3");
      await one.send(hi);
      expect(sent()).toEqual(["c.example m3"]);
      const saved = (await readServices(home)) as unknown as { services: { models: { name: string }[] }[] };
      expect(saved.services.flatMap((s) => s.models.map((m) => m.name))).toContain("m3");
      await Promise.all([one.close(), two.close()]);
    } finally {
      await host.close();
    }
  }, 20_000);

  test("during a turn, models@1 with the session describes and sends to the turn's model, not one picked mid-turn; the picker is told when the turn ends", async () => {
    const { host, models } = await setup();
    let s: Awaited<ReturnType<typeof host.sessions.open>> | undefined;
    let n = 0;
    const during: string[] = [];
    respond = async (url) => {
      if (!url.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      if (++n === 1) {
        await models.choose!(B, "m2", s!.id);
        during.push(models.current(s!.id)!.model);
        // 例如压缩的总结：给的是会话
        await models.complete({ system: [], messages: [], tools: [] }, { signal: new AbortController().signal, session: s!.id, retries: 0 });
      }
      return sse({ content: "ok" }, "stop");
    };
    try {
      s = await host.sessions.open();
      let told = 0;
      models.subscribe!(() => void (told += 1));
      await s.send(hi);
      expect(during).toEqual(["m1"]);
      expect(sent()).toEqual(["a.example m1", "a.example m1"]);
      // 这一轮结束：会话改用选的那个，前端被告知
      expect(models.current(s.id)!.model).toBe("m2");
      expect(told).toBeGreaterThanOrEqual(2);
    } finally {
      await host.close();
    }
  }, 20_000);

  test("suggest predicts with the session's model, not the default for new sessions", async () => {
    const { host, models } = await setup(ENV_A, ["suggest"], { "jade/suggest": { enabled: true } });
    respond = () => sse({ content: "ok" }, "stop");
    try {
      const one = await host.sessions.open();
      const other = await host.sessions.start!();
      await models.choose!(B, "m2", one.id);
      await models.choose!(A, "m1", other.id);
      await one.send(hi);
      for (let i = 0; i < 200 && sent().length < 2; i++) await new Promise((r) => setTimeout(r, 5));
      expect(sent()).toEqual(["b.example m2", "b.example m2"]);
      await other.close();
    } finally {
      await host.close();
    }
  }, 20_000);
});

describe("retries", () => {
  test("a retried model request is written to the session log as a plugin event, not into the context", async () => {
    const { host, shared } = await setup();
    const ok = () =>
      new Response(
        [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ].join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    let calls = 0;
    respond = (url) => (url.endsWith("/chat/completions") && ++calls === 1 ? new Response("busy", { status: 503 }) : ok());
    try {
      const s = await host.sessions.open();
      await s.send({ kind: "message", content: [{ kind: "text", text: "hi", origin: { by: "user" }, trust: "trusted" }] });
      const events = await s.history();
      const retried = events.filter((e) => e.type === "jade/models/retried");
      expect(retried).toHaveLength(1);
      const [record] = (retried[0]!.data as { retries: { attempt: number; status?: number; error: string }[] }).retries;
      expect(record).toMatchObject({ attempt: 1, status: 503 });
      expect(record!.error).toContain("503");
      // 记在回复之后；回复照常进上下文，重试记录不进
      const types = events.map((e) => e.type);
      expect(types.indexOf("jade/models/retried")).toBeGreaterThan(types.indexOf("model.responded"));
      expect(JSON.stringify(s.state.messages)).not.toContain("503");
      // 重试前说最多几次，不像"还要再试 8 次"；成功了也说一声
      expect(shared.notes.some((n) => /retrying in \d+s \(retry 1, at most 9\)/.test(n))).toBe(true);
      expect(shared.notes.some((n) => /succeeded after 1 retry \(\d+s of waiting\)/.test(n))).toBe(true);
      // 等待时状态栏倒计时，回复到了就去掉；用来找会话的标记不发给服务
      expect(shared.statuses.some((t) => /^retrying in \d+s$/.test((t as { text?: string })?.text ?? ""))).toBe(true);
      expect(shared.statuses.at(-1)).toBeUndefined();
      expect(JSON.stringify(bodies)).not.toContain("jade/models");
    } finally {
      await host.close();
    }
  }, 10_000);

  test("back-to-back retries of one request rewrite one notice instead of adding a line each", async () => {
    const { host, shared } = await setup();
    shared.canNotice = true;
    const ok = () =>
      new Response(
        [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ].join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    let calls = 0;
    respond = (url) => (url.endsWith("/chat/completions") && ++calls <= 2 ? new Response("busy", { status: 503 }) : ok());
    try {
      const s = await host.sessions.open();
      await s.send({ kind: "message", content: [{ kind: "text", text: "hi", origin: { by: "user" }, trust: "trusted" }] });
      expect(shared.notices).toHaveLength(1);
      const shown = shared.notices[0]!.map((n) => n.message);
      // 倒计时和第几次重试都在这一条上改写
      expect(shown[0]).toMatch(/retrying in \d+s \(retry 1, at most 9\)/);
      expect(shown.some((m) => /retrying in \d+s \(retry 2, at most 9\)/.test(m))).toBe(true);
      expect(new Set(shown.filter((m) => m.includes("(retry 1,"))).size).toBeGreaterThan(1);
      // 成功了停在结果上，不另起一行，也不再用状态栏倒计时
      expect(shared.notices[0]!.at(-1)).toEqual({ message: expect.stringMatching(/; succeeded after 2 retries \(\d+s of waiting\)$/), level: "info" });
      expect(shared.notes.filter((n) => /retr/.test(n))).toEqual([]);
      expect(shared.statuses.filter((t) => t !== undefined)).toEqual([]);
    } finally {
      await host.close();
    }
  }, 20_000);

  test("a sub-agent's retry counts down in its notice too, though it has no status bar", async () => {
    const { host, shared } = await setup(ENV_A, ["task"]);
    shared.canNotice = true;
    const sse = (delta: object, finish: string) =>
      new Response(
        [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`,
          "data: [DONE]\n\n",
        ].join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    let main = 0;
    let child = 0;
    respond = (url, init) => {
      if (!url.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      if (String(init.body).includes("sub-agent for a coding agent")) return ++child === 1 ? new Response("busy", { status: 503 }) : sse({ content: "report" }, "stop");
      if (++main === 1) {
        const call = { index: 0, id: "t1", type: "function", function: { name: "task", arguments: JSON.stringify({ description: "look", prompt: "look around" }) } };
        return sse({ tool_calls: [call] }, "tool_calls");
      }
      return sse({ content: "done" }, "stop");
    };
    try {
      const s = await host.sessions.open();
      await s.send({ kind: "message", content: [{ kind: "text", text: "hi", origin: { by: "user" }, trust: "trusted" }] });
      expect(child).toBe(2);
      // 子会话的重试也是一条原地改写的提示：倒计时在走，成功了停在结果上；不再是一条停在"retrying in Ns"的 notify
      expect(shared.notices).toHaveLength(1);
      const shown = shared.notices[0]!.map((n) => n.message);
      expect(new Set(shown.filter((m) => m.includes("(retry 1,"))).size).toBeGreaterThan(1);
      expect(shown.at(-1)).toMatch(/; succeeded after 1 retry \(\d+s of waiting\)$/);
      expect(shared.notes.filter((n) => /retrying in/.test(n))).toEqual([]);
    } finally {
      await host.close();
    }
  }, 20_000);
});

// 没配模型时怎么配由 jade/models 自己说（原来写在 jade/tui 里，换掉这个插件时前端还会提 /model）
describe("the no-model hint", () => {
  test("without a model, opening a session says how to set one up, once per process", async () => {
    const { host, shared } = await setup("");
    try {
      await host.sessions.open();
      await host.sessions.open();
      const hints = shared.notes.filter((n) => n.includes("No model is configured yet"));
      expect(hints).toHaveLength(1);
      expect(hints[0]).toContain("Type /model to set one up");
    } finally {
      await host.close();
    }
  });

  test("with a model there is no hint", async () => {
    const { host, shared } = await setup();
    try {
      await host.sessions.open();
      expect(shared.notes.some((n) => n.includes("No model is configured yet"))).toBe(false);
    } finally {
      await host.close();
    }
  });
});

describe("prices and service names in /model", () => {
  type Saved = { services: { name?: string; env: Record<string, string>; models: { name: string; settings: Record<string, string>; price?: unknown }[] }[] };
  const readSaved = async (home: string) => (await readServices(home)) as unknown as Saved;
  const PRICE_TITLE = "Price of m2 per million tokens";

  test("a saved model gets a base price in CNY and an off-peak rule; models@1.price follows the time of day", async () => {
    const { home, shared, host, ctx, command, models } = await setup();
    try {
      // 管理 → m2 → 设置 → 单价 → 基础价（先选货币）→ 加一条按时间的规则 → 出来
      shared.selects.push("manage", "model:1", "settings", "price", "base", "CNY", "add", undefined, undefined, undefined, undefined, undefined);
      shared.inputs.push("2 8 0.5", "00:30-08:30 UTC+8", "50%");
      await command.run("", ctx);
      expect(shared.asked.slice(3, 8)).toEqual(["Settings for m2", PRICE_TITLE, "Currency of the prices", PRICE_TITLE, PRICE_TITLE]);
      expect(shared.groups[7]).toContain("Time-based prices (the first that matches applies)");
      const m2 = (await readSaved(home)).services[1]!.models[0]!;
      expect(m2.price).toEqual({ currency: "CNY", input: 2, output: 8, cacheRead: 0.5, rules: [{ times: [{ from: "00:30", to: "08:30" }], tz: "UTC+8", scale: 0.5 }] });
      // 设置没动
      expect(m2.settings).toEqual({ JADE_MAX_TOKENS: "64000" });
      expect(models.price!("m2", new Date("2026-11-26T12:00:00+08:00"))).toMatchObject({ currency: "CNY", input: 2, output: 8, cacheRead: 0.5 });
      expect(models.price!("m2", new Date("2026-11-26T01:00:00+08:00"))).toMatchObject({ currency: "CNY", input: 1, output: 4, cacheRead: 0.25 });
      expect(models.price!("m1", new Date())).toBeUndefined();
      // 主菜单里也看得到
      shared.selects.push(undefined);
      await command.run("", ctx);
      expect(shared.hints.at(-1)![1]).toContain("¥2 in · ¥8 out · 1 time rule");
    } finally {
      await host.close();
    }
  });

  test("the current model's price survives switching away and back", async () => {
    const { home, shared, host, ctx, command, models } = await setup();
    try {
      shared.selects.push("manage", "model:0", "settings", "price", "base", "USD", undefined, undefined, undefined, undefined, undefined);
      shared.inputs.push("3 15");
      await command.run("", ctx);
      await command.run("m2", ctx);
      await command.run("m1", ctx);
      expect(models.current()!.model).toBe("m1");
      const m1 = (await readSaved(home)).services.flatMap((s) => s.models).find((m) => m.name === "m1");
      expect(m1!.price).toEqual({ currency: "USD", input: 3, output: 15 });
    } finally {
      await host.close();
    }
  });

  test("rules can be edited, moved up and removed; a wrong rule is reported and changes nothing", async () => {
    const { home, shared, host, ctx, command, printed } = await setup();
    try {
      const services = structuredClone(SERVICES) as unknown as Saved;
      services.services[1]!.models[0]!.price = { currency: "USD", input: 1, output: 2, rules: [{ days: [0, 6], scale: 0.8 }, { from: "00:00", to: "06:00", scale: 0.5 }] };
      await writeFile(path.join(home, "models.json"), JSON.stringify(services));
      const rules = async () => ((await readSaved(home)).services[1]!.models[0]!.price as { rules?: unknown[] }).rules;
      const open = ["manage", "model:1", "settings", "price"];
      const close = [undefined, undefined, undefined, undefined, undefined];

      shared.selects.push(...open, "rule:1", "up", ...close);
      await command.run("", ctx);
      expect(await rules()).toEqual([{ times: [{ from: "00:00", to: "06:00" }], scale: 0.5 }, { days: [0, 6], scale: 0.8 }]);

      shared.selects.push(...open, "rule:0", "edit", ...close);
      shared.inputs.push("00:00-07:00", "- 1");
      await command.run("", ctx);
      expect((await rules())![0]).toEqual({ times: [{ from: "00:00", to: "07:00" }], output: 1 });

      shared.selects.push(...open, "add", ...close);
      shared.inputs.push("someday", "50%");
      await command.run("", ctx);
      expect(printed.join("\n")).toContain('Not understood: "someday"');
      expect(await rules()).toHaveLength(2);

      shared.selects.push(...open, "rule:1", "remove", "rule:0", "remove", ...close);
      await command.run("", ctx);
      expect(await rules()).toBeUndefined();
    } finally {
      await host.close();
    }
  });

  test("a service can be named; the main menu groups and sorts by that name", async () => {
    const { home, shared, host, ctx, command } = await setup();
    try {
      // 给 b.example 起名 "1st"：排到 a.example 前面
      shared.selects.push("manage", "model:1", "rename", undefined, undefined, undefined);
      shared.inputs.push("1st");
      await command.run("", ctx);
      expect((await readSaved(home)).services[1]!.name).toBe("1st");
      shared.selects.push(undefined);
      await command.run("", ctx);
      expect(shared.offered.at(-1)).toEqual(["model:0", "model:1", "add", "manage"]);
      expect(shared.groups.at(-1)).toEqual(["1st", "a", undefined, undefined]);
      expect(shared.currents.at(-1)).toEqual(["model:1"]);
      // 切换、改设置之后名字还在
      await command.run("m2", ctx);
      expect((await readSaved(home)).services.find((s) => s.env.OPENAI_COMPAT_BASE_URL === "https://b.example/v1")!.name).toBe("1st");
    } finally {
      await host.close();
    }
  });
});

describe("several jades changing models.json at once", () => {
  const service = (i: number) => ({
    id: `svc${i}`,
    env: { JADE_PROVIDER: "openai-compat", OPENAI_COMPAT_BASE_URL: `https://s${i}.example/v1`, OPENAI_COMPAT_API_KEY: `k${i}` },
    models: [{ name: "m0", settings: { JADE_CONTEXT_WINDOW: "1M" } }],
  });
  const temp = async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "jade-models-race-"));
    tmp.push(home);
    return home;
  };

  test("no service is lost and every read sees a complete file", async () => {
    const home = await temp();
    const file = path.join(home, "models.json");
    await writeFile(file, JSON.stringify({ services: [0, 1, 2, 3, 4, 5, 6].map(service) }));
    const script = path.join(home, "worker.ts");
    const saved = path.resolve(import.meta.dir, "../plugins/models/saved.ts");
    // 每个进程加自己的服务，每次都改写整个文件（和 /model 记下当前的模型一样，把一个服务挪到最前）
    await writeFile(
      script,
      `import { SavedStore } from ${JSON.stringify(saved)};
import { SecretsStore } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/secrets.ts"))};
const [file, id, home] = process.argv.slice(2);
const store = new SavedStore(file, new SecretsStore(home).for("jade/models"));
for (let n = 0; n < 10; n++) await store.update((all) => {
  all.unshift(all.pop());
  all.push({ id: id + "-" + n, env: { JADE_PROVIDER: "openai", OPENAI_API_KEY: id + n }, models: [{ name: "x", settings: {} }] });
});`,
    );
    const workers = ["a", "b", "c"].map((id) => Bun.spawn([process.execPath, script, file, id, home], { stdout: "ignore", stderr: "pipe" }));
    let running = true;
    const done = Promise.all(workers.map(async (w) => ({ code: await w.exited, err: await new Response(w.stderr).text() }))).finally(() => (running = false));
    let torn = 0;
    while (running) {
      const text = await readFile(file, "utf8").catch(() => undefined);
      if (text !== undefined && parseSavedServices(text).length < 7) torn++;
      await Bun.sleep(1);
    }
    expect(await done).toEqual(workers.map(() => ({ code: 0, err: "" })));
    expect(torn).toBe(0);
    const services = await storeOf(home).read();
    const names = services.map((s) => s.id);
    const expected = [0, 1, 2, 3, 4, 5, 6].map((i) => `svc${i}`).concat(["a", "b", "c"].flatMap((id) => Array.from({ length: 10 }, (_, n) => `${id}-${n}`)));
    expect(names.sort()).toEqual(expected.sort());
    // 每个服务的密钥还是它自己的
    for (const s of services) expect(s.env.OPENAI_COMPAT_API_KEY ?? s.env.OPENAI_API_KEY).toBe(s.id.startsWith("svc") ? s.id.replace("svc", "k") : s.id.replace("-", ""));
    // 锁和临时文件都收拾掉了
    expect((await readdir(home)).sort()).toEqual([".credentials.json", "models.json", "worker.ts"]);
  });

  test("a models.json that cannot be understood is left alone, not replaced by the current model", async () => {
    const { home, host, ctx, command, models, printed } = await setup();
    try {
      const file = path.join(home, "models.json");
      for (const broken of ["", '{"services": [{"name": "half']) {
        await writeFile(file, broken);
        await models.services!();
        expect(await readFile(file, "utf8")).toBe(broken);
        await command.run("m9", ctx);
        expect(await readFile(file, "utf8")).toBe(broken);
        expect(printed.join("\n")).toContain("is not a valid model list");
      }
    } finally {
      await host.close();
    }
  });

  test("a lock left behind by a jade that died is taken over", async () => {
    const home = await temp();
    const file = path.join(home, "models.json");
    await writeFile(`${file}.lock`, "gone");
    const old = new Date(Date.now() - 60_000);
    await utimes(`${file}.lock`, old, old);
    await storeOf(home).update((all) => void all.push(service(1)));
    expect(await storeOf(home).read()).toEqual([service(1)]);
    expect((await readdir(home)).sort()).toEqual([".credentials.json", "models.json"]);
  });

  test.skipIf(process.platform !== "win32")("files open in an editor that blocks replacing them are still saved", async () => {
    const home = await temp();
    const env = path.join(home, ".env");
    const file = path.join(home, "models.json");
    await writeFile(env, "A=1\nLONG=" + "x".repeat(500) + "\n");
    await writeFile(file, JSON.stringify({ services: [service(1), service(2)] }));
    // 和 Zed 一样：别人能读能写，但不能删、不能改名替换
    const hold = `$h = @('${env}','${file}') | ForEach-Object { [IO.File]::Open($_, 'Open', 'Read', 'ReadWrite') }; 'ready'; [Console]::In.ReadLine() | Out-Null`;
    const editor = Bun.spawn(["powershell.exe", "-NoProfile", "-Command", hold], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    try {
      const { value } = await editor.stdout.getReader().read();
      expect(new TextDecoder().decode(value)).toContain("ready");
      await expect(rename(env, `${env}.moved`)).rejects.toThrow();
      await writeAtomic(env, "A=1\nB=2\n");
      expect(await readFile(env, "utf8")).toBe("A=1\nB=2\n");
      await takeFromEnvFile(env, async () => ["B"]);
      expect(await readFile(env, "utf8")).toBe("A=1\n");
      // 删不掉时清空：里面的密钥不留着
      await takeFromEnvFile(env, async () => ["A"]);
      expect(await readFile(env, "utf8")).toBe("");
      await storeOf(home).update((all) => void all.pop());
      expect(await storeOf(home).read()).toEqual([service(1)]);
      expect((await readdir(home)).sort()).toEqual([".credentials.json", ".env", "models.json"]);
    } finally {
      editor.kill();
      await editor.exited;
    }
  });
});

describe("API keys and the current model", () => {
  const raw = async (home: string) => JSON.parse(await readFile(path.join(home, "models.json"), "utf8")) as { services: { current?: string; key?: string; env: Record<string, string>; models: { name: string; settings: Record<string, string> }[] }[] };
  const credentials = async (home: string) => (JSON.parse(await readFile(path.join(home, ".credentials.json"), "utf8")) as Record<string, Record<string, string>>)["jade/models"]!;
  const exists = (file: string) => readFile(file).then(() => true, () => false);

  test("starting jade moves .env and the keys in models.json to their new places", async () => {
    const { home, host, models, reports } = await setup(`${ENV_A}JADE_MAX_TOKENS=64K\nOPENAI_API_KEY=ko\nOPENAI_MODEL=o1\nJADE_IDLE_TIMEOUT=30\n`);
    try {
      expect(models.current()!.model).toBe("m1");
      const file = await raw(home);
      const text = JSON.stringify(file);
      const keys = await credentials(home);
      expect(keys).toEqual({ A_API_KEY: "ka", B_API_KEY: "kb", OPENAI_API_KEY: "ko" });
      expect(text).not.toMatch(/"k[abo]"/);
      // 每个服务指着自己的密钥；.env 里以前用过的另一个服务也记下来了
      const by = Object.fromEntries(file.services.map((s) => [s.models[0]!.name, s]));
      expect([keys[by.m1!.key!], keys[by.m2!.key!], keys[by.o1!.key!]]).toEqual(["ka", "kb", "ko"]);
      expect(file.services.filter((s) => s.current).map((s) => s.current)).toEqual(["m1"]);
      expect(by.m1!.models[0]!.settings).toEqual({ JADE_MAX_TOKENS: "64K" });
      expect(JSON.parse(await readFile(path.join(home, "config.json"), "utf8"))).toEqual({ "jade/models": { idleTimeout: "30" } });
      expect(await exists(path.join(home, ".env"))).toBe(false);
      expect(reports.filter((r) => r.includes("jade/models"))).toEqual([]);
    } finally {
      await host.close();
    }
  });

  const openai = (id: string, key: string | undefined, host = id) => ({ id, env: { JADE_PROVIDER: "openai", OPENAI_BASE_URL: `https://${host}.example/v1`, ...(key ? { OPENAI_API_KEY: key } : {}) }, models: [{ name: "m", settings: {} }] });
  const empty = async () => {
    const home = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), "jade-model-")));
    tmp.push(home);
    return home;
  };

  test("services saved without an ID get one, and their keys are renamed after it", async () => {
    const home = await empty();
    const secrets = new SecretsStore(home).for("jade/models");
    await secrets.set("api.deepseek.com-1a2b3c4d", "k1");
    await secrets.set("x-9", "k2");
    const of = (name: string | undefined, url: string, key?: string) => ({ ...(name ? { name } : {}), env: { JADE_PROVIDER: "openai", OPENAI_BASE_URL: url }, ...(key ? { key } : {}), models: [{ name: "m", settings: {} }] });
    const list = [
      of(undefined, "https://api.deepseek.com/v1", "api.deepseek.com-1a2b3c4d"),
      of("tokenrhythm", "https://t.example", "x-9"),
      of("My Relay", "https://r.example"),
      of("深度求索", "https://api-maas.teleai.com.cn/v1"),
      of("DeepSeek", "https://d.example"),
      of(undefined, "http://127.0.0.1:8080/v1"),
    ];
    await writeFile(path.join(home, "models.json"), JSON.stringify({ services: list }));
    await storeOf(home).moveKeys();
    const file = (await raw(home)).services as unknown as { id: string; name?: string; key?: string }[];
    expect(file.map((s) => [s.id, s.name, s.key])).toEqual([
      ["deepseek", undefined, "DEEPSEEK_API_KEY"],
      ["tokenrhythm", undefined, "TOKENRHYTHM_API_KEY"],
      ["my-relay", "My Relay", undefined],
      ["teleai", "深度求索", undefined],
      ["deepseek-2", "DeepSeek", undefined],
      ["127-0-0-1", undefined, undefined],
    ]);
    expect(await credentials(home)).toEqual({ DEEPSEEK_API_KEY: "k1", TOKENRHYTHM_API_KEY: "k2" });
    // 已经是新的写法：不再改写
    const before = await stat(path.join(home, "models.json"));
    await storeOf(home).moveKeys();
    expect((await stat(path.join(home, "models.json"))).mtimeMs).toBe(before.mtimeMs);
  });

  test("two services never share an ID, and swapping IDs swaps their keys", async () => {
    const home = await empty();
    const store = storeOf(home);
    await store.update((all) => void all.push(openai("a", "ka"), openai("b", "kb")));
    await expect(store.update((all) => void (all[1]!.id = "a"))).rejects.toThrow("already used");
    expect(await credentials(home)).toEqual({ A_API_KEY: "ka", B_API_KEY: "kb" });
    await store.update((all) => {
      all[0]!.id = "b";
      all[1]!.id = "a";
    });
    expect(await credentials(home)).toEqual({ A_API_KEY: "kb", B_API_KEY: "ka" });
    expect((await store.read()).map((s) => [s.id, s.env.OPENAI_API_KEY])).toEqual([["b", "ka"], ["a", "kb"]]);
  });

  test("a key replaced by another jade is used from then on", async () => {
    const home = await empty();
    const mine = storeOf(home);
    await mine.update((all) => void all.push(openai("a", "old")));
    await mine.ready();
    expect(mine.now()[0]!.env.OPENAI_API_KEY).toBe("old");
    await Bun.sleep(5);
    await storeOf(home).update((all) => void (all[0]!.env.OPENAI_API_KEY = "new"));
    await mine.ready();
    expect(mine.now()[0]!.env.OPENAI_API_KEY).toBe("new");
    expect(await credentials(home)).toEqual({ A_API_KEY: "new" });
  });

  test("when models.json cannot be written, a replaced key goes back to what it was", async () => {
    const home = await empty();
    const kept = new SecretsStore(home).for("jade/models");
    await storeOf(home).update((all) => void all.push(openai("a", "old")));
    // 第二个密钥存不进去：第一个已经换掉了，要放回去
    const secrets = { get: (k: string) => kept.get(k), set: (k: string, v: string | undefined) => (k === "B_API_KEY" && v ? Promise.reject(new Error("disk full")) : kept.set(k, v)) };
    const store = new SavedStore(path.join(home, "models.json"), secrets);
    const before = await readFile(path.join(home, "models.json"), "utf8");
    await expect(
      store.update((all) => {
        all[0]!.env.OPENAI_API_KEY = "new";
        all.push(openai("b", "kb"));
      }),
    ).rejects.toThrow("disk full");
    expect(await credentials(home)).toEqual({ A_API_KEY: "old" });
    expect(await readFile(path.join(home, "models.json"), "utf8")).toBe(before);
    expect((await store.read())[0]!.env.OPENAI_API_KEY).toBe("old");
  });

  test("/model asks for the ID of a new service until it is a good one; it cannot be changed later, only the display name", async () => {
    const { home, shared, host, ctx, command, printed, models } = await setup();
    try {
      shared.selects.push("add", "provider", "openai-compat", undefined);
      shared.inputs.push("https://c.example/v1", "kc", "", "my service", "B", "My-Service", "m9");
      await command.run("", ctx);
      expect(shared.inputsAsked).toEqual(["Base URL", "API key", ID_TITLE, ID_TITLE, ID_TITLE, ID_TITLE, "Model name"]);
      expect(printed.join("\n")).toContain("The service needs an ID");
      expect(printed.join("\n")).toContain("The ID b is already used by another service");
      expect(await credentials(home)).toEqual({ A_API_KEY: "ka", B_API_KEY: "kb", MY_SERVICE_API_KEY: "kc" });

      // 之后只能改显示名：菜单里没有 ID，密钥的名字不变，清空显示名又回到 ID
      const at = (await models.catalog!()).flatMap((g) => g.models.map((m) => m.name)).indexOf("m9");
      shared.selects.push("manage", `model:${at}`, "rename", "rename", undefined, undefined, undefined);
      shared.inputs.push("Relay", "");
      await command.run("", ctx);
      expect(printed.join("\n")).toContain("Renamed my-service to Relay.");
      expect((await models.services!()).find((s) => s.id === "my-service")).toMatchObject({ label: "my-service", current: true });

      // 设置页也一样；给了原来的 ID 不算改
      const b = { id: "b", name: "Beta", kind: "openai-compat" as const, baseURL: "https://b.example/v1", models: [{ name: "m2" }] };
      await expect(models.saveService!({ ...b, newId: "beta" })).rejects.toThrow("cannot be changed");
      expect(await models.saveService!({ ...b, newId: "b" })).toBe("b");
      expect((await models.services!()).find((s) => s.id === "b")!.label).toBe("Beta");
      expect(await credentials(home)).toEqual({ A_API_KEY: "ka", B_API_KEY: "kb", MY_SERVICE_API_KEY: "kc" });
    } finally {
      await host.close();
    }
  });

  test("lines of .env that are not jade's, and comments, stay", async () => {
    const { home, host } = await setup(`# mine\n${ENV_A}OTHER=1\n`);
    try {
      expect(await readFile(path.join(home, ".env"), "utf8")).toBe("# mine\nOTHER=1\n");
    } finally {
      await host.close();
    }
  });

  test("a .env whose key is in the shell still works and is left alone", async () => {
    process.env.OPENAI_COMPAT_API_KEY = "from-shell";
    const env = "JADE_PROVIDER=openai-compat\nOPENAI_COMPAT_BASE_URL=https://z.example/v1\nOPENAI_COMPAT_MODEL=z1\n";
    const { home, host, models } = await setup(env);
    try {
      expect(models.current()!.model).toBe("z1");
      expect(await readFile(path.join(home, ".env"), "utf8")).toBe(env);
      expect(await readFile(path.join(home, ".credentials.json"), "utf8")).not.toContain("from-shell");
    } finally {
      await host.close();
    }
  });

  test("when .credentials.json cannot be read, .env and models.json are not touched", async () => {
    const home = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), "jade-model-")));
    tmp.push(home);
    await writeFile(path.join(home, ".credentials.json"), "{ broken");
    await writeFile(path.join(home, ".env"), ENV_A);
    await writeFile(path.join(home, "models.json"), JSON.stringify(SERVICES));
    await expect(importEnvFile(path.join(home, ".env"), path.join(home, "config.json"), storeOf(home), {})).rejects.toThrow("secrets for jade/models");
    expect(await readFile(path.join(home, ".env"), "utf8")).toBe(ENV_A);
    expect(await readFile(path.join(home, "models.json"), "utf8")).toBe(JSON.stringify(SERVICES));
    expect(await readFile(path.join(home, ".credentials.json"), "utf8")).toBe("{ broken");
  });

  test("the model chosen with /model is the current one after a restart; removing a service removes its key", async () => {
    const { home, host, ctx, command, models } = await setup();
    try {
      await command.run("m2", ctx);
      const file = await raw(home);
      expect(file.services.filter((s) => s.current).map((s) => s.current)).toEqual(["m2"]);
      expect(await readCurrent(home)).toContain("OPENAI_COMPAT_API_KEY=kb");
      const a = (await models.services!()).find((s) => s.baseURL === "https://a.example/v1")!;
      await models.deleteService!(a.id);
      expect(await credentials(home)).toEqual({ B_API_KEY: "kb" });
    } finally {
      await host.close();
    }
  });

  test("removing the service or model that another jade made the default leaves a default", async () => {
    const { home, host, ctx, command, shared, models } = await setup();
    const makeCurrent = (id: string, model: string) =>
      storeOf(home).update((all) => {
        for (const s of all) delete s.current;
        all.find((s) => s.id === id)!.current = model;
      });
    try {
      // 这个 jade 用着 m1，另一个把默认换成了 m2
      await makeCurrent("b", "m2");
      await models.deleteService!("b");
      expect(await readCurrent(home)).toContain("OPENAI_COMPAT_MODEL=m1");
      // /model 里删掉服务的最后一个模型也一样
      await models.saveService!({ newId: "n", kind: "openai-compat", baseURL: "https://n.example/v1", models: [{ name: "n1" }] });
      await makeCurrent("n", "n1");
      shared.selects.push("manage", 1, "forget", "back", undefined);
      await command.run("", ctx);
      expect((await readServices(home)).services.map((s) => [s.id, s.current])).toEqual([["a", "m1"]]);
    } finally {
      await host.close();
    }
  });

  test("removeModels: the default moves to the model in use, else to the first one left; otherwise it stays", () => {
    const list = () => [{ ...openai("a", "ka"), models: [{ name: "a1", settings: {} }, { name: "a2", settings: {} }] }, openai("b", "kb"), { ...openai("c", "kc"), current: "m" }];
    const run = (gone: string, env: Record<string, string>) => {
      const all = list();
      removeModels(all, (s) => (s.id === gone ? [] : s.models), env);
      return all.map((s) => [s.id, (s as { current?: string }).current]);
    };
    expect(run("c", { ...openai("b", "kb").env, OPENAI_MODEL: "m" })).toEqual([["a", undefined], ["b", "m"]]);
    expect(run("c", {})).toEqual([["a", "a1"], ["b", undefined]]);
    expect(run("b", {})).toEqual([["a", undefined], ["c", "m"]]);
  });

  test("lines of a service left in .env because its key was in the shell do not replace the default later", async () => {
    const home = await empty();
    const file = path.join(home, ".env");
    const left = "OPENAI_COMPAT_BASE_URL=https://z.example/v1\nOPENAI_COMPAT_MODEL=m2\n";
    await writeFile(file, `JADE_PROVIDER=anthropic\nANTHROPIC_API_KEY=ka\nANTHROPIC_MODEL=m1\n${left}`);
    const load = (shell: Record<string, string>) => importEnvFile(file, path.join(home, "config.json"), storeOf(home), shell);
    await load({ OPENAI_COMPAT_API_KEY: "from-shell" });
    expect(await readFile(file, "utf8")).toBe(left);
    await load({});
    expect(await readCurrent(home)).toContain("ANTHROPIC_MODEL=m1");
    expect(await readFile(file, "utf8")).toBe(left);
    // 明说用它的照样导入
    await writeFile(file, `JADE_PROVIDER=openai-compat\n${left}`);
    await load({});
    expect(await readCurrent(home)).toContain("OPENAI_COMPAT_MODEL=m2");
  });

  test("settings moved out of .env work in the same run, with their values", async () => {
    const home = await empty();
    const file = path.join(home, ".env");
    await writeFile(file, "JADE_IDLE_TIMEOUT=30\nJADE_REPLAY_REASONING=off\n");
    expect(await importEnvFile(file, path.join(home, "config.json"), storeOf(home), {})).toEqual({ JADE_IDLE_TIMEOUT: "30", JADE_REPLAY_REASONING: "off" });
  });

  test("a model in the shell that is not saved starts from its defaults, not with the saved model's settings", async () => {
    process.env.OPENAI_COMPAT_MODEL = "tmp-model";
    const { host, models } = await setup(`${ENV_A}JADE_CONTEXT_WINDOW=32K\n`);
    try {
      const { model, contextWindow } = models.current()!;
      expect(model).toBe("tmp-model");
      expect(contextWindow).not.toBe(32_000);
      expect(contextWindow).not.toBe(32_768);
    } finally {
      await host.close();
    }
  });

  test("a service whose key another jade has just replaced is still deleted; saving without the default model picks another", async () => {
    const { home, host, models } = await setup();
    try {
      await models.saveService!({ id: "b", kind: "openai-compat", baseURL: "https://b.example/v1", models: [{ name: "m2" }, { name: "m3" }] });
      await storeOf(home).update((all) => {
        for (const s of all) delete s.current;
        all.find((s) => s.id === "b")!.current = "m2";
      });
      await models.saveService!({ id: "b", kind: "openai-compat", baseURL: "https://b.example/v1", models: [{ name: "m3" }] });
      expect((await readServices(home)).services.find((s) => s.id === "b")!.current).toBe("m3");
      const gone = models.deleteService!("b");
      await storeOf(home).update((all) => void (all.find((s) => s.id === "b") && (all.find((s) => s.id === "b")!.env.OPENAI_COMPAT_API_KEY = "newer")));
      await gone;
      expect((await readServices(home)).services.map((s) => s.id)).toEqual(["a"]);
      await expect(models.deleteService!("b")).rejects.toThrow("no longer saved");
    } finally {
      await host.close();
    }
  });

  test("choose and setEffort throw when the change cannot be saved, and the model in use stays as it was", async () => {
    const { home, host, models } = await setup("ANTHROPIC_API_KEY=kc\nANTHROPIC_MODEL=c1\n");
    try {
      const group = (await models.catalog!()).find((x) => x.models.some((m) => m.name === "c1"))!.name;
      // 密钥读不了时 models.json 一律不写
      const secrets = path.join(home, ".credentials.json");
      const kept = await readFile(secrets, "utf8");
      await writeFile(secrets, "{ broken");
      await expect(models.setEffort!(group, "c1", "max")).rejects.toThrow("could not save it to");
      expect(models.current()).toMatchObject({ model: "c1" });
      expect(models.current()!.effort).toBeUndefined();
      await expect(models.choose!("b", "m2")).rejects.toThrow("could not save it to");
      expect(models.current()!.model).toBe("c1");
      await writeFile(secrets, kept);
      await models.choose!("b", "m2");
      expect(models.current()!.model).toBe("m2");
    } finally {
      await host.close();
    }
  });

  test("a model set in the shell wins but does not become the saved one", async () => {
    process.env.OPENAI_COMPAT_MODEL = "tmp-model";
    const { home, host, ctx, command, shared, models } = await setup();
    try {
      expect(models.current()!.model).toBe("tmp-model");
      shared.selects.push(undefined);
      await command.run("", ctx);
      expect((await raw(home)).services.filter((s) => s.current).map((s) => s.current)).toEqual(["m1"]);
    } finally {
      await host.close();
    }
  });

  test("a service added by another jade can be used without a restart, with its key", async () => {
    const { home, host, models } = await setup();
    try {
      await storeOf(home).update((all) => void all.push({ id: "n", env: { JADE_PROVIDER: "openai-compat", OPENAI_COMPAT_BASE_URL: "https://n.example/v1", OPENAI_COMPAT_API_KEY: "kn" }, models: [{ name: "n1", settings: {} }] }));
      let auth: string | null = null;
      respond = (_url, init) => {
        auth = new Headers(init.headers).get("authorization");
        return new Response("no", { status: 400 });
      };
      await models.complete({ system: [], messages: [{ role: "user", content: [{ kind: "text", text: "hi", origin: { by: "user" }, trust: "trusted" }] }], tools: [] } as unknown as ModelRequest, { model: "n1", signal: new AbortController().signal }).catch(() => {});
      expect(auth as string | null).toBe("Bearer kn");
    } finally {
      await host.close();
    }
  });
});
