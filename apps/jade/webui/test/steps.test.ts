// 对话里的过程怎么收成组（src/steps.ts）

import { describe, expect, test } from "bun:test";
import type { Item, ToolState } from "../src/protocol.ts";
import { doing, nextBatch, reuse, sameSegment, type Segment, segments, summary, userMessages } from "../src/steps.ts";

const tool = (seq: number, name = "read_file", state: ToolState = "done", extra: Partial<Item> = {}): Item =>
  ({ kind: "tool", id: `t${seq}`, seq, toolUseId: `u${seq}`, name, call: `${name}()`, state, ...extra }) as Item;
const think = (seq: number): Item => ({ kind: "thinking", id: `k${seq}`, seq, text: "hm" });
const user = (seq: number): Item => ({ kind: "user", id: `u${seq}`, seq, text: "do it" });
const say = (seq: number): Item => ({ kind: "assistant", id: `a${seq}`, seq, text: "done" });
const keys = (items: Item[], busy = false) => segments(items, busy).map((s) => ("steps" in s && s.steps.length > 1 ? `[${s.steps.map((i) => i.id).join(",")}]${s.live ? "*" : ""}` : "steps" in s ? s.steps[0]!.id : s.item.id));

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

  test("a single step has no summary, and stays the same segment when a second one comes", () => {
    expect(keys([user(0), tool(1), say(2)])).toEqual(["u0", "t1", "a2"]);
    expect(segments([tool(1)], true)[0]!.key).toBe(segments([tool(1), tool(2)], true)[0]!.key);
  });

  test("awaiting calls and calls with a diff stay out and split the group; failed and denied ones do not", () => {
    const diff = tool(3, "edit", "done", { card: [{ type: "diff", path: "a.ts", added: 1, removed: 0, patch: "" }] } as Partial<Item>);
    expect(keys([tool(1), tool(2), diff, tool(4), tool(5), tool(6, "bash", "error"), tool(7, "bash", "denied"), tool(8, "bash", "awaiting")])).toEqual([
      "[t1,t2]",
      "t3",
      "[t4,t5,t6,t7]",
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
    expect(summary([tool(1, "bash", "error"), tool(2, "bash"), tool(3, "edit", "denied")]).detail).toBe("bash 2 · edit · 1 failed · 1 denied");
  });
});

describe("doing", () => {
  const s = (o: Partial<Parameters<typeof doing>[0]> = {}) => ({ busy: "Working", attention: false, live: [], items: [user(0)], ...o });
  test("each kind of work is told apart, so each gets its own animation", () => {
    expect(doing(s({ busy: undefined }))).toBeUndefined();
    expect(doing(s())).toBe("waiting");
    expect(doing(s({ live: [{ kind: "thinking" }] }))).toBe("thinking");
    expect(doing(s({ live: [{ kind: "assistant" }] }))).toBe("writing");
    // 模型还在写工具的参数
    expect(doing(s({ live: [{ kind: "assistant" }, { kind: "tool" }] }))).toBe("tool");
    expect(doing(s({ items: [user(0), tool(1, "bash", "running")] }))).toBe("tool");
    expect(doing(s({ items: [user(0), tool(1, "bash", "awaiting")] }))).toBe("awaiting");
    expect(doing(s({ items: [user(0), tool(1, "bash", "done")] }))).toBe("waiting");
    // 有对话框在等回答：盖过别的
    expect(doing(s({ attention: true, live: [{ kind: "assistant" }] }))).toBe("awaiting");
  });
});

test("recomputed segments keep the objects that did not change, and the whole list when nothing did", () => {
  const item = (id: string, kind = "user") => ({ kind, id, seq: Number(id), text: id }) as unknown as Item;
  const a = [item("1"), item("2", "thinking"), item("3", "thinking"), item("4")];
  const again = (prev: Segment[], items: Item[], busy = false) => reuse(prev, segments(items, busy), (g) => g.key, sameSegment);
  const first = again([], a);
  expect(again(first, a)).toBe(first);
  // 换了一项：只有它那一段是新的
  const second = again(first, [a[0]!, a[1]!, item("3", "thinking"), a[3]!]);
  expect(second.map((g, i) => g === first[i])).toEqual([true, false, true]);
  // 多了一项、少了一项
  const third = again(first, [...a, item("5")]);
  expect(third.slice(0, 3).every((g, i) => g === first[i])).toBe(true);
  expect(again(third, a)).toHaveLength(3);
  // 在跑没在跑不一样
  const steps = a.slice(1, 3);
  expect(again(again([], steps), steps, true)[0]).toMatchObject({ live: true });
});

test("a long session is drawn in batches: few long replies or many short rows, always at least one, until all are in", () => {
  const seg = (n: number, chars: number) => ({ key: `a${n}`, item: { kind: "assistant", id: `a${n}`, text: "字".repeat(chars) } as Item });
  const long = Array.from({ length: 100 }, (_, i) => seg(i, 2000));
  expect(nextBatch(long, 0)).toBe(4);
  expect(nextBatch(long, 4)).toBe(8);
  expect(nextBatch(long, 98)).toBe(100);
  expect(nextBatch(long, 100)).toBe(100);
  expect(nextBatch(Array.from({ length: 100 }, (_, i) => seg(i, 5)), 0)).toBe(40);
  expect(nextBatch([seg(0, 50_000)], 0)).toBe(1);
  expect(nextBatch([], 0)).toBe(0);
  // 从最后数起：前面很长的不算进来
  expect(nextBatch([seg(0, 50_000), seg(1, 5), seg(2, 5)], 0)).toBe(3);
});
