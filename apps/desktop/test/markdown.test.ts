// 流式 markdown：每一步，渲染好的前面几块加上最后的 tail，都和整段一次渲染的一样
import { expect, test } from "bun:test";
import { keepAttr, newStreamed, renderMarkdown, renderMarkdownFile, streamMarkdown } from "../src/markdown.ts";

test("对话里的 markdown 不认 HTML，预览 .md 文件时认（之后过 sanitize）", () => {
  const readme = '<p align="center">一个 Agent：<b>一切功能都是插件</b>。</p>';
  expect(renderMarkdown(readme)).toContain("&lt;p align=");
  expect(renderMarkdownFile(readme)).toContain('<p align="center">');
  expect(renderMarkdownFile(readme)).toContain("<b>一切功能都是插件</b>");
});

test("sanitize 留下的属性：白名单里的；href、src 只要安全的网址", () => {
  expect(keepAttr("align", "center")).toBe(true);
  expect(keepAttr("width", "36")).toBe(true);
  expect(keepAttr("mathvariant", "normal")).toBe(true);
  expect(keepAttr("onerror", "alert(1)")).toBe(false);
  expect(keepAttr("style", "position:fixed")).toBe(false);
  expect(keepAttr("id", "x")).toBe(false);
  expect(keepAttr("href", "https://example.com")).toBe(true);
  expect(keepAttr("href", "docs/a.md")).toBe(true);
  expect(keepAttr("href", "#install")).toBe(true);
  expect(keepAttr("href", " JavaScript:alert(1)")).toBe(false);
  expect(keepAttr("src", "https://cdn.jsdelivr.net/npm/@uncarved/jade/assets/logo.svg")).toBe(true);
  expect(keepAttr("src", "./logo.png")).toBe(true);
  expect(keepAttr("src", "data:image/png;base64,AAAA")).toBe(true);
  expect(keepAttr("src", "data:image/svg+xml,<svg onload=x>")).toBe(false);
  expect(keepAttr("src", "file:///C:/secret.png")).toBe(false);
});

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

test("公式：$…$、$$…$$、\\(…\\)、\\[…\\] 变成 MathML，公式里的 ` 不当行内代码", () => {
  const html = renderMarkdown("$$y \\sim_zy` -\\iff p_E^\\star(a|z,y`)$$");
  expect(html).toContain('<math display="block"');
  expect(html).not.toContain("<code>");
  expect(html).not.toContain("$$");
  expect(renderMarkdown("设 $x^2$ 和 \\(y\\)")).toMatch(/<p>设 <math>.*<\/math> 和 <math>.*<\/math><\/p>/);
  expect(renderMarkdown("段落\n\\[\n\\frac{a}{b}\n\\]\n")).toContain('<div class="math-block"><math display="block"');
  const block = renderMarkdown("$$\na + b\n= c\n$$\n");
  expect(block).toContain('<div class="math-block">');
  expect(block).toContain("<mi>a</mi>");
  // 代码里的 $ 不动
  expect(renderMarkdown("`$x$`")).toContain("<code>$x$</code>");
});

test("不是公式的 $：钱数、转义的、没收尾的", () => {
  for (const src of ["花了 $5 和 $10", "价格 $ 20 $", "写 \\$x\\$", "没写完的 $$a + b", "$x $"]) expect(renderMarkdown(src)).not.toContain("<math");
  expect(renderMarkdown("$$a$$ 和 $$b$$")).toContain("<p><math");
});

test("写错的公式原样显示，指上去看错在哪", () => {
  const html = renderMarkdown("$\\notacommand{x}$");
  expect(html).toContain('<code class="math-error" title="');
  expect(html).toContain("$\\notacommand{x}$</code>");
});

test("流式输出带公式的文字，拼起来和整段渲染的一样", () => {
  const text = ["开头 $a$ 和 $$b$$。", "", "$$", "\\sum_{i=1}^n i", "= \\frac{n(n+1)}{2}", "$$", "", "\\[ x \\]", "", "结尾 \\(y` z\\)"].join("\n");
  for (const size of [1, 4, 13]) feed(text, size);
});
