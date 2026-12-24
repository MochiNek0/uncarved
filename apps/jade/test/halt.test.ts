// jade/halt：一轮进行中整条消息是"停"就中止这一轮；空闲时、不是整条时照常交给模型。

import { afterEach, describe, expect, test } from "bun:test";
import type { Session } from "../src/index.ts";
import { isStop } from "../plugins/halt/index.ts";
import { cleanup, say, scriptedHost, textOf, use, userText } from "./scripted-ui.ts";

const g = globalThis as { __holding?: () => void };
afterEach(async () => {
  await cleanup();
  delete g.__holding;
});

// hold 工具：开始时告诉测试，等到被中止或 300 ms
const HOLD = {
  "plugins/hold/plugin.json": JSON.stringify({ id: "test/hold", version: "1.0.0", api: "^2", entry: "index.mjs" }),
  "plugins/hold/index.mjs": `export default { session(ctx) {
    ctx.kernel.tool({ name: "hold", effect: "read", description: "hold", inputSchema: { type: "object" }, concurrency: "safe", idempotent: true,
      async execute(input, t) {
        globalThis.__holding?.();
        await new Promise((r, no) => { setTimeout(r, 300); t.signal.addEventListener("abort", () => no(t.signal.reason), { once: true }); });
        return { content: "held" };
      } });
  } };`,
};

const reasons = async (s: Session) => (await s.history()).flatMap((e) => (e.type === "turn.ended" ? [(e.data as { reason: string }).reason] : []));

/** 开始一轮，工具跑着的时候说 text */
async function during(text: string, config: Record<string, Record<string, unknown>> = {}) {
  const h = await scriptedHost({ files: HOLD, config });
  h.shared.script.push(use("u1", "hold", {}), say("ok"));
  const s = await h.host.sessions.open();
  g.__holding = () => void s.send({ kind: "message", content: userText(text) }, { join: true }).catch(() => {});
  await h.send(s, "start");
  return { ...h, s };
}

describe("isStop", () => {
  test("only a message that is nothing but a stop word counts", () => {
    for (const t of ["停", "停！", "停停停", "停，停", "快停下", "别动了", "请停下来吧", "Stop.", "STOP stop", "ok stop", "please stop now", "取消"]) expect([t, isStop(t)]).toEqual([t, true]);
    for (const t of ["", "?", "停止服务器", "stop the server", "停在第三页", "取消订单", "don't stop", "别停", "好", "停".repeat(100)]) expect([t.slice(0, 20), isStop(t)]).toEqual([t.slice(0, 20), false]);
    expect(isStop("enough")).toBe(false);
    expect(isStop("Enough!", ["enough"])).toBe(true);
  });
});

describe("jade/halt", () => {
  test("a stop word sent mid-turn ends the turn, and stays in the conversation", async () => {
    const { s, shared, send } = await during("停！");
    expect(await reasons(s)).toEqual(["aborted"]);
    expect(shared.requests).toHaveLength(1);
    await send(s, "go on");
    expect(shared.requests[1]!.messages.map((m) => textOf(m.content)).join("\n")).toContain("停！");
  });

  test("other words sent mid-turn go to the model", async () => {
    const { s, shared } = await during("停止服务器");
    expect(await reasons(s)).toEqual(["end"]);
    expect(textOf(shared.requests[1]!.messages.at(-1)!.content)).toBe("停止服务器");
  });

  test("words from the config count too", async () => {
    const { s } = await during("够了", { "jade/halt": { words: ["够了"] } });
    expect(await reasons(s)).toEqual(["aborted"]);
  });

  test("a stop word that starts a turn is an ordinary message", async () => {
    const { host, shared, send } = await scriptedHost();
    shared.script.push(say("nothing is running"), say("still nothing"));
    const s = await host.sessions.open();
    await send(s, "stop");
    await send(s, "stop");
    expect(await reasons(s)).toEqual(["end", "end"]);
  });
});
