// jade/sessions 的浏览器一半：侧栏的"搜索会话"页，在全部文件夹的会话内容里找，点一条打开它。
// 经 ctx.call("sessions@1", "search") 取结果，和定时任务页一样没有特权接口。

import type { WebAPI, WebContext } from "@uncarved/jade-api/web";
import type { SessionHit } from "./types.ts";

/** 停下打字这么久才找 */
const TYPING_MS = 250;
const LIMIT = 50;

const EN = {
  title: "Search sessions",
  placeholder: "Search what you and jade said",
  hint: "Finds sessions in every folder by their title, your messages and jade's replies. Several words must all appear.",
  searching: "Searching…",
  none: "No session matches.",
  noFolder: "Add a folder first.",
  first: (n: number) => `Showing the ${n} most recent matches; add a word to narrow it down.`,
  you: "You: ",
  jade: "Jade: ",
  untitled: "(untitled)",
};
const ZH: typeof EN = {
  title: "搜索会话",
  placeholder: "搜你和 jade 说过的话",
  hint: "在所有文件夹的会话里找：标题、你发的消息、jade 的回复。写几个词时要都出现。",
  searching: "正在找…",
  none: "没有找到。",
  noFolder: "先加一个文件夹。",
  first: (n) => `只列出最近的 ${n} 个，再加个词缩小范围。`,
  you: "你：",
  jade: "Jade：",
  untitled: "（没有标题）",
};
const msg = (loc: string) => (loc === "zh" ? ZH : EN);

const baseName = (cwd: string) => cwd.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || cwd;

/** 上次找的：打开一个结果再回来，还在原处 */
let last: { query: string; hits: SessionHit[] } = { query: "", hits: [] };

function h(tag: string, className?: string, ...children: (Node | string)[]): HTMLElement {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.append(...children);
  return el;
}

/** 文字里要找的词标出来 */
function marked(text: string, query: string): (Node | string)[] {
  const terms = query.split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length);
  if (!terms.length) return [text];
  const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  // 带括号的 split：奇数位是找到的
  return text.split(re).map((s, i) => (i % 2 ? h("mark", undefined, s) : s));
}

function render(root: HTMLElement, ctx: WebContext): () => void {
  const m = msg(ctx.locale);
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const input = document.createElement("input");
  input.type = "search";
  input.placeholder = m.placeholder;
  input.setAttribute("aria-label", m.title);
  input.value = last.query;
  const results = h("div", "find-results");
  results.setAttribute("aria-live", "polite");
  root.append(h("div", "overview", h("div", "overview-inner", h("div", "sched-title", h("b", undefined, m.title)), h("label", "search-field find-field", ctx.icon("search"), input), results)));

  const note = (text: string, kind = "t-dim") => results.replaceChildren(h("div", `find-note ${kind}`, text));

  const row = (hit: SessionHit) => {
    const when = new Date(hit.at);
    const head = h("span", "find-head", h("span", "find-title", ...marked(hit.title || m.untitled, last.query)));
    const folder = h("span", "find-where t-dim", baseName(hit.cwd));
    folder.title = hit.cwd;
    head.append(folder, h("span", "find-when t-dim", when.toLocaleDateString(ctx.intlLocale, { ...(when.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }), month: "short", day: "numeric" })));
    const el = h("button", "find-row", head) as HTMLButtonElement;
    el.type = "button";
    if (hit.snippet) el.append(h("span", "find-snippet t-dim", hit.by === "user" ? m.you : m.jade, ...marked(hit.snippet, last.query)));
    el.onclick = () => ctx.openSession(hit.id, { cwd: hit.cwd });
    return el;
  };
  const show = () => {
    if (!last.query) return note(m.hint);
    if (!last.hits.length) return note(m.none);
    results.replaceChildren(h("div", "list-card", ...last.hits.map(row)));
    if (last.hits.length >= LIMIT) results.append(h("div", "find-note t-dim", m.first(LIMIT)));
  };

  const find = () => {
    clearTimeout(timer);
    const mine = ++seq;
    const query = input.value.trim();
    if (!query) {
      last = { query, hits: [] };
      return show();
    }
    // 会话索引是全局的，用哪个文件夹的 jade 都行
    const cwd = ctx.cwd ?? ctx.folders[0];
    if (!cwd) return note(m.noFolder);
    // 很快就有结果时不闪一下
    timer = setTimeout(() => note(m.searching), 300);
    ctx.call<SessionHit[]>("sessions@1", "search", [query, LIMIT], { cwd }).then(
      (hits) => {
        if (mine !== seq) return;
        clearTimeout(timer);
        last = { query, hits };
        show();
      },
      (e: unknown) => {
        if (mine !== seq) return;
        clearTimeout(timer);
        note(e instanceof Error ? e.message : String(e), "error");
      },
    );
  };
  input.addEventListener("input", (e) => {
    seq++;
    clearTimeout(timer);
    // 输入法正在选字
    if ((e as InputEvent).isComposing) return;
    timer = setTimeout(find, TYPING_MS);
  });
  input.addEventListener("compositionend", () => {
    clearTimeout(timer);
    timer = setTimeout(find, TYPING_MS);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) find();
  });
  show();
  // 触屏上不自己弹出键盘
  if (!matchMedia("(pointer: coarse)").matches) queueMicrotask(() => (input.focus(), input.select()));
  return () => {
    seq++;
    clearTimeout(timer);
  };
}

export default function (web: WebAPI): void {
  web.page({ id: "search", where: "sidebar", title: (loc) => msg(loc).title, icon: "search", render });
}
