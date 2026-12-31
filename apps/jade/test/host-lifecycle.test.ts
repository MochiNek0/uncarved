// 宿主和会话的生命周期边界：恢复当前会话、开会话途中隔离插件、关闭和懒激活撞在一起、退出时补写故障记录、错误归属。

import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PluginError, StaleContext } from "../src/index.ts";
import { Scope } from "../src/membrane.ts";
import { readFaults, updateFaults } from "../src/state.ts";
import { info, world } from "./helpers.ts";

const g = globalThis as Record<string, any>;
afterEach(() => {
  for (const k of Object.keys(g)) if (k.startsWith("__lc")) delete g[k];
});

const PROVIDER = `export default { process(ctx) {
  ctx.provide("provider@1", { id: "scripted", async complete() {
    const origin = { by: "model", provider: "scripted", model: "s1" };
    return { model: "s1", stopReason: "end", content: [{ kind: "text", text: "hi", origin, trust: "trusted" }] };
  } });
} };`;
const msg = (t: string) => ({ kind: "message" as const, content: [{ kind: "text" as const, text: t, origin: { by: "user" as const }, trust: "trusted" as const }] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const within = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true), sleep(ms).then(() => false)]);

describe("sessions", () => {
  test("resuming the session that is already current keeps it writable", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "models", provides: ["provider@1"] }, PROVIDER);
    const host = await w.start();
    const s = await host.sessions.open();
    await s.send(msg("one"));
    // 日志文件名是小写的：大小写不同也是同一个会话
    for (const id of [s.id, s.id.toUpperCase()]) {
      const again = await host.sessions.open({ resume: id });
      await again.send(msg("more"));
      expect(host.sessions.current).toBe(again);
      await expect(host.sessions.start({ resume: id })).rejects.toThrow("already open");
    }
    expect(host.sessions.current!.state.messages.length).toBe(6);
    const other = await host.sessions.start();
    await expect(host.sessions.open({ resume: other.id.toUpperCase() })).rejects.toThrow("already open");
    await expect(host.sessions.start({ resume: other.id.toUpperCase() })).rejects.toThrow("already open");
    await host.close();
    expect(w.reports).toEqual([]);
  });

  test("a plugin quarantined while a session opens does not make the next one miss the session", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "models", provides: ["provider@1"] }, PROVIDER);
    await w.plugin("bundled", { id: "p1" }, `export default { async session() { await globalThis.__lcQuarantine(); } };`);
    await w.plugin("bundled", { id: "p2" }, `export default { session() { globalThis.__lcJoined.push("p2"); } };`);
    await w.plugin("bundled", { id: "p3" }, `export default { session() { globalThis.__lcJoined.push("p3"); } };`);
    await w.plugin("bundled", { id: "p4" }, `export default { session() { globalThis.__lcJoined.push("p4"); } };`);
    const host = await w.start();
    g.__lcJoined = [];
    g.__lcQuarantine = async () => {
      await host.quarantine("p1", "broke");
      await host.quarantine("p3", "broke too");
    };
    await host.sessions.open();
    expect(g.__lcJoined).toEqual(["p2", "p4"]);
    await host.close();
  });

  test("a session asked for while the host closes is refused instead of left behind", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "models", provides: ["provider@1"] }, PROVIDER);
    await w.plugin("bundled", { id: "slow" }, `export default { async session(ctx) { await ctx.effect(() => () => new Promise((r) => setTimeout(r, 100))); } };`);
    const host = await w.start();
    await host.sessions.open();
    const closing = host.close();
    await sleep(20);
    const late = host.sessions.open().then(() => "opened", (e: Error) => e.message);
    const late2 = host.sessions.start().then(() => "opened", (e: Error) => e.message);
    await closing;
    expect(await late).toContain("closing");
    expect(await late2).toContain("closing");
    expect(host.sessions.current).toBeUndefined();
  });
});

describe("closing", () => {
  test("a lazy plugin still activating when the host closes is cleaned up, and later ones are not started", async () => {
    const w = await world();
    const lazy = (name: string) => `export default { async process(ctx) {
      globalThis.__lcLog.push("start ${name}");
      await ctx.effect(() => () => globalThis.__lcLog.push("stop ${name}"));
      await new Promise((r) => setTimeout(r, 100));
      ctx.provide("${name}@1", {});
    } };`;
    await w.plugin("bundled", { id: "a", activation: "on-demand", provides: ["a@1"] }, lazy("a"));
    await w.plugin("bundled", { id: "b", activation: "on-demand", provides: ["b@1"], requires: ["a@1"] }, lazy("b"));
    g.__lcLog = [];
    const host = await w.start();
    void host.ensureActive("b");
    await sleep(30);
    expect(g.__lcLog).toEqual(["start a"]);
    await host.close();
    expect(g.__lcLog).toEqual(["start a", "stop a"]);
    await host.ensureActive("b");
    await sleep(150);
    expect(g.__lcLog).toEqual(["start a", "stop a"]);
    expect((await readFaults(w.home)).streaks).toEqual({});
  });

  test("a second close of a scope waits for the first, and does not wait past its own deadline", async () => {
    const scope = new Scope("x");
    let done = false;
    scope.add(async () => {
      await sleep(80);
      done = true;
    });
    const first = scope.close();
    expect(await within(scope.close(10), 60)).toBe(true);
    expect(done).toBe(false);
    expect(await scope.close()).toEqual([]);
    expect(done).toBe(true);
    await first;
  });

  test("faults being written when the process exits are written by the exit handler", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "ok" }, "export default {};");
    await w.plugin("bundled", { id: "bad" }, "export default {};");
    await updateFaults(w.home, (f) => void (f.streaks.ok = { count: 2, last: "old" }), () => ({ streaks: {}, autoDisabled: [], unattributed: [] }));
    const host = await w.start();
    void host.quarantine("bad", "boom");
    await sleep(0);
    // 上面的写入已经开始、还没写完时进程退出
    void host.close();
    await sleep(0);
    host.saveFaultsOnExit();
    const saved = JSON.parse(await readFile(path.join(w.home, "state", "faults.json"), "utf8"));
    expect(saved.streaks.ok).toBeUndefined();
    expect(saved.streaks.bad.count).toBe(1);
    await sleep(50);
  });
});

describe("attribution", () => {
  test("a % or another plugin's path in the message does not blame the wrong plugin", async () => {
    const w = await world();
    const a = await w.plugin("bundled", { id: "with-space" }, "export default {};");
    const b = await w.plugin("bundled", { id: "other" }, "export default {};");
    const host = await w.start();
    const err = new Error(`100% of ${path.join(b, "x.txt")} is broken`);
    err.stack = `Error: ${err.message}\n    at run (file:///${a.replaceAll("\\", "/").replace("with", "%77ith")}/index.mjs:1:1)`;
    host.handleUncaught(err);
    await sleep(20);
    expect(info(host, "with-space").state).toBe("quarantined");
    expect(info(host, "other").state).toBe("active");
    await host.close();
  });

  test("an unhandled error while a plugin activates fails that activation instead of vanishing", async () => {
    g.__lcLog = [];
    const w = await world();
    await w.plugin("bundled", { id: "lazy", activation: "on-demand", provides: ["l@1"] }, `export default { async process(ctx) {
      await ctx.effect(() => () => globalThis.__lcLog.push("lazy cleaned"));
      ctx.provide("l@1", {});
      await new Promise((r) => setTimeout(r, 50));
    } };`);
    const host = await w.start();
    const p = host.ensureActive("lazy");
    await sleep(20);
    host.handleUncaught(new PluginError("lazy", "timer", new Error("lost")));
    await p;
    expect(info(host, "lazy").state).toBe("failed");
    expect(info(host, "lazy").reason).toContain("lost");
    expect(g.__lcLog).toContain("lazy cleaned");
    await host.close();
    expect((await readFaults(w.home)).streaks.lazy?.count).toBe(1);
  });

  test("a caller stopped while a lazy provider activates gets StaleContext; the provider is not blamed", async () => {
    const w = await world();
    await w.plugin("bundled", { id: "front", provides: ["frontend@1"], requires: ["jade@1"], frontend: { name: "front", default: true } }, `export default { process(ctx) {
      globalThis.__lcJade = ctx.require("jade@1");
      ctx.provide("frontend@1", { async run() {} });
    } };`);
    await w.plugin("bundled", { id: "od", activation: "on-demand", provides: ["od@1"], exposes: { "od@1": ["ping"] } }, `export default { async process(ctx) {
      await new Promise((r) => setTimeout(r, 60));
      ctx.provide("od@1", (caller) => { globalThis.__lcMade = true; caller.onDispose(() => {}); return { ping: () => "pong" }; });
    } };`);
    const host = await w.start();
    const call = g.__lcJade.call("od", "od@1", "ping").then(() => undefined, (e: Error) => e);
    await sleep(20);
    await host.quarantine("front", "gone");
    const e = await call;
    expect(e?.plugin).not.toBe("od");
    expect(e?.cause ?? e).toBeInstanceOf(StaleContext);
    expect(g.__lcMade).toBeUndefined();
    await host.close();
  });
});
