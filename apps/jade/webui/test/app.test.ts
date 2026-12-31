// 外壳的控制器（app.ts）对着真的 jade --desktop：不经窗口，管道换成 Node 的子进程，模型换成按脚本回复的插件（同 apps/jade/test/desktop.test.ts）

import { afterEach, expect, test } from "bun:test";
import { spawn as spawnChild } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApp, type Storage } from "../src/app.ts";
import { drafts } from "../src/drafts.ts";
import { saveDraft } from "../src/resume.ts";
import { dayKey } from "../../plugins/activity/heatmap.ts";
import { putSteps, type TraceState } from "../../plugins/trace/steps.ts";
import type { Step as TraceStep, StepDetails, TraceUpdate } from "../../plugins/trace/types.ts";
import type { Spawn } from "../src/jade.ts";
import { PROTOCOL } from "../src/protocol.ts";
import { slots } from "../src/slots.ts";
import { isNote, keyOf, shownWorkspaces } from "../src/store.ts";

const BIN = path.resolve(import.meta.dir, "../../bin/jade.js");

const FAKE_MODEL = `import { readFileSync } from "node:fs";
const script = JSON.parse(readFileSync(new URL("./script.json", import.meta.url), "utf8"));
// 子 Agent（prompt 里有 [child] 的会话）按 child.json 回复
const childScript = JSON.parse(readFileSync(new URL("./child.json", import.meta.url), "utf8"));
const origin = { by: "model", provider: "scripted", model: "s1" };
const provider = {
  id: "scripted",
  async complete(req) {
    const n = req.messages.filter((m) => m.role === "assistant").length;
    const first = (req.messages[0]?.content ?? []).map((b) => b.text ?? "").join("");
    const next = (first.includes("[child]") ? childScript : script)[n];
    if (!next) throw new Error("script exhausted");
    await new Promise((r) => setTimeout(r, next.delay ?? 0));
    if (next.tool) return { model: "s1", stopReason: "tool_use", content: [{ kind: "tool_use", id: "call" + n, name: next.tool.name, input: next.tool.input, origin, trust: "trusted" }] };
    return { model: "s1", stopReason: "end", content: [{ kind: "text", text: next.say, origin, trust: "trusted" }] };
  },
};
// 保存过的模型：两个服务，s1 是当前的；s3 能设思考力度
const now = { group: "A", name: "s1" };
const efforts = {};
const watchers = new Set();
const catalog = async () => [
  { name: "A", models: [{ name: "s1", ...(now.name === "s1" ? { current: true } : {}) }] },
  { name: "B", models: [{ name: "s3", ...(now.name === "s3" ? { current: true } : {}), efforts: ["low", "high"], defaultEffort: "high", ...(efforts.s3 ? { effort: efforts.s3 } : {}) }] },
];
export default { process(ctx) {
  ctx.provide("provider@1", provider);
  ctx.provide("models@1", {
    current: () => ({ kind: "scripted", model: now.name, via: "a script", contextWindow: 100000, vision: true, ...(efforts[now.name] ? { effort: efforts[now.name] } : {}) }),
    complete: provider.complete,
    list: async () => ["s1", "s2"],
    saved: async () => ["s1", "s3"],
    options: async () => ({ current: now.name, saved: ["s1", "s3"], groups: await catalog() }),
    catalog,
    async choose(group, name) {
      if (!(await catalog()).some((g) => g.name === group && g.models.some((m) => m.name === name))) throw new Error("no saved model " + name + " in " + group);
      Object.assign(now, { group, name });
      for (const fn of watchers) fn();
    },
    async setEffort(group, name, effort) {
      if (effort !== undefined && !["low", "high"].includes(effort)) throw new Error("reasoning effort must be one of low, high");
      if (effort === undefined) delete efforts[name];
      else efforts[name] = effort;
      for (const fn of watchers) fn();
    },
    subscribe(fn) {
      watchers.add(fn);
      return () => watchers.delete(fn);
    },
    // 设置里的"模型"页：服务记在内存里
    async services() {
      return services;
    },
    async saveService(edit) {
      if (!edit.models.length) throw new Error("add at least one model");
      const { apiKey, id, ...rest } = edit;
      const next = { ...rest, id: id ?? "svc" + (services.length + 1), label: rest.name ?? rest.kind, hasKey: Boolean(apiKey), current: false };
      services = [...services.filter((x) => x.id !== next.id), next];
      return next.id;
    },
    async deleteService(id) {
      services = services.filter((x) => x.id !== id);
    },
    async fetchModelList(service) {
      if (!service.apiKey) throw new Error("could not fetch the model list: HTTP 401");
      return ["m1", "m2"];
    },
    async listService(service) {
      if (!service.apiKey) throw new Error("could not fetch the model list: HTTP 401");
      return [{ name: "m1", contextWindow: 128000, maxTokens: 8192 }, { name: "m2" }];
    },
  });
} };
let services = [];`;

let tmp: string[] = [];
let stops: (() => void)[] = [];
afterEach(async () => {
  for (const stop of stops) stop();
  stops = [];
  await new Promise((r) => setTimeout(r, 300));
  for (const d of tmp) await rm(d, { recursive: true, force: true }).catch(() => {});
  tmp = [];
});

type Step = { say: string; delay?: number } | { tool: { name: string; input: unknown }; delay?: number };

/** 一个 JADE_HOME（装着假模型）、一个工作目录，和在里面起 jade 的 Spawn */
async function setup(script: Step[], childScript: Step[] = []) {
  const home = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), "jade-home-")));
  const cwd = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), "jade-cwd-")));
  tmp.push(home, cwd);
  // 不读本机 ~/.claude/CLAUDE.md：读到了会多一条 print 项（同 apps/jade/test/scripted-ui.ts）
  await writeFile(path.join(home, "config.json"), JSON.stringify({ "jade/prompts": { claudeInstructions: false } }));
  const dir = path.join(home, "plugins", "fake-model");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "plugin.json"), JSON.stringify({ id: "test/fake-model", version: "1.0.0", api: "^2", entry: "index.mjs", provides: ["provider@1", "models@1"], exposes: { "models@1": ["options", "choose", "setEffort", "services", "saveService", "deleteService", "listService", "subscribe"] }, optional: ["ui@1"], replaces: ["jade/models"] }));
  await writeFile(path.join(dir, "index.mjs"), FAKE_MODEL);
  await writeFile(path.join(dir, "script.json"), JSON.stringify(script));
  await writeFile(path.join(dir, "child.json"), JSON.stringify(childScript));
  const spawn: Spawn = async (where, on) => {
    // bun test 自己按 UTC 跑：给 jade 同一个时区，按天数的（activity）两边才对得上（同 apps/jade/test/desktop.test.ts）
    const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const child = spawnChild(process.execPath, [BIN, "--desktop"], { cwd: where, env: { ...process.env, TZ, JADE_HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
    let buf = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      buf += d;
      for (let i = buf.indexOf("\n"); i !== -1; i = buf.indexOf("\n")) {
        on.line(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.on("data", (d) => (stderr += d));
    child.on("exit", (code) => on.exit(code, stderr.trim()));
    const close = () => child.stdin.end();
    stops.push(close);
    return { write: (line) => void child.stdin.write(line), close };
  };
  /** 同一个 JADE_HOME 下的另一个工作目录 */
  const folder = async () => {
    const d = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), "jade-cwd-")));
    tmp.push(d);
    return d;
  };
  return { cwd, spawn, folder, home };
}

/** 等到 check 成立 */
async function until(check: () => unknown, what: string, ms = 20_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** 经 plugin/call 调用一个工作区里提供 service 的插件（界面自己不按服务名调插件，只有测试这样找） */
const serviceCall = <T = unknown>(app: ReturnType<typeof createApp>, ws: string, service: string, method: string, args: unknown[] = []) =>
  app.pluginCall<T>(app.provider(ws, service)!, service, method, args, app.state.workspaces[ws]!.cwd);

test("a message runs through the window's state: the approval is a dialog, the write a card, the turn lists its changes; the session resumes", async () => {
  const { cwd, spawn } = await setup([{ tool: { name: "write_file", input: { path: "a.txt", content: "one\ntwo\n" } } }, { say: "**written**" }]);
  const app = createApp(spawn, { client: { name: "test", version: "0" } });
  await app.addFolder(cwd);
  const ws = keyOf(cwd);
  const w = () => app.state.workspaces[ws]!;
  expect(w().process).toBe("ready");
  expect(w().info).toMatchObject({ protocol: PROTOCOL, cwd, services: { undo: true } });
  // 模型归 jade/models 的浏览器一半（经 plugin/call、plugin/event），握手不再带
  expect(w().info).not.toHaveProperty("model");

  // 没有会话时发消息：先开一个
  await app.submit("write it");
  const id = app.state.current!;
  expect(id).toBeDefined();
  await until(() => app.state.dialogs.length > 0, "the approval");
  const dialog = app.state.dialogs[0]!;
  expect(dialog).toMatchObject({ session: id, kind: "select", params: { title: "Allow write_file?" } });
  await until(() => app.state.sessions[id]?.attention, "attention");
  app.answer(dialog.key, "once");

  const s = () => app.state.sessions[id]!;
  await until(() => s().items.some((i) => i.kind === "turn" && i.changes), "the turn's changes");
  expect(app.state.dialogs).toEqual([]);
  expect(s().attention).toBe(false);
  // 系统提示词在第一次请求处，回复之前；第二次请求它没变，不再有
  expect(s().items.map((i) => i.kind)).toEqual(["user", "system", "tool", "assistant", "turn"]);
  const items = () => s().items.filter((i) => !isNote(i));
  expect(items()[1]).toMatchObject({ name: "write_file", state: "done", card: [{ type: "diff", path: "a.txt", added: 2 }] });
  expect(items()[3]).toMatchObject({ changes: [{ path: "a.txt", status: "added", added: 2, removed: 0 }] });
  expect(await readFile(path.join(cwd, "a.txt"), "utf8")).toBe("one\ntwo\n");
  // 一轮结束后侧栏的列表有了它
  await until(() => w().sessions.some((x) => x.id === id), "the session in the list");
  expect(w().sessions.find((x) => x.id === id)?.title).toBe("write it");
  // 侧栏里改名：列表和开着的会话都换成新名字；清空回到第一条消息
  await app.renameSession(ws, id, "  Named   here ");
  expect(w().sessions.find((x) => x.id === id)).toMatchObject({ title: "Named here", titledBy: "user" });
  expect(s().title).toBe("Named here");
  await app.renameSession(ws, id, "");
  expect(w().sessions.find((x) => x.id === id)?.title).toBe("write it");
  expect(s().title).toBe("write it");

  // 点改了的文件：没有看改动的插件 tab 时在右栏预览这个文件；有时（jade/undo 的 turnChanges）打开审阅，diff 由它经 undo@1.turnDiff 取
  const turn = items()[3]!.id;
  app.openReview(id, turn, "a.txt");
  expect(app.state.review).toBeUndefined();
  const off = slots.addPanel({ id: "jade/undo", layer: "bundled" }, { id: "changes", title: "Changes", turnChanges: true, render: () => {} });
  app.openReview(id, turn, "a.txt");
  expect(app.state.review).toMatchObject({ session: id, turn, path: "a.txt", changes: [{ path: "a.txt" }] });
  const turnDiff = (t: string, file?: string) => app.pluginCall<{ files: { patch?: string }[] }>("jade/undo", "undo@1", "turnDiff", [id, t, ...(file ? [file] : [])]);
  expect((await turnDiff(turn, "a.txt")).files[0]!.patch).toContain("+one\n+two");
  // 这一轮没改的文件：说明原因（不用 expect(...).rejects：Bun 在这里等不到它结束）
  expect(await turnDiff(turn, "nope.txt").then(() => "resolved", (e: unknown) => String(e))).toContain("did not change");

  // 展开工具卡片：取来没随项发的内容（卡片本身是完整的，不再发）
  expect(items()[1]).toMatchObject({ more: true });
  await app.details(id, items()[1]!.id);
  expect(s().details[items()[1]!.id]?.details).toBeDefined();

  // 关掉再从侧栏打开：取回最近的一页
  await app.closeSession(id);
  expect(app.state.sessions[id]).toBeUndefined();
  expect(app.state.review).toBeUndefined();
  await app.openSession(ws, id);
  expect(app.state.current).toBe(id);
  // 加载说明（loaded instructions）是一行说明，不是提示
  expect(items().map((i) => i.kind)).toEqual(["user", "tool", "assistant", "turn"]);
  expect(items()[3]).toMatchObject({ changes: [{ path: "a.txt" }] });
  // 恢复的会话也能审阅（jade/undo 从日志找出这一轮的调用）
  app.openReview(id, items()[3]!.id, "a.txt");
  expect(app.state.review).toMatchObject({ path: "a.txt", changes: [{ path: "a.txt" }] });
  expect((await turnDiff(items()[3]!.id, "a.txt")).files[0]!.patch).toContain("+one\n+two");
  off();
  app.shutdown();
}, 60_000);

test("a session that finishes while another one is open is unread until it is looked at", async () => {
  const { cwd, spawn } = await setup([{ say: "done", delay: 1500 }]);
  const app = createApp(spawn, { client: { name: "test", version: "0" } });
  await app.addFolder(cwd);
  const ws = keyOf(cwd);
  await app.submit("go");
  const first = app.state.current!;
  const second = (await app.newSession(ws))!;
  expect(app.state.current).toBe(second);
  await until(() => app.state.unread[first], "the first session to be unread");
  expect(app.state.unread[second]).toBeUndefined();
  await app.openSession(ws, first);
  expect(app.state.unread).toEqual({});
});

test("a session that finishes under a plugin's page is unread until the page is closed", async () => {
  const { cwd, spawn } = await setup([{ say: "done", delay: 500 }]);
  const app = createApp(spawn, { client: { name: "test", version: "0" } });
  await app.addFolder(cwd);
  await app.submit("go");
  const id = app.state.current!;
  app.showPage("schedules");
  await until(() => app.state.unread[id], "the session to be unread");
  app.showPage(undefined);
  expect(app.state.unread).toEqual({});
  app.shutdown();
});

test("the instructions a new session loads are a line in its conversation, not a toast, though jade says so before session/open answers", async () => {
  const { cwd, spawn } = await setup([{ say: "hi" }]);
  await writeFile(path.join(cwd, "AGENTS.md"), "Be brief.\n");
  const app = createApp(spawn, { client: { name: "test", version: "0" } });
  await app.addFolder(cwd);
  const id = (await app.newSession())!;
  const lines = app.state.sessions[id]!.items.filter((i) => i.kind === "print").map((i) => (i.kind === "print" ? i.text : ""));
  expect(lines).toEqual([expect.stringMatching(/^loaded instructions: .*AGENTS\.md/)]);
  expect(app.state.toasts.filter((t) => t.message.includes("loaded instructions"))).toEqual([]);
  app.shutdown();
}, 60_000);

test("ask_user's questions come together as one ui/ask, shown in the session, and the answers go back to the model", async () => {
  const questions = [
    { question: "Which database?", header: "Database", options: [{ label: "SQLite", description: "one file" }, { label: "Postgres" }] },
    { question: "Which cache?", options: [{ label: "None" }, { label: "Redis" }] },
  ];
  const { cwd, spawn } = await setup([{ tool: { name: "ask_user", input: { questions } } }, { say: "noted" }]);
  const app = createApp(spawn, { client: { name: "test", version: "0" } });
  await app.addFolder(cwd);
  await app.submit("set it up");
  const id = app.state.current!;
  await until(() => app.state.dialogs.length > 0, "the questions");
  const d = app.state.dialogs[0]!;
  expect(d).toMatchObject({ session: id, kind: "ask", params: { session: id, questions } });
  await until(() => app.state.sessions[id]?.attention, "attention");
  app.answer(d.key, ["Postgres", "a queue"]);
  const s = () => app.state.sessions[id]!;
  await until(() => s().items.some((i) => i.kind === "turn"), "the end of the turn");
  expect(app.state.dialogs).toEqual([]);
  expect(s().attention).toBe(false);
  const tool = s().items.find((i) => i.kind === "tool") as { name: string; state: string; result?: unknown } | undefined;
  expect(tool).toMatchObject({ name: "ask_user", state: "done" });
  expect(JSON.stringify(tool)).toContain("Postgres · a queue");
  // 对话里画成用户那一边的问答气泡
  expect(tool).toMatchObject({ card: [{ type: "answers", answers: [{ question: "Which database?", header: "Database", answer: "Postgres" }, { question: "Which cache?", answer: "a queue" }] }] });
});

test("each folder has its own jade; the sidebar comes from the session index; an idle folder's jade stops; folders are remembered", async () => {
  const { cwd: a, spawn, folder } = await setup([{ say: "hello" }]);
  const b = await folder();
  let saved: string[] = [];
  const storage: Storage = { folders: () => saved, setFolders: (f) => void (saved = f) };
  const idleMs = 10 * 60 * 1000;
  const app = createApp(spawn, { storage, idleMs });
  await app.boot();
  expect(app.state.workspaces).toEqual({});

  await app.addFolder(a);
  await app.addFolder(b);
  const [wa, wb] = [keyOf(a), keyOf(b)];
  expect(app.running().sort()).toEqual([wa, wb].sort());
  expect(saved).toEqual([a, b]);
  expect(app.state.folders).toEqual([wa, wb]);
  expect(app.state.selected).toBe(wb);

  // 在 a 里说一句：它进了索引，侧栏在 a 下面列出来
  const id = (await app.newSession(wa))!;
  expect(app.state.sessions[id]?.ws).toBe(wa);
  await app.submit("hi");
  await until(() => app.state.workspaces[wa]!.sessions.some((x) => x.id === id), "the session under its folder");
  expect(app.state.workspaces[wb]!.sessions).toEqual([]);

  // b 没有会话开着：闲够了结束它的 jade；a 有会话开着，不结束
  app.sweep(0);
  app.sweep(idleMs);
  expect(app.running()).toEqual([wa]);
  expect(app.state.workspaces[wb]!.process).toBe("stopped");
  // 要用时再起
  const other = (await app.newSession(wb))!;
  expect(app.running().sort()).toEqual([wa, wb].sort());
  await app.closeSession(other);

  // 拿掉 a：会话关掉、jade 结束，记的文件夹只剩 b；它在索引里有会话，仍列在侧栏（不再是用户加的）
  await app.removeFolder(wa);
  expect(app.state.sessions[id]).toBeUndefined();
  expect(app.running()).toEqual([wb]);
  expect(saved).toEqual([b]);
  expect(app.state.workspaces[wa]).toMatchObject({ pinned: false, process: "stopped" });
  await app.refreshList();
  expect(app.state.workspaces[wa]!.sessions.map((x) => x.id)).toEqual([id]);
  app.shutdown();
  expect(app.running()).toEqual([]);

  // 重开窗口：记着的文件夹列出来，起第一个回答侧栏，但不选中（中间是方块图）
  const again = createApp(spawn, { storage, idleMs });
  await again.boot();
  expect(again.state.folders).toEqual([wb]);
  expect(again.running()).toEqual([wb]);
  expect(again.state.selected).toBeUndefined();
  expect(again.currentWs()).toBeUndefined();
  // 方块图（jade/activity 的浏览器一半经 plugin/call 取）：今天完成的那一轮
  const activity = await again.pluginCall<{ turns: Record<string, number> }>("jade/activity", "activity@1", "summary");
  expect(activity.turns).toEqual({ [dayKey(new Date())]: 1 });
  // 没选文件夹时设置问起着的那个
  expect(again.settingsWs()).toBe(wb);
  // 命令行给的文件夹选中它
  const given = createApp(spawn, { storage, idleMs });
  await given.boot(a);
  expect(given.state.selected).toBe(wa);
  given.shutdown();
  await until(() => again.state.workspaces[wa]?.sessions.length, "the index in the sidebar");
  again.shutdown();

  // 一个文件夹都没加过：在用户目录起 jade，侧栏照样列出索引；用户目录自己没有会话，不列、不选中
  const home = await folder();
  const blank = createApp(spawn, { storage: { folders: () => [], setFolders: () => {} }, idleMs });
  // 概览页的方块图在 boot 之前就挂载、调用（桌面版启动时）：等 boot 定下用哪个工作区，不报 jade 没在运行
  const early = blank.pluginCall<{ turns: Record<string, number> }>("jade/activity", "activity@1", "summary");
  await blank.boot(undefined, home);
  expect((await early).turns).toEqual({ [dayKey(new Date())]: 1 });
  expect(blank.running()).toEqual([keyOf(home)]);
  expect(blank.state.selected).toBeUndefined();
  await until(() => blank.state.workspaces[wa]?.sessions.length, "the index without a folder");
  expect(shownWorkspaces(blank.state)).not.toContain(keyOf(home));
  expect(shownWorkspaces(blank.state)).toContain(wa);
  // 闲够了照常结束
  blank.sweep(0);
  blank.sweep(idleMs);
  expect(blank.running()).toEqual([]);
  blank.shutdown();
}, 60_000);

test("deleting a session or a folder asks first, closes what is open and removes the logs", async () => {
  const { cwd, spawn, home } = await setup([{ say: "one" }, { say: "two" }]);
  const app = createApp(spawn);
  await app.addFolder(cwd);
  const ws = keyOf(cwd);
  const w = () => app.state.workspaces[ws]!;
  const log = (id: string) => path.join(home, "sessions", `${id.toLowerCase()}.jsonl`);
  const first = (await app.newSession(ws))!;
  await app.submit("first");
  const second = (await app.newSession(ws))!;
  await app.submit("second");
  await until(() => w().sessions.length === 2, "both sessions in the list");

  // 取消：什么都不删
  const cancelled = app.deleteSession(ws, first);
  await until(() => app.state.dialogs.length, "the question");
  expect(app.state.dialogs[0]!.confirm?.subject).toContain("first");
  app.answer(app.state.dialogs[0]!.key, "cancel");
  await cancelled;
  expect(await readFile(log(first), "utf8")).toContain("session.started");

  // 删掉开着的那个：先关掉，日志没了，侧栏里也没了
  expect(app.state.sessions[second]).toBeDefined();
  const deleting = app.deleteSession(ws, second);
  await until(() => app.state.dialogs.length, "the question");
  app.answer(app.state.dialogs[0]!.key, "delete");
  // 点了就记上（侧栏写着"正在删除"），这一行留到 jade 删完；删完后记号去掉
  for (let i = 0; i < 20 && !app.state.removing[second]; i++) await Promise.resolve();
  expect(app.state.removing).toEqual({ [second]: true });
  await deleting;
  expect(app.state.removing).toEqual({});
  expect(app.state.sessions[second]).toBeUndefined();
  await expect(readFile(log(second), "utf8")).rejects.toThrow();
  expect(w().sessions.map((x) => x.id)).toEqual([first]);

  // 删掉文件夹：剩下的会话也删掉，文件夹从侧栏拿掉，里面的文件不动
  await writeFile(path.join(cwd, "keep.txt"), "mine\n");
  const removing = app.deleteFolder(ws);
  // 马上问，会话数随后补上
  expect(app.state.dialogs[0]!.confirm?.pending).toBe(true);
  await until(() => !app.state.dialogs[0]!.confirm?.pending, "the number of sessions");
  expect((app.state.dialogs[0]!.params as { detail?: string }).detail).toContain("not touched");
  app.answer(app.state.dialogs[0]!.key, "delete");
  await removing;
  await expect(readFile(log(first), "utf8")).rejects.toThrow();
  expect(app.state.workspaces[ws]).toBeUndefined();
  expect(app.state.folders).toEqual([]);
  expect(await readFile(path.join(cwd, "keep.txt"), "utf8")).toBe("mine\n");
  app.shutdown();
}, 60_000);

/** 1×1 的 PNG */
const DOT = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

test("the toolbar's model and mode, commands and completions, a sub-agent's conversation read only, and a message with an image", async () => {
  const { cwd, spawn } = await setup(
    [{ tool: { name: "task", input: { description: "look around", prompt: "[child] look" } } }, { say: "done" }, { say: "a dot" }],
    [{ say: "found", delay: 1500 }],
  );
  await writeFile(path.join(cwd, "notes.md"), "notes\n");
  const app = createApp(spawn);
  await app.addFolder(cwd);
  const ws = keyOf(cwd);
  const w = () => app.state.workspaces[ws]!;

  // 握手后取的：命令、补全（权限模式、模型选择器是 jade/modes、jade/models 的浏览器一半，界面不取）
  await until(() => w().commands, "the commands");
  expect(w().commands!.map((c) => c.name)).toContain("compact");
  expect(w().completions).toContainEqual(expect.objectContaining({ trigger: "@" }));
  expect(await app.candidates(ws, "@")).toContain("notes.md");
  const models = app.provider(ws, "models@1")!;
  const call = (method: string, args: unknown[] = []) => app.pluginCall(models, "models@1", method, args, w().cwd);
  expect(await call("options")).toMatchObject({ current: "s1", saved: ["s1", "s3"], groups: [{ name: "A" }, { name: "B" }] });
  // 插件的浏览器一半订阅自己服务的事件（plugin/subscribe → plugin/event）：模型换了就收到，退订后不再收到
  let events = 0;
  const off = app.pluginSubscribe(ws, models, "models@1", () => events++);
  const off2 = app.pluginSubscribe(ws, models, "models@1", () => {});
  await new Promise((r) => setTimeout(r, 100));
  await call("choose", ["B", "s3"]);
  await call("setEffort", ["B", "s3", "low"]);
  await until(() => events >= 2, "the models@1 events");
  expect(await call("options")).toMatchObject({ current: "s3" });
  const rejected0 = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => (e instanceof Error ? e.message : String(e)));
  expect(await rejected0(call("setEffort", ["B", "s3", "huge"]))).toContain("must be one of low, high");
  off();
  off2();
  await new Promise((r) => setTimeout(r, 100));
  const seen = events;
  await call("setEffort", ["B", "s3"]);
  await call("choose", ["A", "s1"]);
  expect(await call("options")).toMatchObject({ current: "s1" });
  await new Promise((r) => setTimeout(r, 100));
  expect(events).toBe(seen);
  // 设置里的"模型"页（经 plugin/call 调 models@1）：加一个服务，取模型列表，删掉；出错时抛原因
  expect(w().info?.services.models).toBe(true);
  const toasts = app.state.toasts.length;
  expect(await call("services")).toEqual([]);
  const saved = await serviceCall<string>(app, ws, "models@1", "saveService", [{ name: "D", kind: "openai-compat", baseURL: "https://d.example/v1", apiKey: "k", models: [{ name: "d1", contextWindow: "128K", vision: true }] }]);
  expect(saved).toBe("svc1");
  expect(await call("services")).toEqual([{ id: "svc1", name: "D", label: "D", kind: "openai-compat", baseURL: "https://d.example/v1", hasKey: true, current: false, models: [{ name: "d1", contextWindow: "128K", vision: true }] }]);
  const rejected = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => (e instanceof Error ? e.message : String(e)));
  expect(await rejected(call("saveService", [{ kind: "openai-compat", models: [] }]))).toContain("add at least one model");
  expect(await call("listService", [{ kind: "openai-compat", baseURL: "https://d.example/v1", apiKey: "k" }])).toEqual([{ name: "m1", contextWindow: 128000, maxTokens: 8192 }, { name: "m2" }]);
  expect(await rejected(call("listService", [{ id: "svc1", kind: "openai-compat" }]))).toContain("could not fetch the model list: HTTP 401");
  await call("deleteService", ["svc1"]);
  expect(await call("services")).toEqual([]);
  expect(app.state.toasts.length).toBe(toasts);

  // 权限模式：经 jade/modes 自己的服务换，换了由 plugin/event 告诉它的浏览器一半
  const modeSeen: unknown[] = [];
  const offMode = app.pluginSubscribe(ws, app.provider(ws, "modes@1")!, "modes@1", (d) => modeSeen.push(d));
  const { current: was, modes } = await serviceCall<{ current: string; modes: { name: string }[] }>(app, ws, "modes@1", "state");
  const other = modes.find((x) => x.name !== was)!.name;
  await new Promise((r) => setTimeout(r, 100));
  await serviceCall(app, ws, "modes@1", "set", [other]);
  await until(() => modeSeen.includes(other), "the mode event");
  offMode();

  // 子 Agent 的对话：从工具项的 child 打开，只读，回到打开它的会话
  await app.submit("go");
  const id = app.state.current!;
  const s = () => app.state.sessions[id]!;
  await until(() => s().items.some((i) => i.kind === "tool" && i.child), "the call's child");
  const child = (s().items.find((i) => i.kind === "tool") as { child: string }).child;
  // 子 Agent 也是后台任务（task 登记的 job）：状态栏列出来，能取它的输出
  await until(() => Object.values(app.state.jobs).some((j) => j.title === "look around"), "the sub-agent's job");
  const job = Object.keys(app.state.jobs).find((k) => app.state.jobs[k]!.title === "look around")!;
  expect(job.startsWith(`${ws}#`)).toBe(true);
  expect(app.state.jobs[job]).toMatchObject({ ws, kind: "agent", session: id });
  expect(await app.jobOutput(job)).toBeDefined();
  await app.watch(id, child);
  expect(app.state.current).toBe(child);
  expect(app.state.sessions[child]).toMatchObject({ ws, watch: { parent: id } });
  const c = () => app.state.sessions[child]!;
  await until(() => c().items.some((i) => i.kind === "assistant"), "the sub-agent's reply");
  expect(c().items.find((i) => i.kind === "user")).toMatchObject({ text: expect.stringContaining("[child] look") });
  expect(await app.submit("not here")).toBe(false);
  await app.unwatch(child);
  expect(app.state.current).toBe(id);
  expect(app.state.sessions[child]).toBeUndefined();

  // 带图片的消息：user 项里有它的缩略图
  await until(() => s().items.some((i) => i.kind === "turn"), "the turn's end");
  expect(await app.submit("look at this", [{ data: DOT, mediaType: "image/png", name: "dot.png", url: "" }])).toBe(true);
  await until(() => s().items.filter((i) => i.kind === "user").length === 2, "the message with its image");
  expect(s().items.filter((i) => i.kind === "user")[1]).toMatchObject({ text: "look at this", card: [{ type: "image" }] });

  // 关掉会话时，从它打开的子 Agent 的对话一起去掉
  await app.watch(id, child);
  await app.closeSession(id);
  expect(app.state.sessions).toEqual({});
  app.shutdown();
}, 60_000);

test("the trace (jade/trace via trace@1) lists every step with its times and tokens, follows the session as it runs, and gives a step's input and output", async () => {
  const { cwd, spawn } = await setup([{ tool: { name: "read_file", input: { path: "a.txt" } } }, { say: "it says hi" }, { tool: { name: "read_file", input: { path: "a.txt" } }, delay: 300 }, { say: "still hi" }]);
  await writeFile(path.join(cwd, "a.txt"), "hi\n");
  const app = createApp(spawn);
  await app.addFolder(cwd);
  await app.submit("read a.txt");
  const id = app.state.current!;
  const s = () => app.state.sessions[id]!;
  await until(() => s().items.some((i) => i.kind === "turn"), "the first turn");

  // 浏览器一半（会话视图）经 plugin/call、plugin/event 取：先订阅再取
  app.showView(id, "trace");
  expect(s().view).toBe("trace");
  const tr: TraceState = { steps: [], more: false, details: {} };
  app.pluginSubscribe(s().ws, "jade/trace", "trace@1", (u) => {
    const x = u as TraceUpdate;
    if (x.session === id) putSteps(tr, x.steps);
  });
  putSteps(tr, (await app.pluginCall<{ steps: TraceStep[] }>("jade/trace", "trace@1", "steps", [id])).steps);
  const t = () => tr;
  const details = (step: string) => app.pluginCall<StepDetails>("jade/trace", "trace@1", "details", [id, step]);
  expect(t().steps.map((x) => [x.kind, x.title, x.state])).toEqual([
    ["session", "session.started", undefined],
    ["input", "User", undefined],
    ["request", "Request 1", "done"],
    // 第一次请求发出的系统提示词（日志里没有，jade 记着）；第二次没变，没有
    ["system", "System prompt", undefined],
    ["tool", "read_file", "done"],
    ["request", "Request 2", "done"],
    ["text", "Reply", undefined],
    ["turn", "Turn ended: end", undefined],
  ]);
  const system = t().steps[3]!;
  expect(system).toMatchObject({ parent: t().steps[2]!.id, preview: expect.stringMatching(/^\d+ sections · [\d,]+ characters$/) });
  expect(await details(system.id)).toMatchObject({ input: expect.stringContaining("## jade/prompts") });
  const tool = t().steps[4]!;
  // 预览是实际执行的参数（路径已经换成绝对的）
  expect(tool).toMatchObject({ turn: 1, parent: t().steps[2]!.id, decidedBy: "jade/approval", preview: expect.stringContaining("a.txt") });
  expect(Date.parse(tool.end!)).toBeGreaterThanOrEqual(Date.parse(tool.at));

  // 完整的输入、输出
  expect(await details(tool.id)).toMatchObject({ input: expect.stringMatching(/^\{\n  "path": ".*a\.txt"\n\}$/), output: expect.stringContaining("hi") });
  // 没有这一步：reject（不用 expect(...).rejects：Bun 在这里等不到它结束）
  expect(await details("nope").then(() => "resolved", (e: unknown) => String(e))).toContain("no step");

  // 之后的步骤经 trace@1 的事件到
  app.showView(id, "chat");
  expect(await app.submit("again")).toBe(true);
  await until(() => t().steps.some((x) => x.title === "Request 3"), "the next request");
  await until(() => s().items.filter((i) => i.kind === "turn").length === 2, "the second turn");
  await until(() => t().steps.at(-1)?.kind === "turn", "the second turn in the trace");
  expect(t().steps.filter((x) => x.turn === 2).map((x) => [x.kind, x.state])).toEqual([
    ["input", undefined],
    ["request", "done"],
    ["tool", "done"],
    ["request", "done"],
    ["text", undefined],
    ["turn", undefined],
  ]);
  app.shutdown();
}, 60_000);

test("the Plugins page lists every plugin via settings@1, changes settings and rejects invalid values", async () => {
  const { cwd, spawn, home } = await setup([]);
  // 插件页声明替代的命令在对应插件加载后从 "/" 列表里隐去
  const disposers = [
    slots.addPage({ id: "jade/settings", layer: "bundled" }, { id: "plugins", where: "settings", title: "Plugins", render: () => {} }),
    slots.addPage({ id: "jade/schedule", layer: "bundled" }, { id: "schedules", title: "Scheduled tasks", commands: ["schedule"], render: () => {} }),
    slots.addStatus({ id: "jade/cost", layer: "bundled" }, { id: "usage", commands: ["cost"], render: () => {} }),
  ];
  const app = createApp(spawn);
  try {
    await app.addFolder(cwd);
    const ws = keyOf(cwd);
    expect(app.state.workspaces[ws]!.info?.services.plugins).toBe(true);
    const plugins = await serviceCall<{ id?: string; settings?: { fields: { key?: string; value?: unknown }[] } }[]>(app, ws, "settings@1", "plugins");
    const suggest = plugins.find((p) => p.id === "jade/suggest")!;
    expect(suggest.settings?.fields[0]).toMatchObject({ kind: "toggle", key: "enabled", value: false });
    expect(plugins.some((p) => p.id === "jade/commands" && !p.settings)).toBe(true);
    const on = await serviceCall<{ message?: string; fields: { key?: string; value?: unknown }[] }>(app, ws, "settings@1", "set", ["jade/suggest", "enabled", true]);
    expect(on).toMatchObject({ message: expect.stringContaining("on"), fields: [{ key: "enabled", value: true }, {}] });
    expect(JSON.parse(await readFile(path.join(home, "state", "suggest.json"), "utf8")).enabled).toBe(true);
    const rejected = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => (e instanceof Error ? e.message : String(e)));
    expect(await rejected(serviceCall(app, ws, "settings@1", "set", ["jade/suggest", "nope", true]))).toContain("unknown setting nope");
    expect(await rejected(serviceCall(app, ws, "settings@1", "run", ["jade/suggest", "x"]))).toContain("no actions");
    await until(() => app.state.workspaces[ws]!.commands, "the commands");
    // 窗口自己有界面的（WINDOW_HAS）从状态里去掉；插件的界面替代的（replacesCommand）留在状态里，输入框的 / 列表按它筛
    const commands = app.state.workspaces[ws]!.commands!;
    for (const n of ["copy", "rename", "shells"]) expect(commands.map((c) => c.name)).not.toContain(n);
    const shown = commands.filter((c) => !slots.replacesCommand(c)).map((c) => c.name);
    // 界面里没有别的办法做的还列着
    for (const n of ["compact", "undo", "rewind", "retry", "mcp", "skills", "memory", "checks"]) expect(shown).toContain(n);
    // cost 由 jade/cost 的状态栏段声明（status.commands），其余由页声明（page.commands）或命令自己说（Command.page）
    for (const n of ["suggest", "computer", "search", "plugins", "schedule", "cost"]) expect(shown).not.toContain(n);
  } finally {
    app.shutdown();
    for (const d of disposers) d();
  }
}, 60_000);

test("plugin/call and plugin pages: scheduled tasks work via jade/schedule's service and sendIn opens a new session in the task's folder", async () => {
  const { cwd, spawn } = await setup([{ say: "ran it" }]);
  const app = createApp(spawn, { client: { name: "test", version: "0" } });
  await app.addFolder(cwd);
  const ws = keyOf(cwd);
  app.showPage("schedules");
  expect(app.state.page).toBe("schedules");
  const callSched = <T>(method: string, args: unknown[] = []) => app.pluginCall<T>("jade/schedule", "schedule@1", method, args);
  expect(await callSched<unknown[]>("list")).toEqual([]);
  const task = await callSched<{ id: string; title: string; cwd: string; status: string }>("create", [{ title: "Daily", prompt: "check the build", cwd, cron: "0 9 * * *", recurring: true }]);
  expect(task).toMatchObject({ title: "Daily", cwd, status: "active" });
  expect((await callSched<{ status: string }>("edit", [task.id, "pause"]))?.status).toBe("paused");
  expect(await callSched<string[]>("preview", ["0 9 * * *", 3])).toHaveLength(3);
  expect(await callSched("preview", ["nope"]).then(String, (e: Error) => e.message)).toContain("cron needs 5 fields");

  // 立即运行：经 schedule@1.message 取文本，再由 sendIn 在任务目录开新会话发送
  const text = await callSched<string>("message", [task.id]);
  await app.sendIn(text, { cwd: task.cwd, newSession: true });
  // 去了任务的文件夹、新会话，页关掉
  expect(app.state.page).toBeUndefined();
  expect(app.state.selected).toBe(ws);
  const id = app.state.current!;
  expect(app.state.sessions[id]?.ws).toBe(ws);
  await until(() => app.state.sessions[id]!.items.some((i) => i.kind === "turn"), "the turn");
  const user = app.state.sessions[id]!.items.find((i) => i.kind === "user");
  expect(user).toMatchObject({ text: `[Scheduled task "Daily" (${task.id})]\ncheck the build` });
  // 立即运行不移动下一次、不改状态
  expect((await callSched<{ status: string }[]>("list"))[0]).toMatchObject({ status: "paused" });

  // 让模型来建任务：新会话的输入框里写好请求、不发送；那个文件夹里没发的字留着
  drafts.set(`ws:${ws}`, { text: "half", images: [], files: [] });
  app.showPage("schedules");
  app.newDraft("Create a scheduled task", cwd);
  expect(app.state.page).toBeUndefined();
  expect(drafts.get(`ws:${ws}`)?.text).toBe("half\nCreate a scheduled task");
  await until(() => app.state.current !== undefined && app.state.current !== id, "the new session");
  expect(app.state.sessions[app.state.current!]).toMatchObject({ draftFrom: `ws:${ws}`, items: [] });
  drafts.delete(`ws:${ws}`);
  saveDraft(`ws:${ws}`, "");

  // 选文件夹、回方块图时页关掉
  app.showPage("schedules");
  app.showOverview();
  expect(app.state.page).toBeUndefined();
  expect(await callSched("edit", [task.id, "delete"])).toBeUndefined();
  app.shutdown();
}, 60_000);

test("a jade that cannot start, or exits, is reported with its reason", async () => {
  const app = createApp(async () => {
    throw new Error("jade is not installed, or not on PATH");
  });
  await app.addFolder("C:/nowhere");
  expect(app.state.workspaces[keyOf("C:/nowhere")]).toMatchObject({ process: "failed", failure: expect.stringContaining("not installed") });

  const { cwd, spawn } = await setup([]);
  const dying = createApp(async (where, on) => {
    const pipe = await spawn(where, on);
    return { ...pipe, write: () => pipe.close() };
  });
  await dying.addFolder(cwd);
  const w = () => dying.state.workspaces[keyOf(cwd)]!;
  await until(() => w().failure, "the exit");
  expect(w()).toMatchObject({ process: "failed", failure: expect.stringContaining("jade exited") });

  // 退出比 jade_start 的回答先到（找不到 node 时就这样）：不能一直停在 starting
  const instant = createApp(async (_where, on) => {
    on.exit(127, "env: node: No such file or directory");
    return { write: () => {}, close: () => {} };
  });
  await instant.addFolder("C:/instant");
  const v = () => instant.state.workspaces[keyOf("C:/instant")]!;
  await until(() => v().failure, "the early exit");
  expect(v()).toMatchObject({ process: "failed", failure: expect.stringContaining("node: No such file") });
}, 60_000);

test("without jade the window offers to install it, and starts jade once it is installed or found", async () => {
  const { cwd, spawn } = await setup([]);
  let installed = false;
  const asked: boolean[] = [];
  let failing = true;
  const app = createApp(
    async (where, on) => {
      if (!installed) throw new Error("jade is not installed, or not on PATH");
      return spawn(where, on);
    },
    {
      setup: {
        async status(refresh) {
          asked.push(refresh);
          return { jade: installed ? "/bin/jade" : null, node: "v22.18.0", npm: "/bin/npm" };
        },
        async install(line) {
          line("npm error EACCES");
          if (failing) return 1;
          line("added 1 package");
          installed = true;
          return 0;
        },
      },
    },
  );
  await app.boot(undefined, cwd);
  // 没起 jade，中间是装 jade 的页
  expect(app.state.setup).toMatchObject({ phase: "missing", node: "v22.18.0", npm: true });
  expect(app.running()).toEqual([]);
  expect(app.state.listing).toBeFalsy();

  // npm 失败：留着它的输出，可以再试
  await app.installJade();
  expect(app.state.setup).toMatchObject({ phase: "failed", log: ["npm error EACCES"] });

  failing = false;
  await app.installJade();
  expect(app.state.setup).toBeUndefined();
  expect(asked.at(-1)).toBe(true);
  await until(() => app.running().includes(keyOf(cwd)), "the home jade");
  expect(app.state.toasts.at(-1)).toMatchObject({ level: "info" });
  app.shutdown();

  // 在别处装好了：重新检查就起；命令行给的文件夹仍然选中、起它的 jade
  installed = false;
  const other = createApp(async (where, on) => (installed ? spawn(where, on) : Promise.reject(new Error("not installed"))), {
    setup: { status: async () => ({ jade: installed ? "/bin/jade" : null, node: null, npm: null }), install: async () => 1 },
  });
  await other.boot(cwd, undefined);
  expect(other.state.setup).toMatchObject({ phase: "missing", npm: false });
  expect(other.state.selected).toBe(keyOf(cwd));
  await other.recheck();
  expect(other.state.setup).toMatchObject({ phase: "missing" });
  installed = true;
  await other.recheck();
  expect(other.state.setup).toBeUndefined();
  await until(() => other.state.workspaces[keyOf(cwd)]?.process === "ready", "the folder's jade");
  other.shutdown();
}, 60_000);

test("the window is kept out of screen captures only while some jade is using the computer, and not after that jade exits", async () => {
  /** 假的 jade：握手照答，别的请求都说没有这个方法；jade 发给外壳的请求由测试塞进来 */
  const pipes: { send: (m: object) => void; replies: Map<unknown, unknown>; exit: () => void }[] = [];
  const spawn: Spawn = async (cwd, on) => {
    const replies = new Map<unknown, unknown>();
    pipes.push({
      send: (m) => on.line(JSON.stringify({ jsonrpc: "2.0", ...m })),
      replies,
      exit: () => on.exit(0, ""),
    });
    return {
      write: (line) => {
        const m = JSON.parse(line);
        if (m.method === undefined) return void replies.set(m.id, m.result ?? m.error);
        if (m.id === undefined) return;
        const result = m.method === "initialize" ? { protocol: PROTOCOL, jade: "0", cwd, home: cwd, services: {} } : undefined;
        queueMicrotask(() => on.line(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...(result ? { result } : { error: { code: -32601, message: "no" } }) })));
      },
      close: () => {},
    };
  };
  const calls: boolean[] = [];
  let release!: () => void;
  const app = createApp(spawn, {
    conceal: (on) => {
      calls.push(on);
      // 藏起来要一会儿：没藏好之前不回答
      return on ? new Promise<void>((r) => (release = r)) : Promise.resolve();
    },
  });
  await app.addFolder("C:/one");
  await app.addFolder("C:/two");
  const [one, two] = pipes;
  one!.send({ id: 1, method: "window/conceal", params: { on: true } });
  await until(() => calls.length === 1, "the window to be asked to hide");
  // 第二个 jade 也要：等第一个藏好了才一起回答
  two!.send({ id: 1, method: "window/conceal", params: { on: true } });
  await new Promise((r) => setTimeout(r, 50));
  expect(one!.replies.has(1)).toBe(false);
  expect(two!.replies.has(1)).toBe(false);
  release();
  await until(() => one!.replies.has(1) && two!.replies.has(1), "both answers");
  expect(calls).toEqual([true]);
  // 一个用完了：另一个还在用，照样藏着
  one!.send({ method: "window/conceal", params: { on: false } });
  await new Promise((r) => setTimeout(r, 50));
  expect(calls).toEqual([true]);
  // 另一个没说用完就退出了：恢复
  two!.exit();
  await until(() => calls.length === 2, "the window to show again");
  expect(calls).toEqual([true, false]);
}, 20_000);

test("jade/update's calls go to the settings workspace; WebContext.restart restarts that workspace, waiting for the old process, or the whole jade --web in the desktop app", async () => {
  const events: string[] = [];
  const requests: { cwd: string; method: string; params: Record<string, unknown> }[] = [];
  let generation = 0;
  const spawn: Spawn = async (cwd, on) => {
    const id = ++generation;
    events.push(`start ${id}`);
    return {
      write: (line) => {
        const m = JSON.parse(line);
        if (m.method === undefined) return;
        requests.push({ cwd, method: m.method, params: m.params });
        const p = m.params as { service?: string; method?: string } | undefined;
        const result = m.method === "initialize"
          ? { protocol: PROTOCOL, jade: id === 1 ? "0.8.0" : "0.9.0", cwd, home: cwd, providers: { "updates@1": "jade/update" }, services: { pluginCall: true } }
          : m.method === "plugin/call" && p?.service === "updates@1"
            ? {
                result:
                  p.method === "check"
                    ? { version: id === 1 ? "0.8.0" : "0.9.0", install: "npm", channel: "stable", ...(id === 1 ? { latest: "0.9.0" } : {}) }
                    : p.method === "install"
                      ? { status: "installed" }
                      : p.method === "status"
                        ? { busy: false, checkedAt: 123, logPath: "C:/update.log" }
                        : p.method === "log"
                          ? { busy: false, lines: ["done"], truncated: false, logPath: "C:/update.log" }
                          : undefined,
              }
            : undefined;
        queueMicrotask(() => on.line(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...(result ? { result } : { error: { code: -32601, message: "no" } }) })));
      },
      close: () => {
        events.push(`close ${id}`);
        queueMicrotask(() => on.exit(0, ""));
      },
    };
  };
  const app = createApp(spawn);
  await app.addFolder("C:/one");
  const ws = app.settingsWs()!;
  const call = <T,>(method: string, args: unknown[] = []) => app.pluginCall<T>("jade/update", "updates@1", method, args);
  expect(await call("check")).toEqual({ version: "0.8.0", install: "npm", channel: "stable", latest: "0.9.0" });
  expect(await call("install", ["0.9.0"])).toEqual({ status: "installed" });
  expect(await call("status")).toMatchObject({ busy: false, checkedAt: 123 });
  expect(await call("log", [80])).toMatchObject({ lines: ["done"] });
  // 浏览器里（没有 restartJade）：只重启这个工作区
  expect(app.restarts).toBe("workspace");
  expect(await app.restart(ws)).toBe(true);
  expect(events).toEqual(["start 1", "close 1", "start 2"]);
  expect(await call("check")).toEqual({ version: "0.9.0", install: "npm", channel: "stable" });
  expect(requests.filter((r) => r.method === "plugin/call" && r.params.service === "updates@1").every((r) => r.cwd === app.state.workspaces[ws]!.cwd)).toBe(true);
  app.shutdown();

  // 桌面版：交给壳重启 jade --web，不单独重启工作区
  events.length = 0;
  let restarted = 0;
  const desktop = createApp(spawn, { restartJade: async () => void restarted++ });
  await desktop.addFolder("C:/two");
  expect(desktop.restarts).toBe("app");
  expect(await desktop.restart(desktop.settingsWs()!)).toBe(true);
  expect(restarted).toBe(1);
  expect(events).toEqual(["start 3"]);
  desktop.shutdown();
});

test("the root folder has a key too", () => {
  expect(keyOf("/")).toBe("/");
  expect(keyOf("/a/")).toBe("/a");
  expect(keyOf("")).toBe("");
});
