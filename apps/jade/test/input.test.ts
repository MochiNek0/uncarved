// jade-api 的 InputController：终端界面和桌面版共用的输入处理。tui-frontend.test.ts 经终端界面测了一遍，
// 这里不经过任何界面，直接看它把一行输入交给了谁、显示了什么。

import { expect, test } from "bun:test";
import { plainText, type Session, type SessionManager, type Text, type UI, type UserInput } from "@uncarved/jade-api";
import { commandName, InputController, type InputView } from "@uncarved/jade-api/frontend";
import type { Command, Commands, Steer, Withdraw } from "@uncarved/jade-api/services";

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

/** 一个会话：send 的消息要等 release 才算这一轮结束 */
function fakeSession() {
  const sent: string[] = [];
  /** 发出的消息的全部内容块 */
  const contents: unknown[][] = [];
  let release: (() => void) | undefined;
  const aborted: unknown[] = [];
  const session = {
    id: "s1",
    get state() {
      return { messages: sent.map(() => ({ role: "user", content: [] })) } as unknown as Session["state"];
    },
    send: async (input: UserInput) => {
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
  return { session, sent, contents, aborted, release: () => release?.() };
}

function setup(opts: { commands?: Command[]; steer?: Steer; withdraw?: Withdraw; draft?: boolean; own?: string[] } = {}) {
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
    ...(opts.steer ? { steer: opts.steer } : {}),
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

test("a message is sent; one typed while it runs is queued and sent after it", async () => {
  const t = setup();
  expect(t.input.submit("first")).toBe("sent");
  await tick();
  expect(t.input.running).toBe(true);
  expect(t.input.submit("second")).toBe("queued");
  expect(t.queued()).toEqual(["second"]);
  t.release();
  await tick();
  expect(t.sent).toEqual(["first", "second"]);
  t.release();
  await tick();
  expect(t.input.running).toBe(false);
  expect(t.echoed).toEqual(["first", "second"]);
});

test("images go with their message as image blocks; while the model works such a message is queued, not steered", async () => {
  const steered: string[] = [];
  const steer: Steer = { push: (_s, text) => (steered.push(text), true), pending: () => [], take: () => [], subscribe: () => () => {} };
  const t = setup({ steer });
  const shot = { data: "AAAA", mediaType: "image/png" };
  const image = { kind: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" }, origin: { by: "user" }, trust: "trusted" };
  expect(t.input.submit("look", [shot])).toBe("sent");
  await tick();
  expect(t.contents[0]).toEqual([{ kind: "text", text: "look", origin: { by: "user" }, trust: "trusted" }, image]);
  // 运行中：只收文字的 steer 不要它，排队
  expect(t.input.submit("", [shot])).toBe("queued");
  expect(steered).toEqual([]);
  t.release();
  await tick();
  expect(t.contents[1]).toEqual([image]);
  t.release();
  await tick();
  expect(() => t.input.submit("/cost", [shot])).toThrow("images can only be sent with a message");
});

test("while the model works a message goes to jade/steer instead of the queue", async () => {
  const pending: string[] = [];
  const steer: Steer = {
    push: (_s, text) => (pending.push(text), true),
    pending: () => [...pending],
    take: () => pending.splice(0),
    subscribe: () => () => {},
  };
  const t = setup({ steer });
  t.input.submit("first");
  await tick();
  expect(t.input.submit("by the way")).toBe("steer");
  expect(t.queued()).toEqual(["by the way"]);
  // 这一轮没再请求模型就结束了：没交出去的话当普通消息发
  t.release();
  await tick();
  await tick();
  expect(t.sent).toEqual(["first", "by the way"]);
  t.release();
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
  const t = setup({ withdraw: { arm: (s) => (armed.push(s), true) } });
  t.input.submit("first");
  await tick();
  t.input.submit("second");
  t.input.submit("third");
  t.input.interrupt();
  expect(armed).toEqual(["s1"]);
  expect(t.input.withdrawing).toEqual({ session: "s1", messages: 1 });
  expect(t.aborted).toHaveLength(1);
  expect(t.log.at(-1)).toBe("[2 queued messages will still be sent; press esc again to edit them]");
  t.input.interrupt();
  expect(t.log.at(-1)).toBe("[moved 2 queued messages back to the input]");
  expect(t.draft()).toBe("second\nthird");
  expect(t.queued()).toEqual([]);
});

test("without an input box a second interrupt clears the queued messages", async () => {
  const t = setup({ draft: false });
  t.input.submit("first");
  await tick();
  t.input.submit("second");
  t.input.interrupt();
  t.input.interrupt();
  expect(t.log.at(-1)).toBe("[cleared 1 queued message]");
  await tick();
  expect(t.sent).toEqual(["first"]);
});

test("stop aborts the running turn and nothing queued runs afterwards", async () => {
  const t = setup();
  t.input.submit("first");
  await tick();
  t.input.submit("second");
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
