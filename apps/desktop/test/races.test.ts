// 外壳的控制器（app.ts）在请求和通知交错时：对着一个按脚本回答的假 jade（不起进程），回复什么时候到由测试决定

import { expect, test } from "bun:test";
import { createApp } from "../src/app.ts";
import type { Spawn } from "../src/jade.ts";
import { PROTOCOL } from "../src/protocol.ts";
import { modelOf } from "../src/store.ts";

type Req = { id: number; method: string; params: Record<string, unknown>; reply: (result: unknown) => void; fail: (message: string) => void };

/** 假 jade：每个请求交给 answer；answer 返回 undefined 时请求留着，测试自己 reply */
function fakeJade(answer: (r: Req) => unknown) {
  const requests: Req[] = [];
  const notes: { method: string; params: Record<string, unknown> }[] = [];
  let send!: (msg: unknown) => void;
  let exit!: (code: number | null) => void;
  const spawn: Spawn = async (cwd, on) => {
    send = (msg) => queueMicrotask(() => on.line(JSON.stringify(msg)));
    exit = (code) => queueMicrotask(() => on.exit(code, ""));
    return {
      write: (line) => {
        const m = JSON.parse(line);
        if (m.method === undefined) return;
        if (m.id === undefined) return void notes.push({ method: m.method, params: m.params });
        const r: Req = {
          id: m.id,
          method: m.method,
          params: m.params ?? {},
          reply: (result) => send({ jsonrpc: "2.0", id: m.id, result }),
          fail: (message) => send({ jsonrpc: "2.0", id: m.id, error: { code: 1001, message } }),
        };
        requests.push(r);
        if (m.method === "initialize") return r.reply({ protocol: PROTOCOL, jade: "1.0.0", cwd, home: cwd, model: { kind: "k", model: "default", contextWindow: 1000 }, services: {} });
        const result = answer(r);
        if (result !== undefined) r.reply(result);
      },
      close: () => exit(0),
    };
  };
  return {
    spawn,
    requests,
    notes,
    notify: (method: string, params: unknown) => send({ jsonrpc: "2.0", method, params }),
    exit: (code: number | null) => exit(code),
    ask: (method: string, params: unknown, id = 9000) => send({ jsonrpc: "2.0", id, method, params }),
  };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => unknown, what: string) {
  const end = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await tick(5);
  }
}

const page = (n: number, more = false) => ({ items: Array.from({ length: n }, (_, i) => ({ kind: "user", id: `u${i}`, seq: i, text: `m${i}` })), more });

test("session/replaced loads the new session's conversation, keeps its model and the notices that came first, and asks about held plugins", async () => {
  const j = fakeJade((r) => (r.method === "session/open" ? { session: "a", messages: 0 } : r.method === "session/items" ? page(r.params.session === "b" ? 3 : 0, r.params.session === "b") : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  const a = (await app.newSession())!;
  // /resume b：jade 先发 b 的状态栏（插件加入时），再发 session/replaced
  j.notify("status", { session: "b", plugin: "p", segment: { text: "hi" } });
  j.notify("session/replaced", { session: a, next: { session: "b", title: "B", model: { kind: "k", model: "old", contextWindow: 50 }, messages: 3, held: { plugins: [], resolution: "ask" } } });
  await until(() => app.state.sessions.b && !app.state.sessions.b.loading, "b loaded");
  const b = app.state.sessions.b!;
  expect(app.state.current).toBe("b");
  expect(b.items.map((i) => i.id)).toEqual(["u0", "u1", "u2"]);
  expect(b.more).toBe(true);
  expect(b.model?.model).toBe("old");
  expect(b.status.p).toEqual({ text: "hi" });
  // 插件清单变了：同 session/open 一样问用户
  await until(() => app.state.dialogs.some((d) => d.session === "b"), "the plugins question");
  app.answer(app.state.dialogs[0]!.key, "yes");
  await until(() => j.requests.some((r) => r.method === "session/plugins" && r.params.session === "b"), "session/plugins");
  app.shutdown();
});

test("a session closed while it is still being resumed is closed in jade when the reply comes, without throwing", async () => {
  let pending: Req | undefined;
  const j = fakeJade((r) => {
    if (r.method === "session/open") return void (pending = r);
    if (r.method === "session/close") return r.params.session === "x" && !pending ? {} : (r.fail("no session"), undefined);
    return page(0);
  });
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  const opening = app.openSession(app.state.selected!, "x");
  await until(() => pending, "session/open");
  await app.closeSession("x");
  expect(app.state.sessions.x).toBeUndefined();
  const r = pending!;
  pending = undefined;
  r.reply({ session: "x", messages: 1 });
  await opening;
  expect(app.state.sessions.x).toBeUndefined();
  expect(app.state.toasts).toEqual([]);
  expect(j.requests.filter((q) => q.method === "session/close").length).toBe(2);
  app.shutdown();
});

test("leaving a sub-agent before session/watch answers unwatches it again", async () => {
  let pending: Req | undefined;
  const j = fakeJade((r) => (r.method === "session/open" ? { session: "p", messages: 0 } : r.method === "session/watch" ? void (pending = r) : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  await app.newSession();
  const watching = app.watch("p", "c");
  await until(() => pending, "session/watch");
  await app.unwatch("c");
  pending!.reply(page(1));
  await watching;
  expect(app.state.sessions.c).toBeUndefined();
  expect(j.requests.filter((q) => q.method === "session/unwatch").length).toBe(2);
  app.shutdown();
});

test("a new session does not take the focus when the user moved on before it opened", async () => {
  let pending: Req | undefined;
  let n = 0;
  const j = fakeJade((r) => (r.method === "session/open" ? (++n === 1 ? { session: "first", messages: 0 } : void (pending = r)) : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  await app.newSession();
  const second = app.newSession();
  await until(() => pending, "second session/open");
  await app.openSession(app.state.selected!, "first");
  app.showOverview();
  pending!.reply({ session: "second", messages: 0 });
  expect(await second).toBe("second");
  expect(app.state.sessions.second).toBeDefined();
  expect(app.state.current).toBeUndefined();
  app.shutdown();
});

test("when a jade goes away its jobs go with it and the window's own questions are answered as cancelled", async () => {
  const j = fakeJade((r) => (r.method === "session/open" ? { session: "s", messages: 0, held: { plugins: [], resolution: "ask" } } : r.method === "session/items" ? page(0) : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  const ws = app.state.selected!;
  j.notify("job/add", { job: 1, session: "s", title: "old job" });
  await until(() => Object.keys(app.state.jobs).length === 1, "job");
  const opening = app.openSession(ws, "s");
  await until(() => app.state.dialogs.length === 1, "plugins question");
  j.exit(1);
  // adopt 的问题当取消：openSession 结束，不留一个没人回答的对话框
  await opening;
  expect(app.state.dialogs).toEqual([]);
  expect(app.state.jobs).toEqual({});
  app.shutdown();
});

test("stopping a jade drops its jobs, so the next process's job 1 is not merged with the old one", async () => {
  const j = fakeJade(() => ({}));
  const app = createApp(j.spawn, { idleMs: 1 });
  await app.addFolder("C:/w");
  j.notify("job/add", { job: 1, title: "old", status: "running", done: true });
  await until(() => Object.keys(app.state.jobs).length === 1, "job");
  app.sweep(0);
  app.sweep(10);
  expect(app.running()).toEqual([]);
  expect(app.state.jobs).toEqual({});
  app.shutdown();
});

test("a folder with a running job or a request still out is not idle", async () => {
  let pending: Req | undefined;
  const j = fakeJade((r) => (r.method === "plugins/run" ? void (pending = r) : {}));
  const app = createApp(j.spawn, { idleMs: 1 });
  await app.addFolder("C:/w");
  const ws = app.state.selected!;
  j.notify("job/add", { job: 1, title: "build" });
  await until(() => Object.keys(app.state.jobs).length === 1, "job");
  app.sweep(0);
  app.sweep(10);
  expect(app.running()).toEqual([ws]);
  j.notify("job/update", { job: 1, done: true });
  await until(() => app.state.jobs[`${ws}#1`]?.done, "job done");
  const run = app.runPlugin(ws, "p", "k");
  await until(() => pending, "plugins/run");
  app.sweep(20);
  app.sweep(30);
  expect(app.running()).toEqual([ws]);
  pending!.reply({ fields: [] });
  await run;
  app.sweep(40);
  app.sweep(50);
  expect(app.running()).toEqual([]);
  app.shutdown();
});

test("each session's draft is sent even when the user switches sessions within the throttle", async () => {
  let n = 0;
  const j = fakeJade((r) => (r.method === "session/open" ? { session: `s${++n}`, messages: 0 } : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  await app.newSession();
  await app.newSession();
  app.draftChanged("s1", "one");
  app.draftChanged("s2", "two");
  await tick(300);
  expect(j.notes.filter((x) => x.method === "draft/changed").map((x) => x.params)).toEqual([
    { session: "s1", text: "one" },
    { session: "s2", text: "two" },
  ]);
  app.shutdown();
});

test("a session whose model is no longer saved shows that instead of the default, and a sub-agent shows its parent's model", async () => {
  const j = fakeJade((r) => (r.method === "session/open" ? { session: "s", messages: 0, model: { kind: "k", model: "mine", contextWindow: 70 } } : r.method === "session/watch" ? page(0) : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  const ws = app.state.selected!;
  await app.newSession();
  await app.watch("s", "child");
  expect(modelOf(app.state, "child", ws).model?.contextWindow).toBe(70);
  j.notify("model", { session: "s" });
  await until(() => app.state.sessions.s?.modelMissing, "model missing");
  expect(modelOf(app.state, "s", ws)).toEqual({ missing: true });
  expect(modelOf(app.state, undefined, ws).model?.model).toBe("default");
  j.notify("model", { session: "s", model: { kind: "k", model: "other" } });
  await until(() => app.state.sessions.s?.model?.model === "other", "model back");
  expect(modelOf(app.state, "s", ws).missing).toBeUndefined();
  app.shutdown();
});
