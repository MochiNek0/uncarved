// computer 工具的 code：script.ts 的 scriptRunner 直接配一个假的宿主，看脚本结束（急停、超时、worker 没了）以后
// 排着的、正在做的请求怎么样
import { describe, expect, test } from "bun:test";
import { scriptRunner, type ScriptHost } from "../plugins/computer/script.ts";

class Stop extends Error {}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 记下每个请求什么时候开始、结束。act 的参数是 {n, steps?, stop?}：steps 是每一步做多少毫秒，每步之前看 ended（同 tool.ts 的 perform），
 * stop 时抛急停（fatal）
 */
function fakeHost() {
  const log: string[] = [];
  let busy = 0;
  let overlap = false;
  const ends: AbortSignal[] = [];
  const host: ScriptHost = {
    async look() {
      return {};
    },
    async act(raw, ended) {
      const s = raw as { n: number; steps?: number[]; stop?: boolean };
      ends.push(ended);
      if (busy++) overlap = true;
      log.push(`start ${s.n}`);
      try {
        if (s.stop) throw new Stop("stopped");
        for (const ms of s.steps ?? [0]) {
          ended.throwIfAborted();
          await wait(ms);
          log.push(`step ${s.n}`);
        }
        log.push(`end ${s.n}`);
        return s.n;
      } catch (err) {
        log.push(`fail ${s.n}`);
        throw err;
      } finally {
        busy--;
      }
    },
    async sleep(ms) {
      await wait(ms);
    },
    fatal: (err) => err instanceof Stop,
  };
  return { host, log, ends, overlap: () => overlap };
}

describe("script runner", () => {
  test("acts started together (Promise.all) run one after another and all come back", async () => {
    const { host, log, overlap } = fakeHost();
    const r = scriptRunner();
    const res = await r.run(`return await Promise.all([act({n: 1, steps: [20]}), act({n: 2, steps: [5]}), act({n: 3})]);`, host, 5000, new AbortController().signal);
    r.close();
    expect(res.ok).toBe(true);
    expect(res.value).toBe("[1,2,3]");
    expect(log).toEqual(["start 1", "step 1", "end 1", "start 2", "step 2", "end 2", "start 3", "step 3", "end 3"]);
    expect(overlap()).toBe(false);
  });

  test("after the emergency stop, the acts still queued behind it are not done", async () => {
    const { host, log } = fakeHost();
    const r = scriptRunner();
    const p = r.run(`await Promise.all([act({n: 1, stop: true}), act({n: 2}), act({n: 3})]);`, host, 5000, new AbortController().signal);
    await expect(p).rejects.toBeInstanceOf(Stop);
    await wait(50);
    r.close();
    expect(log).toEqual(["start 1", "fail 1"]);
  });

  test("a timeout stops the act in progress after its current step, skips the queued ones, and returns after that", async () => {
    const { host, log, ends } = fakeHost();
    const r = scriptRunner();
    // 先把 worker 起好：机器忙的时候光起 worker 就可能超过 150 ms，那样一步都还没做就到点了
    await r.run(`return 1;`, host, 5000, new AbortController().signal);
    const res = await r.run(`await Promise.all([act({n: 1, steps: [100, 100, 100, 100, 100, 100]}), act({n: 2}), act({n: 3})]);`, host, 150, new AbortController().signal);
    // 返回的时候正在做的那个已经停下了（手上那一步做完），后面的没开始：调用方接着松开按住的键、截最后一张图，不会和它交错
    const at = [...log];
    await wait(300);
    r.close();
    expect(res.timedOut).toBe(true);
    // 第几步时到的点取决于 worker 起得多快：至少做了一步、没做完六步
    expect(at[0]).toBe("start 1");
    expect(at.at(-1)).toBe("fail 1");
    expect(at.filter((l) => l === "step 1").length).toBeLessThan(6);
    expect(log).toEqual(at);
    expect(ends[0]!.aborted).toBe(true);
  });

  test("a cancelled run returns only after the act in progress has stopped", async () => {
    const { host, log } = fakeHost();
    const r = scriptRunner();
    await r.run(`return 1;`, host, 5000, new AbortController().signal);
    const ac = new AbortController();
    const p = r.run(`await act({n: 1, steps: [100, 100, 100, 100]}); await act({n: 2});`, host, 5000, ac.signal);
    await wait(150);
    ac.abort(new Error("cancelled"));
    await expect(p).rejects.toThrow("cancelled");
    expect(log[0]).toBe("start 1");
    expect(log.at(-1)).toBe("fail 1");
    expect(log.filter((l) => l === "step 1").length).toBeLessThan(4);
    r.close();
  });

  test("the worker ended by a timeout does not end the next run when it exits late", async () => {
    const { host } = fakeHost();
    const r = scriptRunner();
    const a = await r.run(`globalThis.kept = 1; while (true) {}`, host, 300, new AbortController().signal);
    expect(a.timedOut).toBe(true);
    const b = await r.run(`await sleep(300); return typeof kept;`, host, 5000, new AbortController().signal);
    r.close();
    expect(b.error).toBeUndefined();
    expect(b.ok).toBe(true);
    expect(b.value).toBe("undefined");
  });

  test("what a normal run puts on globalThis stays for the next run", async () => {
    const { host } = fakeHost();
    const r = scriptRunner();
    await r.run(`globalThis.strategy = async (n) => act({n});`, host, 5000, new AbortController().signal);
    const b = await r.run(`return await strategy(7);`, host, 5000, new AbortController().signal);
    r.close();
    expect(b.value).toBe("7");
    expect(b.cleared).toBeUndefined();
  });
});

describe("a script cannot reach the worker's own objects", () => {
  // 每段都想办法拿到宿主的对象，再顺着 .constructor 找 Function
  const reach = `const reach = (o) => { for (const c of [o, o && o.constructor]) { try { return c.constructor("return typeof process")(); } catch {} } return "blocked"; };\n`;
  const attempts: Record<string, string> = {
    "a replaced Promise.prototype.then": `const P = (async () => {})().constructor, then = P.prototype.then;
      globalThis.got = "blocked";
      P.prototype.then = function (a, b) { if (reach(a) !== "blocked") globalThis.got = reach(a); return then.call(this, a, b); };`,
    "the error of a failed import()": `try { await import("node:fs"); globalThis.got = "imported"; } catch (e) { globalThis.got = reach(e); }`,
    "arguments.callee.caller": `const splice = Array.prototype.splice; globalThis.got = "blocked";
      Array.prototype.splice = function () { try { for (let f = arguments.callee.caller; f; f = f.caller) if (reach(f) !== "blocked") globalThis.got = reach(f); } catch {} return splice.apply(this, arguments); };
      await sleep(20); Array.prototype.splice = splice;`,
    "Error.prepareStackTrace": `Error.prepareStackTrace = (e, frames) => frames; const frames = new Error().stack; Error.prepareStackTrace = undefined;
      globalThis.got = "blocked";
      if (Array.isArray(frames)) for (const f of frames) for (const o of [f.getFunction?.(), f.getThis?.()]) if (o && reach(o) !== "blocked") globalThis.got = reach(o);`,
  };
  for (const [name, code] of Object.entries(attempts)) {
    test(name, async () => {
      const r = scriptRunner();
      try {
        const { host } = fakeHost();
        const signal = new AbortController().signal;
        await r.run(reach + code, host, 5000, signal);
        expect(await r.run("return globalThis.got", host, 5000, signal)).toMatchObject({ ok: true, value: "blocked" });
      } finally {
        r.close();
      }
    });
  }
});
