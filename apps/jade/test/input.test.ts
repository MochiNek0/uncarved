// jade/commands 的输入处理（commands@1.input 背后的 InputController）：终端界面和桌面版共用。tui-frontend.test.ts 经终端界面测了一遍，
// 这里不经过任何界面，直接看它把一行输入交给了谁、显示了什么。

import { expect, test } from "bun:test";
import { plainText, type Session, type SessionManager, type Text, type UI, type UserInput } from "@uncarved/jade-api";
import { commandName, InputController } from "../plugins/commands/input.ts";
import type { InputView } from "../plugins/commands/types.ts";
import type { Command, Commands } from "../plugins/commands/types.ts";
import type { Withdraw } from "../plugins/withdraw/types.ts";

function commandsOf(list: Command[]): Commands {
  return {
    register: () => () => {},
    get: (name) => {
      const c = list.find((x) => x.name === name.toLowerCase());
      return c && { command: c, plugin: "test" };
    },
    list: () => list.map((c) => ({ name: c.name, plugin: "test" })),
    byPrefix: (p) => {
      const c = list.find((x) => x.prefix === p);
      return c && { command: c, plugin: "test" };
    },
  };
}

/** 一个会话：send 的消息要等 release 才算这一轮结束；join 的消息并进这一轮，马上返回 */
function fakeSession() {
  const sent: string[] = [];
  /** 并进正在跑的一轮的消息（send 的 join） */
  const joined: string[] = [];
  /** 发出的消息的全部内容块 */
  const contents: unknown[][] = [];
  let release: (() => void) | undefined;
  const aborted: unknown[] = [];
  /** 内核的阶段：不设时不看（当作在跑） */
  const kernel: { phase?: string; held?: unknown } = {};
  const session = {
    id: "s1",
    get state() {
      return { messages: sent.map(() => ({ role: "user", content: [] })), ...kernel } as unknown as Session["state"];
    },
    send: async (input: UserInput, options?: { join?: boolean }) => {
      if (input.kind === "message" && options?.join) {
        joined.push(input.content.map((b) => (b.kind === "text" ? b.text : "")).join(""));
        contents.push(input.content);
        return;
      }
      if (input.kind === "message") contents.push(input.content);
      if (input.kind === "message") sent.push(input.content.map((b) => (b.kind === "text" ? b.text : "")).join(""));
      await new Promise<void>((r) => (release = r));
    },
    idle: async () => {},
    abort: (reason?: unknown) => {
      aborted.push(reason);
      release?.();
    },
  } as unknown as Session;
  return { session, sent, joined, contents, aborted, kernel, release: () => release?.() };
}

function setup(opts: { commands?: Command[]; withdraw?: Withdraw; draft?: boolean; own?: string[] } = {}) {
  const f = fakeSession();
  const log: string[] = [];
  const printed: string[] = [];
  const echoed: string[] = [];
  let queued: readonly string[] = [];
  let draftText = "";
  let exited = 0;
  const ownRan: string[] = [];
  const view: InputView = {
    busy: () => {},
    queued: (t) => (queued = t),
    echo: (t) => echoed.push(t),
    log: (t: Text) => log.push(plainText(t)),
    print: (t: Text) => printed.push(plainText(t)),
    ...(opts.draft === false ? {} : { draft: { text: () => draftText, set: (t: string) => (draftText = t) } }),
  };
  const input = new InputController({
    commands: commandsOf(opts.commands ?? []),
    ...(opts.withdraw ? { withdraw: opts.withdraw } : {}),
    ui: { interactive: false, notify: () => {}, select: async () => undefined, input: async () => undefined } as UI,
    sessions: {} as SessionManager,
    session: () => f.session,
    view,
    ...(opts.own ? { own: { names: opts.own, run: (name: string) => void ownRan.push(name) } } : {}),
    exit: () => exited++,
  });
  return {
    input,
    ...f,
    log,
    printed,
    echoed,
    ownRan,
    queued: () => queued,
    draft: () => draftText,
    exited: () => exited,
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("a message is sent; one typed while the model works joins that turn, shown right away", async () => {
  const t = setup();
  expect(t.input.submit("first")).toBe("sent");
  await tick();
  expect(t.input.running).toBe(true);
  expect(t.input.submit("second")).toBe("joined");
  expect(t.queued()).toEqual([]);
  expect(t.joined).toEqual(["second"]);
  expect(t.echoed).toEqual(["first", "second"]);
  t.release();
  await tick();
  expect(t.sent).toEqual(["first"]);
  expect(t.input.running).toBe(false);
});

test("a message typed once the kernel is idle again (plugin work after the turn still runs) or holds a plugin change is queued, not joined", async () => {
  const t = setup();
  t.input.submit("first");
  await tick();
  // 这一轮结束了，#say 还在等会话空闲（afterTurn）
  t.kernel.phase = "idle";
  expect(t.input.submit("second")).toBe("queued");
  expect(t.queued()).toEqual(["second"]);
  // 还在队里：再按一次 esc 能放回输入框
  t.input.interrupt();
  t.input.interrupt();
  expect(t.draft()).toBe("second");
  t.kernel.phase = "model";
  t.kernel.held = { plugins: [], resolution: "ask" };
  expect(t.input.submit("third")).toBe("queued");
  expect(t.joined).toEqual([]);
});

test("while a command runs, or something is already queued, a message is queued and sent after it", async () => {
  let finish!: () => void;
  const t = setup({ commands: [{ name: "slow", run: () => new Promise<void>((r) => (finish = r)) }] });
  t.input.submit("/slow");
  await tick();
  expect(t.input.submit("after the command")).toBe("queued");
  expect(t.input.submit("and this")).toBe("queued");
  expect(t.queued()).toEqual(["after the command", "and this"]);
  finish();
  await tick();
  expect(t.sent).toEqual(["after the command"]);
  // 前面还有排着的：照旧排队，不插到它前面
  expect(t.input.submit("third")).toBe("queued");
  t.release();
  await tick();
  t.release();
  await tick();
  t.release();
  await tick();
  expect(t.sent).toEqual(["after the command", "and this", "third"]);
  expect(t.joined).toEqual([]);
});

test("images go with their message as image blocks, also when it joins the running turn", async () => {
  const t = setup();
  const shot = { data: "AAAA", mediaType: "image/png" };
  const image = { kind: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" }, origin: { by: "user" }, trust: "trusted" };
  expect(t.input.submit("look", [shot])).toBe("sent");
  await tick();
  expect(t.contents[0]).toEqual([{ kind: "text", text: "look", origin: { by: "user" }, trust: "trusted" }, image]);
  // 运行中：只有图片的消息也并进这一轮
  expect(t.input.submit("", [shot])).toBe("joined");
  expect(t.contents[1]).toEqual([image]);
  t.release();
  await tick();
  expect(() => t.input.submit("/cost", [shot])).toThrow("images can only be sent with a message");
});

test("commands run, their text is printed, a prefix is the command's shorthand, and a path is not a command", async () => {
  const ran: string[] = [];
  const t = setup({
    commands: [
      { name: "sh", prefix: "!", run: (args) => void ran.push(args) },
      { name: "hello", run: () => "hi there" },
      { name: "ask", run: () => ({ prompt: "from a command" }) },
    ],
  });
  t.input.submit("!git status");
  await tick();
  expect(ran).toEqual(["git status"]);
  t.input.submit("/hello");
  await tick();
  expect(t.printed).toEqual(["hi there"]);
  t.input.submit("/ask");
  await tick();
  expect(t.sent).toEqual(["from a command"]);
  t.release();
  await tick();
  t.input.submit("/nope");
  await tick();
  expect(t.log.at(-1)).toBe("unknown command /nope; /help lists the commands");
  expect(commandName("/usr/bin/x run")).toBeUndefined();
  expect(commandName("/Hello there")).toBe("hello");
});

test("instant and front-end commands run while a turn is running; /exit and /quit exit", async () => {
  const ran: string[] = [];
  const t = setup({ commands: [{ name: "cost", instant: true, run: () => void ran.push("cost") }], own: ["help"] });
  t.input.submit("working");
  await tick();
  expect(t.input.submit("/cost")).toBe("command");
  expect(t.input.submit("/help")).toBe("command");
  await tick();
  expect(ran).toEqual(["cost"]);
  expect(t.ownRan).toEqual(["help"]);
  expect(t.input.submit("/exit")).toBe("command");
  await tick();
  expect(t.exited()).toBe(1);
  t.release();
});

test("an interrupt stops the turn and arms jade/withdraw; a second one moves queued messages back into the input", async () => {
  const armed: string[] = [];
  const t = setup({ withdraw: { arm: (s) => (armed.push(s), true) }, commands: [{ name: "later", run: () => {} }] });
  t.input.submit("first");
  await tick();
  // 命令排着队：后面的消息也排在它后面，不并进这一轮
  t.input.submit("/later");
  t.input.submit("second");
  t.input.interrupt();
  expect(armed).toEqual(["s1"]);
  expect(t.input.withdrawing).toEqual({ session: "s1", messages: 1 });
  expect(t.aborted).toHaveLength(1);
  expect(t.log.at(-1)).toBe("[2 queued messages will still be sent; press esc again to edit them]");
  t.input.interrupt();
  expect(t.log.at(-1)).toBe("[moved 2 queued messages back to the input]");
  expect(t.draft()).toBe("/later\nsecond");
  expect(t.queued()).toEqual([]);
});

test("without an input box a second interrupt clears the queued messages", async () => {
  const t = setup({ draft: false, commands: [{ name: "later", run: () => {} }] });
  t.input.submit("first");
  await tick();
  t.input.submit("/later");
  t.input.interrupt();
  t.input.interrupt();
  expect(t.log.at(-1)).toBe("[cleared 1 queued message]");
  await tick();
  expect(t.sent).toEqual(["first"]);
});

test("stop aborts the running turn and nothing queued runs afterwards", async () => {
  const t = setup({ commands: [{ name: "later", run: () => {} }] });
  t.input.submit("first");
  await tick();
  t.input.submit("/later");
  await t.input.stop();
  expect(t.aborted).toHaveLength(1);
  await tick();
  expect(t.sent).toEqual(["first"]);
  expect(t.input.submit("later")).toBe("queued");
  await tick();
  expect(t.sent).toEqual(["first"]);
});

test("guard hands an error to the view's turn hooks; without them it logs it", async () => {
  const ends: unknown[] = [];
  const f = fakeSession();
  const view: InputView = {
    busy: () => {},
    queued: () => {},
    echo: () => {},
    log: () => {},
    print: () => {},
    turn: { start: () => {}, end: (failed) => void ends.push(failed) },
  };
  const input = new InputController({
    commands: commandsOf([]),
    ui: {} as UI,
    sessions: {} as SessionManager,
    session: () => f.session,
    view,
    exit: () => {},
  });
  await input.guard(async () => {});
  await input.guard(async () => {
    throw new Error("boom");
  });
  expect(ends[0]).toBeUndefined();
  expect((ends[1] as { error: Error }).error.message).toBe("boom");

  const t = setup();
  await t.input.guard(async () => {
    throw new Error("bang");
  });
  expect(t.log.at(-1)).toBe("[error] bang");
});
