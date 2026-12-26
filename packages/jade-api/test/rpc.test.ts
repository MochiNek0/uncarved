// Rpc 的收：按 LF 切行，一行可以分成任意多块到达，一块里也可以有好几行
import { expect, test } from "bun:test";
import { Rpc } from "../src/rpc.ts";

/** 收到的通知（method, params）和不是协议消息的行 */
function receiver() {
  const got: [string, unknown][] = [];
  const garbage: string[] = [];
  const rpc = new Rpc(
    () => {},
    (method, params) => void got.push([method, params]),
  );
  rpc.onGarbage = (line) => void garbage.push(line);
  return { rpc, got, garbage };
}

const note = (n: number, text = "x") => `${JSON.stringify({ jsonrpc: "2.0", method: "m", params: { n, text } })}\n`;

test("a line split across many chunks, several lines in one chunk, CRLF and blank lines", () => {
  const { rpc, got, garbage } = receiver();
  const all = note(1, "中文   sep") + "\r\n\n" + note(2).replace("\n", "\r\n") + note(3) + "not json\n";
  // 每次一个字符，"\r" 和 "\n" 也会落在不同的块里
  for (const c of all) rpc.feed(c);
  expect(got).toEqual([
    ["m", { n: 1, text: "中文   sep" }],
    ["m", { n: 2, text: "x" }],
    ["m", { n: 3, text: "x" }],
  ]);
  expect(garbage).toEqual(["not json"]);
  // 整段一次给：一样
  const again = receiver();
  again.rpc.feed(all);
  expect(again.got).toEqual(got);
});

test("an unfinished line waits for its newline", () => {
  const { rpc, got } = receiver();
  const line = note(7);
  rpc.feed(line.slice(0, 10));
  rpc.feed(line.slice(10, -1));
  expect(got).toEqual([]);
  rpc.feed(`\n${note(8).slice(0, 5)}`);
  expect(got).toEqual([["m", { n: 7, text: "x" }]]);
});

test("a large message in small chunks takes linear time", () => {
  const big = note(1, "a".repeat(16 * 1024 * 1024));
  const feed = (size: number) => {
    const { rpc, got } = receiver();
    const t0 = performance.now();
    for (let i = 0; i < big.length; i += size) rpc.feed(big.slice(i, i + size));
    return { got, ms: performance.now() - t0 };
  };
  const { got, ms } = feed(16 * 1024);
  expect(got).toHaveLength(1);
  expect((got[0]![1] as { text: string }).text.length).toBe(16 * 1024 * 1024);
  // 和同一台机器上分成大块（1 MB）的比，不只看绝对时间：CI 的机器有时慢几十倍。
  // 原来的做法（整个缓冲区反复拼接、从头找换行）小块是大块的 30 多倍，现在差不多一样快
  if (ms >= 400) expect(ms).toBeLessThan(10 * feed(1024 * 1024).ms);
});

test("parameters that cannot be serialized fail only that call, not the connection", async () => {
  const sent: string[] = [];
  const rpc = new Rpc((line) => void sent.push(line), () => {});
  const other = rpc.request("ok", {});
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  await expect(rpc.request("bad", loop)).rejects.toThrow(TypeError);
  expect(() => rpc.notify("bad", { n: 1n })).toThrow(TypeError);
  rpc.notify("still", {});
  expect(sent).toHaveLength(2);
  rpc.feed(`${JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(sent[0]!).id, result: "fine" })}\n`);
  expect(await other).toBe("fine");
});

test("closing aborts notifications too, and the rest of the chunk is not handled", () => {
  const got: [string, AbortSignal][] = [];
  const rpc: Rpc = new Rpc(() => {}, (method, _params, signal) => {
    got.push([method, signal]);
    if (method === "last") rpc.close(new Error("gone"));
    return new Promise(() => {});
  });
  const line = (method: string) => `${JSON.stringify({ jsonrpc: "2.0", method })}\n`;
  rpc.feed(line("first") + line("last") + line("late"));
  rpc.feed(line("later"));
  expect(got.map(([m]) => m)).toEqual(["first", "last"]);
  expect(got[0]![1].aborted).toBe(true);
});
