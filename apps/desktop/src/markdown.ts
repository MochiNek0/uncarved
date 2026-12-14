// markdown 和代码高亮。markdown-it 不收 HTML（模型和插件给的文字不能变成页面里的标签）；
// highlight.js 只带常用的几种语言，别的照原样显示（desktop.md G4：安装包和内存都要小）。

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

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: false,
  highlight: (code, lang) => `<pre class="code"><code>${highlight(code, lang || undefined)}</code></pre>`,
});
// 中文里加粗的字以标点结尾、后面紧跟汉字（"**列表项（一）**说明"）时，CommonMark 不认收尾的 **，星号原样显示：这个插件放宽了这条规则
md.use(cjkFriendly);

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

export const renderMarkdown = (text: string) => md.render(text);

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
