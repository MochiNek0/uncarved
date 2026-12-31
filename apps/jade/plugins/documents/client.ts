// jade/documents 的浏览器一半：右栏里看 Word、Excel、PowerPoint 文件和 PDF 的页面（panel 插槽的 files）。
// 页面的图由会话的 jade 画（documents@1.pages），滚到哪几页才要哪几页。没有能用的程序时可以下载 LibreOffice。

import type { WebAPI, WebContext, WebFilePreview } from "@uncarved/jade-api/web";
import { Pager } from "./pager.ts";
import type { DownloadEvent, Pages, PagesError } from "./types.ts";

const EN = {
  title: "Document",
  loading: "Laying out the pages…",
  drawing: "Drawing the pages…",
  empty: "Nothing to print in this file.",
  page: (n: number, of: number) => `Page ${n} of ${of}`,
  by: (engine: string, pages: number) => `${pages} page${pages === 1 ? "" : "s"}${engine && `, as ${engine} prints them`}`,
  none: "Seeing the pages needs Microsoft Office, WPS Office or LibreOffice, and none was found on this computer.",
  offer: (mb: number, disk: number) => `jade can download LibreOffice, which is free: ${mb} MB, about ${disk} MB on disk. Only jade uses it.`,
  download: "Download LibreOffice",
  downloading: (p: number) => (p < 86 ? `Downloading LibreOffice: ${p}%` : "Unpacking LibreOffice, about a minute"),
  retry: "Retry",
};
const ZH: typeof EN = {
  title: "文档",
  loading: "正在排版…",
  drawing: "正在画页面…",
  empty: "这个文件没有可打印的内容。",
  page: (n, of) => `第 ${n} 页，共 ${of} 页`,
  by: (engine, pages) => `共 ${pages} 页${engine && `，${engine} 打印出来的样子`}`,
  none: "看页面要有 Microsoft Office、WPS Office 或 LibreOffice，这台电脑上都没找到。",
  offer: (mb, disk) => `jade 可以下载免费的 LibreOffice：${mb} MB，装好约占 ${disk} MB，只给 jade 用。`,
  download: "下载 LibreOffice",
  downloading: (p) => (p < 86 ? `正在下载 LibreOffice：${p}%` : "正在解开 LibreOffice，约一分钟"),
  retry: "重试",
};
const msg = (loc: string) => (loc.startsWith("zh") ? ZH : EN);

const FILES = ["pdf", "docx", "docm", "dotx", "dotm", "doc", "dot", "xlsx", "xlsm", "xltx", "xltm", "xls", "xlt", "pptx", "pptm", "potx", "potm", "ppsx", "ppsm", "ppt", "pps"];
const SERVICE = "documents@1";
/** 一次要几页 */
const CHUNK = 4;
/** 一份文件最多留这么多页的图（一张可能有几 MB）：再滚回去时重新要 */
const KEEP = 24;
/** 离看得见的地方这么远就开始要 */
const AHEAD = "600px";

/** 看过的：文件没变时重新挂载（一轮结束、刷新）不闪，留在原来的位置 */
interface Seen {
  stamp: string;
  engine: string;
  pages: number;
  images: Map<number, string>;
  /** 没画的页占位的宽高比，按第一页；第一页的图可能已经不留着了 */
  ratio: string;
  scroll: number;
}
const MAX_SEEN = 3;
const seen = new Map<string, Seen>();

function h<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.append(...children);
  return el;
}

function render(root: HTMLElement, ctx: WebContext, file: string): () => void {
  const key = `${ctx.cwd ?? ""}\0${file}`;
  let gone = false;
  let observer: IntersectionObserver | undefined;
  let pager: Pager | undefined;
  const quiet = () => {
    observer?.disconnect();
    pager?.stop();
  };
  const box = h("div");
  Object.assign(box.style, { height: "100%", overflow: "auto", padding: "4px 16px 16px", boxSizing: "border-box" });
  root.append(box);
  box.addEventListener("scroll", () => {
    const s = seen.get(key);
    if (s && !gone) s.scroll = box.scrollTop;
  });
  const m = () => msg(ctx.locale);
  const note = (text: string, className = "t-dim") => {
    const p = h("p", className, text);
    Object.assign(p.style, { margin: "8px 0", fontSize: "var(--text-sm)" });
    return p;
  };
  const button = (text: string, run: () => void) => {
    const b = h("button", "", text);
    b.addEventListener("click", run);
    return b;
  };
  const call = (first: number, last: number, stamp?: string) => ctx.call<Pages>(SERVICE, "pages", stamp === undefined ? [file, first, last] : [file, first, last, stamp]);
  const failed = (e: unknown) => showError({ code: "failed", message: e instanceof Error ? e.message : String(e) });

  function showError(e: PagesError): void {
    quiet();
    if (e.code !== "none") {
      box.replaceChildren(note(e.message.charAt(0).toUpperCase() + e.message.slice(1), "t-error"), button(m().retry, () => void load()));
      return;
    }
    const d = e.download;
    box.replaceChildren(note(m().none));
    if (!d) return void box.append(button(m().retry, () => void load()));
    const line = note(m().offer(d.downloadMB, d.diskMB));
    const begin = (percent: number) => {
      start.disabled = true;
      line.className = "t-dim";
      line.textContent = m().downloading(percent);
      const end = (error?: string) => {
        off();
        if (gone) return;
        if (error === undefined) return void load();
        line.className = "t-error";
        line.textContent = error;
        start.disabled = false;
      };
      const off = ctx.on<DownloadEvent>(SERVICE, (e) => {
        if (!e) return;
        if ("done" in e) end(e.error);
        else line.textContent = m().downloading(e.percent);
      });
      ctx.call<{ installed: boolean }>(SERVICE, "install").then(
        (r) => r.installed && end(),
        (e: unknown) => end(e instanceof Error ? e.message : String(e)),
      );
    };
    const start = button(m().download, () => begin(0));
    box.append(line, start);
    // 已经在下了（别的地方点的）：接着等它
    if (d.installing !== undefined) begin(d.installing);
  }

  function draw(s: Seen): void {
    quiet();
    if (s.pages === 0) return void box.replaceChildren(note(m().empty));
    const slots: HTMLElement[] = [];
    const put = (n: number) => {
      const src = s.images.get(n);
      const slot = slots[n - 1];
      if (!src || !slot) return;
      const img = h("img");
      img.alt = m().page(n, s.pages);
      Object.assign(img.style, { display: "block", width: "100%" });
      img.addEventListener("load", () => {
        slot.style.aspectRatio = "";
        if (n !== 1) return;
        // 没画的页先按第一页的样子占位
        s.ratio = `${img.naturalWidth} / ${img.naturalHeight}`;
        slots.forEach((el, i) => !s.images.has(i + 1) && (el.style.aspectRatio = s.ratio));
      });
      img.src = src;
      slot.replaceChildren(img);
    };
    const fetchPages = (first: number, last: number) =>
      call(first, last).then(
        (r) => {
          if (gone || seen.get(key) !== s) return;
          if ("error" in r) return showError(r.error);
          if ("unchanged" in r) return;
          // 看着看着文件变了：从头来
          if (r.stamp !== s.stamp) {
            quiet();
            return void load();
          }
          r.images.forEach((src, i) => {
            s.images.set(first + i, src);
            put(first + i);
          });
        },
        (e: unknown) => void (gone || failed(e)),
      );
    const mine = (pager = new Pager({
      pages: s.pages,
      chunk: CHUNK,
      keep: KEEP,
      loaded: s.images,
      load: fetchPages,
      drop: (n) => {
        s.images.delete(n);
        const slot = slots[n - 1];
        const img = slot?.querySelector("img");
        if (!slot || !img) return;
        // 占着原来的高度：上面的页没了图，看着的地方不跳
        slot.style.aspectRatio = img.naturalWidth ? `${img.naturalWidth} / ${img.naturalHeight}` : s.ratio;
        slot.replaceChildren();
      },
    }));
    observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) mine.see(Number((e.target as HTMLElement).dataset.page), e.isIntersecting);
        mine.update();
      },
      { root: box, rootMargin: AHEAD },
    );
    box.replaceChildren(note(m().by(s.engine, s.pages)));
    for (let n = 1; n <= s.pages; n++) {
      const slot = h("div");
      slot.dataset.page = String(n);
      Object.assign(slot.style, { aspectRatio: s.ratio, marginBottom: "12px", border: "1px solid var(--border)", background: "#fff" });
      slots.push(slot);
      box.append(slot);
      put(n);
      observer.observe(slot);
    }
    box.scrollTop = s.scroll;
  }

  async function load(): Promise<void> {
    const had = seen.get(key);
    if (had) draw(had);
    else box.replaceChildren(note(/\.pdf$/i.test(file) ? m().drawing : m().loading));
    try {
      const r = await call(1, CHUNK, had?.stamp);
      if (gone || "unchanged" in r) return;
      if ("error" in r) {
        seen.delete(key);
        return showError(r.error);
      }
      const now: Seen = { stamp: r.stamp, engine: r.engine, pages: r.pages, images: new Map(r.images.map((src, i) => [i + 1, src])), ratio: had?.ratio ?? "210 / 297", scroll: had?.scroll ?? 0 };
      seen.delete(key);
      seen.set(key, now);
      while (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value!);
      draw(now);
    } catch (e) {
      if (!gone) failed(e);
    }
  }
  void load();

  return () => {
    gone = true;
    quiet();
    box.remove();
  };
}

export default function documents(web: WebAPI): void {
  web.panel({
    id: "office-file",
    title: (loc) => msg(loc).title,
    icon: "file",
    files: FILES,
    render: (el, ctx, args) => render(el, ctx, (args as WebFilePreview).path),
  });
}
