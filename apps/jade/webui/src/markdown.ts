// markdown 和代码高亮。对话里的 markdown-it 不收 HTML（模型和插件给的文字不能变成页面里的标签），
// 右栏预览工作区里的 .md 文件时收，但要过 sanitize 的白名单；
// highlight.js 只带常用的几种语言，别的照原样显示（desktop.md G4：安装包和内存都要小）。
// 公式（$…$、$$…$$、\(…\)、\[…\]）用 Temml 转成 MathML，由 WebView 自己排版，不带字体（同样是 G4）。
// Temml 约 200 kB，第一次遇到公式时才按需加载；加载完成前先显示原样的 TeX，Solid 视图读到版本变了会重新渲染。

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
import { createSignal, untrack } from "solid-js";
import { locale, messages } from "./i18n.ts";

const m = messages({ copy: "Copy", wrap: "Wrap long lines", noWrap: "Don't wrap long lines" }, { copy: "复制", wrap: "长行换行", noWrap: "长行不换行" });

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

/** Temml 只在真的出现公式时加载：加载完成后递增版本，读到版本的 Solid 视图会重新渲染 */
let temml: typeof import("temml").default | undefined;
let loadingMath: Promise<void> | undefined;
let mathFailure: string | undefined;
const [mathRevision, setMathRevision] = createSignal(0);
/** 数学引擎的版本：读到它的 Solid 视图在 Temml 加载完后重新渲染 */
export const mathVersion = () => mathRevision();

/** 按需加载 Temml 及其样式；并发的公式和测试共用同一个 Promise */
export function loadMath(): Promise<void> {
  if (temml) return Promise.resolve();
  if (!loadingMath) {
    const loadCss = typeof document !== "undefined" ? import("temml/dist/Temml-Local.css").catch(() => {}) : Promise.resolve();
    loadingMath = Promise.all([import("temml"), loadCss])
      .then(([m]) => {
        temml = m.default;
        mathFailure = undefined;
        setMathRevision((n) => n + 1);
      })
      .catch((e: unknown) => {
        mathFailure = e instanceof Error ? e.message : String(e);
        loadingMath = undefined;
        setMathRevision((n) => n + 1);
        throw e;
      });
  }
  return loadingMath;
}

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

/** 短的代码高亮很快，不用记 */
const REMEMBER_MIN = 500;
/** 最近高亮过的几块。流式输出时最后两块每次都重新渲染：写完的代码块后面接着写字时，不用每来一段就重新高亮它 */
const recent = new Map<string, string>();
function highlightAgain(code: string, lang?: string): string {
  if (code.length < REMEMBER_MIN) return highlight(code, lang);
  const key = `${lang ?? ""}\n${code}`;
  const html = recent.get(key) ?? highlight(code, lang);
  recent.delete(key);
  recent.set(key, html);
  if (recent.size > 3) recent.delete(recent.keys().next().value!);
  return html;
}

/** 按文件名猜语言（code 块没给 lang 时） */
export function langOf(path: string | undefined): string | undefined {
  const ext = path?.match(/\.([A-Za-z0-9]+)$/)?.[1]?.toLowerCase();
  return ext && hljs.getLanguage(ext) ? ext : undefined;
}

/** TeX 转成 MathML；写错了（不认的命令、括号不配对）原样显示，指上去看错在哪 */
export function renderTex(tex: string, display: boolean, source: string): string {
  if (!temml) {
    // 读到版本：加载完成后 Solid 的 innerHTML / memo 会再调一次，把占位的 TeX 换成 MathML
    mathVersion();
    if (!mathFailure) void loadMath().catch(() => {});
    return mathFailure
      ? `<code class="math-error" title="${escapeHtml(mathFailure)}">${escapeHtml(source)}</code>`
      : `<code class="math-pending">${escapeHtml(source)}</code>`;
  }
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

/**
 * Markdown 链接的目标是不是本地文件（照 dsh 的 parseFileLink）：相对路径、/ 或 \ 开头、盘符开头的算，网址（http:、mailto: 等）不算。
 * 行号可以写成 #L42、#L42-L50、:42、:42:7、:42-50，只用开始那行
 */
export function parseFileLink(value: string): { path: string; line?: number } | undefined {
  const hash = value.indexOf("#");
  const destination = hash < 0 ? value : value.slice(0, hash);
  if (destination.includes("?")) return undefined;
  let path: string;
  try {
    path = decodeURIComponent(destination);
  } catch {
    return undefined;
  }
  // 页内锚点（"#标题"）、控制字符
  if (!path || /[\u0000-\u001f\u007f]/.test(path)) return undefined;
  const explicit = /^(?:[\\/]|\.{1,2}[\\/]|[a-z]:[\\/])/i.test(path);
  if (!explicit && /^[a-z][a-z0-9+.-]*:/i.test(path)) return undefined;
  const suffix = hash < 0 ? /:(\d+)(?::\d+|-(\d+))?$/.exec(path) : null;
  if (suffix) path = path.slice(0, -suffix[0].length);
  if (!path) return undefined;
  const match = suffix ?? (hash < 0 ? null : /^L(\d+)(?:-L(\d+))?$/.exec(value.slice(hash + 1)));
  if (!match) return { path };
  const line = Number(match[1]);
  const end = match[2] === undefined ? line : Number(match[2]);
  if (!Number.isSafeInteger(line) || line < 1 || end < line) return { path };
  return { path, line };
}

/** 没有 / 时，行内代码要是这些扩展名才当成文件（`props.app`、`JSON.parse` 不是） */
const FILE_EXTS = new Set(
  "ts tsx mts cts js jsx mjs cjs json jsonc md markdown mdx css scss less html htm vue svelte rs go py rb java kt kts swift c h cc cpp hpp cs php lua sh bash zsh ps1 bat cmd toml yaml yml ini cfg conf env lock txt log csv xml svg sql graphql proto gradle dockerfile makefile".split(" "),
);

/**
 * 行内代码像不像一个文件路径（`src/app.ts:42`、`apps/desktop/src/app.ts`、`README.md`）：不带空格，要有扩展名，
 * 没有 / 时扩展名要在 FILE_EXTS 里；后面可以跟行号（同 parseFileLink）。不检查文件在不在，点了才找
 */
export function codePath(text: string): { path: string; line?: number } | undefined {
  const m = /^((?:[a-z]:[\\/]|\.{0,2}[\\/])?(?:[\w@.+-]+[\\/])*[\w@.+-]*\.([a-z][a-z0-9]{0,9}))(?::(\d+)(?::\d+|-\d+)?|#L(\d+)(?:-L\d+)?)?$/i.exec(text.trim());
  if (!m) return undefined;
  const path = m[1]!;
  if (!/[\\/]/.test(path) && !FILE_EXTS.has(m[2]!.toLowerCase())) return undefined;
  // 网址的样子（"example.com/a.js"）不算：第一段带点、后面又有 / 的，像域名
  if (/^[\w-]+\.[\w.-]+\//.test(path)) return undefined;
  const line = Number(m[3] ?? m[4]);
  return line >= 1 && Number.isSafeInteger(line) ? { path, line } : { path };
}

const fileAttrs = (f: { path: string; line?: number }) =>
  `class="file-link" href="#" data-path="${escapeHtml(f.path)}"${f.line ? ` data-line="${f.line}"` : ""} title="${escapeHtml(f.path + (f.line ? `:${f.line}` : ""))}"`;

/** 前面是不是一段 Windows 路径（"C:"、"C:\\Users\\me"）：它后面的 \ 是分隔符，不是转义 */
const DRIVE_BEFORE = /(?:^|[^A-Za-z0-9])[A-Za-z]:(?:[\\/]+[^\s\\/:*?"<>|]+)*$/;
/** 往前最多看这么多个字符（Windows 路径一般不超过 260） */
const PATH_LOOKBACK = 300;

/**
 * 正文里的 Windows 路径："C:\Users\me\.jade" 里的 \. 照 CommonMark 是转义，反斜杠会没了。排在公式和 escape 前面。
 * 后面那个标点一起原样放进去，免得 "\_x_" 的 _ 又被当成斜体。写成 \\ 的（模型自己转义过）照旧由 escape 变成一个
 */
function windowsPath(state: StateInline, silent: boolean): boolean {
  const { src, pos } = state;
  if (src[pos] !== "\\" || !/[!-/:-@[^-`{-~]/.test(src[pos + 1] ?? "")) return false;
  if (!DRIVE_BEFORE.test(src.slice(Math.max(0, pos - PATH_LOOKBACK), pos))) return false;
  if (!silent) state.pending += src.slice(pos, pos + 2);
  state.pos += 2;
  return true;
}

/** html：认不认原样写的 HTML。对话里不认（模型和插件给的文字不能变成标签）；右栏预览工作区里的 .md 文件时认，插进页面前过 sanitize */
function create(html: boolean) {
  const md = new MarkdownIt({
    html,
    linkify: true,
    breaks: false,
    highlight: (code, lang) => `<pre class="code"><code>${highlightAgain(code, lang || undefined)}</code></pre>`,
  });
  // 中文里加粗的字以标点结尾、后面紧跟汉字（"**列表项（一）**说明"）时，CommonMark 不认收尾的 **，星号原样显示：这个插件放宽了这条规则
  md.use(cjkFriendly);

  md.inline.ruler.before("escape", "math_inline", mathInline);
  md.inline.ruler.before("math_inline", "windows_path", windowsPath);
  // 链接、图片的目标是 Windows 路径时，反斜杠同样不是转义
  const parseDestination = md.helpers.parseLinkDestination;
  md.helpers.parseLinkDestination = (str, start, max) => {
    const res = parseDestination(str, start, max);
    if (!res.ok) return res;
    const raw = str.slice(start, res.pos).replace(/^<|>$/g, "");
    return /^[a-z]:\\/i.test(raw) ? { ...res, str: raw.replaceAll("\\\\", "\\") } : res;
  };
  md.block.ruler.before("fence", "math_block", mathBlock, { alt: ["paragraph", "reference", "blockquote", "list"] });
  md.renderer.rules.math_inline = (tokens, idx) => {
    const t = tokens[idx]!;
    return renderTex(t.content, t.markup === "$$" || t.markup === "\\[", t.markup + t.content + CLOSE[t.markup]);
  };
  md.renderer.rules.math_block = (tokens, idx) => {
    const t = tokens[idx]!;
    return `<div class="math-block">${renderTex(t.content, true, t.markup + t.content + CLOSE[t.markup])}</div>\n`;
  };

  // 代码块上面一条：左边是语言，右边是"换行"开关和"复制"（同 dsh）。默认长行换行，开关只管这一块、不记着；
  // 点了由 onCodeAction 接（对话和右栏的 Markdown 预览都用它）。
  // markdown 是拼成字符串的，用不了 icons.tsx 的组件：这里是同一套 Lucide 的 wrap-text、copy、check 图标的 SVG
  const svg = (body: string) =>
    `<svg class="icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  const COPY = svg('<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>');
  const CHECK = svg('<path d="M20 6 9 17l-5-5"/>');
  const WRAP = svg('<path d="m16 16-3 3 3 3"/><path d="M3 12h14.5a1 1 0 0 1 0 7H13"/><path d="M3 19h6"/><path d="M3 5h18"/>');
  const fence = md.renderer.rules.fence!;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const lang = tokens[idx]!.info.trim().split(/\s+/)[0] ?? "";
    // 不跟踪语言：渲染对话的 innerHTML 不能因为设置变了（右栏开关、拖宽）整段重画，代码块的换行开关会被重置
    const t = untrack(m);
    return (
      `<div class="code-block"><div class="code-head"><span class="code-lang">${escapeHtml(lang)}</span><span class="code-actions">` +
      `<button class="code-wrap on" type="button" title="${t.noWrap}" aria-label="${t.wrap}" aria-pressed="true">${WRAP}</button>` +
      `<button class="code-copy" type="button" title="${t.copy}" aria-label="${t.copy}"><span class="when-idle">${COPY}</span><span class="when-copied">${CHECK}</span></button>` +
      `</span></div>${fence(tokens, idx, options, env, self)}</div>`
    );
  };

  // 外面套两层：外层横着滚，内层定宽度（styles.css 的 .table-scroll）
  md.renderer.rules.table_open = (tokens, idx, options, _env, self) => `<div class="table-scroll"><div>${self.renderToken(tokens, idx, options)}`;
  md.renderer.rules.table_close = (tokens, idx, options, _env, self) => `${self.renderToken(tokens, idx, options)}</div></div>`;

  // 链接在系统浏览器里打开，不在窗口里跳走。对话里（不认 HTML 的这份）目标是本地文件的链接在右栏预览，带行号的跳到那行
  const defaultLink = md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  const defaultClose = md.renderer.rules.link_close ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const t = tokens[idx]!;
    // 行内代码在链接里时不再变成文件链接（链接里不能套链接）
    (env as { inLink?: boolean }).inLink = true;
    const file = html ? undefined : parseFileLink(String(t.attrGet("href") ?? ""));
    if (file) return `<a ${fileAttrs(file)}>`;
    t.attrSet("target", "_blank");
    t.attrSet("rel", "noreferrer");
    return defaultLink(tokens, idx, options, env, self);
  };
  md.renderer.rules.link_close = (tokens, idx, options, env, self) => {
    (env as { inLink?: boolean }).inLink = false;
    return defaultClose(tokens, idx, options, env, self);
  };
  if (!html) {
    const code = md.renderer.rules.code_inline!;
    md.renderer.rules.code_inline = (tokens, idx, options, env, self) => {
      const out = code(tokens, idx, options, env, self);
      const file = (env as { inLink?: boolean }).inLink ? undefined : codePath(tokens[idx]!.content);
      return file ? `<a ${fileAttrs(file)}>${out}</a>` : out;
    };
    // 对话（不可信文本）里的远程图片改成外链，不在呈现回复时静默外发请求（防提示词注入偷带上下文）
    const defaultImage = md.renderer.rules.image ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
    md.renderer.rules.image = (tokens, idx, options, env, self) => {
      const t = tokens[idx]!;
      const src = String(t.attrGet("src") ?? "");
      // 只留不出本页的：data:、blob: 和相对路径（同源）。带别的 scheme 的（含 https:evil 这种不带 // 的）、
      // 以两个斜杠或反斜杠开头的（省略协议，浏览器当成别的主机）都改成链接
      const s = src.trim();
      // 盘符开头的是本机的文件，页面里显示不了：同文件链接，在右栏看
      const file = /^[a-z]:(?:[\\/]|%5c)/i.test(s) ? parseFileLink(s) : undefined;
      if (file) return `<a ${fileAttrs(file)}>${escapeHtml(t.content || file.path)}</a>`;
      const remote = /^[\\/]{2}/.test(s) || (/^[a-z][a-z\d+.-]*:/i.test(s) && !/^(data|blob):/i.test(s));
      if (remote) {
        const alt = t.content || src;
        return `<a href="${escapeHtml(src)}" target="_blank" rel="noreferrer">${escapeHtml(alt)}</a>`;
      }
      return defaultImage(tokens, idx, options, env, self);
    };
  }
  return md;
}

const md = create(false);
const mdFile = create(true);

/** 渲染过的留着，加起来最多这么多个字符：在两个长对话之间来回切时不用全部重新解析、高亮 */
const RENDERED_MAX = 4_000_000;
const rendered = new Map<string, string>();
let renderedSize = 0;

export function renderMarkdown(text: string): string {
  // 代码块上的按钮带着界面语言的提示（不跟踪语言，见 fence）
  const key = `${untrack(locale)}\n${text}`;
  let html = rendered.get(key);
  if (html !== undefined) rendered.delete(key);
  else {
    html = md.render(text, {});
    // 公式的引擎还没加载好（或加载失败）：是占位的，之后要重新渲染
    if (!temml && /class="math-(?:pending|error)"/.test(html)) return html;
    renderedSize += key.length + html.length;
  }
  rendered.set(key, html);
  for (const [k, v] of rendered) {
    if (renderedSize <= RENDERED_MAX) break;
    rendered.delete(k);
    renderedSize -= k.length + v.length;
  }
  return html;
}

/**
 * 代码块上的按钮（fence 规则画的）：复制代码原文，按钮变成对勾一会儿；换行开关切这一块换不换行。
 * 给容器的 click 用，是这两个按钮时返回 true
 */
export function onCodeAction(e: MouseEvent): boolean {
  const btn = (e.target as Element | null)?.closest?.<HTMLButtonElement>(".code-copy, .code-wrap");
  const block = btn?.closest(".code-block");
  if (!btn || !block) return false;
  if (btn.classList.contains("code-wrap")) {
    const on = block.classList.toggle("nowrap") === false;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", String(on));
    btn.title = on ? m().noWrap : m().wrap;
    return true;
  }
  const code = block.querySelector("pre code");
  void navigator.clipboard?.writeText(code?.textContent ?? "").then(() => {
    btn.classList.add("copied");
    setTimeout(() => btn.classList.remove("copied"), 1500);
  }).catch(() => {});
  return true;
}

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

/**
 * 一个属性留不留：白名单里的，href 只要 http(s)、mailto、页内锚点或相对路径，src 只要 http(s)、相对路径或 data:image/（非 SVG）。
 * 浏览器解析网址时会去掉制表符、换行（"java\tscript:"），"//host"、"\\host" 是省了协议的网上地址（图片会绕过 remoteImage 直接加载）：都按解析后的看
 */
export function keepAttr(name: string, value: string): boolean {
  const n = name.toLowerCase();
  if (!ATTRS.has(n)) return false;
  // 开头的控制字符浏览器也去掉
  // eslint-disable-next-line no-control-regex
  const v = value.replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+/, "").trim().toLowerCase();
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(v)?.[1];
  if ((n === "href" || n === "src") && /^[\\/]{2}/.test(v)) return false;
  if (n === "href") return !scheme || scheme === "http" || scheme === "https" || scheme === "mailto";
  if (n === "src") return !scheme || scheme === "http" || scheme === "https" || (scheme === "data" && v.startsWith("data:image/") && !v.startsWith("data:image/svg"));
  return true;
}

/** 就地清理（<template> 的 content）。button 只留我们自己画的代码块按钮（fence 规则的复制、换行），README 里写的删掉 */
export function sanitize(root: DocumentFragment | Element): void {
  for (const el of [...root.querySelectorAll("*")]) {
    // 祖先已经删掉了
    if (!root.contains(el)) continue;
    const tag = el.localName.toLowerCase();
    const ours = tag === "button" && (el.classList.contains("code-copy") || el.classList.contains("code-wrap")) && el.parentElement?.parentElement?.parentElement?.classList.contains("code-block");
    if (DROP.has(tag) && !ours) {
      el.remove();
      continue;
    }
    if (!KEEP.has(tag)) {
      el.replaceWith(...el.childNodes);
      continue;
    }
    for (const a of [...el.attributes]) {
      const n = a.name.toLowerCase();
      // href 只给 <a>：有的浏览器里 MathML 的任何标签带上它都是链接，点了整个窗口跳走
      if (!keepAttr(n, a.value) || (n === "href" && tag !== "a") || (n === "src" && tag !== "img")) el.removeAttribute(a.name);
    }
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
  /** 上次渲染时的数学引擎版本：Temml 异步加载完后版本变了，已经冻住的块里可能有公式，要整段重画 */
  math?: number;
  /** 最后一块是还没写完的长代码块时：从第几个字符起还没定下来（总在行首），收尾的行是什么样，什么语言 */
  open?: { at: number; close: RegExp; lang: string | undefined };
}

/** 没写完的代码块长过这么多个字符，就一截一截地接，不再每次整块重新高亮、排版 */
const OPEN_MIN = 2000;
/** 接上去的一截多长就定下来 */
const PIECE = 1500;

export interface StreamStep {
  reset: boolean;
  append: string;
  tail: string;
  /**
   * 没写完的长代码块接着写：append、tail 是空的，页面上的都不动，往最后一个代码块里接（append 定下来了，tail 换掉上次的 tail）。
   * 一截一截地高亮，跨截的多行注释、模板字符串颜色可能不对；代码块写完时整块重新渲染，就对了
   */
  code?: { append: string; tail: string };
}

/** 接着写没写完的代码块；收尾了、不是代码块时 undefined，照平常的来 */
function streamCode(st: Streamed): StreamStep["code"] {
  const open = st.open;
  if (!open) return undefined;
  const fresh = st.text.slice(open.at);
  if (open.close.test(fresh)) {
    st.open = undefined;
    return undefined;
  }
  const end = fresh.length > PIECE ? fresh.lastIndexOf("\n") + 1 : 0;
  open.at += end;
  return { append: end ? highlight(fresh.slice(0, end), open.lang) : "", tail: highlight(fresh.slice(end), open.lang) };
}

/** 刚起头的一行：只有列表、标题、引用、代码块的记号。"-" 接在一段文字下面会先被当成标题，等看得出是什么再画 */
const BARE_LINE = /(^|\n)[ \t]*(?:[-=*+_]{1,2}|=+|-+|\d{1,9}[.)]?|#{1,6}|>|`{1,2}|~{1,2})[ \t]*$/;

/**
 * 一段行内文字写到一半：没收尾的 **、行内代码先补上收尾，链接只留文字。不补的话记号先原样露出来，写完了又消失，字会往回跳。
 * 单个 * 和 _ 不管（可能是乘号、文件名），只去掉末尾刚冒头的
 */
export function mendInline(src: string): string {
  let bold = -1;
  for (let i = 0; i < src.length; ) {
    const c = src[i]!;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c !== "`" && c !== "*") {
      i++;
      continue;
    }
    let end = i + 1;
    while (src[end] === c) end++;
    const run = src.slice(i, end);
    if (c === "`") {
      // 收尾要一样长
      const close = new RegExp(`(?<!\`)${run}(?!\`)`, "g");
      close.lastIndex = end;
      const hit = close.exec(src);
      if (!hit) {
        const code = src.slice(end).replace(/`+$/, "");
        const head = code.trim() ? src.slice(0, end) + code + run : src.slice(0, i);
        return bold < 0 ? head : closeBold(head, bold);
      }
      end = hit.index + run.length;
    } else if (run.length > 2) return src;
    else if (run.length === 2) {
      if (bold >= 0 && !/\s/.test(src[i - 1]!)) bold = -1;
      else if (bold < 0 && end < src.length && !/\s/.test(src[end]!)) bold = i;
      else if (bold < 0 && end === src.length) return src.slice(0, i);
    } else if (end === src.length) src = src.slice(0, i);
    i = end;
  }
  src = src.replace(/!?\[([^[\]\n]*)\]\([^()\n]*$/, "$1");
  return bold < 0 ? src : closeBold(src, bold);
}

function closeBold(src: string, at: number): string {
  const text = src.trimEnd();
  return text.length > at + 2 ? `${text}**` : text.slice(0, at);
}

/** 最后一段行内文字（后面只剩收尾的 token、表格里还没写的格子）按 mendInline 补好 */
function mendLast(tokens: ReturnType<typeof md.parse>, env: Record<string, unknown>): void {
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i]!;
    if (t.type === "inline" && t.content) {
      const whole = mendInline(t.content);
      if (whole === t.content) return;
      t.content = whole;
      t.children = [];
      md.inline.parse(whole, md, env, t.children);
      return;
    }
    if (t.nesting === 0 && t.type !== "inline") return;
  }
}

export const newStreamed = (): Streamed => ({ text: "", frozen: 0 });

/**
 * 喂进这次的全文。reset：和上次的不是接着的（换了一段），之前渲染的全扔掉；
 * append：新结束的块的 HTML，接在已有的后面；tail：最后一块的 HTML，换掉上次的 tail。
 * mend：末尾没写完的记号先不露出来（mendInline、BARE_LINE）
 */
export function streamMarkdown(st: Streamed, raw: string, mend = false): StreamStep {
  // 和 markdown-it 一样统一换行，偏移才对得上它的行号
  const whole = raw.replace(/\r\n?/g, "\n");
  // 写着代码时一行就是一行，不留
  const inCode = !!st.open;
  let text = mend && !inCode ? whole.replace(BARE_LINE, "$1") : whole;
  const math = mathVersion();
  const reset = !text.startsWith(st.text) || (st.math !== undefined && st.math !== math);
  if (reset) {
    st.frozen = 0;
    st.open = undefined;
  }
  st.text = text;
  st.math = math;
  const more = streamCode(st);
  if (more) return { reset, append: "", tail: "", code: more };
  // 代码这次收尾了：后面刚起头的一行照样先不露出来，不然下次去掉它就接不上、要从头重画
  if (mend && inCode) st.text = text = whole.replace(BARE_LINE, "$1");
  const rest = text.slice(st.frozen);
  const env = {};
  const tokens = md.parse(rest, env);
  if (mend) mendLast(tokens, env);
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
  // 从第 from 行数到第 to 行，at 是第 from 行开始的地方
  const lineAt = (to: number, from = 0, at = 0) => {
    for (let n = from; n < to; n++) at = rest.indexOf("\n", at) + 1;
    return at;
  };
  const offset = lineAt(line);
  // 最后是没写完的长代码块（开头一行没缩进的）：这次画到最后一个换行为止，后面的一截一截接
  let code: StreamStep["code"];
  const t = tokens.at(-1);
  if (t?.type === "fence" && t.level === 0 && t.map && t.content.length > OPEN_MIN) {
    const start = lineAt(t.map[0], line, offset);
    const close = new RegExp(`^ {0,3}\\${t.markup[0]}{${t.markup.length},}[ \\t]*$`, "m");
    const body = lineAt(t.map[0] + 1, t.map[0], start);
    if (rest.startsWith(t.markup, start) && !close.test(rest.slice(body))) {
      const end = rest.lastIndexOf("\n") + 1;
      t.content = rest.slice(body, end);
      st.open = { at: st.frozen + end, close, lang: t.info.trim().split(/\s+/)[0] || undefined };
      code = streamCode(st);
    }
  }
  if (line === 0) return { reset, append: "", tail: md.renderer.render(tokens, md.options, env), ...(code ? { code } : {}) };
  st.frozen += offset;
  return {
    reset,
    append: md.renderer.render(tokens.slice(0, last), md.options, env),
    tail: md.renderer.render(tokens.slice(last), md.options, env),
    ...(code ? { code } : {}),
  };
}
