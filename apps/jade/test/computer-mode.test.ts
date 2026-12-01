// jade/computer 的 computer 模式：主会话只有 use_computer，它开的子会话只有 computer 工具和很短的系统提示词。
// 子会话里不真的操作屏幕：给 computer 一个超出范围的等待，它在碰驱动之前就报错。插件在 macOS、Linux 上也注册，但那里的驱动没法在测试里起（没有桌面、要编译 Swift），只在 Windows 上跑。

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { CommandContext, Commands } from "@uncarved/jade-api/services";
import type { UI } from "../src/index.ts";
import type { Block, Message, RuntimeNotice } from "uncarved";
import { describeSteps, earlierText, HOW_TO_WORK, LIMIT_NOTE, MAX_EARLIER_CHARS, MAX_ROUNDS, notedLines, SYSTEM, useComputerTool, WRAP_UP } from "../plugins/computer/delegate.ts";
import { DELEGATION } from "../src/session.ts";
import { cleanup, say, scriptedHost, textOf, use } from "./scripted-ui.ts";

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

  test("the main session hands the task to a child that has only the computer tool and a short system prompt", async () => {
    const { host, shared, send } = await scriptedHost(NO_READ);
    shared.script.push(
      use("u1", "use_computer", { task: "open notepad" }),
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
    expect(textOf([task!])).toBe("open notepad");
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
    expect(logged).toEqual([{ toolUseId: "u1", usage: { inputTokens: 2200, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 } }]);
  });

  test("a child that runs out of turns is asked for a report, and the main session is told it stopped early", async () => {
    const { host, shared, send } = await scriptedHost(NO_READ);
    shared.script.push(
      use("u1", "use_computer", { task: "do a long thing" }),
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

  test("the model configured for the computer sub-agent is the one it calls; the main session keeps its own", async () => {
    const { host, shared, send } = await scriptedHost({ config: { "jade/computer": { model: "seeing", read: false } } });
    shared.script.push(use("u1", "use_computer", { task: "open notepad" }), say("Notepad is open."), say("done"));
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
    expect(String(await computer("maybe"))).toBe("usage: /computer [on|off]");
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
});

describe("use_computer", () => {
  const run = (tool: ReturnType<typeof useComputerTool>, input: unknown) =>
    tool.execute(input, { signal: new AbortController().signal, toolUseId: "t", parent: { sessionId: "s", eventId: "e" }, progress() {} } as never);

  test("needs a task, and a model that can see images", async () => {
    let spawned = 0;
    const spawn = async () => {
      spawned++;
      throw new Error("no");
    };
    expect(await run(useComputerTool({ spawn }), { task: " " })).toMatchObject({ isError: true, content: "task must be a non-empty string" });
    expect(await run(useComputerTool({ spawn, available: () => false }), { task: "x" })).toMatchObject({ isError: true });
    expect(spawned).toBe(0);
    expect(await run(useComputerTool({ spawn }), { task: "x" })).toMatchObject({ isError: true, content: "Could not start the computer sub-agent: no" });
  });

  /** 假的子会话：收到的消息记下来，每次回一段 reply 的文字 */
  function fakeSpawn(replies: string[]) {
    const sent: Block[][] = [];
    const spawn = async () => {
      const messages: Message[] = [];
      const reply = replies.shift() ?? "done";
      return {
        id: "c",
        state: { messages } as never,
        async send(input: { kind: string; content?: Block[] }) {
          sent.push(input.content ?? []);
          messages.push({ role: "user", content: input.content ?? [] } as Message);
          messages.push({ role: "assistant", content: [{ kind: "text", text: reply, origin: { by: "model" }, trust: "untrusted" }] } as Message);
        },
        subscribe: () => () => {},
        abort() {},
        close: async () => ({ sessionId: "c", seq: 1 }),
      } as never;
    };
    return { sent, spawn };
  }
  const texts = (blocks: Block[]) => blocks.flatMap((b) => (b.kind === "text" ? [b.text] : []));

  test("a second call in the same turn gets what the first sub-agent noted and reported, before the task; a new turn starts clean", async () => {
    const { sent, spawn } = fakeSpawn(["Noted: Falcon group moved the review to 3:10 PM.\nNoted: Ops chat has nothing.\nI found the time; nothing sent.", "Sent.", "ok"]);
    const tool = useComputerTool({ spawn });
    await run(tool, { task: "Find the review time, do not send anything" });
    expect(sent[0]!.some((b) => b.kind === "text" && b.text.startsWith("Earlier in this same request"))).toBe(false);
    await run(tool, { task: "Reply to Mei Chen with the review time" });
    const second = sent[1]!;
    expect(second[0]).toMatchObject({ kind: "text", trust: "untrusted" });
    const earlier = texts(second)[0]!;
    expect(earlier).toContain("Sub-agent 1 was asked: Find the review time, do not send anything");
    expect(earlier).toContain("Noted: Falcon group moved the review to 3:10 PM.\nNoted: Ops chat has nothing.");
    expect(earlier).toContain("Its report: Noted: Falcon");
    expect(texts(second)[1]).toBe("Reply to Mei Chen with the review time");
    tool.newTurn();
    await run(tool, { task: "Something else" });
    expect(texts(sent[2]!)[0]).toBe("Something else");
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
