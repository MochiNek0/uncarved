// 右栏的"工作区文件" tab 和文件预览 tab（外框在 Panel.tsx）。
// 文件树展开到哪一层才读那一层（jade 那边的 listDir）；点文件在新 tab 里预览：文本高亮、Markdown 可以渲染、四种图片直接看，
// 二进制和太大的只给"用默认程序打开"。都是只读的，读的是磁盘上现在的内容，"刷新"或这个工作区一轮改了文件时重读

import type { WebFilePreview } from "@uncarved/jade-api/web";
import { createEffect, createMemo, createResource, createSignal, For, Match, on, onCleanup, type Resource, Show, Switch } from "solid-js";
import { createStore, produce, unwrap } from "solid-js/store";
import { messages } from "../i18n.ts";
import { highlight, langOf, onCodeAction, renderMarkdownFile, sanitize } from "../markdown.ts";
import { absolute, type PanelHost, resolveRel } from "../panel.ts";
import { prefs } from "../prefs.ts";
import type { App } from "../app.ts";
import { slots } from "../slots.ts";
import { reuse } from "../steps.ts";
import { I } from "./icons.tsx";
import { createWebContext, SlotMount } from "./Slots.tsx";
import { viewImage } from "./Viewer.tsx";

/** 路径拆成目录和文件名：文件名是重点，目录淡一些 */
export const parts = (path: string) => {
  const i = path.lastIndexOf("/");
  return { dir: i >= 0 ? path.slice(0, i + 1) : "", name: path.slice(i + 1) };
};

const m = messages(
  {
    refresh: "Refresh",
    loading: "Loading…",
    empty: "Empty folder",
    more: "More entries are not listed.",
    binary: "A binary file: no preview.",
    tooLarge: "The file is larger than 1 MB: no preview.",
    openDefault: "Open with the default program",
    rendered: "Preview",
    source: "Source",
    run: "Run scripts",
    staticHint: "Static preview: the page's scripts do not run and nothing is loaded from the web",
    runHint: "Run the page's scripts and load what it needs from the web",
    noWrap: "Don't wrap long lines",
    wrap: "Wrap long lines",
    terminalHere: "Open a terminal here",
    copyPath: "Copy relative path",
    copied: (path: string) => `Copied ${path}`,
    noClipboard: "The clipboard is not available",
  },
  {
    refresh: "刷新",
    loading: "正在加载…",
    empty: "空文件夹",
    more: "还有更多项没有列出。",
    binary: "二进制文件：不能预览。",
    tooLarge: "文件超过 1 MB：不预览。",
    openDefault: "用默认程序打开",
    rendered: "预览",
    source: "源码",
    run: "运行脚本",
    staticHint: "静态预览：页面的脚本不运行，网上的东西不加载",
    runHint: "运行页面的脚本，加载它要的网上资源",
    noWrap: "长行不换行",
    wrap: "长行换行",
    terminalHere: "在这里开终端",
    copyPath: "复制相对路径",
    copied: (path: string) => `已复制 ${path}`,
    noClipboard: "剪贴板用不了",
  },
);

const IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const extOf = (path: string) => path.match(/\.([A-Za-z0-9]+)$/)?.[1]?.toLowerCase() ?? "";
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * 读一个 resource，不挂起外面的 Suspense：右栏整块在 Shell 的 <Suspense> 里，直接读还没读到的 resource 会让整个右栏
 * 被拿掉再放回来（对话那一栏跟着变宽又变窄，整页闪一下）。没读到过是 undefined（各处自己显示"正在加载"），重读时照旧给上回的
 */
export const settled = <T,>(r: Resource<T>): T | undefined => (r.state === "ready" || r.state === "refreshing" ? r.latest : undefined);

/** changed，但没在显示时停在原来的：藏着的 tab 不每轮重读磁盘、重新高亮，切回来变了才读 */
const whenShown = (props: { changed: number; shown: boolean }) => createMemo<number>((was) => (props.shown || was === undefined ? props.changed : was));

type Dir = { entries?: { name: string; dir: boolean; ignored?: true }[]; more?: true; error?: string };

/**
 * 工作区的文件树：点文件夹展开、收起，点文件交给 onOpen（工作区里的相对路径；双击时 pin，固定成自己的 tab）。
 * 没在显示（shown 为 false）时先不重读，切回来再读。指上去一行时右边有"在这里开终端"（文件夹，有 onTerminal 时）和"复制相对路径"。changed 变了就重读（同"刷新"）
 */
export function FileTree(props: { host: PanelHost; cwd: string; changed: number; shown: boolean; onOpen: (path: string, pin: boolean) => void; onTerminal?: (path: string) => void; toast: (message: string) => void }) {
  const [dirs, setDirs] = createStore<Record<string, Dir>>({});
  const [open, setOpen] = createStore<Record<string, boolean>>({});
  // 整个换掉：setDirs(path, {...}) 是合并，上回的 more、error 会留下来
  const put = (path: string, d: Dir) => setDirs(produce((all) => void (all[path] = d)));
  /** git 忽略了的文件夹：里面的不用再问 git，都是灰的 */
  const ignoredDirs = new Set<string>();
  const inIgnored = (path: string) => path.split("/").some((_, i, parts) => ignoredDirs.has(parts.slice(0, i + 1).join("/")));
  const load = async (path: string) => {
    try {
      const r = await props.host.listDir(props.cwd, path, !inIgnored(path));
      for (const e of r.entries) if (e.dir && e.ignored) ignoredDirs.add(path ? `${path}/${e.name}` : e.name);
      // 没变的用回上次的对象：每轮结束都重读，行不重画（焦点、指着的那一行还在）
      const was = unwrap(dirs)[path]?.entries ?? [];
      const entries = reuse(was, r.entries, (e) => e.name, (a, b) => a.dir === b.dir && a.ignored === b.ignored);
      put(path, { entries, ...(r.more ? { more: true as const } : {}) });
    } catch (e) {
      put(path, { error: errText(e) });
    }
  };
  void load("");
  const toggle = (path: string) => {
    const now = !open[path];
    setOpen(path, now);
    if (now && !dirs[path]) void load(path);
  };
  /** 重读根目录和展开着的文件夹（读到之前照旧显示，不闪"正在加载"）；收起着的扔掉，展开时再读 */
  const refresh = () => {
    // .gitignore 可能改了：重新问
    ignoredDirs.clear();
    const shown = ["", ...Object.keys(open).filter((p) => open[p])];
    setDirs(produce((d) => Object.keys(d).forEach((p) => shown.includes(p) || delete d[p])));
    for (const p of shown) void load(p);
  };
  const changed = whenShown(props);
  createEffect(on(changed, refresh, { defer: true }));
  const copy = (path: string) =>
    (navigator.clipboard?.writeText(path) ?? Promise.reject(new Error(m().noClipboard))).then(
      () => props.toast(m().copied(path)),
      (e: unknown) => props.toast(errText(e)),
    );
  const name = () => props.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? props.cwd;

  /** ignored：这个文件夹被 git 忽略了，里面的都显示成灰的 */
  const Level = (p: { path: string; depth: number; ignored: boolean }) => (
    <Switch>
      <Match when={!dirs[p.path]}>
        <div class="tree-note t-dim" style={{ "padding-left": `${p.depth * 16 + 27}px` }}>
          {m().loading}
        </div>
      </Match>
      <Match when={dirs[p.path]!.error}>
        {(e) => (
          <div class="tree-note t-error" style={{ "padding-left": `${p.depth * 16 + 27}px` }}>
            {e()}
          </div>
        )}
      </Match>
      <Match when={dirs[p.path]!.entries}>
        {(entries) => (
          <>
            <Show when={entries().length === 0}>
              <div class="tree-note t-dim" style={{ "padding-left": `${p.depth * 16 + 27}px` }}>
                {m().empty}
              </div>
            </Show>
            <For each={entries()}>
              {(e) => {
                const path = p.path ? `${p.path}/${e.name}` : e.name;
                const ignored = () => p.ignored || !!e.ignored;
                return (
                  <>
                    <div class="tree-item">
                      <button
                        class={`tree-row ${ignored() ? "ignored" : ""}`}
                        style={{ "padding-left": `${p.depth * 16 + 8}px` }}
                        title={path}
                        onClick={() => (e.dir ? toggle(path) : props.onOpen(path, false))}
                        onDblClick={() => e.dir || props.onOpen(path, true)}
                      >
                        <span class="tree-twist">{e.dir ? open[path] ? <I.expanded size={13} /> : <I.collapsed size={13} /> : null}</span>
                        {e.dir ? open[path] ? <I.folderOpen size={14} /> : <I.folder size={14} /> : <I.file size={14} />}
                        <span class="tree-name">{e.name}</span>
                      </button>
                      <span class="tree-actions">
                        <Show when={e.dir && props.onTerminal}>
                          {(run) => (
                            <button class="icon-button" title={m().terminalHere} onClick={() => run()(path)}>
                              <I.terminal size={13} />
                            </button>
                          )}
                        </Show>
                        <button class="icon-button" title={m().copyPath} onClick={() => void copy(path)}>
                          <I.copy size={13} />
                        </button>
                      </span>
                    </div>
                    <Show when={e.dir && open[path]}>
                      <Level path={path} depth={p.depth + 1} ignored={ignored()} />
                    </Show>
                  </>
                );
              }}
            </For>
            <Show when={dirs[p.path]!.more}>
              <div class="tree-note t-dim" style={{ "padding-left": `${p.depth * 16 + 27}px` }}>
                {m().more}
              </div>
            </Show>
          </>
        )}
      </Match>
    </Switch>
  );

  return (
    <div class="files">
      <div class="review-bar">
        <span class="review-path" title={props.cwd}>
          {name()}
        </span>
        <span class="spacer" />
        <button class="icon-button" onClick={refresh} title={m().refresh}>
          <I.update size={14} />
        </button>
      </div>
      <div class="tree">
        <Level path="" depth={0} ignored={false} />
      </div>
    </div>
  );
}

/**
 * 渲染后的 Markdown。认 README 里写的 HTML（<p align="center"> 等），在 <template> 里过 sanitize 的白名单后才插进页面。
 * 图片：工作区里的（相对路径，同 resolveRel）经 imageUrl 读，网上的（http、https）经 remoteImageUrl 下载（窗口的 CSP 不许直接显示），
 * 都在 <template> 里先拿掉 src（那里面的图片不加载），读到了再换成 blob: 网址；点了放大
 */
function MarkdownPreview(props: { host: PanelHost; cwd: string; path: string; text: string }) {
  const html = createMemo(() => {
    const tpl = document.createElement("template");
    tpl.innerHTML = renderMarkdownFile(props.text);
    sanitize(tpl.content);
    for (const img of tpl.content.querySelectorAll("img")) {
      const src = (img.getAttribute("src") ?? "").trim();
      const rel = resolveRel(props.path, src);
      if (rel !== undefined) img.dataset.rel = rel;
      else if (/^https?:\/\//i.test(src)) img.dataset.remote = src;
      // 内嵌的图片照常显示；别的（认不出的写法）不让浏览器自己去加载
      else if (/^data:image\//i.test(src)) continue;
      img.removeAttribute("src");
    }
    return tpl.innerHTML;
  });
  /** 现在显示着的图片的 blob: 网址：重新渲染、关掉时 revoke */
  const urls: string[] = [];
  const free = () => urls.splice(0).forEach((u) => URL.revokeObjectURL(u));
  onCleanup(free);
  let box!: HTMLDivElement;
  createEffect(() => {
    html();
    free();
    for (const img of box.querySelectorAll<HTMLImageElement>("img[data-rel], img[data-remote]")) {
      const { rel, remote } = img.dataset;
      (rel !== undefined ? props.host.imageUrl(props.cwd, rel) : props.host.remoteImageUrl(remote!)).then(
        (u) => {
          // 读到之前又重新渲染了
          if (!img.isConnected) return URL.revokeObjectURL(u);
          urls.push(u);
          img.src = u;
        },
        (e: unknown) => (img.title = errText(e)),
      );
    }
  });
  // 代码块的复制、换行开关；图片点了放大
  const zoom = (e: MouseEvent) => {
    if (onCodeAction(e)) return;
    if (e.target instanceof HTMLImageElement && e.target.src) viewImage(e.target.src, e.target.alt);
  };
  return <div class="md preview-md" ref={box} innerHTML={html()} onClick={zoom} />;
}

/**
 * 预览里滚到第 line 行（从 1 数）放在顶上，加一条 2 s 淡掉的底色。高亮的 HTML 是一整段（一个 span 可能跨好几行），
 * 不按行拆：在文字节点里数到第 line - 1 个换行，用 Range 量出那一行的位置和高度（长行换行时也对）。行号超出文件时跳到最后一行
 */
function revealLine(scroller: HTMLElement, code: HTMLElement, line: number) {
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  let row = 1;
  let rowStart: [Node, number] = [code, 0];
  let end: [Node, number] | undefined;
  let last: Text | undefined;
  outer: for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    last = n;
    for (let i = n.data.indexOf("\n"); i >= 0; i = n.data.indexOf("\n", i + 1)) {
      if (row === line) {
        end = [n, i];
        break outer;
      }
      row++;
      rowStart = [n, i + 1];
    }
  }
  if (!last) return;
  end ??= [last, last.data.length];
  // 量位置：在那里临时插一个空的 span（空行、行尾也量得出），先量后面的，插的时候拆开文字节点不影响前面的偏移
  const y = (at: [Node, number]) => {
    const r = document.createRange();
    r.setStart(at[0], at[1]);
    const s = document.createElement("span");
    r.insertNode(s);
    const box = s.getBoundingClientRect();
    s.remove();
    return box;
  };
  const bottom = y(end).bottom;
  const top = y(rowStart).top;
  code.normalize();
  const base = scroller.getBoundingClientRect().top - scroller.scrollTop;
  const lh = parseFloat(getComputedStyle(code).lineHeight) || 18;
  scroller.querySelector(".line-mark")?.remove();
  const mark = document.createElement("div");
  mark.className = "line-mark";
  mark.style.top = `${top - base}px`;
  mark.style.height = `${Math.max(lh, bottom - top)}px`;
  mark.style.width = `${scroller.scrollWidth}px`;
  mark.addEventListener("animationend", () => mark.remove());
  scroller.append(mark);
  scroller.scrollTop = Math.max(0, top - base - lh);
}

/**
 * 预览一个文件（只读）；changed 变了就重读。
 * HTML 文件渲染后在 iframe 里看（127.0.0.1 上的预览服务，见 jade 的 plugins/webui/preview.ts），可以切到源码。
 * 默认是静态预览（同 dsh）：iframe 是 sandbox=""，脚本不跑，网上的东西不加载；切到"运行脚本"才换成 sandbox="allow-scripts"
 * 的 iframe（网址加 ?mode=run，服务给宽一些的 CSP）。两种都不给 allow-same-origin。tab 没在显示（shown 为 false）时卸掉，
 * 页面的脚本、动画不在后台跑，切回来重新加载。刷新、一轮改了文件时也重新加载。
 * line、jump：对话里点了带行号的文件链接（jump 每点一次加一）：切到源码，滚到那一行放在顶上，那一行闪一下（同 dsh 的 markLine）
 */
export function FilePreview(props: { app: App; ws: string; host: PanelHost; cwd: string; path: string; line?: number | undefined; jump: number; changed: number; shown: boolean; openFile?: ((cwd: string, path: string) => Promise<void>) | undefined; toast: (message: string) => void }) {
  const ext = extOf(props.path);
  const image = IMAGES.has(ext);
  const markdown = ext === "md" || ext === "markdown";
  // 工作区外的文件（对话里的链接）：HTML 预览服务只给工作区里的，看源码；远程时没有这个服务，也看源码
  const page = (ext === "html" || ext === "htm") && !absolute(props.path) && props.host.previewUrl !== undefined;
  const [rendered, setRendered] = createSignal(true);
  /** HTML 预览运行页面的脚本：每次打开都从静态预览开始 */
  const [run, setRun] = createSignal(false);
  const changed = whenShown(props);
  /** 插件画的预览（panel 插槽的 files），例如 Office 文件的页面 */
  const viewer = createMemo(() => slots.panels().find((k) => k.files?.includes(ext)));
  // 图片、插件画的不读文字
  const [text, { refetch }] = createResource(
    () => !image && !viewer(),
    async () => {
      try {
        return await props.host.readText(props.cwd, props.path);
      } catch (e) {
        return { error: errText(e) };
      }
    },
  );
  /** HTML 预览重新加载了几次：加在网址后面，iframe 换网址就重新加载 */
  const [reloads, setReloads] = createSignal(0);
  const refresh = () => {
    void refetch();
    setReloads((n) => n + 1);
  };
  createEffect(on(changed, refresh, { defer: true }));
  const [frameUrl] = createResource(
    () => page || undefined,
    () => props.host.previewUrl!(props.cwd, props.path).catch((e: unknown) => ({ error: errText(e) })),
  );
  /** 现在显示的图片的 blob: 网址：换了新的、关了 tab 时 revoke */
  let shownUrl: string | undefined;
  /** 第几次取：换得快时晚到的旧的、关了 tab 以后才到的，都不留 */
  let loads = 0;
  const [url] = createResource(
    () => image && changed() + 1,
    async () => {
      const mine = ++loads;
      const u = await props.host.imageUrl(props.cwd, props.path).catch((e: unknown) => ({ error: errText(e) }));
      if (mine !== loads) {
        if (typeof u === "string") URL.revokeObjectURL(u);
        return u;
      }
      if (shownUrl) URL.revokeObjectURL(shownUrl);
      shownUrl = typeof u === "string" ? u : undefined;
      return u;
    },
  );
  onCleanup(() => {
    loads++;
    if (shownUrl) URL.revokeObjectURL(shownUrl);
  });
  const wrap = prefs.previewWrap;
  let scroller!: HTMLDivElement;
  // 要跳到某一行：Markdown、HTML 先切到源码（行号是源码的）
  createEffect(
    on(
      () => props.jump,
      () => {
        if (props.line && (markdown || page)) {
          setRendered(false);
          setRun(false);
        }
      },
    ),
  );
  // 换了换行方式：那一行的位置变了，底色去掉
  createEffect(on(wrap, () => scroller.querySelector(".line-mark")?.remove(), { defer: true }));
  // 源码画出来之后再跳：文字读到了、换了换行方式之后位置都会变，只在 jump 变了、或者跳之前文字还没到时跳
  let jumped = 0;
  createEffect(
    on([() => props.jump, () => t()?.text, wrap, rendered], () => {
      const line = props.line;
      if (!line || jumped === props.jump || t()?.text === undefined || ((markdown || page) && rendered())) return;
      const code = scroller.querySelector<HTMLElement>(".preview-code code");
      if (!code) return;
      jumped = props.jump;
      queueMicrotask(() => revealLine(scroller, code, line));
    }),
  );
  const open = () => props.openFile?.(props.cwd, props.path).catch((e: unknown) => props.toast(errText(e)));
  // 都经 settled 读：见它的说明
  const t = () => settled(text) as { text?: string; binary?: true; tooLarge?: true; error?: string } | undefined;
  /** 源码高亮过的：重读到同样的内容、在预览和源码之间切换时不重新高亮 */
  const source = createMemo(() => t()?.text);
  let lit: { text: string; html: string } | undefined;
  const code = () => {
    const now = source() ?? "";
    if (lit?.text !== now) lit = { text: now, html: highlight(now, langOf(props.path)) };
    return lit.html;
  };
  const frame = () => settled(frameUrl);
  const src = () => settled(url);

  return (
    <div class="files">
      <div class="review-bar">
        <span class="review-path" title={props.path}>
          <span class="file-dir">{parts(props.path).dir}</span>
          <span class="review-name">{parts(props.path).name}</span>
        </span>
        <span class="spacer" />
        {/* HTML 是三选一：静态预览、运行脚本、源码；Markdown 是预览、源码 */}
        <Show when={page || (markdown && t()?.text !== undefined)}>
          <div class="segmented small">
            <button
              class={rendered() && !run() ? "on" : ""}
              {...(page ? { title: m().staticHint } : {})}
              onClick={() => {
                setRendered(true);
                setRun(false);
              }}
            >
              {m().rendered}
            </button>
            <Show when={page}>
              <button
                class={rendered() && run() ? "on" : ""}
                title={m().runHint}
                onClick={() => {
                  setRendered(true);
                  setRun(true);
                }}
              >
                {m().run}
              </button>
            </Show>
            <button class={rendered() ? "" : "on"} onClick={() => setRendered(false)}>
              {m().source}
            </button>
          </div>
        </Show>
        <Show when={!image && !viewer()}>
          <button class={`icon-button ${wrap() ? "on" : ""}`} onClick={() => prefs.setPreviewWrap(!wrap())} title={wrap() ? m().noWrap : m().wrap} aria-pressed={wrap()}>
            <I.wrap size={14} />
          </button>
        </Show>
        <Show when={!image}>
          <button class="icon-button" onClick={refresh} title={m().refresh}>
            <I.update size={14} />
          </button>
        </Show>
        <Show when={props.openFile}>
          <button class="icon-button" onClick={() => void open()} title={m().openDefault}>
            <I.open size={14} />
          </button>
        </Show>
      </div>
      <div class="preview" ref={scroller}>
        <Switch>
          <Match when={viewer()}>
            {(v) => <SlotMount class="preview-slot" plugin={v().plugin} key={`${v().plugin}/${v().id}/${reloads()}`} context={() => createWebContext(props.app, v().plugin, props.ws)} render={(el, ctx) => v().render(el, ctx, { path: props.path } satisfies WebFilePreview)} />}
          </Match>
          <Match when={image}>
            <Switch>
              <Match when={!src()}>
                <p class="t-dim">{m().loading}</p>
              </Match>
              <Match when={typeof src() === "object" && (src() as { error: string }).error}>{(e) => <p class="t-error">{e()}</p>}</Match>
              <Match when={typeof src() === "string" && (src() as string)}>
                {(src) => <img class="preview-image" src={src()} alt={props.path} onClick={() => viewImage(src(), props.path)} />}
              </Match>
            </Switch>
          </Match>
          <Match when={page && rendered()}>
            <Switch>
              <Match when={!frame()}>
                <p class="t-dim">{m().loading}</p>
              </Match>
              <Match when={typeof frame() === "object" && (frame() as { error: string }).error}>{(e) => <p class="t-error">{e()}</p>}</Match>
              <Match when={props.shown && typeof frame() === "string" && (frame() as string)}>
                {/* 两个模式是两个 iframe 元素：只改 sandbox 属性要等下一次导航才生效 */}
                {(src) => (
                  <Show when={run()} fallback={<iframe class="preview-frame" title={props.path} sandbox="" src={`${src()}?v=${reloads()}`} />}>
                    <iframe class="preview-frame" title={props.path} sandbox="allow-scripts" src={`${src()}?mode=run&v=${reloads()}`} />
                  </Show>
                )}
              </Match>
            </Switch>
          </Match>
          <Match when={!t()}>
            <p class="t-dim">{m().loading}</p>
          </Match>
          <Match when={t()!.error}>{(e) => <p class="t-error">{e()}</p>}</Match>
          <Match when={t()!.binary}>
            <p class="t-dim">{m().binary}</p>
          </Match>
          <Match when={t()!.tooLarge}>
            <p class="t-dim">{m().tooLarge}</p>
          </Match>
          <Match when={markdown && rendered() && t()!.text}>{(s) => <MarkdownPreview host={props.host} cwd={props.cwd} path={props.path} text={s()} />}</Match>
          <Match when={t()!.text !== undefined}>
            <pre class={`preview-code ${wrap() ? "wrap" : ""}`}>
              <code innerHTML={code()} />
            </pre>
          </Match>
        </Switch>
      </div>
    </div>
  );
}
