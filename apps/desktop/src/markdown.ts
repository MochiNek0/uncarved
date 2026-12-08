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
