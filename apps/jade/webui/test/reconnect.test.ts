// 和 jade --web 的连接断了以后（docs/design/remote.md 3.2）：真的 jade --web、真的 jade，窗口的状态（app.ts）经 socket.ts 连上去

import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { fileApi, startWebServer, type WebServer } from "../../plugins/webui/server.ts";
import { BIN, cleanup, desktop, type Step } from "../../test/desktop-harness.ts";
import { type AppOptions, createApp } from "../src/app.ts";
import type { Item } from "../src/protocol.ts";
import { sockets } from "../src/socket.ts";
import { emptySession, isNote, keyOf, putPage, refreshPage } from "../src/store.ts";

const HOME = process.env.JADE_HOME;
let tmp: string[] = [];
let servers: WebServer[] = [];
let apps: ReturnType<typeof createApp>[] = [];
afterEach(async () => {
  for (const a of apps) a.shutdown();
  apps = [];
  for (const s of servers) await s.close();
  servers = [];
  if (HOME === undefined) delete process.env.JADE_HOME;
  else process.env.JADE_HOME = HOME;
  for (const d of tmp) await rm(d, { recursive: true, force: true });
  tmp = [];
  await cleanup();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => unknown, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

async function web(script: Step[], idleMs?: number) {
  const d = await desktop(script);
  d.end();
  await d.exited;
  process.env.JADE_HOME = d.home;
  const ui = await mkdtemp(path.join(os.tmpdir(), "jade-reconnect-"));
  tmp.push(ui);
  await writeFile(path.join(ui, "web.html"), "<!doctype html>");
  const server = await startWebServer({ ui, port: 0, api: fileApi, jade: { command: process.execPath, args: [BIN] }, ...(idleMs !== undefined ? { idleMs } : {}) });
  servers.push(server);
  const token = new URL(server.url).searchParams.get("token")!;
  const ws = keyOf(d.cwd);
  /** 一个页面。online = false 时连不上；drop 断掉开着的连接；cut：发带这几个字的就断开；mute 是一条连接：发出去的都丢了，看上去还开着 */
  const page = (options: AppOptions = {}) => {
    const net = { online: true, stuck: undefined as string | undefined, heard: undefined as ((line: string) => void) | undefined, tries: 0, mute: undefined as WebSocket | undefined, cut: undefined as string | undefined, sent: [] as string[], open: [] as WebSocket[] };
    const { spawn, probe } = sockets({
      lost: () => "lost",
      pongMs: 200,
      staleMs: 100,
      open(cwd) {
        net.tries++;
        const base = net.stuck ?? `127.0.0.1:${net.online ? server.port : 1}`;
        // 浏览器自己带 Origin；Bun 的要给
        const Socket = WebSocket as unknown as new (url: string, o: object) => WebSocket;
        const s = new Socket(`ws://${base}/ws?cwd=${encodeURIComponent(cwd)}`, { protocols: ["jade", `bearer.${token}`], headers: { Origin: `http://${base}` } });
        const send = s.send.bind(s);
        s.send = (data: string) => {
          net.sent.push(data);
          // 发这一条时断了，对面没有收到
          if (net.cut && data.includes(net.cut)) return (s as unknown as { terminate(): void }).terminate();
          if (net.mute !== s) send(data);
        };
        s.addEventListener("message", (e) => net.heard?.(String(e.data)));
        net.open.push(s);
        return s;
      },
    });
    const app = createApp(spawn, { client: { name: "test", version: "0" }, retryMs: 50, ...options });
    apps.push(app);
    const drop = () => {
      for (const s of net.open.splice(0)) (s as unknown as { terminate(): void }).terminate();
    };
    return { app, net, drop, probe, w: () => app.state.workspaces[ws]!, s: () => app.state.sessions[app.state.current!]! };
  };
  return { cwd: d.cwd, ws, page };
}

const texts = (items: readonly Item[], kind: string) => items.filter((i) => i.kind === kind).length;
const ids = (items: readonly Item[]) => items.filter((i) => !isNote(i)).map((i) => i.id);

test("a lost connection keeps the session, and what happened meanwhile is there after it reconnects, once each", async () => {
  const { cwd, ws, page } = await web([{ say: "first" }, { say: "second", delay: 600 }]);
  const p = page();
  await p.app.addFolder(cwd);
  await p.app.submit("one");
  await until(() => texts(p.s().items, "turn") === 1, "the first turn");
  const id = p.app.state.current!;

  await p.app.submit("two");
  await until(() => p.s().busy, "the second turn to run");
  p.net.online = false;
  p.drop();
  await until(() => p.w().lost, "the lost connection");
  expect(p.app.state.current).toBe(id);
  expect(p.w().process).toBe("ready");
  // 断着的时候不能发，说明白；发的字由输入框留着
  expect(await p.app.submit("three")).toBe(false);
  expect(p.app.state.toasts.at(-1)!.message).toContain("reconnects by itself");
  // 第二轮在断线时跑完
  await sleep(1200);
  expect(p.net.tries).toBeGreaterThan(2);
  p.net.online = true;
  p.app.wake();
  await until(() => !p.w().lost, "the reconnection");
  expect(p.app.state.current).toBe(id);
  await until(() => texts(p.s().items, "turn") === 2 && !p.s().busy, "the turn that ended meanwhile");
  expect(p.s().delta).toBeUndefined();
  const now = ids(p.s().items);
  expect(new Set(now).size).toBe(now.length);

  // 和重新打开的一样：不缺、不多、顺序对
  const other = page();
  await other.app.addFolder(cwd);
  await other.app.openSession(ws, id);
  expect(now).toEqual(ids(other.s().items));
}, 30_000);

test("a question is asked again after reconnecting, and its answer counts", async () => {
  const { cwd, page } = await web([{ tool: { name: "ask_user", input: { questions: [{ question: "Which one?", options: [{ label: "red" }, { label: "blue" }] }] } } }, { say: "done" }]);
  const p = page();
  await p.app.addFolder(cwd);
  await p.app.submit("go");
  await until(() => p.app.state.dialogs.length === 1, "the question");
  // 几毫秒就重新问了，等不到"收起来了"的那一刻：看是不是换了一个
  const { key } = p.app.state.dialogs[0]!;
  p.drop();
  await until(() => p.app.state.dialogs.length === 1 && p.app.state.dialogs[0]!.key !== key && !p.w().lost, "the question again");
  p.app.answer(p.app.state.dialogs[0]!.key, ["blue"]);
  await until(() => texts(p.s().items, "turn") === 1, "the end of the turn");
  expect(JSON.stringify(p.s().items)).toContain("blue");
}, 30_000);

test("a message whose reply was lost is sent again with the same id, and jade runs it once", async () => {
  const { cwd, page } = await web([{ say: "first" }, { say: "second" }, { say: "third" }]);
  const p = page();
  await p.app.addFolder(cwd);
  await p.app.submit("one");
  await until(() => texts(p.s().items, "turn") === 1, "the first turn");
  // jade 收到了，回复没到
  p.net.open[0]!.onmessage = null;
  const sending = p.app.submit("two");
  await sleep(500);
  p.drop();
  expect(await sending).toBe(true);
  const submits = p.net.sent.filter((l) => l.includes('"session/submit"') && l.includes('"two"')).map((l) => JSON.parse(l).params.requestId);
  expect(submits).toHaveLength(2);
  expect(new Set(submits).size).toBe(1);
  await until(() => texts(p.s().items, "turn") === 2, "the second turn");
  await sleep(300);
  expect(texts(p.s().items, "user")).toBe(2);

  // 没到 jade 的（连接已经断了、看上去还开着）：重连后送到，也只有一次
  p.net.mute = p.net.open.at(-1);
  const next = p.app.submit("three");
  await sleep(100);
  p.probe();
  await until(() => p.net.open.length > 1, "the probe to notice");
  expect(await next).toBe(true);
  await until(() => texts(p.s().items, "turn") === 3, "the third turn");
  expect(texts(p.s().items, "user")).toBe(3);
}, 30_000);

test("restarting the workspace on one page: the other one reconnects to the new jade by itself", async () => {
  const { cwd, ws, page } = await web([{ say: "first" }, { say: "second" }]);
  const a = page();
  await a.app.addFolder(cwd);
  await a.app.submit("one");
  await until(() => texts(a.s().items, "turn") === 1, "the first turn");
  const id = a.app.state.current!;
  const b = page();
  await b.app.addFolder(cwd);
  await b.app.openSession(ws, id);
  const hub = b.w().info!.hub;
  expect(hub).toBeString();
  expect(await a.app.restartWorkspace(ws)).toBe(true);
  await until(() => b.w().info!.hub !== hub && !b.w().lost, "the other page to reconnect");
  expect(b.app.state.current).toBe(id);
  expect(texts(b.s().items, "turn")).toBe(1);
  await b.app.submit("two");
  await until(() => texts(a.s().items, "turn") === 2, "the turn on the first page");
}, 30_000);

test("an empty session that ended meanwhile is replaced by a new one that takes over its draft", async () => {
  const { cwd, ws, page } = await web([{ say: "first" }], 200);
  const p = page();
  await p.app.addFolder(cwd);
  await p.app.newSession(ws);
  const id = p.app.state.current!;
  const hub = p.w().info!.hub;
  p.net.online = false;
  p.drop();
  // jade 没事做，结束了
  await sleep(1500);
  p.net.online = true;
  p.app.wake();
  await until(() => p.w().lost === undefined, "the reconnection");
  expect(p.w().info!.hub).not.toBe(hub);
  const now = p.s();
  expect(now).toBeDefined();
  expect(now.id === id ? id : now.was).toBe(id);
  expect(await p.app.submit("one")).toBe(true);
  await until(() => texts(p.s().items, "turn") === 1, "the turn");
}, 30_000);

test("when the token is no longer valid it stops trying and says why; leaving a folder stops it too", async () => {
  const { cwd, ws, page } = await web([]);
  const p = page({ refused: async () => "open the new address" });
  await p.app.addFolder(cwd);
  p.net.online = false;
  p.drop();
  await until(() => p.w().process === "failed", "it to give up");
  expect(p.w()).toMatchObject({ failure: "open the new address" });
  expect(p.w().lost).toBeUndefined();

  const q = page();
  await q.app.addFolder(cwd);
  q.net.online = false;
  q.drop();
  await until(() => q.w().lost, "the lost connection");
  q.app.shutdown();
  await sleep(100);
  const { tries } = q.net;
  await sleep(500);
  expect(q.net.tries).toBe(tries);
  expect(q.app.state.workspaces[ws]?.lost).toBeUndefined();
}, 30_000);

test("asking to retry while an attempt is under way: the next one follows at once", async () => {
  const { cwd, page } = await web([]);
  const p = page({ retryMs: 20_000 });
  await p.app.addFolder(cwd);
  const { tries } = p.net;
  p.net.online = false;
  p.drop();
  await until(() => p.net.tries === tries + 1, "the first attempt");
  p.net.online = true;
  p.app.wake();
  await until(() => !p.w().lost, "the reconnection", 8_000);
}, 30_000);

test("the latest page after reconnecting: it wins where it overlaps, and a gap is not hidden", () => {
  const say = (seq: number, text = `${seq}`) => ({ id: `a${seq}`, kind: "assistant", seq, text }) as unknown as Item;
  const s = emptySession("s", "w");
  putPage(s, [say(1), say(2), say(3)], false, false);
  // 3 改了，4 是新的；5 是取这一页时刚到的
  putPage(s, [say(5)], false, false);
  // 变了的（a3）取过的完整内容旧了，没变的留着
  const same = s.items.find((i) => i.id === "a2")!;
  for (const id of ["a1", "a2", "a3"]) s.details[id] = {} as never;
  refreshPage(s, [same, say(3, "new"), say(4)], true);
  expect(ids(s.items)).toEqual(["a1", "a2", "a3", "a4", "a5"]);
  expect(Object.keys(s.details)).toEqual(["a1", "a2"]);
  expect(s.items[2]).toMatchObject({ text: "new" });
  expect(s.more).toBe(false);
  // 接不上：更早的不留，往上翻再取
  refreshPage(s, [say(80), say(81)], true);
  expect(ids(s.items)).toEqual(["a80", "a81"]);
  expect(s.more).toBe(true);
});

test("a session started in one folder shows up at once on a page that only has another folder open", async () => {
  const { cwd, page } = await web([{ say: "first" }]);
  const other = await mkdtemp(path.join(os.tmpdir(), "jade-other-"));
  tmp.push(other);
  const phone = page();
  const pc = page();
  await pc.app.addFolder(other);
  await phone.app.addFolder(cwd);
  expect(pc.app.state.workspaces[keyOf(cwd)]?.sessions ?? []).toEqual([]);
  await phone.app.submit("from the phone");
  await until(() => pc.app.state.workspaces[keyOf(cwd)]?.sessions.some((s) => s.title === "from the phone"), "the session on the other page");
}, 30_000);

test("a session opened, run and closed on one device is marked the same on the other, also from another folder", async () => {
  const { cwd, page } = await web([{ say: "first" }, { tool: { name: "write_file", input: { path: "a.txt", content: "x" } } }, { say: "done" }]);
  const other = await mkdtemp(path.join(os.tmpdir(), "jade-other-"));
  tmp.push(other);
  const phone = page();
  await phone.app.addFolder(cwd);
  await phone.app.submit("hello");
  const id = phone.app.state.current!;
  await until(() => texts(phone.s().items, "assistant") === 1 && !phone.s().busy, "the answer");

  // 后来才打开的页面，看的是别的文件夹
  const pc = page();
  await pc.app.addFolder(other);
  const seen = () => pc.app.state.live[id];
  await until(() => seen()?.phase === "idle", "the open session");
  expect(seen()!.ws).toBe(keyOf(cwd));

  await phone.app.submit("write it");
  await until(() => seen()?.phase === "attention", "the question to show on the other device");
  await phone.app.closeSession(id);
  await until(() => !seen(), "the closed session");

  // 恢复旧会话：标题跟着来，列表里没有它也列得出来
  await phone.app.openSession(keyOf(cwd), id);
  await until(() => seen()?.title === "hello", "the resumed session with its title");
}, 30_000);

test("reconnecting sends again only the items that changed, and the conversation is the same as before", async () => {
  const { cwd, page } = await web([{ say: "first" }, { say: "second" }]);
  const p = page();
  await p.app.addFolder(cwd);
  await p.app.submit("one");
  await until(() => texts(p.s().items, "turn") === 1 && !p.s().busy, "the first turn");
  // 第一次：手里的是通知来的；之后手里的就是日志算出来的
  for (let i = 0; i < 2; i++) {
    const { tries } = p.net;
    p.drop();
    // 重连可能比看一眼的间隔还快：数连了几次
    await until(() => p.net.tries > tries && !p.w().lost, "the reconnection");
  }
  const before = JSON.stringify(p.s().items);
  const sent = p.net.sent.length;
  let got = "";
  p.net.heard = (line) => (got += line);
  const { tries } = p.net;
  p.drop();
  await until(() => p.net.tries > tries && !p.w().lost, "the reconnection");
  const asked = p.net.sent.slice(sent).map((l) => JSON.parse(l)).find((m) => m.method === "session/items");
  expect(Object.keys(asked.params.known).length).toBeGreaterThanOrEqual(3);
  expect(got).toContain('"same":true');
  expect(got).not.toContain('"text":"first');
  expect(JSON.stringify(p.s().items)).toBe(before);
}, 30_000);

test("in the background it waits instead of trying, and starts at once when it is back", async () => {
  const { cwd, page } = await web([]);
  let hidden = false;
  const p = page({ idle: () => hidden });
  await p.app.addFolder(cwd);
  hidden = true;
  const { tries } = p.net;
  p.drop();
  await until(() => p.w().lost, "the lost connection");
  await sleep(400);
  expect(p.net.tries).toBe(tries);
  hidden = false;
  p.app.wake();
  await until(() => !p.w().lost, "the reconnection", 5_000);
}, 30_000);

test("an attempt that hangs is given up when the page is back, without asking whether the token is still good", async () => {
  const { cwd, page } = await web([]);
  let asked = 0;
  const p = page({ refused: async () => void asked++ });
  await p.app.addFolder(cwd);
  // 收下连接、什么也不回
  const hole = createServer(() => {});
  await new Promise<void>((r) => hole.listen(0, "127.0.0.1", r));
  try {
    p.net.stuck = `127.0.0.1:${(hole.address() as AddressInfo).port}`;
    const { tries } = p.net;
    p.drop();
    await until(() => p.net.tries > tries, "the hanging attempt");
    await sleep(200);
    p.net.stuck = undefined;
    p.app.wake();
    p.probe();
    await until(() => !p.w().lost, "the reconnection", 5_000);
    expect(asked).toBe(0);
  } finally {
    hole.close();
  }
}, 30_000);

test("a message that breaks the connection every time is not sent forever, and says which session it was for", async () => {
  const { cwd, page } = await web([{ say: "first" }]);
  const p = page();
  await p.app.addFolder(cwd);
  await p.app.submit("one");
  await until(() => texts(p.s().items, "turn") === 1, "the first turn");
  const id = p.app.state.current!;
  p.net.cut = '"two"';
  let to: string | undefined;
  expect(await p.app.submit("two", [], (s) => (to = s))).toBe(false);
  expect(to).toBe(id);
  expect(p.net.sent.filter((l) => l.includes('"two"'))).toHaveLength(3);
  expect(p.app.draftHome(id, undefined)).toBe(id);
}, 30_000);

test("restarting asks first when another device has work running in the same workspace", async () => {
  const { cwd, ws, page } = await web([{ tool: { name: "ask_user", input: { questions: [{ question: "Which one?", options: [{ label: "red" }, { label: "blue" }] }] } } }]);
  const phone = page();
  await phone.app.addFolder(cwd);
  const pc = page();
  await pc.app.addFolder(cwd);
  await phone.app.submit("go");
  const id = phone.app.state.current!;
  await until(() => pc.app.state.live[id]?.phase === "attention", "the other device's session");
  expect(pc.app.state.sessions[id]).toBeUndefined();
  const hub = pc.w().info!.hub;
  const restarting = pc.app.restartWorkspace(ws);
  await until(() => pc.app.state.dialogs.length === 1, "the question before restarting");
  pc.app.answer(pc.app.state.dialogs[0]!.key, "cancel");
  expect(await restarting).toBe(false);
  expect(pc.w().info!.hub).toBe(hub);
}, 30_000);

test("a session left open by a page that is gone can be deleted through another workspace's jade", async () => {
  const { cwd, ws, page } = await web([{ say: "first" }]);
  const other = await mkdtemp(path.join(os.tmpdir(), "jade-other-"));
  tmp.push(other);
  const phone = page();
  const pc = page();
  await pc.app.addFolder(other);
  await phone.app.addFolder(cwd);
  await phone.app.submit("hello");
  const id = phone.app.state.current!;
  await until(() => texts(phone.s().items, "turn") === 1 && !phone.s().busy, "the turn");
  phone.net.online = false;
  phone.drop();
  await until(() => pc.w()?.sessions.some((s) => s.id === id), "the session in the list");
  expect(pc.app.state.live[id]?.phase).toBe("idle");
  const deleting = pc.app.deleteSession(ws, id);
  await until(() => pc.app.state.dialogs.length === 1, "the confirmation");
  pc.app.answer(pc.app.state.dialogs[0]!.key, "delete");
  await deleting;
  expect(pc.app.state.toasts).toEqual([]);
  // 文件夹里没有别的会话了：整个不再列
  expect(pc.w()?.sessions.some((s) => s.id === id) ?? false).toBe(false);
}, 30_000);

test("a page that let go of its last jade does not keep marking other devices' sessions", async () => {
  const { cwd, page } = await web([{ say: "first" }]);
  const other = await mkdtemp(path.join(os.tmpdir(), "jade-other-"));
  tmp.push(other);
  const phone = page();
  await phone.app.addFolder(cwd);
  await phone.app.submit("hello");
  const id = phone.app.state.current!;
  const pc = page({ idleMs: 500 });
  await pc.app.addFolder(other);
  await until(() => pc.app.state.live[id], "the open session");
  await until(() => !pc.app.running().length, "the idle page to let go");
  expect(pc.app.state.live).toEqual({});
}, 30_000);
