// 外壳的控制器（app.ts）在请求和通知交错时：对着一个按脚本回答的假 jade（不起进程），回复什么时候到由测试决定

import { expect, test } from "bun:test";
import { createApp } from "../src/app.ts";
import type { Spawn } from "../src/jade.ts";
import { PROTOCOL } from "../src/protocol.ts";
import { composing } from "../src/drafts.ts";
import { inlineDialog, jobsInSession, overlayDialog, shownDialog } from "../src/store.ts";

type Req = { id: number; method: string; params: Record<string, unknown>; reply: (result: unknown) => void; fail: (message: string) => void };

/** 假 jade：每个请求交给 answer；answer 返回 undefined 时请求留着，测试自己 reply */
function fakeJade(answer: (r: Req) => unknown, { exitOnClose = true, services = {} }: { exitOnClose?: boolean; services?: Record<string, boolean> } = {}) {
  const requests: Req[] = [];
  /** 每个起过的进程各自发通知（第几个进程） */
  const procs: ((method: string, params: unknown) => void)[] = [];
  const notes: { method: string; params: Record<string, unknown> }[] = [];
  let send!: (msg: unknown) => void;
  let exit!: (code: number | null, lost?: boolean) => void;
  const spawn: Spawn = async (cwd, on) => {
    const mine = (msg: unknown) => queueMicrotask(() => on.line(JSON.stringify(msg)));
    send = mine;
    procs.push((method, params) => mine({ jsonrpc: "2.0", method, params }));
    exit = (code, lost) => queueMicrotask(() => on.exit(code, "", lost));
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
        if (m.method === "initialize") return r.reply({ protocol: PROTOCOL, jade: "1.0.0", cwd, home: cwd, model: { kind: "k", model: "default", contextWindow: 1000 }, services });
        const result = answer(r);
        if (result !== undefined) r.reply(result);
      },
      close: () => exitOnClose && exit(0),
    };
  };
  return {
    spawn,
    requests,
    notes,
    notify: (method: string, params: unknown) => send({ jsonrpc: "2.0", method, params }),
    procs,
    exit: (code: number | null) => exit(code),
    lose: () => exit(null, true),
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

test("session/replaced loads the new session's conversation, keeps the notices that came first, and asks about held plugins", async () => {
  const j = fakeJade((r) => (r.method === "session/open" ? { session: "a", messages: 0 } : r.method === "session/items" ? page(r.params.session === "b" ? 3 : 0, r.params.session === "b") : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  const a = (await app.newSession())!;
  // /resume b：jade 先发 b 的状态栏（插件加入时），再发 session/replaced
  j.notify("status", { session: "b", plugin: "p", segment: { text: "hi" } });
  j.notify("session/replaced", { session: a, next: { session: "b", title: "B", messages: 3, held: { plugins: [], resolution: "ask" } } });
  await until(() => app.state.sessions.b && !app.state.sessions.b.loading, "b loaded");
  const b = app.state.sessions.b!;
  expect(app.state.current).toBe("b");
  expect(b.items.map((i) => i.id)).toEqual(["u0", "u1", "u2"]);
  expect(b.more).toBe(true);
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
  const j = fakeJade((r) => (r.method === "plugin/call" ? void (pending = r) : {}));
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
  const run = app.pluginCall("jade/settings", "settings@1", "run", ["p", "k"], "C:/w");
  await until(() => pending, "plugin/call");
  app.sweep(20);
  app.sweep(30);
  expect(app.running()).toEqual([ws]);
  pending!.reply({ result: { fields: [] } });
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

test("notices sent while a session opens land in its conversation, not as toasts; its job is found once it exists", async () => {
  let pending: Req | undefined;
  const j = fakeJade((r) => (r.method === "session/open" ? void (pending = r) : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  const opening = app.newSession();
  await until(() => pending, "session/open");
  // 插件在会话打开时发的（jade/prompts 的 loaded instructions、模型请求的重试），都比回复先到
  j.notify("notify", { session: "n", message: "loaded instructions: AGENTS.md", level: "info" });
  j.notify("notice", { id: 1, session: "n", message: "retrying in 3s", level: "warning" });
  j.notify("notice", { id: 1, session: "n", message: "retrying in 2s", level: "warning" });
  j.notify("job/add", { job: 1, session: "n", title: "build" });
  await tick();
  expect(app.state.toasts).toEqual([]);
  pending!.reply({ session: "n", messages: 0 });
  expect(await opening).toBe("n");
  const lines = app.state.sessions.n!.items.map((i) => (i.kind === "print" ? i.text : i.kind));
  expect(lines).toEqual(["loaded instructions: AGENTS.md", { text: "retrying in 2s", style: "warn" }]);
  expect(app.state.toasts).toEqual([]);
  expect(jobsInSession(app.state.jobs, "n").map(([, job]) => job.title)).toEqual(["build"]);
  app.shutdown();
});

test("a warning for a session closed before it finished opening is dropped; one for a session that never shows up is still a toast", async () => {
  let pending: Req | undefined;
  const j = fakeJade((r) => (r.method === "session/open" ? void (pending = r) : r.method === "session/items" ? page(0) : {}));
  const app = createApp(j.spawn, { earlyMs: 100 });
  await app.addFolder("C:/w");
  const opening = app.openSession(app.state.selected!, "x");
  await until(() => pending, "session/open");
  await app.closeSession("x");
  // 关掉之后、回复之前它发的（jade 那边会话还开着）：窗口里已经没有它，收着，关掉它时丢掉
  j.notify("notify", { session: "x", message: "No model is configured yet.", level: "warning" });
  await tick();
  pending!.reply({ session: "x", messages: 0 });
  await opening;
  // 不是窗口开的会话（一直没出现）：到时照旧是提示
  j.notify("notify", { session: "elsewhere", message: "scheduled task failed", level: "error" });
  await tick(200);
  expect(app.state.toasts.map((t) => t.message)).toEqual(["scheduled task failed"]);
  app.shutdown();
});

test("a jade told to stop is not listened to while it shuts down, so its jobs do not mix with the next process's", async () => {
  const j = fakeJade((r) => (r.method === "session/open" ? { session: "s", messages: 0 } : {}), { exitOnClose: false });
  const app = createApp(j.spawn, { idleMs: 1 });
  await app.addFolder("C:/w");
  const ws = app.state.selected!;
  // 闲够了停掉：stdin 关了，它还在关会话
  app.sweep(0);
  app.sweep(10);
  expect(app.running()).toEqual([]);
  await app.newSession();
  expect(j.procs.length).toBe(2);
  const [old, next] = j.procs as [(m: string, p: unknown) => void, (m: string, p: unknown) => void];
  next("job/add", { job: 1, session: "s", title: "new" });
  old("job/remove", { job: 1 });
  old("job/add", { job: 2, title: "stale", status: "running" });
  old("notify", { message: "old jade says bye", level: "warning" });
  await tick();
  expect(Object.entries(app.state.jobs).map(([k, v]) => [k, v.title])).toEqual([[`${ws}#1`, "new"]]);
  expect(app.state.toasts).toEqual([]);
  app.shutdown();
});

test("the / list leaves out commands the window has its own controls for; jade lists them all", async () => {
  const all = ["clear", "compact", "cost", "model", "resume", "undo"].map((name) => ({ name, plugin: "p" }));
  const j = fakeJade((r) => (r.method === "commands/list" ? all : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  const ws = app.state.selected!;
  await until(() => app.state.workspaces[ws]?.commands, "commands/list");
  // /model、/cost 由 jade/models 的页、jade/cost 的状态栏段藏起来（page.commands、status.commands），界面自己不认识它们（decoupling.md 4.2）
  expect(app.state.workspaces[ws]!.commands!.map((c) => c.name)).toEqual(["compact", "cost", "model", "undo"]);
  app.shutdown();
});

test("a session that jade opened under another id does not stay loading when its conversation cannot be read", async () => {
  const j = fakeJade((r) => {
    if (r.method === "session/open") return { session: "real", messages: 3 };
    if (r.method === "session/items") return void r.fail("cannot read it");
    return {};
  });
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  await app.openSession(app.state.selected!, "asked");
  expect(app.state.sessions).toEqual({});
  expect(app.state.toasts.length).toBe(1);
  app.shutdown();
});

test("closing a session while the connection is down also stops following its sub-agents", async () => {
  const j = fakeJade((r) => (r.method === "session/open" ? { session: "p", messages: 0 } : r.method === "session/watch" ? page(1) : {}));
  // 重连等测试放行
  let open!: () => void;
  let gate = Promise.resolve();
  const app = createApp(async (cwd, on) => (await gate, j.spawn(cwd, on)));
  await app.addFolder("C:/w");
  const ws = app.state.selected!;
  await app.newSession();
  await app.watch("p", "c");
  gate = new Promise((r) => (open = r));
  j.lose();
  await until(() => app.state.workspaces[ws]?.lost, "lost");
  await app.closeSession("p");
  open();
  await until(() => j.requests.some((q) => q.method === "session/close"), "session/close");
  expect(j.requests.filter((q) => q.method === "session/unwatch" || q.method === "session/close").map((q) => [q.method, q.params.session])).toEqual([
    ["session/unwatch", "c"],
    ["session/close", "p"],
  ]);
  app.shutdown();
});

test("a new session shows the blank page at once; clicking again or sending before jade answers uses the same one", async () => {
  const pending: Req[] = [];
  let n = 0;
  const j = fakeJade((r) => (r.method === "session/open" ? (++n === 1 ? { session: "old", messages: 0 } : void pending.push(r)) : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  await app.newSession();
  expect(app.state.current).toBe("old");
  const first = app.newSession();
  expect(app.state.current).toBeUndefined();
  const second = app.newSession();
  const sent = app.submit("hello");
  await until(() => pending.length, "session/open");
  await tick();
  expect(pending.length).toBe(1);
  pending[0]!.reply({ session: "new", messages: 0 });
  expect(await first).toBe("new");
  expect(await second).toBe("new");
  expect(await sent).toBe(true);
  expect(app.state.current).toBe("new");
  expect(app.state.sessions.new!.draftFrom).toBe(`ws:${app.state.selected}`);
  expect(j.requests.filter((r) => r.method === "session/submit").map((r) => r.params.session)).toEqual(["new"]);
  app.shutdown();
});

test("a new session asked for after a message was sent to the one still opening is another session", async () => {
  const pending: Req[] = [];
  const j = fakeJade((r) => (r.method === "session/open" ? void pending.push(r) : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  const a = app.submit("task A");
  // 没点新会话、接着发：还是同一个
  const more = app.submit("more A");
  void app.newSession();
  await until(() => pending.length === 2, "both session/open");
  pending[0]!.reply({ session: "a", messages: 0 });
  expect(await a).toBe(true);
  expect(await more).toBe(true);
  // 空白页是第二个会话的：不换到 A，写着的字也不归它
  expect(app.state.current).toBeUndefined();
  expect(app.state.sessions.a!.draftFrom).toBeUndefined();
  const b = app.submit("task B");
  pending[1]!.reply({ session: "b", messages: 0 });
  expect(await b).toBe(true);
  expect(app.state.current).toBe("b");
  expect(pending.length).toBe(2);
  expect(j.requests.filter((r) => r.method === "session/submit").map((r) => [r.params.session, r.params.text])).toEqual([["a", "task A"], ["a", "more A"], ["b", "task B"]]);
  app.shutdown();
});

test("restarting a workspace keeps the marks of sessions that finished unseen, except the one on screen", async () => {
  const j = fakeJade((r) => (r.method === "session/open" ? { session: r.params.resume, messages: 0 } : r.method === "session/items" ? page(0) : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  const ws = app.state.selected!;
  for (const id of ["a", "b", "c"]) await app.openSession(ws, id);
  for (const id of ["a", "b"]) j.notify("item/add", { session: id, item: { kind: "turn", id: `t-${id}`, seq: 1, reason: "end" } });
  await until(() => app.state.unread.a && app.state.unread.b, "the marks");
  expect(await app.restartWorkspace(ws)).toBe(true);
  expect(app.state.current).toBe("c");
  expect(Object.keys(app.state.unread).sort()).toEqual(["a", "b"]);
  app.shutdown();
});

test("a session a plugin opens does not share the user's new session or take what was typed", async () => {
  const pending: Req[] = [];
  const j = fakeJade((r) => (r.method === "session/open" ? void pending.push(r) : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  const mine = app.newSession();
  const plugins = app.sendIn("scheduled", { cwd: "C:/w", newSession: true });
  await until(() => pending.length === 2, "both session/open");
  pending[1]!.reply({ session: "theirs", messages: 0 });
  await plugins;
  expect(app.state.sessions.theirs!.draftFrom).toBeUndefined();
  pending[0]!.reply({ session: "mine", messages: 0 });
  expect(await mine).toBe("mine");
  expect(j.requests.filter((r) => r.method === "session/submit").map((r) => r.params.session)).toEqual(["theirs"]);
  app.shutdown();
});

test("the page does not switch to the new session while an input method is composing", async () => {
  const j = fakeJade((r) => (r.method === "session/open" ? { session: "s", messages: 0 } : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  composing(true);
  const opening = app.newSession();
  await until(() => app.state.sessions.s, "the session");
  await tick();
  expect(app.state.current).toBeUndefined();
  composing(false);
  await opening;
  expect(app.state.current).toBe("s");
  app.shutdown();
});

test("the question before a delete shows at once, over a question jade is waiting on", async () => {
  const j = fakeJade((r) => (r.method === "session/open" ? { session: "s", messages: 0 } : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  await app.newSession();
  j.ask("ui/select", { session: "s", title: "Allow?", options: [{ label: "Yes", value: "y" }] });
  await until(() => app.state.dialogs.length === 1, "jade's question");
  const deleting = app.deleteSession(app.state.selected!, "s");
  expect(shownDialog(app.state)?.confirm).toBeDefined();
  // jade 的问题还在原处，回答了一半的不丢
  expect(inlineDialog(app.state)?.key).toBe(app.state.dialogs[0]!.key);
  app.answer(shownDialog(app.state)!.key, "cancel");
  await deleting;
  expect(shownDialog(app.state)?.confirm).toBeUndefined();
  app.shutdown();
});

test("a folder keeps its place when one of its sessions could not be deleted", async () => {
  const s = (id: string) => ({ id, cwd: "C:/w", title: id, at: "2026-01-01T00:00:00Z" });
  let left = [s("a"), s("b")];
  const j = fakeJade((r) => {
    if (r.method === "workspaces/list") return { workspaces: [{ cwd: "C:/w", sessions: left, more: false }] };
    if (r.method !== "session/delete") return {};
    const ids = r.params.sessions as string[];
    if (ids.length) left = [s("b")];
    return { deleted: ids.filter((x) => x === "a"), kept: ids.filter((x) => x === "b") };
  }, { services: { sessions: true, delete: true } });
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  const ws = app.state.selected!;
  await until(() => app.state.workspaces[ws]!.sessions.length === 2, "the list");
  const deleting = app.deleteFolder(ws);
  const key = app.state.dialogs[0]!.key;
  expect(app.state.dialogs[0]!.confirm?.pending).toBe(true);
  await until(() => !app.state.dialogs[0]!.confirm?.pending, "the number of sessions");
  app.answer(key, "delete");
  await deleting;
  expect(app.state.folders).toEqual([ws]);
  expect(app.state.workspaces[ws]!.sessions.map((x) => x.id)).toEqual(["b"]);
  expect(app.state.removing).toEqual({});
  expect(app.state.toasts.length).toBe(1);
  app.shutdown();
});

test("closing a session takes the window's own question about it along, instead of covering the window with it", async () => {
  const j = fakeJade((r) => (r.method === "session/open" ? { session: r.params.resume ?? "s", messages: 0, held: { plugins: [], resolution: "ask" } } : r.method === "session/items" ? page(0) : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  const ws = app.state.selected!;
  // 自己关的
  const first = app.openSession(ws, "s");
  await until(() => app.state.dialogs.length === 1, "plugins question");
  await app.closeSession("s");
  expect(shownDialog(app.state)).toBeUndefined();
  await first;
  // jade 那边关的、换掉的
  const second = app.openSession(ws, "t");
  await until(() => app.state.dialogs.length === 1, "plugins question");
  j.notify("session/closed", { session: "t" });
  await second;
  expect(app.state.dialogs).toEqual([]);
  // 没有替用户回答
  expect(j.requests.some((r) => r.method === "session/plugins")).toBe(false);
  app.shutdown();
});

test("a question in another session is neither shown nor a dialog over the window", async () => {
  const j = fakeJade((r) => (r.method === "session/open" ? { session: r.params.resume, messages: 0 } : r.method === "session/items" ? page(0) : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  const ws = app.state.selected!;
  await app.openSession(ws, "a");
  await app.openSession(ws, "b");
  j.ask("ui/select", { session: "a", title: "ok?", options: [{ label: "y", value: "y" }] });
  await until(() => app.state.dialogs.length === 1, "question");
  expect([shownDialog(app.state), overlayDialog(app.state)]).toEqual([undefined, undefined]);
  await app.openSession(ws, "a");
  // 在输入框的位置，不盖住窗口
  expect(shownDialog(app.state)).toBeDefined();
  expect(overlayDialog(app.state)).toBeUndefined();
  app.shutdown();
});

test("a message shows before jade answers: on the blank page, then in its session, until the real one takes its place", async () => {
  const pending: Req[] = [];
  const j = fakeJade((r) => (["session/open", "session/submit"].includes(r.method) ? void pending.push(r) : {}));
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  const ws = app.state.selected!;
  const sent = app.submit("hello");
  const shown = app.state.workspaces[ws]!.sending!.item;
  expect(shown.text).toBe("hello");
  await until(() => pending.length === 1, "session/open");
  pending[0]!.reply({ session: "a", messages: 0 });
  await until(() => pending.length === 2, "session/submit");
  expect(app.state.workspaces[ws]!.sending).toBeUndefined();
  expect(app.state.sessions.a!.sending!.item.id).toBe(shown.id);
  j.notify("session/phase", { session: "a", queued: [] });
  j.notify("session/phase", { session: "a", busy: "Working", queued: [] });
  pending[1]!.reply({ as: "sent" });
  expect(await sent).toBe(true);
  expect(app.state.sessions.a!.sending!.item.id).toBe(shown.id);
  j.notify("item/add", { session: "a", item: { kind: "user", id: "u1", seq: 1, text: "hello" } });
  await until(() => app.state.sessions.a!.items.length, "the message");
  expect(app.state.sessions.a!.sending).toBeUndefined();
  expect(app.state.sessions.a!.keys.u1).toBe(shown.id);
  app.shutdown();
});

test("what was shown early goes away: not sent, queued, or the turn ended without it; commands are not shown", async () => {
  let answer: "fail" | string = "fail";
  const j = fakeJade((r) => {
    if (r.method === "session/open") return { session: "a", messages: 0 };
    if (r.method === "commands/list") return [{ name: "sh", prefix: "!" }];
    if (r.method !== "session/submit") return {};
    if (answer === "fail") return void r.fail("no");
    j.notify("session/phase", { session: "a", busy: "Working", queued: [] });
    return { as: answer };
  });
  const app = createApp(j.spawn);
  await app.addFolder("C:/w");
  await app.newSession();
  await until(() => app.state.workspaces[app.state.selected!]!.commands, "commands");
  const s = () => app.state.sessions.a!;
  const idle = async () => {
    j.notify("session/phase", { session: "a", queued: [] });
    await until(() => !s().busy, "idle");
  };
  let sent = app.submit("one");
  expect(s().sending!.item.text).toBe("one");
  expect(await sent).toBe(false);
  expect(s().sending).toBeUndefined();

  answer = "queued";
  sent = app.submit("two");
  expect(s().sending).toBeDefined();
  await sent;
  expect(s().sending).toBeUndefined();
  await idle();

  answer = "sent";
  await app.submit("three");
  expect(s().sending).toBeDefined();
  await idle();
  expect(s().sending).toBeUndefined();

  for (const text of ["/help", "!ls"]) {
    sent = app.submit(text);
    expect(s().sending).toBeUndefined();
    await sent;
    await idle();
  }
  app.shutdown();
});
