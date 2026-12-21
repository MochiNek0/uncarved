// 一轮进行中的用户消息（宪法 4.4）在 jade 里：Session.send 的 join，分叉、/rewind 不从它这里切。

import { afterEach, describe, expect, test } from "bun:test";
import type { CommandContext, Commands } from "../plugins/commands/types.ts";
import type { UI } from "../src/index.ts";
import { cleanup, say, scriptedHost, textOf, use, userText } from "./scripted-ui.ts";

const g = globalThis as { __holding?: () => void; __release?: Promise<void> };
afterEach(async () => {
  await cleanup();
  delete g.__holding;
  delete g.__release;
});

// hold 工具：执行时告诉测试，等测试放行
const HELPER = {
  "plugins/helper/plugin.json": JSON.stringify({ id: "test/helper", version: "1.0.0", api: "^2", entry: "index.mjs" }),
  "plugins/helper/index.mjs": `export default { session(ctx) {
    ctx.kernel.tool({ name: "hold", effect: "read", description: "hold", inputSchema: { type: "object" }, concurrency: "safe", idempotent: true,
      async execute() { globalThis.__holding?.(); await globalThis.__release; return { content: "held" }; } });
  } };`,
};

/** hold 工具执行时做 fn，然后放行 */
function whileHolding(fn: () => Promise<void>): Promise<void> {
  let release!: () => void;
  g.__release = new Promise((r) => (release = r));
  return new Promise((done, fail) => {
    g.__holding = () => void fn().then(() => (release(), done()), (e) => (release(), fail(e)));
  });
}

const userTexts = (msgs: { role: string; content: Parameters<typeof textOf>[0] }[]) => msgs.filter((m) => m.role === "user").map((m) => textOf(m.content));

describe("Session.send with join", () => {
  test("a message joined while a tool runs reaches the model after the tool results, in the same turn; send returns before the turn ends", async () => {
    const { host, shared } = await scriptedHost({ files: HELPER });
    shared.script.push(use("u1", "hold", {}), say("done"));
    const s = await host.sessions.open();
    const joined = whileHolding(async () => {
      await s.send({ kind: "message", content: userText("also check B") }, { join: true });
      expect(s.state.phase).toBe("tools");
    });
    await s.send({ kind: "message", content: userText("check A") });
    await joined;
    await s.idle();
    expect(shared.requests).toHaveLength(2);
    expect(userTexts(shared.requests[1]!.messages)).toEqual(["check A", "held", "also check B"]);
    const history = await s.history();
    expect(history.filter((e) => e.type === "turn.ended")).toHaveLength(1);
  });

  test("with no turn running a joined message is an ordinary message", async () => {
    const { host, shared } = await scriptedHost({ files: HELPER });
    shared.script.push(say("hi"));
    const s = await host.sessions.open();
    await s.send({ kind: "message", content: userText("hello") }, { join: true });
    await s.idle();
    expect(shared.requests).toHaveLength(1);
    expect(s.state.phase).toBe("idle");
  });

  test("a turn started by /retry is running too: a message joined into it is not listed by /rewind", async () => {
    const { host, shared } = await scriptedHost({ files: HELPER });
    shared.script.push({ error: "boom" }, use("u1", "hold", {}), say("done"));
    const s = await host.sessions.open();
    await s.send({ kind: "message", content: userText("start") }).catch(() => {});
    const joined = whileHolding(() => s.send({ kind: "message", content: userText("mid-retry") }, { join: true }));
    await s.send({ kind: "retry" });
    await joined;
    await s.idle();
    expect(userTexts(shared.requests.at(-1)!.messages)).toEqual(["start", "held", "mid-retry"]);
    const c: CommandContext = { signal: new AbortController().signal, ui: host.service<UI>("ui@1")!, sessions: host.sessions, print: () => {} };
    await host.service<Commands>("commands@1")!.get("rewind")!.command.run("", c);
    expect(shared.drafts.at(-1)).toBe("start");
  });

  test("forking or rewinding from a message said mid-turn is refused; /rewind only lists messages that started a turn", async () => {
    const { host, shared } = await scriptedHost({ files: HELPER });
    shared.script.push(use("u1", "hold", {}), say("done"));
    const s = await host.sessions.open();
    const joined = whileHolding(() => s.send({ kind: "message", content: userText("mid-turn") }, { join: true }));
    await s.send({ kind: "message", content: userText("start") });
    await joined;
    await s.idle();
    const mid = (await s.history()).filter((e) => e.type === "input.received").at(-1)!;
    await expect(host.sessions.open({ fork: { session: s.id, before: mid.seq } })).rejects.toThrow("while a turn was running");

    // /rewind：只有 "start" 可选（不回答时选第一项）
    const c: CommandContext = { signal: new AbortController().signal, ui: host.service<UI>("ui@1")!, sessions: host.sessions, print: () => {} };
    await host.service<Commands>("commands@1")!.get("rewind")!.command.run("", c);
    expect(shared.dialogs.at(-1)!.title).toBe("Rewind to before which message?");
    expect(shared.drafts.at(-1)).toBe("start");
  });
});
