// jade/desktop 的 ui@1：不启动 jade，直接接一个 Rpc，看它发给外壳的是什么。

import { expect, test } from "bun:test";
import { Rpc } from "@uncarved/jade-api/rpc";
import { DesktopUI } from "../plugins/desktop/ui.ts";

/** 一个外壳：收下 jade 发的每一行，请求按 answer 回答 */
function shell(answer: (method: string, params: any) => unknown = () => null) {
  const sent: any[] = [];
  let rpc!: Rpc;
  rpc = new Rpc(
    (line) => {
      const m = JSON.parse(line);
      sent.push(m);
      // 外壳的回答异步回来
      if (m.method && m.id !== undefined && m.method !== "$/cancel") {
        const result = answer(m.method, m.params);
        if (result !== undefined) setTimeout(() => rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, result })}\n`), 0);
      }
    },
    () => undefined,
  );
  return { rpc, sent };
}

test("a sub-agent's question goes to its top-level session; one from outside any session has none", async () => {
  const ui = new DesktopUI();
  const { rpc, sent } = shell(() => ({ value: "b" }));
  ui.attach(rpc);
  ui.child("child", "middle");
  ui.child("middle", "top");
  const options = [
    { label: "A", value: "a" },
    { label: "B", value: "b" },
  ];
  expect(await ui.forCaller({ session: "child" }).select({ title: "Pick", options })).toBe("b");
  // 顶层会话标上"等你回答"，答完去掉
  expect(sent.map((m) => m.method)).toEqual(["session/attention", "ui/select", "session/attention"]);
  expect(sent[0].params).toEqual({ session: "top", waiting: true });
  expect(sent[1]).toMatchObject({ method: "ui/select", params: { session: "top", title: "Pick" } });
  expect(sent[2].params).toEqual({ session: "top", waiting: false });
  // 不属于哪个会话的问题：没有 session，也不标
  await ui.forCaller({}).select({ title: "Global", options });
  expect(sent.slice(3).map((m) => m.method)).toEqual(["ui/select"]);
  expect(sent[3].params.session).toBeUndefined();
});

test("a session stays marked while any of its questions is open", async () => {
  const ui = new DesktopUI();
  let answer!: (v: unknown) => void;
  const { rpc, sent } = shell(() => undefined);
  ui.attach(rpc);
  const u = ui.forCaller({ session: "s" });
  const first = new AbortController();
  const a = u.input({ title: "One?" }, first.signal);
  const b = u.input({ title: "Two?" });
  const attention = () => sent.filter((m) => m.method === "session/attention").map((m) => m.params.waiting);
  expect(attention()).toEqual([true]);
  first.abort();
  await a;
  expect(attention()).toEqual([true]);
  const second = sent.filter((m) => m.method === "ui/input")[1];
  answer = (v) => rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: second.id, result: v })}\n`);
  answer({ value: "x" });
  expect(await b).toBe("x");
  expect(attention()).toEqual([true, false]);
});

test("an answer that is not one of the options counts as cancelled; an aborted question sends $/cancel", async () => {
  const ui = new DesktopUI();
  const { rpc, sent } = shell((method) => (method === "ui/select" ? { value: "zzz" } : undefined));
  ui.attach(rpc);
  const u = ui.forCaller({ session: "s" });
  expect(await u.select({ title: "Pick", options: [{ label: "A", value: "a" }] })).toBeUndefined();

  const ac = new AbortController();
  const pending = u.input({ title: "Name?" }, ac.signal);
  ac.abort();
  expect(await pending).toBeUndefined();
  const asked = sent.find((m) => m.method === "ui/input");
  expect(sent.filter((m) => m.method !== "session/attention").at(-1)).toEqual({ jsonrpc: "2.0", method: "$/cancel", params: { id: asked.id } });
});

test("notices before the app connects are sent once it does; styles survive and ANSI colours are dropped", () => {
  const ui = new DesktopUI();
  const u = ui.forCaller({ session: "s" });
  u.notify("\x1b[31mearly\x1b[39m", "warning");
  const { rpc, sent } = shell();
  ui.attach(rpc);
  expect(sent[0]).toMatchObject({ method: "notify", params: { session: "s", message: "early", level: "warning" } });

  const own = u.session!({ session: "s", plugin: "p" })!;
  own.panel!([{ text: "todo", style: "bold" }, "\x1b[2m done\x1b[22m"]);
  expect(sent.at(-1)).toMatchObject({ method: "panel", params: { session: "s", plugin: "p", text: [{ text: "todo", style: "bold" }, " done"] } });
  own.draft!.set("typed");
  expect(own.draft!.text()).toBe("typed");
  ui.draft("s", "changed in the app");
  expect(own.draft!.text()).toBe("changed in the app");
  own.dispose();
  expect(sent.slice(-2).map((m) => m.method)).toEqual(["status", "panel"]);

  // 权限模式在窗口里有自己的菜单：按语义 role === "mode" 不发，不硬编码插件 id
  const modes = u.session!({ session: "s", plugin: "my/modes" })!;
  const before = sent.length;
  modes.status!({ text: "auto (shift+tab)", short: "auto", tone: "warn", keep: true, role: "mode" });
  expect(sent.length).toBe(before);
});

test("an old session scope cannot clear the replacement's status or panel", () => {
  const ui = new DesktopUI();
  const { rpc, sent } = shell();
  ui.attach(rpc);
  const u = ui.forCaller({ session: "s" });
  const old = u.session!({ session: "s", plugin: "p" })!;
  old.status!("old");
  old.panel!("old panel");
  const next = u.session!({ session: "s", plugin: "p" })!;
  next.status!("new");
  next.panel!("new panel");
  old.dispose();
  expect(sent.filter((m) => m.method === "status").at(-1)?.params.segment).toEqual({ text: "new" });
  expect(sent.filter((m) => m.method === "panel").at(-1)?.params.text).toEqual("new panel");
  next.dispose();
  expect(sent.filter((m) => m.method === "status").at(-1)?.params.segment).toBeUndefined();
  expect(sent.filter((m) => m.method === "panel").at(-1)?.params.text).toBeUndefined();
});

test("a background job sends its tail and keeps the full output for job/output; it can be stopped", async () => {
  const ui = new DesktopUI();
  const { rpc, sent } = shell();
  ui.attach(rpc);
  let stopped = 0;
  const job = ui.forCaller({ session: "s" }).job!({ session: "s", kind: "shell", title: "npm test", stop: () => stopped++ });
  expect(sent[0]).toMatchObject({ method: "job/add", params: { job: 1, session: "s", kind: "shell", title: "npm test", canStop: true } });
  job.append("x".repeat(5000));
  job.status("exit 0", true);
  expect(sent.at(-1)).toMatchObject({ method: "job/update", params: { status: "exit 0", done: true } });
  expect(sent.at(-1).params.tail).toHaveLength(4000);
  expect(ui.jobOutput(1)).toHaveLength(5000);
  expect(ui.stopJob(1)).toBe(true);
  expect(stopped).toBe(1);
  job.dispose();
  expect(sent.at(-1)).toEqual({ jsonrpc: "2.0", method: "job/remove", params: { job: 1, session: "s" } });
  expect(ui.jobOutput(1)).toBeUndefined();
});

test("conceal waits for the window to hide, and its release says so once; with no shell it goes on at once", async () => {
  const ui = new DesktopUI();
  expect(typeof (await ui.forCaller({ session: "s" }).conceal!())).toBe("function");
  let answer!: () => void;
  const { rpc, sent } = shell((method) => (method === "window/conceal" ? undefined : null));
  ui.attach(rpc);
  let hidden = false;
  const pending = ui.forCaller({ session: "s" }).conceal!().then((r) => ((hidden = true), r));
  await new Promise((r) => setTimeout(r, 20));
  // 窗口还没回答：不往下走
  expect(hidden).toBe(false);
  expect(sent).toMatchObject([{ method: "window/conceal", params: { on: true } }]);
  answer = () => rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: sent[0].id, result: {} })}\n`);
  answer();
  const reveal = await pending;
  reveal();
  reveal();
  expect(sent.slice(1)).toEqual([{ jsonrpc: "2.0", method: "window/conceal", params: { on: false } }]);
});

test("ui/ask is offered only to a shell that says it knows it, and carries all the questions at once", async () => {
  const old = new DesktopUI();
  old.attach(shell().rpc);
  expect(old.forCaller({ session: "s" }).ask).toBeUndefined();

  const ui = new DesktopUI();
  const { rpc, sent } = shell((method) => (method === "ui/ask" ? { answers: ["Postgres", "my own"] } : undefined));
  ui.attach(rpc, ["ui/ask"]);
  ui.child("child", "top");
  const u = ui.forCaller({ session: "child" });
  const questions = [
    { question: "Which database?", header: "DB", options: [{ label: "SQLite", description: "one file" }, { label: "Postgres" }] },
    { question: "Which cache?", options: [{ label: "None" }, { label: "Redis" }] },
  ];
  expect(await u.ask!({ questions, from: "explorer" })).toEqual(["Postgres", "my own"]);
  expect(sent.map((m) => m.method)).toEqual(["session/attention", "ui/ask", "session/attention"]);
  expect(sent[1].params).toEqual({ session: "top", from: "explorer", questions });

  // 回答的个数不对：当作跳过
  const bad = new DesktopUI();
  bad.attach(shell(() => ({ answers: ["only one"] })).rpc, ["ui/ask"]);
  expect(await bad.forCaller({ session: "s" }).ask!({ questions })).toBeUndefined();
});

test("what was held for a background session that did not open is not sent after it is forgotten", () => {
  const ui = new DesktopUI();
  const { rpc, sent } = shell();
  ui.attach(rpc);
  const release = ui.hold((id) => id === "open");
  ui.forCaller({ session: "gone" }).notify("loaded instructions");
  ui.forCaller({ session: "kept" }).notify("hello");
  ui.forget("gone");
  release();
  expect(sent.map((m) => m.params.session)).toEqual(["kept"]);
});
