// 核心的几处边界：ctx.effect 的登记时机、没接住的 reject 归谁、插件自己的重名工具、faults.json 的读改写、
// 代替者没激活时被代替的插件、子会话不能单独打开、离开中的会话、保留的 id、项目层更新不自动确认。

import { describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { hashDir, MemoryTrustStore, type Block, type ModelResponse } from "uncarved";
import { API_VERSION } from "../src/api.ts";
import { updatePlugins } from "../src/install.ts";
import { resolve } from "../src/resolve.ts";
import { forgetFaults, readFaults } from "../src/state.ts";
import type { PluginSource } from "../src/api.ts";
import { info, world } from "./helpers.ts";

type Step = Omit<ModelResponse, "model">;
const g = globalThis as Record<string, unknown> & { __script?: Step[]; __log?: string[] };
const MODEL = { by: "model", provider: "scripted", model: "s1" } as const;
const use = (id: string, name: string, input: unknown = {}): Block => ({ kind: "tool_use", id, name, input, origin: MODEL, trust: "trusted" });
const say = (text: string): Step => ({ content: [{ kind: "text", text, origin: MODEL, trust: "trusted" }], stopReason: "end" });
const call = (...blocks: Block[]): Step => ({ content: blocks, stopReason: "tool_use" });
const msg = (t: string) => ({ kind: "message" as const, content: [{ kind: "text" as const, text: t, origin: { by: "user" as const }, trust: "trusted" as const }] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PROVIDER = `export default { process(ctx) {
  ctx.provide("provider@1", { id: "scripted", async complete() {
    const next = globalThis.__script.shift();
    if (!next) throw new Error("script exhausted");
    return { model: "s1", ...next };
  } });
} };`;

async function setup(extra: (w: Awaited<ReturnType<typeof world>>) => Promise<unknown> = async () => {}) {
  g.__script = [];
  g.__log = [];
  const w = await world();
  await w.plugin("bundled", { id: "models", provides: ["provider@1"] }, PROVIDER);
  await extra(w);
  return { w, host: await w.start() };
}

describe("ctx.effect", () => {
  test("a synchronous start's cleanup is registered at once, so a session() that fails right after still runs it", async () => {
    const CODE = `export default {
      process(ctx) { void ctx.effect(() => () => globalThis.__log.push("process cleanup")); throw new Error("process boom"); },
    };`;
    const SESSION = `export default {
      session(ctx) { void ctx.effect(() => () => globalThis.__log.push("session cleanup")); throw new Error("session boom"); },
    };`;
    const { host } = await setup(async (w) => {
      await w.plugin("bundled", { id: "p" }, CODE);
      await w.plugin("bundled", { id: "s" }, SESSION);
    });
    expect(g.__log).toContain("process cleanup");
    await host.sessions.open();
    expect(g.__log).toContain("session cleanup");
    await host.close();
  });

  test("a cleanup that arrives after its scope closed runs right away instead of being dropped", async () => {
    const CODE = `export default { session(ctx) {
      globalThis.__effect = ctx.effect(async () => { await new Promise((r) => (globalThis.__release = r)); return () => globalThis.__log.push("late cleanup"); });
    } };`;
    const { host } = await setup((w) => w.plugin("bundled", { id: "late" }, CODE));
    await host.sessions.open();
    await host.sessions.close();
    (g.__release as () => void)();
    await expect(g.__effect as Promise<void>).resolves.toBeUndefined();
    expect(g.__log).toEqual(["late cleanup"]);
    await host.close();
    delete g.__effect;
    delete g.__release;
  });
});

test("a rejection the caller did not handle is blamed on the caller, not the provider that returned it", async () => {
  const PROVIDES = `export default { process(ctx) { ctx.provide("svc@1", { fail: async () => { throw new Error("boom"); } }); } };`;
  const CALLER = `export default { process(ctx) { const s = ctx.require("svc@1"); globalThis.__fail = () => s.fail(); } };`;
  const { host } = await setup(async (w) => {
    await w.plugin("bundled", { id: "provider", provides: ["svc@1"] }, PROVIDES);
    await w.plugin("bundled", { id: "caller", requires: ["svc@1"] }, CALLER);
  });
  const error = await (g.__fail as () => Promise<void>)().catch((e) => e);
  host.handleUncaught(error);
  await sleep(10);
  expect(info(host, "provider").state).toBe("active");
  expect(info(host, "caller").state).toBe("quarantined");
  await host.close();
  delete g.__fail;
});

test("a plugin registering two tools with one name stays out of the session, which still opens, and the fault is recorded", async () => {
  const DUP = `export default { session(ctx) {
    const t = { name: "dup", effect: "read", description: "d", inputSchema: { type: "object" }, concurrency: "safe", idempotent: true, execute: async () => ({ content: "x" }) };
    ctx.kernel.tool(t); ctx.kernel.tool(t);
  } };`;
  const { w, host } = await setup((w) => w.plugin("bundled", { id: "dup" }, DUP));
  const s = await host.sessions.open();
  g.__script!.push(say("hi"));
  await s.send(msg("go"));
  expect(w.reports.some((r) => r.includes("plugin dup did not join") && r.includes("registered twice"))).toBe(true);
  await host.close();
  expect((await readFaults(w.home)).streaks.dup?.count).toBe(1);
});

describe("faults.json", () => {
  test("is read, changed and written back, so a plugin enabled while jade runs is not disabled again on close", async () => {
    const BAD = `export default { process() { throw new Error("bad"); } };`;
    const w = await world();
    await w.plugin("bundled", { id: "bad" }, BAD);
    await mkdir(path.join(w.home, "state"), { recursive: true });
    await writeFile(path.join(w.home, "state", "faults.json"), JSON.stringify({ streaks: { bad: { count: 2, last: "bad" } }, autoDisabled: [], unattributed: [] }));
    const host = await w.start();
    expect((await readFaults(w.home)).autoDisabled).toEqual(["bad"]);
    // 运行期间用户执行了 jade plugins enable bad
    await forgetFaults(w.home, "bad");
    await host.close();
    const after = await readFaults(w.home);
    expect(after.autoDisabled).toEqual([]);
    expect(after.streaks.bad).toBeUndefined();
  });

  test("a launch that exits without close() still resets the streaks of plugins that ran without faults", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "fine" }, `export default { process() {} };`);
    await mkdir(path.join(w.home, "state"), { recursive: true });
    await writeFile(path.join(w.home, "state", "faults.json"), JSON.stringify({ streaks: { fine: { count: 2, last: "x" } }, autoDisabled: [], unattributed: [] }));
    const host = await w.start();
    // process.exit(130)（连按两次 Ctrl+C）时 exit 事件里调用的就是它
    host.saveFaultsOnExit();
    expect((await readFaults(w.home)).streaks.fine).toBeUndefined();
    await host.close();
  });
});

describe("replaces", () => {
  const src = (id: string, extra: Partial<PluginSource["manifest"]> = {}): PluginSource => ({
    layer: "bundled",
    dir: `/p/${id}`,
    manifest: { id, version: "1.0.0", api: "^1", entry: "index.mjs", ...extra },
  });
  test("a replacer that cannot activate leaves the plugin it replaces active", () => {
    const plan = resolve([src("old", { provides: ["x@1"] }), src("new", { provides: ["x@1"], replaces: ["old"], requires: ["missing@1"] })], { apiVersion: API_VERSION });
    expect(plan.entries.find((e) => e.source.manifest.id === "old")!.state).toBe("active");
    expect(plan.entries.find((e) => e.source.manifest.id === "new")!.state).toBe("skipped");
    expect(plan.providers.get("x@1")).toBe("old");
  });
  test("an unselected frontend does not take the default frontend's place", () => {
    const plan = resolve(
      [src("tui", { frontend: { name: "tui", default: true } }), src("web", { frontend: { name: "web", flag: "--web" }, replaces: ["tui"] })],
      { apiVersion: API_VERSION },
    );
    expect(plan.frontend).toBe("tui");
    expect(resolve([src("tui", { frontend: { name: "tui", default: true } }), src("web", { frontend: { name: "web", flag: "--web" }, replaces: ["tui"] })], { apiVersion: API_VERSION, flags: ["--web"] }).frontend).toBe("web");
  });
  test("a replacer that activates still replaces", () => {
    const plan = resolve([src("old", { provides: ["x@1"] }), src("new", { provides: ["x@1"], replaces: ["old"] })], { apiVersion: API_VERSION });
    expect(plan.entries.find((e) => e.source.manifest.id === "old")!.state).toBe("replaced");
    expect(plan.providers.get("x@1")).toBe("new");
  });
});

test("ids under jade/core/ are reserved for the core", async () => {
  const w = await world();
  await w.plugin("user", { id: "jade/core/delegation" }, `export default {};`);
  await w.plugin("user", { id: "JADE/core" }, `export default {};`);
  const host = await w.start();
  const broken = host.status().filter((p) => p.state === "broken");
  expect(broken.length).toBe(2);
  expect(broken.every((b) => b.reason?.includes("reserved for the core"))).toBe(true);
  await host.close();
});

test("a sub-agent's session cannot be opened on its own, so it never runs without the limits it was spawned with", async () => {
  const SPAWNER = `export default { session(ctx) {
    if (ctx.session.parent) return;
    ctx.kernel.tool({ name: "run", effect: "read", description: "run", inputSchema: { type: "object" }, concurrency: "safe", idempotent: true,
      async execute(input, t) {
        const kid = await ctx.session.spawn({ parent: t.parent, tools: () => false, system: "only look" });
        globalThis.__kid = kid.id;
        return { content: "ran", child: await kid.close() };
      } });
  } };`;
  const { host } = await setup((w) => w.plugin("bundled", { id: "spawner" }, SPAWNER));
  g.__script!.push(call(use("t1", "run")), say("done"));
  const s = await host.sessions.open();
  await s.send(msg("go"));
  const kid = g.__kid as string;
  expect(kid).toBeDefined();
  await expect(host.sessions.open({ resume: kid })).rejects.toThrow("sub-agent's session");
  await expect(host.sessions.start({ resume: kid })).rejects.toThrow("sub-agent's session");
  expect((await host.sessions.history(kid)).length).toBeGreaterThan(0);
  expect(host.sessions.current).toBe(s);
  await host.close();
  delete g.__kid;
});

test("resuming a started session that is still closing waits until it has left", async () => {
  // 离开时清理要 80 ms
  const SLOW = `export default { session(ctx) { void ctx.effect(() => async () => { await new Promise((r) => setTimeout(r, 80)); globalThis.__log.push("left " + ctx.session.id); }); } };`;
  const { host } = await setup((w) => w.plugin("bundled", { id: "slow" }, SLOW));
  const a = await host.sessions.start();
  g.__script!.push(say("hi"));
  await a.send(msg("go"));
  void a.close();
  const again = await host.sessions.start({ resume: a.id });
  expect(g.__log).toEqual([`left ${a.id}`]);
  g.__script!.push(say("again"));
  await again.send(msg("more"));
  await again.close();
  await host.close();
});

describe("jade plugins update --project", () => {
  test("does not mark content as confirmed when the user never confirmed what was there", async () => {
    const w = await world();
    const from = path.join(w.home, "src-plugin");
    await mkdir(from, { recursive: true });
    const write = async (v: string) => {
      await writeFile(path.join(from, "plugin.json"), JSON.stringify({ id: "repo/p", version: v, api: "^1", entry: "index.mjs" }));
      await writeFile(path.join(from, "index.mjs"), `export const v = "${v}";\n`);
    };
    // 克隆来的仓库：插件目录和安装记录都在，用户没确认过
    const root = path.join(w.home, "project");
    const dir = path.join(root, "repo__p");
    await write("1.0.0");
    await mkdir(dir, { recursive: true });
    for (const f of ["plugin.json", "index.mjs"]) await writeFile(path.join(dir, f), await readFile(path.join(from, f)));
    await writeFile(path.join(root, ".installed.json"), JSON.stringify({ plugins: { "repo/p": { id: "repo/p", dir: "repo__p", source: from, kind: "local", location: from, version: "1.0.0" } } }));
    await write("2.0.0");
    const trust = new MemoryTrustStore();
    const logs: string[] = [];
    const [r] = await updatePlugins([], { root, cwd: w.home, project: true, trust, log: (t) => logs.push(t), force: true });
    expect(r!.status).toBe("updated");
    expect(await trust.has((await hashDir(dir)).hash)).toBe(false);
    expect(logs.some((l) => l.includes("not confirmed"))).toBe(true);
  });
});
