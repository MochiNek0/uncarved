// 外壳的控制器（app.ts）对着真的 jade --desktop：不经窗口，管道换成 Node 的子进程，模型换成按脚本回复的插件（同 apps/jade/test/desktop.test.ts）

import { afterEach, expect, test } from "bun:test";
import { spawn as spawnChild } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApp, type Storage } from "../src/app.ts";
import type { Spawn } from "../src/jade.ts";
import { keyOf } from "../src/store.ts";

const BIN = path.resolve(import.meta.dir, "../../jade/bin/jade.js");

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
export default { process(ctx) {
  ctx.provide("provider@1", provider);
  ctx.provide("models@1", { current: () => ({ kind: "scripted", model: "s1", via: "a script", contextWindow: 100000, vision: true }), complete: provider.complete, list: async () => ["s1", "s2"], saved: async () => ["s1"] });
} };`;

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
  const dir = path.join(home, "plugins", "fake-model");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "plugin.json"), JSON.stringify({ id: "test/fake-model", version: "1.0.0", api: "^1", entry: "index.mjs", provides: ["provider@1", "models@1"], replaces: ["jade/models"] }));
  await writeFile(path.join(dir, "index.mjs"), FAKE_MODEL);
  await writeFile(path.join(dir, "script.json"), JSON.stringify(script));
  await writeFile(path.join(dir, "child.json"), JSON.stringify(childScript));
  const spawn: Spawn = async (where, on) => {
    const child = spawnChild(process.execPath, [BIN, "--desktop"], { cwd: where, env: { ...process.env, JADE_HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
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
  return { cwd, spawn, folder };
}

/** 等到 check 成立 */
async function until(check: () => unknown, what: string, ms = 20_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("a message runs through the window's state: the approval is a dialog, the write a card, the turn lists its changes; the session resumes", async () => {
  const { cwd, spawn } = await setup([{ tool: { name: "write_file", input: { path: "a.txt", content: "one\ntwo\n" } } }, { say: "**written**" }]);
  const app = createApp(spawn, { client: { name: "test", version: "0" } });
  await app.addFolder(cwd);
  const ws = keyOf(cwd);
  const w = () => app.state.workspaces[ws]!;
  expect(w().process).toBe("ready");
  expect(w().info).toMatchObject({ protocol: 1, cwd, services: { undo: true } });
  expect(w().model?.model).toBe("s1");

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
  expect(s().items.map((i) => i.kind)).toEqual(["user", "tool", "assistant", "turn"]);
  expect(s().items[1]).toMatchObject({ name: "write_file", state: "done", card: [{ type: "diff", path: "a.txt", added: 2 }] });
  expect(s().items[3]).toMatchObject({ changes: [{ path: "a.txt", status: "added", added: 2, removed: 0 }] });
  expect(await readFile(path.join(cwd, "a.txt"), "utf8")).toBe("one\ntwo\n");
  // 一轮结束后侧栏的列表有了它
  await until(() => w().sessions.some((x) => x.id === id), "the session in the list");
  expect(w().sessions.find((x) => x.id === id)?.title).toBe("write it");

  // 点改了的文件：右侧审阅取它这一轮的 diff
  const turn = s().items[3]!.id;
  await app.openReview(id, turn, "a.txt");
  expect(app.state.review).toMatchObject({ session: id, turn, path: "a.txt", changes: [{ path: "a.txt" }] });
  expect(app.state.review!.files["a.txt"]!.patch).toContain("+one\n+two");
  // 这一轮没改的文件：说明原因
  await app.reviewFile("nope.txt");
  expect(app.state.review!.files["nope.txt"]!.error).toContain("did not change");

  // 展开工具卡片：取来没随项发的内容（卡片本身是完整的，不再发）
  expect(s().items[1]).toMatchObject({ more: true });
  await app.details(id, s().items[1]!.id);
  expect(s().details[s().items[1]!.id]?.details).toBeDefined();

  // 关掉再从侧栏打开：取回最近的一页
  await app.closeSession(id);
  expect(app.state.sessions[id]).toBeUndefined();
  expect(app.state.review).toBeUndefined();
  await app.openSession(ws, id);
  expect(app.state.current).toBe(id);
  expect(s().items.map((i) => i.kind)).toEqual(["user", "tool", "assistant", "turn"]);
  expect(s().items[3]).toMatchObject({ changes: [{ path: "a.txt" }] });
  // 恢复的会话也能审阅（jade 从日志重新算这一轮）
  await app.openReview(id, s().items[3]!.id, "a.txt");
  expect(app.state.review!.files["a.txt"]!.patch).toContain("+one\n+two");
  app.shutdown();
}, 60_000);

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

  // 重开窗口：记着的文件夹列出来，起第一个
  const again = createApp(spawn, { storage, idleMs });
  await again.boot();
  expect(again.state.folders).toEqual([wb]);
  expect(again.running()).toEqual([wb]);
  await until(() => again.state.workspaces[wa]?.sessions.length, "the index in the sidebar");
  again.shutdown();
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

  // 握手后取的：命令、补全、权限模式
  await until(() => w().commands && w().modes, "the commands and modes");
  expect(w().commands!.map((c) => c.name)).toContain("clear");
  expect(w().completions).toContainEqual(expect.objectContaining({ trigger: "@" }));
  expect(await app.candidates(ws, "@")).toContain("notes.md");
  expect(await app.modelOptions(ws)).toEqual({ current: "s1", saved: ["s1"], available: ["s1", "s2"] });
  const other = w().modes!.find((m) => m.name !== w().mode)!.name;
  await app.setMode(ws, other);
  await until(() => w().mode === other, "the mode notification");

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
}, 60_000);
