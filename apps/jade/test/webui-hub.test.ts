// 一个工作区一个 jade，几个页面共用（plugins/webui/hub.ts，docs/design/remote.md 第 3 节）。
// 前一半是真的 jade --desktop 加按脚本回复的模型；后一半的子进程是一个假的，查编号、分发和什么时候结束。

import { afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { Hub } from "../plugins/webui/hub.ts";
import { fileApi, startWebServer, type WebServer } from "../plugins/webui/server.ts";
import { createTask } from "../plugins/schedule/index.ts";
import { ScheduleStore } from "../plugins/schedule/store.ts";
import { BIN, cleanup, desktop, type Message, type Step } from "./desktop-harness.ts";

let tmp: string[] = [];
let servers: WebServer[] = [];
const HOME = process.env.JADE_HOME;
afterEach(async () => {
  for (const s of servers) await s.close();
  servers = [];
  if (HOME === undefined) delete process.env.JADE_HOME;
  else process.env.JADE_HOME = HOME;
  for (const d of tmp) await rm(d, { recursive: true, force: true });
  tmp = [];
  await cleanup();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function serve(args: string[], cwd: string, idleMs?: number) {
  const ui = await mkdtemp(path.join(os.tmpdir(), "jade-hub-"));
  tmp.push(ui);
  await writeFile(path.join(ui, "web.html"), "<!doctype html>");
  const server = await startWebServer({ ui, port: 0, api: fileApi, jade: { command: process.execPath, args }, ...(idleMs !== undefined ? { idleMs } : {}) });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}`;
  const token = new URL(server.url).searchParams.get("token")!;
  /** 一个页面：和 webui 一样从 1 数请求编号 */
  return async () => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws?cwd=${encodeURIComponent(cwd)}`, ["jade", `bearer.${token}`], { headers: { Origin: base } });
    const got: (Message & { $exit?: number | null })[] = [];
    let wake: (() => void)[] = [];
    ws.on("message", (d) => {
      got.push(JSON.parse(String(d)) as Message);
      for (const fn of wake.splice(0)) fn();
    });
    await new Promise<void>((done, fail) => {
      ws.once("open", () => done());
      ws.once("error", fail);
    });
    const next = async (match: (m: Message & { $exit?: number | null }) => boolean, what = "a message") => {
      const end = Date.now() + 20_000;
      for (;;) {
        const m = got.find(match);
        if (m) return m;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(got.slice(-8)).slice(0, 2000)}`);
        await Promise.race([new Promise<void>((r) => wake.push(r)), sleep(200)]);
      }
    };
    const send = (m: object) => ws.send(JSON.stringify({ jsonrpc: "2.0", ...m }));
    let id = 0;
    const call = async (method: string, params: Record<string, unknown> = {}): Promise<any> => {
      const mine = ++id;
      send({ id: mine, method, params });
      const r = await next((m) => m.id === mine && m.method === undefined, `the reply to ${method}`);
      return r.error ? { error: r.error } : r.result;
    };
    const items = () => {
      const byId = new Map<string, any>();
      for (const m of got) if (m.method === "item/add" || m.method === "item/update") byId.set((m.params!.item as { id: string }).id, m.params!.item);
      return [...byId.values()];
    };
    return { ws, got, next, send, call, items, init: () => call("initialize", { protocol: 4, client: { name: "test", version: "0" }, features: ["ui/ask"] }), drop: () => ws.terminate() };
  };
}

/** 真的 jade：借 desktop() 建好带假模型的 JADE_HOME，它自己起的那个马上关掉 */
async function real(script: Step[], idleMs?: number) {
  const d = await desktop(script);
  d.end();
  await d.exited;
  process.env.JADE_HOME = d.home;
  return serve([BIN], d.cwd, idleMs);
}

const ASK: Step = { tool: { name: "ask_user", input: { questions: [{ question: "Which one?", options: [{ label: "red" }, { label: "blue" }] }] } } };

test("a question outlives the page that was asked; two pages see the same session and the first answer counts", async () => {
  const page = await real([ASK, { say: "done" }]);
  const a = await page();
  await a.init();
  const { session } = await a.call("session/open");
  await a.call("session/submit", { session, text: "go" });
  await a.next((m) => m.method === "ui/ask", "the question");
  // 手机锁屏：没有回答，也没有说再见
  a.drop();
  await sleep(300);

  const b = await page();
  expect((await b.init()).protocol).toBe(4);
  expect(await b.call("session/open", { resume: session })).toMatchObject({ session });
  const asked = await b.next((m) => m.method === "ui/ask", "the question again");
  // 还在忙、在等回答：照原来的通知补上
  expect((await b.next((m) => m.method === "session/phase")).params).toMatchObject({ session, busy: expect.any(String) });
  expect((await b.next((m) => m.method === "session/attention")).params).toMatchObject({ waiting: true });
  const { items } = await b.call("session/items", { session, limit: 50 });
  expect(items.find((i: any) => i.kind === "user")).toMatchObject({ text: "go" });

  // 第二个页面也开着它
  const c = await page();
  await c.init();
  await c.call("session/open", { resume: session });
  const alsoAsked = await c.next((m) => m.method === "ui/ask", "the question on the second page");
  expect(alsoAsked.id).toBe(asked.id!);
  c.send({ id: alsoAsked.id, result: { answers: ["blue"] } });
  await b.next((m) => m.method === "$/cancel" && (m.params as any).id === asked.id, "the dialog closing on the other page");
  // 晚了一步的回答不算
  b.send({ id: asked.id, result: { answers: ["red"] } });
  for (const p of [b, c]) {
    await p.next((m) => m.method === "item/add" && (m.params!.item as any).kind === "turn", "the end of the turn");
    const asking = JSON.stringify(p.items().find((i) => i.kind === "tool" && i.state === "done"));
    expect(asking).toContain("blue");
    expect(asking).not.toContain('"answer":"red"');
  }

  // 一个页面关掉它，另一个照样能用
  expect(await b.call("session/close", { session })).toEqual({});
  expect((await c.call("session/items", { session, limit: 5 })).items.length).toBeGreaterThan(0);
}, 60_000);

test("a turn goes on while no page is connected; then the session is closed and jade ends", async () => {
  const page = await real([{ say: "slow answer", delay: 1500 }], 700);
  const a = await page();
  await a.init();
  const { session } = await a.call("session/open");
  await a.call("session/submit", { session, text: "go" });
  a.drop();
  // 比 idleMs 长：在跑的不结束
  await sleep(1000);
  const b = await page();
  await b.init();
  await b.call("session/open", { resume: session });
  await b.next((m) => m.method === "item/add" && (m.params!.item as any).kind === "turn", "the end of the turn");
  expect(JSON.stringify(b.items())).toContain("slow answer");
  const pid = await readFile(path.join(process.env.JADE_HOME!, "state", "locks", session), "utf8");
  expect(pid).not.toBe("");
  b.drop();
  // 没有事做了：会话锁放开，别的 jade 能开它
  for (let i = 0; i < 100; i++) {
    if (!(await Bun.file(path.join(process.env.JADE_HOME!, "state", "locks", session)).exists())) return;
    await sleep(100);
  }
  throw new Error("the session was never closed");
}, 60_000);

test("a session a plugin started in the background keeps jade running and waits with its question for a page to open it", async () => {
  const page = await real([ASK, { say: "thanks" }], 400);
  const home = process.env.JADE_HOME!;
  await writeFile(path.join(home, "config.json"), JSON.stringify({ "jade/schedule": { checkSeconds: 0.1 } }));
  const a = await page();
  const { cwd } = await a.init();
  await createTask(new ScheduleStore(home), { prompt: "p", cron: "0 9 * * *", recurring: false, cwd }, new Date(2020, 0, 1));
  const last = async () => (await new ScheduleStore(home).list())[0]?.last?.session;
  while (!(await last())) await sleep(30);
  const session = (await last())!;
  // 页面没开它：对话、状态、提问都不给，只说会话列表变了（侧栏里要有它）
  await sleep(500);
  expect([...new Set(a.got.filter((m) => m.params?.session === session).map((m) => m.method))]).toEqual(["sessions/changed"]);
  a.drop();
  // 在等人回答：比 idleMs 久也不关
  await sleep(1000);
  const b = await page();
  await b.init();
  expect(await b.call("session/open", { resume: session })).toMatchObject({ session });
  const ask = await b.next((m) => m.method === "ui/ask", "the question");
  b.send({ id: ask.id, result: { answers: ["red"] } });
  await b.next((m) => m.method === "item/add" && (m.params!.item as any).kind === "turn", "the end of the turn");
  expect(JSON.stringify(b.items())).toContain("thanks");
}, 60_000);

/** 假的 jade --desktop：收到的每行记进日志；emit 请求让它原样发出一行 */
const FAKE = (log: string) => `const fs = require("node:fs");
const log = (x) => fs.appendFileSync(${JSON.stringify(log)}, x + "\\n");
log("start " + process.pid);
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let n = 0, rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  const lines = (rest + d).split("\\n");
  rest = lines.pop();
  for (const l of lines) {
    log(l);
    const m = JSON.parse(l);
    if (!m.method || m.id === undefined) continue;
    if (m.method === "emit") out(m.params);
    if (m.method === "slow") { setTimeout(() => out({ id: m.id, result: { echo: m.params } }), 200); continue; }
    if (m.method === "session/open") { out({ id: m.id, result: { session: m.params.resume ?? "s" + ++n, messages: 0 } }); continue; }
    out({ id: m.id, result: m.method === "initialize" ? { protocol: 4 } : { echo: m.params } });
  }
});
process.stdin.on("end", () => { log("end"); process.exit(0); });`;

async function fake(idleMs?: number) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jade-hub-"));
  tmp.push(dir);
  const log = path.join(dir, "log");
  await writeFile(path.join(dir, "fake.cjs"), FAKE(log));
  const page = await serve([path.join(dir, "fake.cjs")], dir, idleMs);
  const lines = async () => (await readFile(log, "utf8")).trim().split("\n");
  const methods = async () => (await lines()).filter((l) => l.startsWith("{")).map((l) => (JSON.parse(l) as Message).method);
  const starts = async () => (await lines()).filter((l) => l.startsWith("start")).length;
  return { page, lines, methods, starts };
}

test("requests from two pages with the same ids get their own replies; jade is initialized once", async () => {
  const { page, methods, starts } = await fake();
  const [a, b] = [await page(), await page()];
  // hub：这个 jade 进程的编号，两个页面拿到的一样
  const [one, two] = await Promise.all([a.init(), b.init()]);
  expect(one).toEqual({ protocol: 4, hub: expect.any(String) });
  expect(two).toEqual(one);
  const [x, y] = await Promise.all([a.call("slow", { from: "a" }), b.call("slow", { from: "b" })]);
  expect(x).toEqual({ echo: { from: "a" } });
  expect(y).toEqual({ echo: { from: "b" } });
  // 带着同一个 requestId 的提交只给 jade 一次，两次都有回复；编号不给 jade
  const submit = { session: "s", text: "go", requestId: "r1" };
  const replies = [await a.call("session/submit", submit), await b.call("session/submit", submit)];
  expect(replies[0]).toEqual({ echo: { session: "s", text: "go" } });
  expect(replies[1]).toEqual(replies[0]);
  expect((await methods()).filter((m) => m === "session/submit")).toHaveLength(1);
  expect((await methods()).filter((m) => m === "initialize")).toHaveLength(1);
  expect(await starts()).toBe(1);
});

test("a session's notices reach only the pages that have it open; its state is sent to a page that joins", async () => {
  const { page } = await fake();
  const [a, b] = [await page(), await page()];
  await a.init();
  await b.init();
  const { session } = await a.call("session/open");
  const emit = (method: string, params: object) => a.call("emit", { method, params: { session, ...params } });
  await emit("status", { plugin: "p", segment: { text: "one" } });
  await emit("status", { plugin: "gone", segment: { text: "x" } });
  await emit("status", { plugin: "gone" });
  await emit("job/add", { job: 1, title: "build", done: false });
  // 正在生成的回复：思考换成正式的了，正文合成一段，工具只留最新的
  await emit("delta", { kind: "thinking", part: 0, text: "hm" });
  await emit("delta", { kind: "text", part: 1, text: "hel" });
  await emit("delta", { kind: "text", part: 1, text: "lo" });
  await emit("delta", { kind: "tool", part: 2, text: "", name: "write", call: "write", chars: 0 });
  await emit("delta", { kind: "tool", part: 2, text: "", name: "write", call: "write(a)", chars: 9 });
  await emit("item/add", { item: { kind: "thinking", id: "k1", seq: 1, text: "hm" } });
  await b.call("ping");
  // 哪些会话开着（sessions/open）每一页都要知道，别的不给
  const notices = () => b.got.filter((m) => m.method && m.method !== "sessions/open");
  expect(notices()).toEqual([]);
  expect(b.got.findLast((m) => m.method === "sessions/open")?.params).toMatchObject({ sessions: [{ session, phase: "idle" }] });

  await b.call("session/open", { resume: session });
  await b.call("ping");
  const caught = notices().map((m) => [m.method, m.params]);
  expect(caught).toEqual([
    ["status", { session, plugin: "p", segment: { text: "one" } }],
    ["job/add", { session, job: 1, title: "build", done: false }],
    ["delta", { session, kind: "text", part: 1, text: "hello" }],
    ["delta", { session, kind: "tool", part: 2, text: "", name: "write", call: "write(a)", chars: 9 }],
  ]);

  // 几个工具同时在写，先开始的不一定先到：按名字去掉（和页面一样）
  await emit("delta", { kind: "tool", part: 3, text: "", name: "read", call: "read(b)", chars: 5 });
  await emit("item/add", { item: { kind: "tool", id: "t1", seq: 2, toolUseId: "t1", name: "read", state: "running" } });
  const c = await page();
  await c.init();
  await c.call("session/open", { resume: session });
  await c.call("ping");
  expect(c.got.filter((m) => m.method === "delta").map((m) => m.params!.name)).toEqual(["write"]);

  // 放回输入框的字只给最后动手的那一页
  await b.call("session/submit", { session, text: "hi" });
  await emit("draft/set", { text: "back" });
  await b.next((m) => m.method === "draft/set");
  await a.call("ping");
  expect(a.got.some((m) => m.method === "draft/set")).toBe(false);

  // /clear 换会话：两页都换过去，新会话之前到的状态两页都有
  await a.call("emit", { method: "status", params: { session: "new", plugin: "p", segment: { text: "two" } } });
  await a.call("emit", { method: "session/replaced", params: { session, next: { session: "new", messages: 0 } } });
  for (const p of [a, b]) {
    await p.next((m) => m.method === "session/replaced");
    await p.next((m) => m.method === "status" && m.params!.session === "new", "the new session's status");
  }
});

test("plugin events go to subscribers, and jade is unsubscribed only by the last one", async () => {
  const { page, methods } = await fake();
  const [a, b] = [await page(), await page()];
  const sub = { plugin: "p", service: "s@1" };
  await a.call("plugin/subscribe", sub);
  await a.call("emit", { method: "plugin/event", params: { ...sub, data: 1 } });
  await a.next((m) => m.method === "plugin/event");
  await b.call("plugin/subscribe", sub);
  expect(b.got.some((m) => m.method === "plugin/event")).toBe(false);
  await a.call("plugin/unsubscribe", sub);
  expect(await methods()).not.toContain("plugin/unsubscribe");
  await a.call("emit", { method: "plugin/event", params: { ...sub, data: 2 } });
  await b.next((m) => m.method === "plugin/event");
  // 断了的也算退订
  b.drop();
  for (let i = 0; i < 50 && !(await methods()).includes("plugin/unsubscribe"); i++) await sleep(50);
  expect(await methods()).toContain("plugin/unsubscribe");
});

test("window/conceal waits for every page, and a page that leaves does not block it", async () => {
  const { page, lines } = await fake();
  const [a, b] = [await page(), await page()];
  await b.call("ping");
  const answered = async () => (await lines()).some((l) => l.includes('"id":77') && l.includes('"result"'));
  await a.call("emit", { id: 77, method: "window/conceal", params: { on: true } });
  await b.next((m) => m.id === 77);
  a.send({ id: 77, result: {} });
  await a.call("ping");
  expect(await answered()).toBe(false);
  b.drop();
  for (let i = 0; i < 50 && !(await answered()); i++) await sleep(50);
  expect(await answered()).toBe(true);
});

test("$close from one page leaves jade to the others; a restart ends it for all, and a page that comes back waits for the old one", async () => {
  const { page, starts, lines } = await fake();
  const [a, b] = [await page(), await page()];
  await a.call("ping");
  await b.call("ping");
  a.ws.send('{"$close":true}');
  expect((await a.next((m) => m.$exit !== undefined)).$exit).toBe(0);
  await b.call("still here");
  expect(await starts()).toBe(1);

  const c = await page();
  c.ws.send('{"$close":"restart"}');
  // 旧的还在退出时就连上来、马上发请求
  const d = await page();
  expect(await d.call("early", { x: 1 })).toEqual({ echo: { x: 1 } });
  await b.next((m) => m.$exit !== undefined, "$exit on the other page");
  const log = (await lines()).filter((l) => !l.startsWith("{")).map((l) => l.split(" ")[0]);
  expect(log).toEqual(["start", "end", "start"]);

  // 只剩它一个、没有事在做：真的结束
  d.ws.send('{"$close":true}');
  await d.next((m) => m.$exit !== undefined);
  expect((await lines()).at(-1)).toBe("end");
});

test("jade stays while a session is busy and nobody is connected, and ends once it is idle", async () => {
  const { page, lines } = await fake(300);
  const a = await page();
  const { session } = await a.call("session/open");
  await a.call("emit", { method: "session/phase", params: { session, busy: "Working", queued: [] } });
  a.drop();
  await sleep(900);
  expect(await lines()).not.toContain("end");
  const b = await page();
  await b.call("session/open", { resume: session });
  await b.call("emit", { method: "session/phase", params: { session, queued: [] } });
  b.drop();
  for (let i = 0; i < 60 && !(await lines()).includes("end"); i++) await sleep(50);
  expect(await lines()).toContain("end");
});

test("what a page sends reaches jade as one line, and what is not a message does not reach it", async () => {
  const { page, lines } = await fake();
  const a = await page();
  await a.init();
  a.ws.send("not json");
  a.ws.send("[1]");
  // 夹着换行的：转过去还是一条
  a.ws.send(JSON.stringify({ jsonrpc: "2.0", method: "draft/changed", params: { text: "x" } }, null, 2));
  a.ws.send('{"jsonrpc":"2.0","id":1,"method":"session/list"}\n{"jsonrpc":"2.0","id":2,"method":"evil"}');
  await a.call("ping");
  const sent = (await lines()).slice(1);
  expect(sent.map((l) => (JSON.parse(l) as { method: string }).method)).toEqual(["initialize", "draft/changed", "ping"]);
});

/** 一个假的 jade：收到一行就回一条 20 MB 的通知；和假的页面连接，积压多少由测试说了算 */
async function stalled(dropMs: number) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "jade-hub-"));
  tmp.push(cwd);
  const file = path.join(cwd, "big.cjs");
  await writeFile(file, `process.stdin.on("data", () => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "x", params: { s: "y".repeat(20 * 1024 * 1024) } }) + "\\n")); process.stdin.on("end", () => process.exit(0));`);
  const hub = new Hub({ cwd, jade: { command: process.execPath, args: [file] }, onExit: () => {}, dropMs });
  const page = (holds: boolean) => {
    const ws = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      sent: 0,
      ended: false,
      send(line: string) {
        this.sent += line.length;
        if (holds) this.bufferedAmount += line.length;
      },
      ping() {},
      close() {},
      terminate() {
        this.ended = true;
      },
    });
    hub.attach(ws as unknown as WebSocket);
    return ws;
  };
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 1000 && !done(); i++) await sleep(10);
    expect(done()).toBe(true);
  };
  return { hub, page, until };
}

test("with two pages, one large message does not cut off the page it is sent to; a page that stays behind is", async () => {
  const { hub, page, until } = await stalled(700);
  try {
    const slow = page(true);
    const other = page(false);
    const big = 20 * 1024 * 1024;
    slow.emit("message", '{"method":"go"}', false);
    await until(() => slow.sent > big && other.sent > big);
    await sleep(100);
    expect(slow.ended).toBe(false);
    // 收完了：不再计时
    slow.bufferedAmount = 0;
    await sleep(1000);
    expect(slow.ended).toBe(false);
    // 一直收不下去
    slow.emit("message", '{"method":"go"}', false);
    await until(() => slow.ended);
    expect(other.ended).toBe(false);
  } finally {
    await hub.stop();
  }
});

test("with two pages, a page that is very far behind is cut off without waiting", async () => {
  const { hub, page, until } = await stalled(60_000);
  try {
    const slow = page(true);
    page(false);
    slow.bufferedAmount = 120 * 1024 * 1024;
    slow.emit("message", '{"method":"go"}', false);
    await until(() => slow.ended);
  } finally {
    await hub.stop();
  }
});
