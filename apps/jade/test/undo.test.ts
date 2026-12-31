// jade/undo：/undo 恢复模型上一轮改过的文件。从旧 jade 的 test/experience.test.ts（turn-level undo）、
// test/jade.test.ts（writes save the previous content）移植；快照现在由 jade/undo 自己经 tool.before / tool.after 记下。

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Block, Message } from "uncarved";
import type { UI } from "../src/index.ts";
import type { CommandContext, Commands } from "../plugins/commands/types.ts";
import type { Undo } from "../plugins/undo/types.ts";
import { Checkpoints, lastTurnChanges, turnToolNames, type Checkpoint } from "../plugins/undo/checkpoint.ts";
import { ROTATE_MS } from "../plugins/undo/snapshot.ts";
import { MODEL, say, cleanup, scriptedHost, textOf, use } from "./scripted-ui.ts";

afterEach(cleanup);

// 插件给的是带样式的文字（Text）：只比文字
import { plain as plainText } from "../plugins/tui/screen.ts";
import type { Text } from "@uncarved/jade-api";
/** 命令的结果（这里都是要显示的文字）只比文字 */
const plain = (r: unknown) => plainText(r as Text);

describe("Checkpoints.list", () => {
  test("lists asked for at the same time share one read; a list asked for after a save sees it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "jade-checkpoints-"));
    try {
      const cps = new Checkpoints(dir);
      const write = (id: string) => cps.save("s1", { toolUseId: id, tool: "write_file", path: path.join(dir, `${id}.txt`), before: null, afterHash: "", after: id });
      await write("c1");
      const [a, b] = await Promise.all([cps.list("s1"), cps.list("s1")]);
      expect(a.map((c) => c.toolUseId)).toEqual(["c1"]);
      // 同一次读取的结果（各自一份数组，调用方改了数组互不影响）
      expect(a[0]).toBe(b[0]!);
      expect(a).not.toBe(b);
      // 存之前开始读的不共用：存好之后再要的看得到新的，即使旧的那次还没读完
      const early = cps.list("s1");
      await new Checkpoints(dir).save("s1", { toolUseId: "c2", tool: "write_file", path: path.join(dir, "c2.txt"), before: null, afterHash: "", after: "c2" });
      expect((await cps.list("s1")).map((c) => c.toolUseId).sort()).toEqual(["c1", "c2"]);
      await early;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("turn-level undo", () => {
  const text = (t: string, by: "user" | "plugin" = "user"): Block =>
    ({ kind: "text", text: t, origin: by === "user" ? { by } : { by, id: "jade/continue" }, trust: "trusted" }) as Block;
  const useBlock = (id: string): Block => ({ kind: "tool_use", id, name: "edit_file", input: {}, origin: { by: "model" }, trust: "trusted" }) as Block;
  const result = (id: string): Block => ({ kind: "tool_result", toolUseId: id, content: [], isError: false, origin: { by: "tool", name: "edit_file" }, trust: "trusted" }) as Block;
  const cp = (toolUseId: string, file: string, at: number): Checkpoint => ({ toolUseId, tool: "edit_file", path: file, before: "", afterHash: "", at });

  const messages: Message[] = [
    { role: "user", content: [text("first")] },
    { role: "assistant", content: [useBlock("a")] },
    { role: "user", content: [result("a")] },
    { role: "assistant", content: [text("done")] },
    { role: "user", content: [text("second")] },
    { role: "assistant", content: [useBlock("b"), useBlock("c")] },
    { role: "user", content: [result("b"), result("c")] },
    // 输出被截断后插件让模型继续：仍是同一轮
    { role: "user", content: [text("[Note from jade] continue", "plugin")] },
    { role: "assistant", content: [useBlock("d")] },
    { role: "user", content: [result("d")] },
    { role: "assistant", content: [text("done")] },
    { role: "user", content: [text("just a question")] },
    { role: "assistant", content: [text("answer")] },
  ];
  // list() 的顺序：最新的在前
  const cps = [cp("d", "/x", 4), cp("c", "/y", 3), cp("b", "/x", 2), cp("a", "/z", 1)];

  test("undoes the most recent turn that changed files, then the one before", () => {
    expect(lastTurnChanges(messages, cps, new Set()).map((c) => c.toolUseId)).toEqual(["d", "c", "b"]);
    expect(lastTurnChanges(messages, cps, new Set(["d", "c", "b"])).map((c) => c.toolUseId)).toEqual(["a"]);
    expect(lastTurnChanges(messages, cps, new Set(["d", "c", "b", "a"]))).toEqual([]);
  });

  test("a partly undone turn finishes first", () => {
    expect(lastTurnChanges(messages, cps, new Set(["d"])).map((c) => c.toolUseId)).toEqual(["c", "b"]);
  });

  test("turnToolNames lists the tools of the turn holding a call, or of the last turn", () => {
    const msgs: Message[] = [
      { role: "user", content: [text("first")] },
      { role: "assistant", content: [{ ...useBlock("a"), name: "bash" } as Block, useBlock("b")] },
      { role: "user", content: [result("a"), result("b")] },
      { role: "user", content: [text("second")] },
      { role: "assistant", content: [useBlock("c")] },
    ];
    expect([...turnToolNames(msgs, "b")].sort()).toEqual(["bash", "edit_file"]);
    expect([...turnToolNames(msgs, "c")]).toEqual(["edit_file"]);
    expect([...turnToolNames(msgs)]).toEqual(["edit_file"]);
    expect([...turnToolNames(msgs, "missing")]).toEqual([]);
  });
});

describe("jade/undo in a session", () => {
  async function setup() {
    const w = await scriptedHost();
    const undo = w.host.service<Commands>("commands@1")!.get("undo")!.command;
    const c: CommandContext = { signal: new AbortController().signal, ui: w.host.service<UI>("ui@1")!, sessions: w.host.sessions, print: () => {} };
    return { ...w, run: () => undo.run("", c) };
  }

  test("files a sub-agent wrote count as the turn that started it: /undo in the main session restores them", async () => {
    const w = await scriptedHost({ config: { "jade/task": { write: true } } });
    const undo = w.host.service<Commands>("commands@1")!.get("undo")!.command;
    const c: CommandContext = { signal: new AbortController().signal, ui: w.host.service<UI>("ui@1")!, sessions: w.host.sessions, print: () => {} };
    const a = path.join(w.cwd, "a.txt");
    await writeFile(a, "before\n");
    w.shared.script.push(
      use("u1", "task", { description: "fix", prompt: "change a.txt" }),
      // 子 Agent：先读（jade/fs 要求改之前读过），再写
      use("c0", "read_file", { path: "a.txt" }),
      use("c1", "write_file", { path: "a.txt", content: "after\n" }),
      say("report: changed a.txt"),
      // 主会话
      say("done"),
    );
    const s = await w.host.sessions.open();
    await w.send(s, "fix it");
    expect(await readFile(a, "utf8")).toBe("after\n");
    expect(plain(await undo.run("", c))).toContain("Undid 1 change from the last turn:\n  restore a.txt");
    expect(await readFile(a, "utf8")).toBe("before\n");
    expect(plain(await undo.run("", c))).toBe("Nothing to undo.");
  }, 90_000);

  test("/undo restores the files of the last turn, then the turn before, and tells the model", async () => {
    const { cwd, host, shared, send, run } = await setup();
    const a = path.join(cwd, "a.txt");
    shared.script.push(
      // 第一轮：新建
      use("u1", "write_file", { path: "a.txt", content: "one\n" }),
      say("created"),
      // 第二轮：读了再改
      use("u2", "read_file", { path: "a.txt" }),
      use("u3", "edit_file", { path: "a.txt", old_string: "one", new_string: "two" }),
      say("edited"),
    );
    const s = await host.sessions.open();
    await send(s, "create a.txt");
    await send(s, "change it");
    expect(await readFile(a, "utf8")).toBe("two\n");

    expect(plain(await run())).toContain("Undid 1 change from the last turn:\n  restore a.txt");
    expect(await readFile(a, "utf8")).toBe("one\n");
    // 再撤销一轮：模型新建的文件删掉
    expect(plain(await run())).toContain("delete  a.txt");
    expect(existsSync(a)).toBe(false);
    expect(plain(await run())).toBe("Nothing to undo.");
    // 只改一个、没被别人改过的文件时不问
    expect(shared.asked).toEqual([]);

    shared.script.push(say("ok"));
    await send(s, "what now?");
    const notes = textOf(shared.requests.at(-1)!.messages.at(-1)!.content);
    expect(notes).toContain("[Note from jade] The user undid your changes from your last turn: restored a.txt to its content before your changes");
    expect(notes).toContain("deleted a.txt (you had created it)");
  });

  test("asks before discarding changes made after the agent wrote the file; no means nothing is restored", async () => {
    const { cwd, host, shared, send, run } = await setup();
    const a = path.join(cwd, "a.txt");
    shared.script.push(use("u1", "write_file", { path: "a.txt", content: "agent\n" }), say("done"));
    const s = await host.sessions.open();
    await send(s, "write it");
    await writeFile(a, "user edit\n");
    shared.answers.push("no");
    expect(await run()).toBeUndefined();
    expect(shared.asked).toEqual(["a.txt changed since the agent wrote it. Undo anyway and discard those changes too?"]);
    expect(await readFile(a, "utf8")).toBe("user edit\n");
    shared.answers.push("yes");
    expect(plain(await run())).toContain("Undid 1 change");
    expect(existsSync(a)).toBe(false);
  });

  test.if(process.platform === "win32")("the same file written under two spellings in one turn does not count as changed by someone else", async () => {
    const { cwd, host, shared, send, run } = await setup();
    shared.script.push(
      use("u1", "write_file", { path: "a.txt", content: "one\n" }),
      use("u2", "read_file", { path: "A.TXT" }),
      use("u3", "write_file", { path: "A.TXT", content: "two\n" }),
      say("done"),
    );
    const s = await host.sessions.open();
    await send(s, "write it");
    expect(await readFile(path.join(cwd, "a.txt"), "utf8")).toBe("two\n");
    expect(plain(await run())).toContain("Undid 2 changes");
    expect(shared.asked).toEqual([]);
    expect(existsSync(path.join(cwd, "a.txt"))).toBe(false);
  });

  test("says that shell commands of the undone turn are not undone", async () => {
    const { host, shared, send, run } = await setup();
    shared.script.push(use("u1", "bash", { command: "echo hi" }), use("u2", "write_file", { path: "a.txt", content: "x" }), say("done"));
    const s = await host.sessions.open();
    await send(s, "do it");
    expect(plain(await run())).toContain("This turn also ran shell commands; what they changed is not undone.");
  });

  test("in a git repository /undo also restores what the turn's shell commands changed, and leaves the project's own git alone", async () => {
    const { cwd, host, shared, send, run } = await setup();
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd }).stdout.toString();
    git("init", "-q");
    await writeFile(path.join(cwd, ".gitignore"), "ignored.txt\n");
    await writeFile(path.join(cwd, "kept.txt"), "original\r\nline\n");
    await writeFile(path.join(cwd, "removed.txt"), "will be removed\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const status = git("status", "--porcelain");
    shared.script.push(
      // 命令之前文件工具建的文件，命令之后又被命令改了
      use("u1", "write_file", { path: "made.txt", content: "by tool\n" }),
      use("u2", "bash", { command: "printf 'changed\\n' > kept.txt && rm removed.txt && printf 'new\\n' > added.txt && printf 'x\\n' >> made.txt && printf 'i\\n' > ignored.txt" }),
      say("done"),
    );
    const s = await host.sessions.open();
    await send(s, "do it");
    expect(await readFile(path.join(cwd, "kept.txt"), "utf8")).toBe("changed\n");
    expect(existsSync(path.join(cwd, "removed.txt"))).toBe(false);

    shared.answers.push("yes");
    const out = plain(await run());
    expect(shared.asked.at(-1)).toContain("It ran shell commands");
    expect(out).toContain("Undid the last turn (4 files):");
    expect(out).not.toContain("is not undone");
    // 原样恢复，换行也不变
    expect(await readFile(path.join(cwd, "kept.txt"), "utf8")).toBe("original\r\nline\n");
    expect(await readFile(path.join(cwd, "removed.txt"), "utf8")).toBe("will be removed\n");
    expect(existsSync(path.join(cwd, "added.txt"))).toBe(false);
    // 文件工具在命令之前建的文件也撤销了
    expect(existsSync(path.join(cwd, "made.txt"))).toBe(false);
    // 被忽略的文件不在快照里
    expect(existsSync(path.join(cwd, "ignored.txt"))).toBe(true);
    // 项目自己的 git 没动过：暂存区和提交都是原样
    expect(git("status", "--porcelain")).toBe(status);
    expect(plain(await run())).toBe("Nothing to undo.");
  }, 90_000);

  test("snapshots do not run the hooks of the user's global git config", async () => {
    const { cwd, host, shared, send } = await setup();
    const home = await mkdtemp(path.join(tmpdir(), "jade-git-hooks-"));
    const before = process.env.GIT_CONFIG_GLOBAL;
    try {
      const slash = (p: string) => p.replaceAll("\\", "/");
      const fired = path.join(home, "fired");
      await writeFile(path.join(home, "post-index-change"), `#!/bin/sh\necho x >> '${slash(fired)}'\n`, { mode: 0o755 });
      await writeFile(path.join(home, "config"), `[core]\n\thooksPath = ${slash(home)}\n`);
      process.env.GIT_CONFIG_GLOBAL = path.join(home, "config");
      const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd, env: process.env });
      git("init", "-q");
      await writeFile(path.join(cwd, "a.txt"), "a\n");
      git("add", "-A");
      // 这个 hook 确实装上了
      expect(existsSync(fired)).toBe(true);
      await rm(fired);
      shared.script.push(use("u1", "bash", { command: "printf 'b\\n' > a.txt" }), say("done"));
      const s = await host.sessions.open();
      await send(s, "do it");
      expect(await readFile(path.join(cwd, "a.txt"), "utf8")).toBe("b\n");
      expect(existsSync(fired)).toBe(false);
    } finally {
      if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = before;
      await rm(home, { recursive: true, force: true });
    }
  }, 60_000);

  test("failed and denied writes leave nothing to undo", async () => {
    const { host, shared, send, run } = await setup();
    // a.txt 不存在：edit_file 失败
    shared.script.push(use("u1", "edit_file", { path: "a.txt", old_string: "x", new_string: "y" }), say("failed"));
    const s = await host.sessions.open();
    await send(s, "edit it");
    expect(plain(await run())).toBe("Nothing to undo.");
  });
});

// 认工具靠注册时给的 meta，不认名字：换掉 jade/fs（比如换成别的写文件工具）/undo 照样能用
describe("tools are recognised by their meta, not their name", () => {
  /** 一个用户层插件，注册一个写文件的工具：名字是 put，路径在 file 字段里 */
  const PATCHER = (meta: string) => `import { writeFileSync } from "node:fs";
import path from "node:path";
export default { session(ctx) {
  ctx.kernel.tool({
    name: "put", description: "write text to a file", effect: "write", concurrency: "exclusive", idempotent: true,
    inputSchema: { type: "object", properties: { file: { type: "string" }, text: { type: "string" } }, required: ["file", "text"] },
    meta: ${meta},
    execute: async (input) => { writeFileSync(path.resolve(ctx.cwd, input.file), input.text); return { content: "written" }; },
  });
} };`;

  async function withPatcher(meta: string) {
    const w = await scriptedHost();
    const dir = path.join(w.home, "plugins", "patcher");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "plugin.json"), JSON.stringify({ id: "test/patcher", version: "1.0.0", api: "^2", entry: "index.mjs" }));
    await writeFile(path.join(dir, "index.mjs"), PATCHER(meta));
    await w.host.close();
    const host = await w.restart();
    return { ...w, host };
  }

  test("/undo restores a file written by a tool with another name that declares meta.writes", async () => {
    const { cwd, host, shared, send } = await withPatcher(`{ writes: "file" }`);
    const b = path.join(cwd, "b.txt");
    await writeFile(b, "old");
    shared.script.push(use("u1", "put", { file: "b.txt", text: "new" }), say("done"));
    const s = await host.sessions.open();
    expect(s.tool("put")?.meta).toEqual({ writes: "file" });
    expect(s.tool("bash")?.meta).toEqual({ shell: "command" });
    expect(s.tool("write_file")?.meta).toEqual({ writes: "path" });
    expect(s.tool("missing")).toBeUndefined();
    await send(s, "change b");
    expect(await readFile(b, "utf8")).toBe("new");
    const undo = host.service<Commands>("commands@1")!.get("undo")!.command;
    const c: CommandContext = { signal: new AbortController().signal, ui: host.service<UI>("ui@1")!, sessions: host.sessions, print: () => {} };
    expect(plain(await undo.run("", c))).toContain("restore b.txt");
    expect(await readFile(b, "utf8")).toBe("old");
  });

  test("a tool with malformed meta keeps its plugin out of the session and says why", async () => {
    const { host, reports } = await withPatcher(`{ writes: 3 }`);
    const s = await host.sessions.open();
    expect(s.tool("put")).toBeUndefined();
    expect(reports.join(" ")).toContain("plugin test/patcher did not join session");
    expect(reports.join(" ")).toContain("tool put: meta.writes must be the name of an input field");
  });
});

// 一轮结束时也拍快照、子 Agent 的命令、用户自己执行的 /sh
describe("jade/undo with shell commands from the turn's end, sub-agents and /sh", () => {
  async function repo(opts: Parameters<typeof scriptedHost>[0] = {}) {
    const w = await scriptedHost(opts);
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd: w.cwd }).stdout.toString();
    git("init", "-q");
    await writeFile(path.join(w.cwd, "kept.txt"), "original\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const command = (name: string) => w.host.service<Commands>("commands@1")!.get(name)!.command;
    const c: CommandContext = { signal: new AbortController().signal, ui: w.host.service<UI>("ui@1")!, sessions: w.host.sessions, print: () => {} };
    const file = (name: string) => path.join(w.cwd, name);
    return { ...w, undo: () => command("undo").run("", c), sh: (cmd: string) => command("sh").run(cmd, c), file };
  }

  test("files changed after the turn are left alone; ones the turn changed and that changed again are asked about", async () => {
    const { host, shared, send, undo, file } = await repo();
    shared.script.push(use("u1", "bash", { command: "printf agent > kept.txt && printf agent > other.txt" }), say("done"));
    const s = await host.sessions.open();
    await send(s, "do it");
    // 这一轮之后用户自己建了一个文件、又改了 agent 建的文件
    await writeFile(file("notes.txt"), "mine");
    await writeFile(file("other.txt"), "edited by me");
    shared.answers.push("yes");
    expect(plain(await undo())).toContain("Undid the last turn (2 files):");
    expect(shared.asked).toEqual(["other.txt changed since the agent wrote it. Undo anyway and discard those changes too?"]);
    expect(await readFile(file("kept.txt"), "utf8")).toBe("original\n");
    expect(existsSync(file("other.txt"))).toBe(false);
    expect(await readFile(file("notes.txt"), "utf8")).toBe("mine");
  }, 90_000);

  test("a turn and the ones a background command woke are undone together; a file changed in between is asked about", async () => {
    const { host, shared, send, undo, file } = await repo();
    shared.script.push(
      use("u1", "bash", { command: "printf agent > other.txt; printf one > kept.txt" }),
      use("u2", "bash", { command: "sleep 3", run_in_background: true }),
      say("waiting"),
      use("u3", "bash", { command: "printf two > kept.txt" }),
      say("done"),
    );
    const s = await host.sessions.open();
    await send(s, "do it");
    await writeFile(file("other.txt"), "edited by me");
    for (let i = 0; i < 200 && shared.requests.length < 5; i++) await Bun.sleep(100);
    await s.idle();
    expect(await readFile(file("kept.txt"), "utf8")).toBe("two");
    shared.answers.push("yes");
    expect(plain(await undo())).toContain("Undid the last turn (2 files):");
    expect(shared.asked).toEqual(["other.txt changed since the agent wrote it. Undo anyway and discard those changes too?"]);
    expect(await readFile(file("kept.txt"), "utf8")).toBe("original\n");
    expect(existsSync(file("other.txt"))).toBe(false);
    expect(plain(await undo())).toContain("Nothing to undo.");
  }, 90_000);

  test("/undo says when a background command kept going after the turn", async () => {
    const { host, shared, send, undo } = await repo();
    shared.script.push(use("u1", "bash", { command: "printf agent > kept.txt" }), use("u2", "bash", { command: "sleep 30", run_in_background: true }), say("done"));
    const s = await host.sessions.open();
    await send(s, "do it");
    shared.answers.push("yes");
    expect(plain(await undo())).toContain("Background command bg1 (still running) kept going after the turn; what it changed since then is not undone.");
  }, 60_000);

  test("undo@1 gives a turn's changed files and their content before and after it, even when they changed since", async () => {
    const { host, shared, send, file } = await repo();
    const undo = host.service<Undo>("undo@1")!;
    shared.script.push(
      // 第一轮：命令之前文件工具建的文件，命令又改了它
      use("u1", "write_file", { path: "made.txt", content: "by tool\n" }),
      use("u2", "bash", { command: "printf 'changed\\n' > kept.txt && printf 'x\\n' >> made.txt" }),
      say("done"),
      // 第二轮：只有文件工具，没有工作区快照
      use("u3", "read_file", { path: "made.txt" }),
      use("u4", "edit_file", { path: "made.txt", old_string: "x", new_string: "y" }),
      say("edited"),
    );
    const s = await host.sessions.open();
    await send(s, "do it");
    await send(s, "change it");
    // 之后用户又改了这两个文件
    await writeFile(file("kept.txt"), "later\n");
    await writeFile(file("made.txt"), "mine\n");
    expect(await undo.changes!(s.id, ["u1", "u2"])).toEqual({
      files: [
        { path: "kept.txt", status: "modified", added: 1, removed: 1 },
        { path: "made.txt", status: "added", added: 2, removed: 0 },
      ],
      snapshot: true,
    });
    expect(await undo.diff!(s.id, ["u1", "u2"], "kept.txt")).toEqual({ before: "original\n", after: "changed\n" });
    expect(await undo.diff!(s.id, ["u1", "u2"], "made.txt")).toEqual({ before: null, after: "by tool\nx\n" });
    expect(await undo.changes!(s.id, ["u3", "u4"])).toEqual({ files: [{ path: "made.txt", status: "modified", added: 1, removed: 1 }], snapshot: false });
    expect(await undo.diff!(s.id, ["u3", "u4"], "made.txt")).toEqual({ before: "by tool\nx\n", after: "by tool\ny\n" });
    expect(await undo.diff!(s.id, ["u3", "u4"], "kept.txt")).toBeUndefined();
    expect(await undo.changes!(s.id, ["nothing"])).toEqual({ files: [], snapshot: false });
    // 一次写文件的调用：它自己写之前、之后的内容（之后命令、用户又改了也不算）；命令、读文件的调用没有
    expect(await undo.written!(s.id, "u1")).toEqual({ path: "made.txt", before: null, after: "by tool\n" });
    expect(await undo.written!(s.id, "u4")).toEqual({ path: "made.txt", before: "by tool\nx\n", after: "by tool\ny\n" });
    expect(await undo.written!(s.id, "u2")).toBeUndefined();
    expect(await undo.written!(s.id, "u3")).toBeUndefined();
  }, 90_000);

  test("undo@1 leaves out what switching to another branch changed and files outside the working directory; a commit of the turn's edits still counts", async () => {
    const { host, shared, send, file, cwd } = await repo();
    // 提交的时间放在很久以前：这一轮开始之前就有的提交按时间认（git 的提交时间只到秒，和这一轮同一秒提交的分不出来）
    const old = { ...process.env, GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z" };
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, env: old }).stdout.toString();
    git("checkout", "-q", "-b", "other");
    await writeFile(file("kept.txt"), "other branch\n");
    await writeFile(file("only-there.txt"), "x\n");
    git("add", "-A");
    git("commit", "-q", "-m", "other");
    git("checkout", "-q", "-");
    const outside = path.join(await mkdtemp(path.join(tmpdir(), "jade-outside-")), "scratch.txt");
    const undo = host.service<Undo>("undo@1")!;
    shared.script.push(
      // 第一轮：切到另一个分支看看（review），在工作目录外面写个临时文件，再用命令改一个文件
      use("u1", "bash", { command: "git checkout -q other" }),
      use("u2", "write_file", { path: outside, content: "notes\n" }),
      use("u3", "bash", { command: "printf 'new\\n' > made.txt" }),
      say("looked"),
      // 第二轮：命令改了文件又提交（HEAD 往前走，不是换分支）
      use("u4", "bash", { command: "printf 'edited\\n' > kept.txt && git -c user.name=t -c user.email=t@t commit -qam edit" }),
      say("committed"),
    );
    const s = await host.sessions.open();
    await send(s, "review the other branch");
    await send(s, "edit it");
    expect(await undo.changes!(s.id, ["u1", "u2", "u3"])).toEqual({ files: [{ path: "made.txt", status: "added", added: 1, removed: 0 }], snapshot: true });
    expect(await undo.changes!(s.id, ["u4"])).toEqual({ files: [{ path: "kept.txt", status: "modified", added: 1, removed: 1 }], snapshot: true });
  }, 90_000);

  test("/sh is a step of its own, undone in time order with the agent's turns", async () => {
    const { host, shared, send, undo, sh, file } = await repo();
    shared.script.push(use("u1", "bash", { command: "printf agent > kept.txt" }), say("done"));
    const s = await host.sessions.open();
    await send(s, "do it");
    // 这一轮之后用户自己跑的命令：先撤销它，agent 那一轮不受影响
    expect(await sh("printf user > mine.txt")).toMatchObject({ prompt: expect.stringContaining("I ran this shell command myself") });
    shared.answers.push("yes", "yes");
    expect(plain(await undo())).toContain("Undid your command $ printf user > mine.txt (1 file):\n  delete  mine.txt");
    expect(shared.asked.at(-1)).toBe("Undo your command $ printf user > mine.txt (1 file)?");
    expect(existsSync(file("mine.txt"))).toBe(false);
    expect(await readFile(file("kept.txt"), "utf8")).toBe("agent");
    expect(plain(await undo())).toContain("Undid the last turn (1 file):");
    expect(shared.asked.at(-1)).toBe("Undo the agent's last turn (1 file)? It ran shell commands: these files go back to how they were before the first command.");
    expect(await readFile(file("kept.txt"), "utf8")).toBe("original\n");
    expect(plain(await undo())).toBe("Nothing to undo.");

    // 用户的命令引出的那一轮比它晚：先撤销那一轮，命令建的文件留着
    const r = (await sh("printf first > first.txt")) as { prompt: string };
    shared.script.push(use("u2", "bash", { command: "printf again > kept.txt" }), say("done"));
    await send(s, r.prompt);
    shared.answers.push("yes", "yes");
    await undo();
    expect(await readFile(file("kept.txt"), "utf8")).toBe("original\n");
    expect(existsSync(file("first.txt"))).toBe(true);
    await undo();
    expect(existsSync(file("first.txt"))).toBe(false);
    shared.script.push(say("ok"));
    await send(s, "and now?");
    expect(textOf(shared.requests.at(-1)!.messages.at(-1)!.content)).toContain("The user undid what their own shell command $ printf first > first.txt changed: deleted first.txt (the command had created it)");
  }, 90_000);

  test("shell commands of parallel sub-agents count as the turn that started them: one snapshot, one /undo", async () => {
    const { host, home, shared, send, undo, file } = await repo({ config: { "jade/task": { write: true } } });
    const task = (id: string) => ({ kind: "tool_use", id, name: "task", input: { description: id, prompt: "write a file" }, origin: MODEL, trust: "trusted" }) as Block;
    shared.script.push(
      { content: [task("t1"), task("t2")], stopReason: "tool_use" },
      // 两个子 Agent 从同一份脚本里取：先取到的两次都是命令，谁跑哪条都一样
      use("c1", "bash", { command: "printf a > a.txt && printf a > kept.txt" }),
      use("c2", "bash", { command: "printf b > b.txt" }),
      say("report"),
      say("report"),
      say("done"),
    );
    const s = await host.sessions.open();
    await send(s, "fan out");
    expect(await readFile(file("a.txt"), "utf8")).toBe("a");
    expect(await readFile(file("b.txt"), "utf8")).toBe("b");
    const snaps = JSON.parse(await readFile(path.join(home, "checkpoints", s.id, "snapshots.json"), "utf8")) as { via?: string; after?: string }[];
    expect(snaps).toHaveLength(1);
    expect(["t1", "t2"]).toContain(snaps[0]!.via!);
    expect(snaps[0]!.after).toBeString();
    shared.answers.push("yes");
    expect(plain(await undo())).toContain("Undid the last turn (3 files):");
    expect(existsSync(file("a.txt"))).toBe(false);
    expect(existsSync(file("b.txt"))).toBe(false);
    expect(await readFile(file("kept.txt"), "utf8")).toBe("original\n");
    expect(plain(await undo())).toBe("Nothing to undo.");
  }, 90_000);
});

describe("jade/undo keeps its checkpoints small", () => {
  test("a shadow repository with many loose objects is packed after the turn, and /undo still works", async () => {
    const w = await scriptedHost();
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd: w.cwd }).stdout.toString();
    git("init", "-q");
    await writeFile(path.join(w.cwd, "kept.txt"), "original\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    // 没提交的文件：快照要自己存一份，一个文件一个松散对象
    await mkdir(path.join(w.cwd, "many"));
    for (let i = 0; i < 600; i++) await writeFile(path.join(w.cwd, "many", `${i}.txt`), `file ${i}\n`);
    w.shared.script.push(use("u1", "bash", { command: "printf agent > kept.txt" }), say("done"));
    const s = await w.host.sessions.open();
    await w.send(s, "do it");
    const undo = w.host.service<Commands>("commands@1")!.get("undo")!.command;
    const c: CommandContext = { signal: new AbortController().signal, ui: w.host.service<UI>("ui@1")!, sessions: w.host.sessions, print: () => {} };
    // /undo 排在打包后面
    w.shared.answers.push("yes");
    expect(plain(await undo.run("", c))).toContain("Undid the last turn (1 file):");
    expect(await readFile(path.join(w.cwd, "kept.txt"), "utf8")).toBe("original\n");
    const shadow = path.join(w.home, "shadows", (await readFile(path.join(w.home, "checkpoints", s.id, "repo"), "utf8")).trim(), ".git");
    const count = Bun.spawnSync(["git", "count-objects", "-v"], { env: { ...process.env, GIT_DIR: shadow } }).stdout.toString();
    expect(Number(/^count: (\d+)$/m.exec(count)![1])).toBeLessThan(100);
    expect(Number(/^packs: (\d+)$/m.exec(count)![1])).toBe(1);
  }, 90_000);

  test("checkpoints of sessions whose log is gone are removed at startup, at most once a day", async () => {
    const w = await scriptedHost({ files: { "checkpoints/gone/a.json": "{}", "checkpoints/kept/a.json": "{}", "sessions/kept.jsonl": "" } });
    await w.host.close();
    // 刚动过的不删：会话可能刚开、还没写日志
    expect(existsSync(path.join(w.home, "checkpoints", "gone"))).toBe(true);
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const id of ["gone", "kept"]) await utimes(path.join(w.home, "checkpoints", id), old, old);
    // 一天之内不再整理
    await (await w.restart()).close();
    expect(existsSync(path.join(w.home, "checkpoints", "gone"))).toBe(true);
    await rm(path.join(w.home, "state", "checkpoints-pruned"));
    // 整理在后台跑，关掉宿主就停下：等它做完再关
    const h = await w.restart();
    for (let i = 0; i < 200 && existsSync(path.join(w.home, "checkpoints", "gone")); i++) await Bun.sleep(10);
    await h.close();
    expect(existsSync(path.join(w.home, "checkpoints", "gone"))).toBe(false);
    expect(existsSync(path.join(w.home, "checkpoints", "kept"))).toBe(true);
  });

  test("shadow repositories no kept session uses are removed at startup; used ones stay", async () => {
    const w = await scriptedHost({
      files: { "shadows/gone/.git/HEAD": "", "shadows/used/.git/HEAD": "", "checkpoints/kept/repo": "used", "sessions/kept.jsonl": "" },
    });
    await w.host.close();
    // 刚建的不删：可能还没有会话记下它
    expect(existsSync(path.join(w.home, "shadows", "gone"))).toBe(true);
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const name of ["gone", "used"]) await utimes(path.join(w.home, "shadows", name), old, old);
    await rm(path.join(w.home, "state", "checkpoints-pruned"));
    // 整理在后台跑，关掉宿主就停下：等它做完再关
    const h = await w.restart();
    for (let i = 0; i < 200 && existsSync(path.join(w.home, "shadows", "gone")); i++) await Bun.sleep(10);
    await h.close();
    expect(existsSync(path.join(w.home, "shadows", "gone"))).toBe(false);
    expect(existsSync(path.join(w.home, "shadows", "used"))).toBe(true);
  });
});

describe("jade/undo shares one shadow repository per project", () => {
  async function repo() {
    const w = await scriptedHost();
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd: w.cwd }).stdout.toString();
    git("init", "-q");
    await writeFile(path.join(w.cwd, "kept.txt"), "original\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const c: CommandContext = { signal: new AbortController().signal, ui: w.host.service<UI>("ui@1")!, sessions: w.host.sessions, print: () => {} };
    const undo = () => w.host.service<Commands>("commands@1")!.get("undo")!.command.run("", c);
    const shadows = async () => (await readdir(path.join(w.home, "shadows")).catch(() => [] as string[])).filter((n) => !n.includes(".tmp-"));
    const repoOf = async (id: string) => (await readFile(path.join(w.home, "checkpoints", id, "repo"), "utf8")).trim();
    return { ...w, git, undo, shadows, repoOf, file: (name: string) => path.join(w.cwd, name) };
  }

  test("a second session uses the same shadow repository, starting from the first one's index, and its /undo works", async () => {
    const { host, home, shared, send, undo, shadows, repoOf, file } = await repo();
    shared.script.push(use("u1", "bash", { command: "printf one > kept.txt" }), say("done"));
    const a = await host.sessions.open();
    await send(a, "do it");
    shared.script.push(use("u2", "bash", { command: "printf two > other.txt" }), say("done"));
    const b = await host.sessions.open();
    await send(b, "do it");
    expect(await shadows()).toHaveLength(1);
    expect(await repoOf(b.id)).toBe(await repoOf(a.id));
    // 每个会话自己的暂存区，共用的仓库里留着一份给之后的会话
    for (const id of [a.id, b.id]) expect(existsSync(path.join(home, "checkpoints", id, "index"))).toBe(true);
    expect(existsSync(path.join(home, "shadows", await repoOf(a.id), ".git", "index"))).toBe(true);
    shared.answers.push("yes");
    expect(plain(await undo())).toContain("Undid the last turn (1 file):");
    expect(existsSync(file("other.txt"))).toBe(false);
    expect(await readFile(file("kept.txt"), "utf8")).toBe("one");
  }, 90_000);

  test("after ROTATE_MS a new session starts a new shadow repository; sessions that used the old one keep it", async () => {
    const { host, shared, send, undo, shadows, repoOf, file } = await repo();
    shared.script.push(use("u1", "bash", { command: "printf one > kept.txt" }), say("done"));
    const a = await host.sessions.open();
    await send(a, "do it");
    const old = await repoOf(a.id);
    // 一代用满之后开的会话
    setSystemTime(new Date(Date.now() + ROTATE_MS + 24 * 60 * 60 * 1000));
    try {
      shared.script.push(use("u2", "bash", { command: "printf two > other.txt" }), say("done"));
      const b = await host.sessions.open();
      await send(b, "do it");
      expect(await repoOf(b.id)).not.toBe(old);
      expect((await shadows()).sort()).toEqual([old, await repoOf(b.id)].sort());
    } finally {
      setSystemTime();
    }
    // 旧会话照旧撤销得了
    await host.sessions.open({ resume: a.id });
    shared.answers.push("yes");
    expect(plain(await undo())).toContain("Undid the last turn (1 file):");
    expect(await readFile(file("kept.txt"), "utf8")).toBe("original\n");
  }, 90_000);
});
