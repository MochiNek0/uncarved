// markdown 和代码高亮。对话里的 markdown-it 不收 HTML（模型和插件给的文字不能变成页面里的标签），
// 右栏预览工作区里的 .md 文件时收，但要过 sanitize 的白名单；
// highlight.js 只带常用的几种语言，别的照原样显示（desktop.md G4：安装包和内存都要小）。
// 公式（$…$、$$…$$、\(…\)、\[…\]）用 Temml 转成 MathML，由 WebView 自己排版，不带字体（同样是 G4）。

import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import MarkdownIt from "markdown-it";
import cjkFriendly from "markdown-it-cjk-friendly";
import type { StateBlock, StateInline } from "markdown-it";
import temml from "temml";

for (const [name, lang] of Object.entries({ bash, css, diff, go, javascript, json, markdown, python, rust, typescript, xml, yaml })) hljs.registerLanguage(name, lang);
hljs.registerAliases(["sh", "shell", "zsh", "console"], { languageName: "bash" });
hljs.registerAliases(["js", "jsx", "mjs", "cjs"], { languageName: "javascript" });
hljs.registerAliases(["ts", "tsx", "mts", "cts"], { languageName: "typescript" });
hljs.registerAliases(["html", "svg"], { languageName: "xml" });
hljs.registerAliases(["py"], { languageName: "python" });
hljs.registerAliases(["rs"], { languageName: "rust" });
hljs.registerAliases(["yml"], { languageName: "yaml" });
hljs.registerAliases(["md"], { languageName: "markdown" });

/** 超过这么多个字符的代码不高亮 */
const MAX_HIGHLIGHT = 200_000;

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "#39" }[c]};`);

/** 代码高亮成 HTML；认不出语言、太长时只转义 */
export function highlight(code: string, lang?: string): string {
  if (lang && code.length <= MAX_HIGHLIGHT && hljs.getLanguage(lang)) {
    try {
      return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    } catch {
      // 照原样
    }
  }
  return escapeHtml(code);
}

/** 按文件名猜语言（code 块没给 lang 时） */
export function langOf(path: string | undefined): string | undefined {
  const ext = path?.match(/\.([A-Za-z0-9]+)$/)?.[1]?.toLowerCase();
  return ext && hljs.getLanguage(ext) ? ext : undefined;
}

/** TeX 转成 MathML；写错了（不认的命令、括号不配对）原样显示，指上去看错在哪 */
export function renderTex(tex: string, display: boolean, source: string): string {
  try {
    return temml.renderToString(tex, { displayMode: display, throwOnError: true });
  } catch (e) {
    return `<code class="math-error" title="${escapeHtml(e instanceof Error ? e.message.trim() : String(e))}">${escapeHtml(source)}</code>`;
  }
}

const CLOSE: Record<string, string> = { $$: "$$", "\\[": "\\]", "\\(": "\\)", $: "$" };

/**
 * 行内公式：$…$、\(…\) 是行内的，$$…$$、\[…\] 写在段落中间时单独占一行。排在 escape 和反引号前面：
 * 公式里的 \ 不是转义，` 也不是行内代码（"$$y` -\iff p(y`)$$" 里的两个 ` 不该配成一段代码）。
 * 单个 $ 照 Pandoc 的规矩，免得把钱数当成公式："$5 和 $10" 不是：开头的 $ 后面不能是空白，
 * 收尾的 $ 前面不能是空白、后面不能紧跟数字，中间不能有没转义的 $。找不到收尾的就不是公式（流式输出时，没写完的先原样显示）
 */
function mathInline(state: StateInline, silent: boolean): boolean {
  const src = state.src;
  const start = state.pos;
  let open: string;
  if (src.startsWith("$$", start)) open = "$$";
  else if (src[start] === "$") open = "$";
  else if (src.startsWith("\\(", start) || src.startsWith("\\[", start)) open = src.slice(start, start + 2);
  else return false;
  const close = CLOSE[open]!;
  const from = start + open.length;
  let end: number;
  if (open === "$") {
    if (from >= src.length || /\s/.test(src[from]!)) return false;
    end = from;
    for (;;) {
      end = src.indexOf("$", end);
      if (end < 0) return false;
      if (src[end - 1] !== "\\") break;
      end++;
    }
    if (/\s/.test(src[end - 1]!) || /[0-9]/.test(src[end + 1] ?? "")) return false;
  } else {
    end = src.indexOf(close, from);
    if (end < 0) return false;
  }
  const tex = src.slice(from, end);
  if (!tex.trim()) return false;
  if (!silent) {
    const t = state.push("math_inline", "math", 0);
    t.content = tex;
    t.markup = open;
  }
  state.pos = end + close.length;
  return true;
}

/**
 * 独占几行的公式：以 $$ 或 \[ 开头的行，到以 $$ 或 \] 结尾的行为止（可以是同一行）。中间有空行、没找到收尾的不算，
 * 留给段落和行内规则（流式输出时还没写完的公式先照段落显示，写完了再变成公式，只动最后一块）
 */
function mathBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  if (state.sCount[startLine]! - state.blkIndent >= 4) return false;
  const lineOf = (n: number) => state.src.slice(state.bMarks[n]! + state.tShift[n]!, state.eMarks[n]!).trimEnd();
  const first = lineOf(startLine);
  const open = first.startsWith("$$") ? "$$" : first.startsWith("\\[") ? "\\[" : undefined;
  if (!open) return false;
  const close = CLOSE[open]!;
  const lines: string[] = [];
  let line = startLine;
  let rest = first.slice(open.length);
  for (;;) {
    const at = rest.indexOf(close);
    if (at >= 0) {
      // 收尾之后还有字（"$$a$$ 和 $$b$$"）：不是独占几行的公式
      if (at + close.length !== rest.length) return false;
      lines.push(rest.slice(0, at));
      break;
    }
    lines.push(rest);
    line++;
    if (line >= endLine || state.isEmpty(line) || state.sCount[line]! < state.blkIndent) return false;
    rest = lineOf(line);
  }
  const tex = lines.join("\n").trim();
  if (!tex) return false;
  if (silent) return true;
  state.line = line + 1;
  const t = state.push("math_block", "math", 0);
  t.block = true;
  t.content = tex;
  t.markup = open;
  t.map = [startLine, state.line];
  return true;
}

/** html：认不认原样写的 HTML。对话里不认（模型和插件给的文字不能变成标签）；右栏预览工作区里的 .md 文件时认，插进页面前过 sanitize */
function create(html: boolean) {
  const md = new MarkdownIt({
    html,
    linkify: true,
    breaks: false,
    highlight: (code, lang) => `<pre class="code"><code>${highlight(code, lang || undefined)}</code></pre>`,
  });
  // 中文里加粗的字以标点结尾、后面紧跟汉字（"**列表项（一）**说明"）时，CommonMark 不认收尾的 **，星号原样显示：这个插件放宽了这条规则
  md.use(cjkFriendly);

  md.inline.ruler.before("escape", "math_inline", mathInline);
  md.block.ruler.before("fence", "math_block", mathBlock, { alt: ["paragraph", "reference", "blockquote", "list"] });
  md.renderer.rules.math_inline = (tokens, idx) => {
    const t = tokens[idx]!;
    return renderTex(t.content, t.markup === "$$" || t.markup === "\\[", t.markup + t.content + CLOSE[t.markup]);
  };
  md.renderer.rules.math_block = (tokens, idx) => {
    const t = tokens[idx]!;
    return `<div class="math-block">${renderTex(t.content, true, t.markup + t.content + CLOSE[t.markup])}</div>\n`;
  };

  // 代码块右上角一个"复制"按钮（指上去出现）；点了由对话那边接（ui/Conversation.tsx 的 onCopyCode）。
  // markdown 是拼成字符串的，用不了 icons.tsx 的组件：这里是同一套 Lucide 的 copy 和 check 两个图标的 SVG
  const svg = (body: string) =>
    `<svg class="icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  const COPY = svg('<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>');
  const CHECK = svg('<path d="M20 6 9 17l-5-5"/>');
  const fence = md.renderer.rules.fence!;
  md.renderer.rules.fence = (tokens, idx, options, env, self) =>
    `<div class="code-block"><button class="code-copy" type="button" title="Copy" aria-label="Copy"><span class="when-idle">${COPY}</span><span class="when-copied">${CHECK}</span></button>${fence(tokens, idx, options, env, self)}</div>`;

  // 链接在系统浏览器里打开，不在窗口里跳走
  const defaultLink = md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    tokens[idx]!.attrSet("target", "_blank");
    tokens[idx]!.attrSet("rel", "noreferrer");
    return defaultLink(tokens, idx, options, env, self);
  };
  return md;
}

const md = create(false);
const mdFile = create(true);

export const renderMarkdown = (text: string) => md.render(text);

/** 右栏预览工作区里的 .md 文件：认 HTML（README 常写 <p align="center">、<img width>），得到的 HTML 要先过 sanitize 再插进页面 */
export const renderMarkdownFile = (text: string) => mdFile.render(text);

// sanitize：README 里的 HTML 只留白名单里的标签和属性。预览插在窗口自己的页面里，页面能调 Tauri 的命令（起终端等），
// 仓库里的文件不能借它执行什么：CSP 已经挡了内联脚本、on* 和 javascript:，这里是第二层。
// 不在白名单里的标签：DROP 里的连内容一起删，别的拆掉标签、留下里面的内容
const KEEP = new Set(
  (
    "a abbr b blockquote br caption code dd del details div dl dt em h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q s samp small span strong sub summary sup table tbody td tfoot th thead tr tt u ul button svg path rect" +
    // MathML（公式，renderTex 出的和 README 里原样写的）：只管排版，不能执行什么
    " math semantics annotation mrow mi mn mo ms mtext mspace mpadded mphantom mstyle merror mfrac msqrt mroot msub msup msubsup munder mover munderover mmultiscripts mprescripts none mtable mtr mtd menclose"
  ).split(" "),
);
const DROP = new Set("script style iframe frame frameset object embed applet form input textarea select option button noscript template title meta link base source audio video canvas foreignobject annotation-xml".split(" "));
const ATTRS = new Set(
  (
    "align alt height width title colspan rowspan open start type class lang dir src href aria-hidden aria-label viewbox fill stroke stroke-width stroke-linecap stroke-linejoin d x y rx ry xmlns" +
    // MathML 的
    " display displaystyle scriptlevel mathvariant encoding stretchy fence separator form lspace rspace largeop movablelimits symmetric minsize maxsize accent accentunder linethickness depth voffset notation columnalign rowalign columnspacing rowspacing columnlines rowlines frame"
  ).split(" "),
);

/** 一个属性留不留：白名单里的，href 只要 http(s)、mailto、页内锚点或相对路径，src 只要 http(s)、相对路径或 data:image/（非 SVG） */
export function keepAttr(name: string, value: string): boolean {
  const n = name.toLowerCase();
  if (!ATTRS.has(n)) return false;
  const v = value.trim().toLowerCase();
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(v)?.[1];
  if (n === "href") return !scheme || scheme === "http" || scheme === "https" || scheme === "mailto";
  if (n === "src") return !scheme || scheme === "http" || scheme === "https" || (scheme === "data" && v.startsWith("data:image/") && !v.startsWith("data:image/svg"));
  return true;
}

/** 就地清理（<template> 的 content）。button 只留我们自己画的代码块复制按钮（fence 规则），README 里写的删掉 */
export function sanitize(root: DocumentFragment | Element): void {
  for (const el of [...root.querySelectorAll("*")]) {
    // 祖先已经删掉了
    if (!root.contains(el)) continue;
    const tag = el.localName.toLowerCase();
    const ours = tag === "button" && el.classList.contains("code-copy") && el.parentElement?.classList.contains("code-block");
    if (DROP.has(tag) && !ours) {
      el.remove();
      continue;
    }
    if (!KEEP.has(tag)) {
      el.replaceWith(...el.childNodes);
      continue;
    }
    for (const a of [...el.attributes]) if (!keepAttr(a.name, a.value)) el.removeAttribute(a.name);
    // 链接都在系统浏览器里打开（同 link_open 规则）
    if (tag === "a") {
      el.setAttribute("target", "_blank");
      el.setAttribute("rel", "noreferrer");
    }
  }
}

/**
 * 流式输出的 markdown：只往后加的文字，前面已经结束的块渲染一次就不再动，每次只重新解析、渲染最后两块。
 * 更早的顶层块不会被后来的文字改变：能往回影响的写法（setext 标题的下划线、表格的分隔行、懒惰续行、列表接着编号）
 * 只够得着最后的一两块。例外是写在后面的链接引用定义（[x]: url），流式时不认，回复完了整段重新渲染时就对了
 */
export interface Streamed {
  /** 看过的全文（换行已统一成 \n） */
  text: string;
  /** 前面这么多个字符已经渲染好、不再动 */
  frozen: number;
}

export const newStreamed = (): Streamed => ({ text: "", frozen: 0 });

/**
 * 喂进这次的全文。reset：和上次的不是接着的（换了一段），之前渲染的全扔掉；
 * append：新结束的块的 HTML，接在已有的后面；tail：最后一块的 HTML，换掉上次的 tail
 */
export function streamMarkdown(st: Streamed, raw: string): { reset: boolean; append: string; tail: string } {
  // 和 markdown-it 一样统一换行，偏移才对得上它的行号
  const text = raw.replace(/\r\n?/g, "\n");
  const reset = !text.startsWith(st.text);
  if (reset) st.frozen = 0;
  st.text = text;
  const rest = text.slice(st.frozen);
  const env = {};
  const tokens = md.parse(rest, env);
  // 倒数第二个顶层块从第几个 token、第几行开始：最后两块都留着重新解析。只留一块不够：
  // "1. a\n\n2" 是列表加段落，再来 ". b" 时那个 "2" 又接回前面的列表
  let last = -1;
  let seen = 0;
  for (let i = tokens.length - 1; i >= 0 && seen < 2; i--) {
    const t = tokens[i]!;
    if (t.level === 0 && t.nesting !== -1 && t.map) {
      last = i;
      seen++;
    }
  }
  if (seen < 2) last = 0;
  const line = last > 0 ? tokens[last]!.map![0] : 0;
  if (line === 0) return { reset, append: "", tail: md.renderer.render(tokens, md.options, env) };
  let offset = 0;
  for (let n = 0; n < line; n++) offset = rest.indexOf("\n", offset) + 1;
  st.frozen += offset;
  return {
    reset,
    append: md.renderer.render(tokens.slice(0, last), md.options, env),
    tail: md.renderer.render(tokens.slice(last), md.options, env),
  };
}
