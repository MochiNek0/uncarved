// jade/steer：一轮中途说的话现在是内核里的用户消息（宪法 4.4）。这个插件把 steer@1 的 push 转给 send 的 join，
// 并让旧日志里它以前记下的话（derived + jade/steer/said）在恢复的会话里仍然交给模型、仍然显示成用户的消息。

import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import type { Renderers } from "../plugins/renderers/types.ts";
import type { Steer } from "../plugins/steer/types.ts";
import { MARKER } from "../plugins/steer/index.ts";
import { cleanup, say, scriptedHost, textOf, use } from "./scripted-ui.ts";

const g = globalThis as { __steer?: Steer; __steerLog?: unknown[]; __renderers?: Renderers };
afterEach(async () => {
  await cleanup();
  delete g.__steer;
  delete g.__steerLog;
  delete g.__renderers;
});

// 测试用的插件：把 steer@1 和 renderers@1 交给测试；hold 工具执行时说一句话
const HELPER = {
  "plugins/helper/plugin.json": JSON.stringify({ id: "test/helper", version: "1.0.0", api: "^2", entry: "index.mjs", requires: ["steer@1", "renderers@1"] }),
  "plugins/helper/index.mjs": `export default {
  process(ctx) { globalThis.__renderers = ctx.require("renderers@1"); },
  session(ctx) {
    const steer = ctx.require("steer@1");
    globalThis.__steer = steer;
    globalThis.__steerLog = [];
    ctx.kernel.tool({ name: "hold", effect: "read", description: "hold", inputSchema: { type: "object" }, concurrency: "safe", idempotent: true,
      async execute(input, t) {
        globalThis.__steerLog.push(steer.push(t.sessionId, "also check B"));
        // 让转交的 send 先落盘：它在这一批工具结果之后交给模型
        await new Promise((r) => setTimeout(r, 50));
        return { content: "held" };
      } });
  } };`,
};

describe("jade/steer", () => {
  test("push passes what was said mid-turn to the session as a user message that joins the turn", async () => {
    const { host, shared, send } = await scriptedHost({ files: HELPER });
    shared.script.push(use("u1", "hold", {}), say("ok"));
    const s = await host.sessions.open();
    // 空闲时不收：调用方照常发消息
    expect(g.__steer!.push(s.id, "nobody is working")).toBe(false);
    await send(s, "check A");

    expect(g.__steerLog).toEqual([true]);
    expect(shared.requests).toHaveLength(2);
    const second = shared.requests[1]!.messages;
    expect(second.at(-2)!.content.map((b) => b.kind)).toEqual(["tool_result"]);
    expect(second.at(-1)!.content.map((b) => [b.origin.by, b.kind === "text" ? b.text : ""])).toEqual([["user", "also check B"]]);
    // 在日志里是一条用户输入，不再有 derived 和 said 事件；pending、take 总是空的
    const history = await s.history();
    expect(history.filter((e) => e.type === "input.received").map((e) => textOf((e.data as { content: [] }).content))).toEqual(["check A", "also check B"]);
    expect(history.some((e) => e.type === "jade/steer/said")).toBe(false);
    expect(g.__steer!.pending(s.id)).toEqual([]);
    expect(g.__steer!.take(s.id)).toEqual([]);
  });

  test("an old log's words are still projected where they were said, and its said events render as the user's", async () => {
    const { host, shared, send, restart, home } = await scriptedHost({ files: HELPER });
    shared.script.push(say("first answer"), say("second answer"));
    const s = await host.sessions.open();
    await send(s, "check A");
    await host.close();

    // 以前的 jade/steer 记下的样子：消息下标 → 话，另有一条 said 事件
    const file = path.join(home, "sessions", `${s.id}.jsonl`);
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    const last = JSON.parse(lines.at(-1)!) as { seq: number; at: string };
    const line = (seq: number, type: string, data: unknown) => JSON.stringify({ v: 1, id: `old-${seq}`, seq, at: last.at, type, data, origin: { by: "plugin", id: "jade/steer" } });
    await appendFile(file, `${line(last.seq + 1, "derived.recorded", { key: "jade/steer/said", value: { "0": ["old words"] } })}\n${line(last.seq + 2, "jade/steer/said", { text: "old words" })}\n`);

    const again = await restart();
    const r = await again.sessions.open({ resume: s.id });
    await send(r, "and then?");
    const first = shared.requests.at(-1)!.messages[0]!;
    expect(first.content.map((b) => (b.kind === "text" ? b.text : ""))).toEqual(["check A", MARKER, "old words"]);
    const found = g.__renderers!.forEvent("jade/steer/said");
    expect(found?.renderer.as).toBe("user");
    expect(found?.renderer.render({ text: "old words" })).toEqual({ line: "old words" });
  });
});
