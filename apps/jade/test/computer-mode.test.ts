// jade/computer 的 computer 模式：主会话只有 use_computer，它开的子会话只有 computer 工具和很短的系统提示词。
// 子会话里不真的操作屏幕：给 computer 一个超出范围的等待，它在碰驱动之前就报错。插件在 macOS、Linux 上也注册，但那里的驱动没法在测试里起（没有桌面、要编译 Swift），只在 Windows 上跑。

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CommandContext, Commands } from "../plugins/commands/types.ts";
import type { UI } from "../src/index.ts";
import { ProviderError, type Block, type Message, type RuntimeNotice } from "uncarved";
import { CONTINUE_NOTE, describeSteps, earlierText, HOW_TO_WORK, LIMIT_NOTE, MAX_EARLIER_CHARS, MAX_ROUNDS, notedLines, SAID_NOTE, SAID_STOP, saidBlocks, SYSTEM, systemPrompt, TEXT_ONLY_USE, textReader, useComputerTool, WRAP_UP, type Control } from "../plugins/computer/delegate.ts";
import { EXTENSION_ID } from "../plugins/computer/browser.ts";
import { findBrowser } from "../plugins/computer/find-browser.ts";
import { lockFile } from "../plugins/computer/lock.ts";
import { DELEGATION } from "../src/session.ts";
import { cleanup, MODEL, say, scriptedHost, type Step, textOf, use, userText } from "./scripted-ui.ts";

afterEach(cleanup);
setDefaultTimeout(30_000);

/** 子会话的截图是真的屏幕：前台窗口读不到控件时会请模型读字，用掉给子会话准备的回复 */
const NO_READ = { config: { "jade/computer": { read: false } } };

const names = (req: { tools: { name: string }[] }) => req.tools.map((t) => t.name);

describe.skipIf(process.platform !== "win32")("computer mode", () => {
  let before: string | undefined;
  beforeEach(() => {
    before = process.env.JADE_COMPUTER;
    process.env.JADE_COMPUTER = "1";
  });
  afterEach(() => {
    if (before === undefined) delete process.env.JADE_COMPUTER;
    else process.env.JADE_COMPUTER = before;
  });

  test("a model that cannot see images gets use_computer for web pages, and its child gets no picture of the desktop", async () => {
    const { host, shared, send } = await scriptedHost(NO_READ);
    shared.current = { ...shared.current!, vision: false };
    shared.script.push(use("u1", "use_computer", { goal: "read a page" }), say("Read it."), say("done"));
    const s = await host.sessions.open();
    await send(s, "read a page for me");
    const [main, child] = shared.requests;
    const tool = main!.tools.find((t) => t.name === "use_computer");
    // 没有 Chrome / Edge 的机器上不给
    if (!findBrowser(process.env)) return expect(tool).toBeUndefined();
    expect(tool!.description).toStartWith(TEXT_ONLY_USE);
    expect(child!.system.at(-1)!.text).toBe(systemPrompt("windows", undefined, true));
    expect(child!.tools[0]!.description).toStartWith("You cannot see images");
    expect(child!.messages[0]!.content.some((b) => b.kind === "image")).toBe(false);
    expect(textOf(child!.messages[0]!.content)).toContain("No web page of yours is open");
  });

  test("the main session hands the task to a child that has only the computer tool and a short system prompt", async () => {
    const { host, home, shared, send } = await scriptedHost(NO_READ);
    shared.script.push(
      use("u1", "use_computer", { goal: "open notepad", details: "report the window title" }),
      // 子会话
      { ...use("c1", "computer", { action: "wait", ms: 20_000 }), usage: { inputTokens: 1000, outputTokens: 10 } },
      say("Notepad is open.", { inputTokens: 1200, outputTokens: 20 }),
      // 主会话
      say("done"),
    );
    const s = await host.sessions.open();
    const progress: unknown[] = [];
    s.subscribe((n: RuntimeNotice) => void (n.type === "tool-progress" && progress.push(n.update)));
    await send(s, "open notepad for me");

    const [main, child, child2, after] = shared.requests;
    expect(names(main!)).toContain("use_computer");
    expect(names(main!)).not.toContain("computer");
    expect(names(child!)).toEqual(["computer"]);
    // 系统提示词只有核心的委派说明和 SYSTEM：写代码的提示词、环境、别的插件的段落都没有
    expect(child!.system.map((seg) => seg.text)).toEqual([DELEGATION, SYSTEM]);
    // 任务后面附着交任务时的截图和控件列表（没有桌面、截不到图时没有），最后是怎么做的提醒
    const [task, ...rest] = child!.messages[0]!.content;
    const look = rest.slice(0, -1);
    expect(textOf([task!])).toBe("open notepad\n\nreport the window title");
    expect(textOf([rest.at(-1)!])).toBe(HOW_TO_WORK);
    if (look.length) expect(look.map((b) => b.kind).slice(0, 2)).toEqual(["text", "image"]);
    expect(child2!.messages).toHaveLength(3);
    expect(textOf(after!.messages.at(-1)!.content)).toBe("Notepad is open.");
    expect(progress).toEqual([
      { kind: "computer-start" },
      { kind: "computer-model" },
      { kind: "computer-step", input: { action: "wait", ms: 20_000 }, decision: "allow" },
      { kind: "computer-model" },
    ]);
    const logged = (await s.history()).filter((e) => e.type === "jade/computer/subagent").map((e) => e.data);
    expect(logged).toEqual([{ toolUseId: "u1", usage: { inputTokens: 2200, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 }, byModel: { s1: { inputTokens: 2200, outputTokens: 30 } } }]);
    // 子会话的日志里每个 computer 调用一条计时（这次超出范围的等待在碰驱动之前就报错：没有命令）
    const childId = (await s.history()).flatMap((e) => (e.type === "tool.completed" ? [(e.data as { child?: { sessionId: string } }).child?.sessionId] : [])).find(Boolean)!;
    const kid = (await readFile(path.join(home, "sessions", `${childId}.jsonl`), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const timing = kid.filter((e) => e.type === "jade/computer/timing").map((e) => e.data);
    expect(timing).toHaveLength(1);
    expect(timing[0]).toMatchObject({ toolUseId: "c1", commands: 0, act: 0 });
    // 没配 effort：子会话用默认的 low，主会话不带
    expect(child!.ext?.asked).toEqual({ effort: "low", unlessSet: true, session: childId });
    expect(main!.ext?.asked).toBeUndefined();
  });

  test("text is read without thinking; a service that rejects that is asked with low effort from then on", async () => {
    const run = async (reject: number | undefined) => {
      const efforts: string[] = [];
      const read = textReader({
        withEffort: (r, effort) => ({ ...r, ext: { effort } }),
        complete: async (r) => {
          efforts.push(r.ext!.effort as string);
          if (reject && r.ext!.effort === "off") throw new ProviderError("no", { retryable: false, status: reject });
          return { content: [], stopReason: "end", model: "m" } as never;
        },
      });
      const request = { system: [], messages: [], tools: [] };
      const signal = new AbortController().signal;
      await read(request, { signal }).catch(() => efforts.push("failed"));
      await read(request, { signal }).catch(() => efforts.push("failed"));
      return efforts;
    };
    expect(await run(undefined)).toEqual(["off", "off"]);
    expect(await run(400)).toEqual(["off", "low", "low"]);
    // 别的错误不是因为关了思考
    expect(await run(401)).toEqual(["off", "failed", "off", "failed"]);
  });

  test("the effort setting goes into every request of the child, and only the child", async () => {
    const { host, shared, send } = await scriptedHost({ config: { "jade/computer": { read: false, effort: " Medium " } } });
    shared.script.push(use("u1", "use_computer", { goal: "open notepad" }), use("c1", "computer", { action: "wait", ms: 20_000 }), say("Opened."), say("done"));
    await send(await host.sessions.open(), "open notepad for me");
    const [main, child, child2] = shared.requests;
    expect(main!.ext?.asked).toBeUndefined();
    // 明确配置了的不看用户给模型设的
    for (const req of [child!, child2!]) expect(req.ext?.asked).toMatchObject({ effort: "medium", unlessSet: false });
  });

  test("use_computer waits while another jade holds the screen and goes on once it lets go", async () => {
    const { host, home, shared, send } = await scriptedHost(NO_READ);
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      await mkdir(path.dirname(lockFile(home)), { recursive: true });
      await writeFile(lockFile(home), String(other.pid));
      shared.script.push(use("u1", "use_computer", { goal: "open notepad" }), say("Notepad is open."), say("done"));
      const s = await host.sessions.open();
      const progress: unknown[] = [];
      s.subscribe((n: RuntimeNotice) => void (n.type === "tool-progress" && progress.push(n.update)));
      setTimeout(() => void rm(lockFile(home), { force: true }), 700);
      await send(s, "open notepad for me");
      expect(progress.slice(0, 2)).toEqual([{ kind: "computer-wait", pid: other.pid }, { kind: "computer-start" }]);
      expect(textOf(shared.requests.at(-1)!.messages.at(-1)!.content)).toBe("Notepad is open.");
      expect(existsSync(lockFile(home))).toBe(false);
    } finally {
      other.kill();
    }
  });

  // 子会话每次请求模型之前交给测试：这时说的话，这次请求里没有
  const BEFORE_CHILD = {
    "plugins/before/plugin.json": JSON.stringify({ id: "test/before", version: "1.0.0", api: "^2", entry: "index.mjs" }),
    "plugins/before/index.mjs": `export default { session(ctx) {
      if (!ctx.session.parent) return;
      let n = 0;
      ctx.kernel.hook({ kind: "transform", point: "context.build", order: 200, fn: async (req) => { await globalThis.__beforeChild?.(++n); return req; } });
    } };`,
  };
  const g = globalThis as { __beforeChild?: (n: number) => Promise<void> };
  afterEach(() => void delete g.__beforeChild);

  test("what the user says while the child works reaches it in the same turn, before it does anything else", async () => {
    const { host, home, shared, send, reports } = await scriptedHost({ ...NO_READ, files: BEFORE_CHILD });
    shared.script.push(
      use("u1", "use_computer", { goal: "click the right one" }),
      // 想好这一步的时候还没听到用户的话：不做
      use("c1", "computer", { action: "wait", ms: 20_000 }),
      use("c2", "computer", { action: "wait", ms: 20_000 }),
      say("Clicked the left one, as the user said."),
      say("done"),
    );
    const s = await host.sessions.open();
    const progress: { kind: string }[] = [];
    s.subscribe((n: RuntimeNotice) => void (n.type === "tool-progress" && progress.push(n.update as { kind: string })));
    g.__beforeChild = async (n) => {
      if (n !== 1) return;
      await s.send({ kind: "message", content: userText("no, the left one") }, { join: true });
      await new Promise((r) => setTimeout(r, 100));
    };
    await send(s, "click it");

    const [, first, second, third, after] = shared.requests;
    expect(first!.messages).toHaveLength(1);
    // c1 被拦下，用户的话跟在它的结果后面，标明是用户说的
    expect(second!.messages).toHaveLength(4);
    expect(textOf(second!.messages[2]!.content)).toContain(SAID_STOP);
    expect(second!.messages[3]!.content).toEqual(saidBlocks(userText("no, the left one")));
    // 读到以后照常做事
    const c2 = textOf(third!.messages.at(-1)!.content);
    expect(c2).not.toContain(SAID_STOP);
    expect(progress.filter((p) => p.kind === "computer-said")).toHaveLength(1);
    // 主会话照样看得到，在结果后面
    expect(after!.messages.slice(-2).map((m) => textOf(m.content))).toEqual(["Clicked the left one, as the user said.", "no, the left one"]);
    const childId = (await s.history()).flatMap((e) => (e.type === "tool.completed" ? [(e.data as { child?: { sessionId: string } }).child?.sessionId] : [])).find(Boolean)!;
    const kid = (await readFile(path.join(home, "sessions", `${childId}.jsonl`), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(kid.filter((e) => e.type === "input.received")).toHaveLength(2);
    expect(reports).toEqual([]);
  });

  test("what the user says before the child starts is handed over with the task; nothing carries over to the next call", async () => {
    const { host, home, shared, send } = await scriptedHost(NO_READ);
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      await mkdir(path.dirname(lockFile(home)), { recursive: true });
      await writeFile(lockFile(home), String(other.pid));
      shared.script.push(use("u1", "use_computer", { goal: "open notepad" }), say("Opened."), use("u2", "use_computer", { goal: "close it" }), say("Closed."), say("done"));
      const s = await host.sessions.open();
      s.subscribe((n: RuntimeNotice) => {
        if (n.type !== "tool-progress" || (n.update as { kind: string }).kind !== "computer-wait") return;
        void s.send({ kind: "message", content: userText("the new one") }, { join: true }).then(() => rm(lockFile(home), { force: true }));
      });
      await send(s, "open notepad for me");
      const [, first, , second] = shared.requests;
      expect(first!.messages[0]!.content.slice(1, 3)).toEqual(saidBlocks(userText("the new one")));
      expect(textOf(second!.messages.at(-1)!.content)).not.toContain(SAID_NOTE);
    } finally {
      other.kill();
    }
  });

  test("stopping by word stops the child too", async () => {
    const { host, shared, send } = await scriptedHost({ ...NO_READ, files: BEFORE_CHILD });
    shared.script.push(use("u1", "use_computer", { goal: "x" }), use("c1", "computer", { action: "wait", ms: 20_000 }), say("never"), say("never"));
    const s = await host.sessions.open();
    g.__beforeChild = async () => {
      await s.send({ kind: "message", content: userText("停") }, { join: true });
      await new Promise((r) => setTimeout(r, 100));
    };
    await send(s, "go");
    expect(shared.requests.length).toBeLessThanOrEqual(2);
    expect((await s.history()).filter((e) => e.type === "turn.ended").map((e) => (e.data as { reason: string }).reason)).toEqual(["aborted"]);
  });

  test("without jade/halt what the user says still reaches the child", async () => {
    const { host, shared, send } = await scriptedHost({ ...NO_READ, files: { ...BEFORE_CHILD, "plugins.json": JSON.stringify({ disabled: ["jade/halt"] }) } });
    shared.script.push(use("u1", "use_computer", { goal: "x" }), say("a"), say("b"), say("done"));
    const s = await host.sessions.open();
    g.__beforeChild = async (n) => {
      if (n !== 1) return;
      await s.send({ kind: "message", content: userText("停") }, { join: true });
      await new Promise((r) => setTimeout(r, 100));
    };
    await send(s, "go");
    expect(textOf(shared.requests[2]!.messages.at(-1)!.content)).toContain("停");
    expect((await s.history()).filter((e) => e.type === "turn.ended").map((e) => (e.data as { reason: string }).reason)).toEqual(["end"]);
  });

  test("calling use_computer again in the same turn continues the same child; the next turn opens a new one", async () => {
    const { host, shared, send } = await scriptedHost(NO_READ);
    shared.script.push(
      use("u1", "use_computer", { goal: "find the review time" }),
      say("Noted: review at 3:10 PM."),
      use("u2", "use_computer", { goal: "reply with the review time" }),
      say("Sent."),
      say("done"),
      // 下一轮
      use("u3", "use_computer", { goal: "something else" }),
      say("Did it."),
      say("done again"),
    );
    const s = await host.sessions.open();
    await send(s, "reply to Mei");
    const [, first, , second] = shared.requests;
    // 第二次交的任务接在同一个子会话的对话后面
    expect(second!.messages.length).toBe(first!.messages.length + 2);
    expect(textOf(second!.messages.at(-1)!.content)).toContain(CONTINUE_NOTE);
    expect(textOf(second!.messages.at(-1)!.content)).toContain("reply with the review time");
    await send(s, "now something else");
    expect(shared.requests[6]!.messages).toHaveLength(1);
    // 两次调用的结果引用的是同一个子会话；内核检查过引用解析得到
    const refs = (await s.history()).flatMap((e) => (e.type === "tool.completed" ? [(e.data as { child?: { sessionId: string } }).child?.sessionId] : []));
    expect(refs).toHaveLength(3);
    expect(refs[0]).toBe(refs[1]!);
    expect(refs[2]).not.toBe(refs[0]!);
  });

  test("a child that runs out of turns is asked for a report, and the main session is told it stopped early", async () => {
    const { host, shared, send } = await scriptedHost(NO_READ);
    shared.script.push(
      use("u1", "use_computer", { goal: "do a long thing" }),
      // 子会话：一直调用工具，不写报告
      ...Array.from({ length: MAX_ROUNDS }, (_, i) => use(`c${i}`, "computer", { action: "wait", ms: 20_000 })),
      say("Did half of it."),
      // 主会话
      say("done"),
    );
    const s = await host.sessions.open();
    await send(s, "go");

    const reqs = shared.requests;
    expect(reqs).toHaveLength(MAX_ROUNDS + 3);
    // 第 MAX_ROUNDS 次回复之后不再请求子会话的下一轮，而是追加 WRAP_UP 要报告
    expect(textOf(reqs[MAX_ROUNDS + 1]!.messages.at(-1)!.content)).toBe(WRAP_UP);
    expect(textOf(reqs.at(-1)!.messages.at(-1)!.content)).toBe(`${LIMIT_NOTE}\n\nDid half of it.`);
  });

  test("a Noted: line written before a tool call is not taken for the report when the child runs out of turns", async () => {
    const { host, shared, send } = await scriptedHost(NO_READ);
    const noted: Step = { content: [{ kind: "text", text: "Noted: price 245.", origin: MODEL, trust: "trusted" }, ...(use("c0", "computer", { action: "wait", ms: 20_000 }) as { content: Block[] }).content], stopReason: "tool_use" };
    shared.script.push(
      use("u1", "use_computer", { goal: "do a long thing" }),
      noted,
      ...Array.from({ length: MAX_ROUNDS - 1 }, (_, i) => use(`c${i + 1}`, "computer", { action: "wait", ms: 20_000 })),
      say("Found three prices."),
      say("done"),
    );
    const s = await host.sessions.open();
    await send(s, "go");

    const reqs = shared.requests;
    expect(textOf(reqs[MAX_ROUNDS + 1]!.messages.at(-1)!.content)).toBe(WRAP_UP);
    expect(textOf(reqs.at(-1)!.messages.at(-1)!.content)).toBe(`${LIMIT_NOTE}\n\nFound three prices.`);
  });

  test("the model configured for the computer sub-agent is the one it calls; the main session keeps its own", async () => {
    const { host, shared, send } = await scriptedHost({ config: { "jade/computer": { model: "seeing", read: false } } });
    shared.script.push(use("u1", "use_computer", { goal: "open notepad" }), say("Notepad is open."), say("done"));
    const s = await host.sessions.open();
    await send(s, "go");
    expect(shared.modelOptions).toEqual(["seeing"]);
    expect(shared.requests).toHaveLength(3);
  });

  test("other plugins' sub-agents do not get the computer tool, even ones that may write", async () => {
    const { host, shared, send } = await scriptedHost({ config: { "jade/task": { write: true }, "jade/computer": { read: false } } });
    shared.script.push(use("u1", "task", { description: "look", prompt: "anything" }), say("report"), say("done"));
    const s = await host.sessions.open();
    await send(s, "go");
    expect(names(shared.requests[1]!)).not.toContain("computer");
    expect(names(shared.requests[1]!)).not.toContain("use_computer");
  });

  test("without JADE_COMPUTER=1 there is neither tool", async () => {
    delete process.env.JADE_COMPUTER;
    const { host, shared, send } = await scriptedHost(NO_READ);
    shared.script.push(say("hi"));
    const s = await host.sessions.open();
    await send(s, "go");
    expect(names(shared.requests[0]!)).not.toContain("use_computer");
    expect(names(shared.requests[0]!)).not.toContain("computer");
  });

  test('{"jade/computer": {"enabled": true}} turns it on without JADE_COMPUTER', async () => {
    delete process.env.JADE_COMPUTER;
    const { host, shared, send } = await scriptedHost({ config: { "jade/computer": { enabled: true } } });
    shared.script.push(say("hi"));
    await send(await host.sessions.open(), "go");
    expect(names(shared.requests[0]!)).toContain("use_computer");
  });

  test("/computer on|off writes config.json and applies from the next session", async () => {
    delete process.env.JADE_COMPUTER;
    const { host, home, shared, send } = await scriptedHost({ config: { "jade/computer": { model: "seeing" } } });
    const c: CommandContext = { signal: new AbortController().signal, ui: host.service<UI>("ui@1")!, sessions: host.sessions, print: () => {} };
    const computer = (args: string) => host.service<Commands>("commands@1")!.get("computer")!.command.run(args, c);
    const config = async () => JSON.parse(await readFile(path.join(home, "config.json"), "utf8"));

    expect(String(await computer(""))).toContain("Computer use (beta) is off.");
    expect(String(await computer("maybe"))).toBe("usage: /computer [on|off|speech [languages]|browser [hide]|profile [number|auto]]");
    expect(await computer("on")).toBe("Computer use (beta) is on from the next session (/clear or restart).");
    // 别的配置原样留下
    expect(await config()).toMatchObject({ "jade/approval": { mode: "yolo" }, "jade/computer": { model: "seeing", enabled: true } });
    shared.script.push(say("hi"), say("hi"));
    await send(await host.sessions.open(), "go");
    expect(names(shared.requests[0]!)).toContain("use_computer");

    await computer("off");
    expect((await config())["jade/computer"]).toEqual({ model: "seeing", enabled: false });
    await send(await host.sessions.open(), "go");
    expect(names(shared.requests[1]!)).not.toContain("use_computer");
  });

  test("/computer profile chooses the browser profile and keeps the other settings", async () => {
    delete process.env.JADE_COMPUTER;
    const root = await mkdtemp(path.join(tmpdir(), "jade-profiles-"));
    const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, ProgramFiles: process.env.ProgramFiles };
    try {
      const { host, home } = await scriptedHost({ config: { "jade/computer": { model: "seeing" } } });
      const c: CommandContext = { signal: new AbortController().signal, ui: host.service<UI>("ui@1")!, sessions: host.sessions, print: () => {} };
      const computer = async (args: string) => String(await host.service<Commands>("commands@1")!.get("computer")!.command.run(args, c));
      const section = async () => JSON.parse(await readFile(path.join(home, "config.json"), "utf8"))["jade/computer"];
      const write = async (file: string, data: unknown) => {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), JSON.stringify(data));
      };
      const data = "Google/Chrome/User Data";
      await write("pf/Google/Chrome/Application/chrome.exe", "");
      await write(`${data}/Local State`, { profile: { last_used: "Default", info_cache: { "Profile 1": { name: "Work" } } } });
      for (const p of ["Default", "Profile 1"]) await write(`${data}/${p}/Secure Preferences`, { extensions: { settings: { [EXTENSION_ID]: { path: path.join(home, "browser-extension") } } } });
      process.env.LOCALAPPDATA = root;
      process.env.ProgramFiles = path.join(root, "pf");

      expect(await computer("profile")).toContain('  2. Chrome "Work" (Profile 1)\n');
      expect(await computer("profile 3")).toContain('There is no browser profile "3"');
      expect(await computer("profile 2")).toContain('Web tasks use Chrome "Work" (Profile 1)');
      expect(await section()).toEqual({ model: "seeing", browserProfile: "Chrome/Profile 1" });
      expect(await computer("profile")).toContain('  2. Chrome "Work" (Profile 1), chosen\n');
      await computer("profile auto");
      expect(await section()).toEqual({ model: "seeing" });
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("saidBlocks", () => {
  test("a model that cannot see images gets the words only", () => {
    const image = { kind: "image", source: { type: "base64", mediaType: "image/png", data: "" }, origin: { by: "user" }, trust: "trusted" } as unknown as Block;
    const content = [...userText("like this"), image];
    expect(saidBlocks(content)).toHaveLength(3);
    expect(saidBlocks(content, true).map((b) => b.kind)).toEqual(["text", "text"]);
    // 只有图：没有可交的，不发一句空的说明
    expect(saidBlocks([image], true)).toEqual([]);
  });
});

describe("use_computer", () => {
  const run = (tool: ReturnType<typeof useComputerTool>, input: unknown) =>
    tool.execute(input, { signal: new AbortController().signal, toolUseId: "t", parent: { sessionId: "s", eventId: "e" }, progress() {} } as never);

  test("needs a goal, and a model that can see images", async () => {
    let spawned = 0;
    const spawn = async () => {
      spawned++;
      throw new Error("no");
    };
    expect(await run(useComputerTool({ spawn }), { goal: " " })).toMatchObject({ isError: true, content: "goal must be a non-empty string" });
    expect(await run(useComputerTool({ spawn }), { goal: "x", details: 1 })).toMatchObject({ isError: true, content: "details must be a string" });
    expect(await run(useComputerTool({ spawn, available: () => false }), { goal: "x" })).toMatchObject({ isError: true });
    expect(spawned).toBe(0);
    expect(await run(useComputerTool({ spawn }), { goal: "x" })).toMatchObject({ isError: true, content: "Could not start the computer sub-agent: no" });
  });

  /** 假的子会话：收到的消息记下来，每次回一段 reply 的文字（"!" 开头的当作出错）；记下开了几个、关了几个 */
  function fakeSpawn(replies: string[], during?: (n: number, event: (type: string) => void, control: Control) => void | Promise<void>) {
    const sent: Block[][] = [];
    const counts = { spawned: 0, closed: 0 };
    const spawn = async (_ref?: unknown, _signal?: unknown, control?: Control) => {
      let listener: ((n: unknown) => void) | undefined;
      const messages: Message[] = [];
      const id = `c${++counts.spawned}`;
      return {
        id,
        state: {
          messages,
          get lastSeq() {
            return messages.length;
          },
        } as never,
        async send(input: { kind: string; content?: Block[] }) {
          sent.push(input.content ?? []);
          messages.push({ role: "user", content: input.content ?? [] } as Message);
          await during?.(sent.length, (type) => listener?.({ type: "event", event: { type, data: {}, origin: { by: "runtime" } } }), control!);
          const reply = replies.shift() ?? "done";
          const text = reply.replace(/^!/, "");
          messages.push({ role: "assistant", content: [{ kind: "text", text, origin: { by: "model" }, trust: "untrusted" }] } as Message);
          if (reply.startsWith("!")) throw new Error("boom");
        },
        subscribe: (fn: typeof listener) => ((listener = fn), () => {}),
        abort() {},
        close: async () => {
          counts.closed++;
          return { sessionId: id, seq: messages.length };
        },
      } as never;
    };
    return { sent, spawn, counts };
  }
  const texts = (blocks: Block[]) => blocks.flatMap((b) => (b.kind === "text" ? [b.text] : []));

  test("words that come while the sub-agent is just starting, or before it is asked for a report, are passed on later", async () => {
    let ready = false;
    const steered: string[][] = [];
    let tool: ReturnType<typeof useComputerTool>;
    // 第一次什么都没回：会再要一次报告
    const { sent, spawn } = fakeSpawn(["", "report"], async (n, event, control) => {
      if (n !== 1) return;
      control.steer = (content) => ready && steered.push(texts(content)) > 0;
      tool.said(userText("early"));
      expect(steered).toEqual([]);
      ready = true;
      event("model.requested");
      await Bun.sleep(1);
      expect(steered).toEqual([[SAID_NOTE, "early"]]);
      ready = false;
      tool.said(userText("late"));
    });
    tool = useComputerTool({ spawn });
    const stop = tool.listen();
    expect(await run(tool, { goal: "x" })).toMatchObject({ content: expect.stringContaining("report") });
    stop();
    expect(texts(sent[1]!)).toEqual([WRAP_UP, SAID_NOTE, "late"]);
  });

  test("a second call in the same turn continues the same sub-agent; a new turn closes it and starts clean", async () => {
    const found = "Noted: Falcon group moved the review to 3:10 PM.\nI found the time; nothing sent.";
    const { sent, spawn, counts } = fakeSpawn([found, "Sent.", "ok"]);
    const tool = useComputerTool({ spawn });
    const first = await run(tool, { goal: "Find the review time, do not send anything" });
    // 子会话还开着：引用指向它此刻的最后一条事件
    expect(first).toMatchObject({ content: found, child: { sessionId: "c1", seq: 2 } });
    expect(counts).toEqual({ spawned: 1, closed: 0 });
    expect(await run(tool, { goal: "Reply to Mei Chen with the review time" })).toMatchObject({ content: "Sent.", child: { sessionId: "c1", seq: 4 } });
    expect(counts).toEqual({ spawned: 1, closed: 0 });
    expect(texts(sent[1]!).slice(0, 2)).toEqual([CONTINUE_NOTE, "Reply to Mei Chen with the review time"]);
    tool.newTurn();
    expect(counts.closed).toBe(1);
    await run(tool, { goal: "Something else" });
    expect(counts.spawned).toBe(2);
    expect(texts(sent[2]!)[0]).toBe("Something else");
  });

  test("a sub-agent that failed is closed; the next one in the turn gets what it noted and reported, before the task", async () => {
    // "!" 开头：子会话回了这段，然后出错
    const { sent, spawn, counts } = fakeSpawn(["!Noted: Falcon group moved the review to 3:10 PM.\nNoted: Ops chat has nothing.", "Sent."]);
    const tool = useComputerTool({ spawn });
    const failing = await run(tool, { goal: "Find the review time, do not send anything" });
    expect(failing).toMatchObject({ isError: true });
    expect(counts).toEqual({ spawned: 1, closed: 1 });
    await run(tool, { goal: "Reply to Mei Chen with the review time" });
    expect(counts.spawned).toBe(2);
    const second = sent[1]!;
    expect(second[0]).toMatchObject({ kind: "text", trust: "untrusted" });
    const earlier = texts(second)[0]!;
    expect(earlier).toContain("Sub-agent 1 was asked: Find the review time, do not send anything");
    expect(earlier).toContain("Noted: Falcon group moved the review to 3:10 PM.\nNoted: Ops chat has nothing.");
    expect(earlier).toContain("Its report: Noted: Falcon");
    expect(texts(second)[1]).toBe("Reply to Mei Chen with the review time");
  });

  test("when a continued sub-agent fails, what it noted in its earlier calls goes to the next one too", async () => {
    const { sent, spawn, counts } = fakeSpawn(["Noted: the code is 4821.\nFound it.","!Noted: the form is open.", "ok"]);
    const tool = useComputerTool({ spawn });
    await run(tool, { goal: "Find the code" });
    expect(await run(tool, { goal: "Open the form" })).toMatchObject({ isError: true });
    expect(counts).toEqual({ spawned: 1, closed: 1 });
    await run(tool, { goal: "Enter the code" });
    const earlier = texts(sent[2]!)[0]!;
    expect(earlier).toContain("Find the code");
    expect(earlier).toContain("Noted: the code is 4821.");
    expect(earlier).toContain("Noted: the form is open.");
  });

  test("notes are the Noted: lines of the replies; the earlier text drops the oldest sub-agents past the limit", () => {
    const m = (role: "user" | "assistant", text: string) => ({ role, content: [{ kind: "text", text, origin: { by: "model" }, trust: "untrusted" }] }) as Message;
    expect(notedLines([m("user", "Noted: not mine"), m("assistant", "Looking.\n  noted: a\nNoted: b"), m("assistant", "done")])).toEqual(["noted: a", "Noted: b"]);
    const big = Array.from({ length: 5 }, (_, i) => ({ task: `task ${i}`, notes: [], report: "x".repeat(1400) }));
    const t = earlierText(big);
    expect(t.length).toBeLessThan(MAX_EARLIER_CHARS + 400);
    expect(t).not.toContain("was asked: task 0");
    expect(t).toContain("was asked: task 4");
  });

  test("describes a call in one line", () => {
    expect(describeSteps({ actions: [{ action: "click", element: 3 }, { action: "type", text: "hi" }, { action: "key", keys: "enter" }, { action: "scroll", x: 1, y: 2, amount: -3 }] })).toBe(
      'click [3] → type "hi" → key enter → scroll 1, 2 -3',
    );
    expect(describeSteps({ action: "screenshot" })).toBe("screenshot");
    expect(
      describeSteps({
        actions: [
          { action: "drag", element: 2, to_x: 5, to_y: 6 },
          { action: "move", element: 4 },
          { action: "click", x: 1, y: 1, ms: 800 },
          { action: "select", element: 7, option: "Team" },
        ],
      }),
    ).toBe('drag [2] to 5, 6 → move [4] → hold 1, 1 800ms → select [7] "Team"');
  });
});
