// 流式 markdown：每一步，渲染好的前面几块加上最后的 tail，都和整段一次渲染的一样
import { expect, test } from "bun:test";
import { newStreamed, renderMarkdown, streamMarkdown } from "../src/markdown.ts";

const SAMPLE = [
  "# Title",
  "",
  "Some *text* with `code` and a link https://example.com.",
  "continued lazily",
  "",
  "Setext heading",
  "---",
  "",
  "- a",
  "- b",
  "",
  "  still b",
  "",
  "1. one",
  "",
  "2. two",
  "",
  "> quote",
  "lazy quote",
  "",
  "```ts",
  "const x = 1;",
  "",
  "const y = 2;",
  "```",
  "",
  "| a | b |",
  "|---|---|",
  "| 1 | 2 |",
  "",
  "    indented code",
  "",
  "***",
  "",
  "中文段落，最后一行没有换行",
].join("\n");

/** 一块一块地喂，每次检查拼起来的和整段渲染的一样 */
function feed(text: string, size: number) {
  const st = newStreamed();
  let frozen = "";
  for (let n = size; ; n += size) {
    const now = text.slice(0, Math.min(n, text.length));
    const r = streamMarkdown(st, now);
    if (r.reset) frozen = "";
    frozen += r.append;
    expect(frozen + r.tail).toBe(renderMarkdown(now));
    if (n >= text.length) return;
  }
}

test("fed one character at a time, and in larger chunks, matches rendering the whole text", () => {
  for (const size of [1, 3, 7, 40]) feed(SAMPLE, size);
});

test("CRLF line ends", () => {
  feed(SAMPLE.replaceAll("\n", "\r\n"), 5);
});

test("text that is not a continuation starts over", () => {
  const st = newStreamed();
  streamMarkdown(st, "para one\n\npara two\n\npara three");
  const r = streamMarkdown(st, "other");
  expect(r.reset).toBe(true);
  expect(r.append + r.tail).toBe(renderMarkdown("other"));
});

test("earlier blocks are rendered once: each step only parses the last two blocks", () => {
  const st = newStreamed();
  const paras = Array.from({ length: 200 }, (_, i) => `paragraph ${i} ${"word ".repeat(40)}`).join("\n\n");
  let parsed = 0;
  for (let n = 100; n < paras.length; n += 100) {
    const before = st.frozen;
    streamMarkdown(st, paras.slice(0, n));
    parsed += n - before;
  }
  // 每次重新解析的只有最后两块左右，不是全文
  expect(parsed / Math.ceil(paras.length / 100)).toBeLessThan(1000);
});

test("bold ending in punctuation right before CJK text is still bold", () => {
  for (const [src, inner] of [
    ["**列表项（一）**说明文字", "列表项（一）"],
    ["这是**加粗：**后面的文字", "加粗："],
    ["注意**“引号”**的情况", "“引号”"],
    ["使用 **`foo()`**函数", "<code>foo()</code>"],
  ] as const) expect(renderMarkdown(src)).toContain(`<strong>${inner}</strong>`);
});
