// jade/undo 的浏览器一半（decoupling.md 4.2）：右栏的"改动"tab，原来是界面里的 ui/Review.tsx（desktop.md 5.5）。
// 在对话里点一轮改了的文件时宿主打开它（panel 插槽的 turnChanges），args 是这一轮和选中的文件。
// 上面是这一轮改了的文件，选一个，下面看它这一轮的 diff（undo@1.turnDiff，一个一个地取，取过的记着）。
// 换文件经 ctx.openPanel 交回宿主（对话里那一轮的卡片跟着标出选中的文件），tab 重新挂载。
// unified / 并排、换行开关在窗口开着时一直记着；"打开"用系统的默认程序（ctx.openWithDefault）。样式用宿主的 review-* 类。

import type { WebAPI, WebContext, WebTurnChanges } from "@uncarved/jade-api/web";
import type { TurnDiffFile } from "./types.ts";

const PANEL = "changes";

const EN = {
  title: "Changes",
  unified: "Unified",
  sideBySide: "Side by side",
  split: "Split",
  noWrap: "Don't wrap long lines",
  wrap: "Wrap long lines",
  openDefault: "Open with the default program",
  loading: "Loading…",
  binary: "A binary file: no diff to show.",
  tooLarge: "The diff is larger than 1 MB. Open the file to look at it.",
  unchanged: "The content did not change.",
  gone: "This change is no longer available.",
  slow: "This is taking longer than usual.",
  retry: "Retry",
};
const ZH: typeof EN = {
  title: "改动",
  unified: "合并",
  sideBySide: "左右并排",
  split: "并排",
  noWrap: "长行不换行",
  wrap: "长行换行",
  openDefault: "用默认程序打开",
  loading: "正在加载…",
  binary: "二进制文件：没有 diff 可显示。",
  tooLarge: "diff 超过 1 MB。打开文件来看。",
  unchanged: "内容没有变化。",
  gone: "这次改动已经取不到了。",
  slow: "比平时慢，还在取。",
  retry: "重试",
};

const STATUS = { added: "A", deleted: "D", modified: "M" } as const;

/** 窗口开着时记着：并排、换行 */
let split = false;
let wrap = false;

/** 这么久还没取到就说一声，可以重试 */
const SLOW_MS = 10_000;

type Got = { file?: TurnDiffFile; error?: string };
/** 取过的 diff：会话\0轮\0文件 → 结果（最多缓存 50 条，避免长时间使用占满内存） */
const MAX_CACHE = 50;
const cache = new Map<string, Promise<Got>>();
/** 取到了的，马上能画：看过的文件切回来不先闪一下"正在加载" */
const settled = new WeakMap<Promise<Got>, Got>();
/** 这么久还没取到才写"正在加载" */
const LOADING_MS = 150;
/** 文件列表滚到哪了（会话\0轮）：换文件时整个 tab 重新挂载，列表不跳回顶上 */
let listAt: { key: string; top: number } | undefined;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, ...children: (Node | string | undefined | false)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  for (const c of children) if (c !== undefined && c !== false) el.append(typeof c === "string" ? document.createTextNode(c) : c);
  return el;
}

const parts = (path: string) => {
  const i = path.lastIndexOf("/");
  return { dir: i >= 0 ? path.slice(0, i + 1) : "", name: path.slice(i + 1) };
};

function renderChanges(root: HTMLElement, ctx: WebContext, raw: unknown): () => void {
  const args = raw as WebTurnChanges | undefined;
  if (!args || typeof args.session !== "string" || typeof args.turn !== "string" || typeof args.path !== "string") return () => {};
  const { session, turn, path } = args;
  const changes = Array.isArray(args.changes) ? args.changes : [];
  const change = changes.find((f) => f.path === path);
  const m = () => (ctx.locale === "zh" ? ZH : EN);
  let disposed = false;
  let unmountDiff: (() => void) | undefined;

  const files = h("div", "review-files");
  for (const f of changes) {
    const b = h(
      "button",
      `review-file ${f.path === path ? "on" : ""}`,
      h("span", `file-status st-${f.status}`, STATUS[f.status]),
      h("span", "file-path", h("span", "file-name", parts(f.path).name), h("span", "file-dir", parts(f.path).dir)),
      h("span", "file-num add", `+${f.added}`),
      h("span", "file-num del", `-${f.removed}`),
    );
    b.title = f.path;
    if (f.path !== path) b.addEventListener("click", () => ctx.openPanel(PANEL, { ...args, path: f.path }));
    files.append(b);
  }

  const bar = h("div", "review-bar");
  const body = h("div", "review-body");
  root.append(files, bar, body);
  const listKey = `${session}\0${turn}`;
  if (listAt?.key === listKey) files.scrollTop = listAt.top;
  files.addEventListener("scroll", () => (listAt = { key: listKey, top: files.scrollTop }));

  let got: Got | undefined;
  let slow = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let loadingTimer: ReturnType<typeof setTimeout> | undefined;
  const retry = () => {
    const b = h("button", "small", m().retry);
    b.addEventListener("click", () => load(true));
    return b;
  };

  const drawBar = () => {
    const msg = m();
    bar.textContent = "";
    const name = h("span", "review-path", parts(path).name);
    name.title = path;
    const unified = h("button", split ? "" : "on", msg.unified);
    unified.title = msg.unified;
    const side = h("button", split ? "on" : "", msg.split);
    side.title = msg.sideBySide;
    unified.addEventListener("click", () => {
      split = false;
      drawBar();
      drawBody();
    });
    side.addEventListener("click", () => {
      split = true;
      drawBar();
      drawBody();
    });
    const wrapBtn = h("button", `icon-button ${wrap ? "on" : ""}`, ctx.icon("wrap", { size: 14 }));
    wrapBtn.title = wrap ? msg.noWrap : msg.wrap;
    wrapBtn.setAttribute("aria-pressed", String(wrap));
    wrapBtn.addEventListener("click", () => {
      wrap = !wrap;
      drawBar();
      drawBody();
    });
    bar.append(name, h("span", "spacer"), h("div", "segmented small", unified, side), wrapBtn);
    if (ctx.openWithDefault) {
      const open = h("button", "icon-button", ctx.icon("open", { size: 14 }));
      open.title = msg.openDefault;
      open.disabled = change?.status === "deleted";
      open.addEventListener("click", () => {
        ctx.openWithDefault!(path).catch((e: unknown) => ctx.toast(e instanceof Error ? e.message : String(e), "error"));
      });
      bar.append(open);
    }
  };

  const drawBody = () => {
    const msg = m();
    unmountDiff?.();
    unmountDiff = undefined;
    body.textContent = "";
    if (!got) body.append(h("p", "t-dim", ctx.icon("busy", { spin: true }), ` ${slow ? msg.slow : msg.loading} `, slow && retry()));
    else if (got.error) body.append(h("p", "t-error", `${got.error} `, retry()));
    else if (!got.file) body.append(h("p", "t-dim", msg.gone));
    else if (got.file.binary) body.append(h("p", "t-dim", msg.binary));
    else if (got.file.tooLarge) body.append(h("p", "t-dim", msg.tooLarge));
    else if (got.file.patch === "") body.append(h("p", "t-dim", msg.unchanged));
    else if (got.file.patch !== undefined) {
      const host = h("div");
      body.append(host);
      unmountDiff = ctx.renderBlock(host, { type: "diff", path, added: change?.added ?? got.file.added, removed: change?.removed ?? got.file.removed, patch: got.file.patch }, { split, wrap, head: false });
    }
  };

  const key = `${session}\0${turn}\0${path}`;
  /** again：不等之前那次了（可能永远不回来），重新取 */
  const load = (again = false) => {
    let pending = again ? undefined : cache.get(key);
    if (!pending) {
      const mine = ctx.call<{ files: TurnDiffFile[] }>("undo@1", "turnDiff", [session, turn, path]).then(
        (r): Got => ({ ...(r.files[0] ? { file: r.files[0] } : {}) }),
        (e: unknown): Got => ({ error: e instanceof Error ? e.message : String(e) }),
      );
      pending = mine;
      cache.set(key, mine);
      while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value!);
      // 出错的不记着：下次再取
      void mine.then((g) => {
        settled.set(mine, g);
        if (g.error && cache.get(key) === mine) cache.delete(key);
      });
    }
    slow = false;
    clearTimeout(timer);
    clearTimeout(loadingTimer);
    got = settled.get(pending);
    if (got) return drawBody();
    timer = setTimeout(() => {
      slow = true;
      drawBody();
    }, SLOW_MS);
    const current = pending;
    void current.then((g) => {
      // 重试过了：旧的那次出错不算，取到了照样用
      if (disposed || got?.file || (g.error && cache.has(key) && cache.get(key) !== current)) return;
      clearTimeout(timer);
      clearTimeout(loadingTimer);
      got = g;
      drawBody();
    });
    // 点了重试：马上有反应
    if (again) drawBody();
    else loadingTimer = setTimeout(drawBody, LOADING_MS);
  };

  let lastLocale = ctx.locale;
  const unsub = ctx.subscribe(() => {
    if (ctx.locale === lastLocale) return;
    lastLocale = ctx.locale;
    drawBar();
    drawBody();
  });

  drawBar();
  load();
  return () => {
    disposed = true;
    clearTimeout(timer);
    clearTimeout(loadingTimer);
    unmountDiff?.();
    unsub();
  };
}

export default function (web: WebAPI) {
  web.panel({
    id: PANEL,
    title: (locale) => (locale === "zh" ? ZH : EN).title,
    icon: "diff",
    turnChanges: true,
    render: renderChanges,
  });
}
