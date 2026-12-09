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
  const { rpc, got } = receiver();
  const big = note(1, "a".repeat(16 * 1024 * 1024));
  const t0 = performance.now();
  for (let i = 0; i < big.length; i += 16 * 1024) rpc.feed(big.slice(i, i + 16 * 1024));
  const ms = performance.now() - t0;
  expect(got).toHaveLength(1);
  expect((got[0]![1] as { text: string }).text.length).toBe(16 * 1024 * 1024);
  // 原来的做法（整个缓冲区反复拼接、从头找换行）约 1 s
  expect(ms).toBeLessThan(400);
});
