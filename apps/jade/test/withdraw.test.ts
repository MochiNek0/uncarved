// jade/withdraw：中断时模型还没有回复的消息撤回：不再交给模型，文字放回输入框，会话还是这一个。

import { afterEach, describe, expect, test } from "bun:test";
import type { Block } from "uncarved";
import type { CommandContext, Commands } from "../plugins/commands/types.ts";
import type { Steer } from "../plugins/steer/types.ts";
import type { Withdraw } from "../plugins/withdraw/types.ts";
import type { Session, UI } from "../src/index.ts";
import { cleanup, say, scriptedHost, textOf, use, userText } from "./scripted-ui.ts";

const g = globalThis as { __withdraw?: Withdraw; __steer?: Steer; __hang?: boolean; __hanging?: () => void; __say?: string };
afterEach(async () => {
  await cleanup();
  delete g.__withdraw;
  delete g.__steer;
  delete g.__hang;
  delete g.__hanging;
  delete g.__say;
});

// 测试用的插件：把 withdraw@1 交给测试；__hang 时请求模型之前（投影已经做完）停住，直到这一轮被中止；
// wait 工具执行时同样停住；__say 时在投影开始时经 jade/steer 说一句话（并进这一轮：内核的收件箱）
const HELPER = {
  "plugins/helper/plugin.json": JSON.stringify({ id: "test/helper", version: "1.0.0", api: "^2", entry: "index.mjs", requires: ["withdraw@1", "steer@1"] }),
  "plugins/helper/index.mjs": `export default { session(ctx) {
    globalThis.__withdraw = ctx.require("withdraw@1");
    globalThis.__steer = ctx.require("steer@1");
    const hang = (signal) => new Promise((r) => { globalThis.__hanging?.(); signal.addEventListener("abort", r, { once: true }); });
    ctx.kernel.tool({ name: "wait", effect: "read", description: "wait", inputSchema: { type: "object" }, concurrency: "safe", idempotent: true,
      async execute(input, t) { await hang(t.signal); return { content: "waited" }; } });
    ctx.kernel.hook({ kind: "transform", point: "context.project", order: -100, fn: (m) => {
      if (globalThis.__say) { globalThis.__steer.push(ctx.session.id, globalThis.__say); globalThis.__say = undefined; }
      return m;
    } });
    ctx.kernel.hook({ kind: "transform", point: "model.before", fn: async (req, hook) => {
      if (globalThis.__hang) { globalThis.__hang = false; await hang(hook.signal); }
      return req;
    } });
  } };`,
};

/** 发一条消息，停住时像用户按 esc 那样中断（arm 之后中止），等会话空闲 */
async function sendAndInterrupt(s: Session, text: string | Block[], opts: { arm?: boolean } = {}) {
  const hanging = new Promise<void>((r) => (g.__hanging = r));
  const sent = s.send({ kind: "message", content: typeof text === "string" ? userText(text) : text }).catch(() => {});
  await hanging;
  if (opts.arm !== false) expect(g.__withdraw!.arm(s.id)).toBe(true);
  s.abort(new Error("interrupted by user"));
  await sent;
  await s.idle();
}

const userTexts = (msgs: { role: string; content: Parameters<typeof textOf>[0] }[]) => msgs.filter((m) => m.role === "user").map((m) => textOf(m.content));

describe("jade/withdraw", () => {
  test("a message interrupted before the model answered is withdrawn: back in the input, never sent again, also after a restart", async () => {
    const { host, shared, send, restart } = await scriptedHost({ files: HELPER });
    shared.script.push(say("hello"), say("ok"), say("again"));
    const s = await host.sessions.open();
    // 空闲时没有可中断的一轮
    expect(g.__withdraw!.arm(s.id)).toBe(false);
    await send(s, "hi");

    g.__hang = true;
    await sendAndInterrupt(s, "oops, wrong message");
    expect(shared.drafts.at(-1)).toBe("oops, wrong message");
    expect((await s.history()).filter((e) => e.type === "jade/withdraw/withdrawn").map((e) => e.data)).toEqual([{ text: "oops, wrong message", turn: true }]);
    // /retry 没有可以重新请求的消息：直接说明，不开始一轮，也不请求模型
    const requests = shared.requests.length;
    const ends = (await s.history()).filter((e) => e.type === "turn.ended").length;
    const c: CommandContext = { signal: new AbortController().signal, ui: host.service<UI>("ui@1")!, sessions: host.sessions, print: () => {} };
    expect(await host.service<Commands>("commands@1")!.get("retry")!.command.run("", c)).toContain("withdrawn");
    await s.idle();
    expect(shared.requests.length).toBe(requests);
    expect((await s.history()).filter((e) => e.type === "turn.ended").length).toBe(ends);

    await send(s, "the right message");
    expect(userTexts(shared.requests.at(-1)!.messages)).toEqual(["hi", "the right message"]);

    // 恢复的会话里它也不在
    await host.close();
    const again = await restart();
    const r = await again.sessions.open({ resume: s.id });
    await send(r, "more");
    expect(userTexts(shared.requests.at(-1)!.messages)).toEqual(["hi", "the right message", "more"]);
  });

  test("not withdrawn when the interrupt was not the user's, or the model had already answered", async () => {
    const { host, shared, send } = await scriptedHost({ files: HELPER });
    shared.script.push(use("w1", "wait", {}), say("done"));
    const s = await host.sessions.open();

    // 别人中止的（没有 arm）：消息留着
    g.__hang = true;
    await sendAndInterrupt(s, "kept", { arm: false });
    // 模型已经回复、在执行工具时中断：消息留着
    await sendAndInterrupt(s, "also kept");
    expect(shared.drafts).toEqual([]);
    expect((await s.history()).some((e) => e.type === "jade/withdraw/withdrawn")).toBe(false);

    await send(s, "next");
    expect(userTexts(shared.requests.at(-1)!.messages)).toEqual(["kept", "also kept", "waited", "next"]);
  });

  test("/rewind does not list a withdrawn message", async () => {
    const { host, shared, send } = await scriptedHost({ files: HELPER });
    shared.script.push(say("hello"));
    const s = await host.sessions.open();
    await send(s, "hi");
    g.__hang = true;
    await sendAndInterrupt(s, "oops");
    // 不回答时选第一项（最新的）：是 "hi"，不是撤回的 "oops"
    const c: CommandContext = { signal: new AbortController().signal, ui: host.service<UI>("ui@1")!, sessions: host.sessions, print: () => {} };
    await host.service<Commands>("commands@1")!.get("rewind")!.command.run("", c);
    expect(shared.drafts.at(-1)).toBe("hi");
    expect(host.sessions.current!.state.messages).toEqual([]);
  });

  test("/rewind still lists the message before a withdrawn one that was only an image", async () => {
    const { host, shared, send } = await scriptedHost({ files: HELPER });
    shared.script.push(say("hello"), say("ok"));
    const s = await host.sessions.open();
    await send(s, "first");
    await send(s, "second");
    g.__hang = true;
    await sendAndInterrupt(s, [{ kind: "image", source: { type: "base64", mediaType: "image/png", data: "iVBORw0KGgo=" }, origin: { by: "user" }, trust: "trusted" } as Block]);
    expect((await s.history()).filter((e) => e.type === "jade/withdraw/withdrawn").map((e) => e.data)).toEqual([{ text: "", turn: true }]);
    const c: CommandContext = { signal: new AbortController().signal, ui: host.service<UI>("ui@1")!, sessions: host.sessions, print: () => {} };
    await host.service<Commands>("commands@1")!.get("rewind")!.command.run("", c);
    expect(shared.drafts.at(-1)).toBe("second");
  });

  test("what was said mid-turn before the model answered is withdrawn with the message: both back in the input", async () => {
    const { host, shared, send } = await scriptedHost({ files: HELPER });
    shared.script.push(say("ok"));
    const s = await host.sessions.open();
    g.__hang = true;
    g.__say = "and keep it short";
    await sendAndInterrupt(s, "oops");
    expect(shared.drafts.at(-1)).toBe("oops\nand keep it short");
    await send(s, "the real one");
    expect(userTexts(shared.requests.at(-1)!.messages)).toEqual(["the real one"]);
  });

  test("what a plugin added to the turn is not withdrawn: the model still sees it with the next message", async () => {
    const { host, shared, send } = await scriptedHost({ files: HELPER });
    shared.script.push(say("ok"));
    const s = await host.sessions.open();
    g.__hang = true;
    const hanging = new Promise<void>((r) => (g.__hanging = r));
    const sent = s.send({ kind: "message", content: userText("oops") }).catch(() => {});
    await hanging;
    await s.send({ kind: "message", content: [{ kind: "text", text: "build finished", origin: { by: "plugin", id: "jade/shell" }, trust: "trusted" }] }, { join: true });
    expect(g.__withdraw!.arm(s.id)).toBe(true);
    s.abort(new Error("interrupted by user"));
    await sent;
    await s.idle();
    expect(shared.drafts.at(-1)).toBe("oops");
    expect((await s.history()).filter((e) => e.type === "jade/withdraw/withdrawn").map((e) => e.data)).toEqual([{ text: "oops", turn: true }]);
    await send(s, "next");
    expect(userTexts(shared.requests.at(-1)!.messages)).toEqual(["build finished", "next"]);
  });

  test("esc only withdraws this turn's messages, not an unanswered one left by an earlier turn", async () => {
    const { host, shared } = await scriptedHost({ files: HELPER });
    const s = await host.sessions.open();
    // 第一轮没有回复、也没有撤回（不是用户按 esc 中断的）："first" 留在消息里
    g.__hang = true;
    await sendAndInterrupt(s, "first", { arm: false });
    g.__hang = true;
    await sendAndInterrupt(s, "second");
    expect(shared.drafts.at(-1)).toBe("second");
    expect((await s.history()).filter((e) => e.type === "jade/withdraw/withdrawn").map((e) => e.data)).toEqual([{ text: "second", turn: true }]);
  });

  test("after the model answered, only what was said mid-turn and not yet seen is withdrawn", async () => {
    const { host, shared, send } = await scriptedHost({ files: HELPER });
    shared.script.push(use("w1", "wait", {}), say("done"));
    const s = await host.sessions.open();
    const hanging = new Promise<void>((r) => (g.__hanging = r));
    const sent = s.send({ kind: "message", content: userText("start") }).catch(() => {});
    await hanging;
    // 工具执行时说的：在收件箱里，模型还没看到
    await s.send({ kind: "message", content: userText("never mind") }, { join: true });
    expect(g.__withdraw!.arm(s.id)).toBe(true);
    s.abort(new Error("interrupted by user"));
    await sent;
    await s.idle();
    expect(shared.drafts.at(-1)).toBe("never mind");
    expect((await s.history()).filter((e) => e.type === "jade/withdraw/withdrawn").map((e) => e.data)).toEqual([{ text: "never mind", turn: false }]);
    await send(s, "next");
    expect(userTexts(shared.requests.at(-1)!.messages)).toEqual(["start", "waited", "next"]);
  });
});
