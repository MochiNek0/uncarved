// 正在生成的回复分成段（plugins/desktop/live.ts）

import { describe, expect, test } from "bun:test";
import { LiveReply, partialInput } from "../plugins/desktop/live.ts";

const reply = () => new LiveReply((name, input) => (typeof input.path === "string" ? `${name}(${input.path})` : name));

describe("the reply being written", () => {
  test("thinking, text and tool calls are parts with growing numbers, sent in order", () => {
    const r = reply();
    const out = [
      ...r.push({ kind: "thinking", text: "hm", index: 0 }),
      ...r.push({ kind: "text", text: "Hel", index: 1 }),
      ...r.push({ kind: "text", text: "lo", index: 1 }),
      ...r.push({ kind: "tool_input", text: "", index: 2, name: "write" }),
      ...r.push({ kind: "tool_input", text: '{"path":"a.ts","content":"abc', index: 2 }),
      ...r.take(),
    ];
    expect(out).toEqual([
      { kind: "thinking", text: "hm", part: 0 },
      { kind: "text", text: "Hello", part: 1 },
      { kind: "tool", text: "", part: 2, name: "write", call: "write(a.ts)", chars: 29 },
    ]);
    expect(r.take()).toEqual([]);
    // 下一次回复接着编号
    r.end();
    r.push({ kind: "text", text: "x", index: 0 });
    expect(r.take()).toEqual([{ kind: "text", text: "x", part: 3 }]);
  });

  test("two calls at once stay apart, with or without an index", () => {
    const a = reply();
    a.push({ kind: "tool_input", text: "", index: 0, name: "read" });
    a.push({ kind: "tool_input", text: "", index: 1, name: "bash" });
    a.push({ kind: "tool_input", text: '{"path":"x"}', index: 0 });
    expect(a.take().map((n) => n.kind === "tool" && [n.part, n.call, n.chars])).toEqual([
      [0, "read(x)", 12],
      [1, "bash", 0],
    ]);
    const b = reply();
    const out = [...b.push({ kind: "tool_input", text: "{}", name: "read" }), ...b.push({ kind: "tool_input", text: "{}", name: "read" }), ...b.take()];
    expect(out.map((n) => n.part)).toEqual([0, 1]);
  });

  test("blank text before a call is no part, and two blocks of the same kind are joined by a line break", () => {
    const r = reply();
    r.push({ kind: "text", text: "\n\n", index: 0 });
    expect(r.take()).toEqual([]);
    r.push({ kind: "text", text: "\n one", index: 0 });
    r.push({ kind: "text", text: "two", index: 1 });
    expect(r.take()).toEqual([{ kind: "text", text: "one\ntwo", part: 0 }]);
  });

  test("a call without a name yet is not shown", () => {
    const r = reply();
    r.push({ kind: "tool_input", text: '{"a"', index: 0 });
    expect(r.take()).toEqual([]);
  });
});

test("only the finished fields of arguments still being written are read", () => {
  expect(partialInput('{"path":"a\\"b.ts","line":12,"all":true,"content":"unfin')).toEqual({ path: 'a"b.ts', line: 12, all: true });
  expect(partialInput('{"line":1')).toEqual({});
  expect(partialInput('{"path":"a"}')).toEqual({ path: "a" });
  expect(partialInput("")).toEqual({});
  expect(partialInput('{"list":["a"],"path":"b"')).toEqual({});
});
