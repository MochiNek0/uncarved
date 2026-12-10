// 对话里的过程怎么收成组（src/steps.ts）

import { describe, expect, test } from "bun:test";
import type { Item, ToolState } from "../src/protocol.ts";
import { doing, segments, summary, userMessages } from "../src/steps.ts";

const tool = (seq: number, name = "read_file", state: ToolState = "done", extra: Partial<Item> = {}): Item =>
  ({ kind: "tool", id: `t${seq}`, seq, toolUseId: `u${seq}`, name, call: `${name}()`, state, ...extra }) as Item;
const think = (seq: number): Item => ({ kind: "thinking", id: `k${seq}`, seq, text: "hm" });
const user = (seq: number): Item => ({ kind: "user", id: `u${seq}`, seq, text: "do it" });
const say = (seq: number): Item => ({ kind: "assistant", id: `a${seq}`, seq, text: "done" });
const keys = (items: Item[], busy = false) => segments(items, busy).map((s) => ("steps" in s ? `[${s.steps.map((i) => i.id).join(",")}]${s.live ? "*" : ""}` : s.item.id));

describe("steps", () => {
  test("tool calls, thoughts and events in a row are one group; messages break it", () => {
    const ev: Item = { kind: "event", id: "e3", seq: 3, plugin: "jade/approval", line: "reviewed" };
    expect(keys([user(0), think(1), tool(2), ev, tool(4, "bash"), say(5)])).toEqual(["u0", "[k1,t2,e3,t4]", "a5"]);
  });

  test("a user-message event stays outside the process group", () => {
    const ev: Item = { kind: "event", id: "e2", seq: 2, plugin: "jade/steer", line: "› wait", as: "user" };
    expect(keys([tool(1), ev, tool(3)])).toEqual(["t1", "e2", "t3"]);
  });

  test("the right-hand ticks include messages sent while working", () => {
    const ev: Item = { kind: "event", id: "e2", seq: 2, plugin: "jade/steer", line: "wait", as: "user" };
    expect(userMessages([user(1), ev])).toEqual([
      { id: "u1", text: "do it" },
      { id: "e2", text: "wait" },
    ]);
  });

  test("a single step is not grouped", () => {
    expect(keys([user(0), tool(1), say(2)])).toEqual(["u0", "t1", "a2"]);
  });

  test("failed, denied, awaiting calls and calls with a diff stay cards and split the group", () => {
    const diff = tool(3, "edit", "done", { card: [{ type: "diff", path: "a.ts", added: 1, removed: 0, patch: "" }] } as Partial<Item>);
    expect(keys([tool(1), tool(2), diff, tool(4), tool(5), tool(6, "bash", "error"), tool(7, "bash", "denied"), tool(8, "bash", "awaiting")])).toEqual([
      "[t1,t2]",
      "t3",
      "[t4,t5]",
      "t6",
      "t7",
      "t8",
    ]);
  });

  test("a group keeps its key as steps are added, and is live while the session runs", () => {
    const first = segments([user(0), tool(1), tool(2)], true);
    const later = segments([user(0), tool(1), tool(2), think(3), tool(4, "bash", "running")], true);
    expect(first[1]!.key).toBe(later[1]!.key);
    expect(keys([user(0), tool(1), tool(2)], true)).toEqual(["u0", "[t1,t2]*"]);
    expect(keys([user(0), tool(1), tool(2), say(3)], true)).toEqual(["u0", "[t1,t2]", "a3"]);
    expect(keys([tool(1), tool(2, "bash", "running"), say(3)])).toEqual(["[t1,t2]*", "a3"]);
  });

  test("the summary counts calls by tool name, in the order they first ran", () => {
    const s = summary([think(0), tool(1), tool(2, "bash"), tool(3), tool(4)]);
    expect(s).toEqual({ label: "4 tool calls", detail: "read_file 3 · bash" });
    expect(summary([think(0), think(1)]).label).toBe("2 steps");
  });
});

describe("doing", () => {
  const s = (o: Partial<Parameters<typeof doing>[0]> = {}) => ({ busy: "Working", attention: false, items: [user(0)], ...o });
  test("each kind of work is told apart, so each gets its own animation", () => {
    expect(doing(s({ busy: undefined }))).toBeUndefined();
    expect(doing(s())).toBe("waiting");
    expect(doing(s({ delta: { kind: "thinking" } }))).toBe("thinking");
    expect(doing(s({ delta: { kind: "text" } }))).toBe("writing");
    expect(doing(s({ items: [user(0), tool(1, "bash", "running")] }))).toBe("tool");
    expect(doing(s({ items: [user(0), tool(1, "bash", "awaiting")] }))).toBe("awaiting");
    expect(doing(s({ items: [user(0), tool(1, "bash", "done")] }))).toBe("waiting");
    // 有对话框在等回答：盖过别的
    expect(doing(s({ attention: true, delta: { kind: "text" } }))).toBe("awaiting");
  });
});
