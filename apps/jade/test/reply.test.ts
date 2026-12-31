// 提前结束正在写的回复（src/reply.ts、ctx.session.endReply）。

import { afterEach, describe, expect, test } from "bun:test";
import type { Delta, ModelRequest, ModelResponse, Provider } from "uncarved";
import { endable } from "../src/reply.ts";
import { cleanup, MODEL, say, scriptedHost, textOf, use, userText } from "./scripted-ui.ts";

const g = globalThis as { __end?: () => boolean; __running?: () => void; __release?: Promise<void>; __signal?: AbortSignal };
afterEach(async () => {
  await cleanup();
  for (const k of ["__end", "__running", "__release", "__signal"] as const) delete g[k];
});

describe("endable", () => {
  const request = {} as ModelRequest;
  /** 写到一半停住、直到 signal 中止的模型 */
  const slow = (write: (give: (d: Delta) => void) => void) => {
    const seen: { signal?: AbortSignal; give?: (d: Delta) => void } = {};
    const provider: Provider = {
      id: "slow",
      complete: (_r, { signal, onDelta }) =>
        new Promise<ModelResponse>((_, reject) => {
          Object.assign(seen, { signal, give: onDelta });
          signal.addEventListener("abort", () => reject(signal.reason));
          write((d) => onDelta?.(d));
        }),
    };
    return { provider, seen };
  };

  test("the text so far becomes the reply; thoughts, tool calls, what was reset and half a character are left out", async () => {
    const { provider, seen } = slow((give) => {
      give({ kind: "text", text: "gone" });
      give({ kind: "reset" });
      give({ kind: "thinking", text: "hm", index: 0 });
      give({ kind: "text", text: "One. ", index: 1 });
      give({ kind: "text", text: "Two\ud83d", index: 1 });
      give({ kind: "text", text: " \n", index: 2 });
      give({ kind: "tool_input", text: '{"pa', index: 3, name: "bash" });
    });
    const deltas: Delta[] = [];
    const p = endable(provider, () => ({ provider: "real", model: "m1" }));
    expect(p.end()).toBe(false);
    const reply = p.complete(request, { signal: new AbortController().signal, onDelta: (d) => void deltas.push(d) });
    await Bun.sleep(0);
    expect(p.end()).toBe(true);
    const origin = { by: "model", provider: "real", model: "m1" } as const;
    expect(await reply).toEqual({ provider: "real", model: "m1", content: [{ kind: "text", text: "One. Two", origin, trust: "trusted" }], stopReason: "end" });
    // 请求断开了，之后再来的不转发
    expect(seen.signal?.aborted).toBe(true);
    const n = deltas.length;
    seen.give!({ kind: "text", text: "late" });
    expect(deltas).toHaveLength(n);
    expect(p.end()).toBe(false);
  });

  test("stopping the turn is still an error, and a reply that came in full is untouched", async () => {
    const stop = new AbortController();
    const p = endable(slow(() => {}).provider, () => undefined);
    const reply = p.complete(request, { signal: stop.signal });
    await Bun.sleep(0);
    stop.abort(new Error("stopped"));
    await expect(reply).rejects.toThrow("stopped");
    expect(p.end()).toBe(false);
    const full: ModelResponse = { model: "m1", content: [], stopReason: "tool_use", usage: { inputTokens: 1, outputTokens: 2 } };
    const whole = endable({ id: "x", complete: async () => full }, () => undefined);
    expect(await whole.complete(request, { signal: new AbortController().signal })).toBe(full);
    expect(whole.end()).toBe(false);
  });
});

describe("ctx.session.endReply", () => {
  const FILES = {
    "plugins/ender/plugin.json": JSON.stringify({ id: "test/ender", version: "1.0.0", api: "^2", entry: "index.mjs" }),
    "plugins/ender/index.mjs": `export default { session(ctx) {
      globalThis.__end = () => ctx.session.endReply();
      ctx.kernel.tool({ name: "hold", effect: "read", description: "hold", inputSchema: { type: "object" }, concurrency: "safe", idempotent: true,
        async execute(_, { signal }) { globalThis.__signal = signal; globalThis.__running?.(); await globalThis.__release; return { content: "held" }; } });
    } };`,
  };

  test("a message that came meanwhile is answered in the same turn, and the model sees what it had said", async () => {
    const { host, shared, send } = await scriptedHost({ files: FILES });
    const s = await host.sessions.open();
    expect(g.__end!()).toBe(false);
    const never = new Promise<void>(() => {});
    const stream = async (give: (text: string) => void) => {
      give("I will change A");
      await s.send({ kind: "message", content: userText("no, B") }, { join: true });
      expect(g.__end!()).toBe(true);
      await never;
    };
    shared.script.push({ ...use("u1", "hold", {}), stream }, say("Changing B."));
    await send(s, "go");
    expect(shared.requests[1]!.messages.map((m) => [m.role, textOf(m.content)])).toEqual([["user", "go"], ["assistant", "I will change A"], ["user", "no, B"]]);
    const events = await s.history();
    expect(events.filter((e) => e.type === "turn.ended").map((e) => (e.data as { reason: string }).reason)).toEqual(["end"]);
    expect(events.some((e) => e.type === "tool.decided")).toBe(false);
  });

  test("with nothing written yet, or no message waiting, the session goes on as usual", async () => {
    const { host, shared, send } = await scriptedHost({ files: FILES });
    const s = await host.sessions.open();
    const stream = async () => {
      g.__end!();
      await new Promise<void>(() => {});
    };
    shared.script.push(say("Hi."), { ...say("x"), stream }, say("Here."));
    await send(s, "one");
    await send(s, "two");
    expect(s.state.phase).toBe("idle");
    await send(s, "three");
    expect(shared.requests).toHaveLength(3);
    expect(s.state.messages.at(-1)!.content).toEqual([{ kind: "text", text: "Here.", origin: MODEL, trust: "trusted" }]);
  });

  test("a running tool is not touched", async () => {
    const { host, shared, send } = await scriptedHost({ files: FILES });
    const s = await host.sessions.open();
    let release!: () => void;
    g.__release = new Promise((r) => (release = r));
    let ended: boolean | undefined;
    g.__running = () => {
      ended = g.__end!();
      release();
    };
    shared.script.push(use("u1", "hold", {}), say("done"));
    await send(s, "go");
    expect(ended).toBe(false);
    expect(g.__signal!.aborted).toBe(false);
    expect(textOf(s.state.messages.at(-1)!.content)).toBe("done");
  });
});
