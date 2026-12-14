// 右栏的"工作区文件" tab 和文件预览 tab（外框在 Panel.tsx）。
// 文件树展开到哪一层才读那一层（list_dir）；点文件在新 tab 里预览：文本高亮、Markdown 可以渲染、四种图片直接看，
// 二进制和太大的只给"用默认程序打开"。都是只读的，读的是磁盘上现在的内容，"刷新"重读

import { createResource, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import { createStore, produce } from "solid-js/store";
import { messages } from "../i18n.ts";
import { highlight, langOf, renderMarkdown } from "../markdown.ts";
import type { PanelHost } from "../panel.ts";
import { I } from "./icons.tsx";
import { parts } from "./Review.tsx";
import { viewImage } from "./Viewer.tsx";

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
    noWrap: "Don't wrap long lines",
    wrap: "Wrap long lines",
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
    noWrap: "长行不换行",
    wrap: "长行换行",
  },
);

const IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const extOf = (path: string) => path.match(/\.([A-Za-z0-9]+)$/)?.[1]?.toLowerCase() ?? "";
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

type Dir = { entries?: { name: string; dir: boolean }[]; more?: true; error?: string };

/** 工作区的文件树：点文件夹展开、收起，点文件交给 onOpen（工作区里的相对路径） */
export function FileTree(props: { host: PanelHost; cwd: string; onOpen: (path: string) => void }) {
  const [dirs, setDirs] = createStore<Record<string, Dir>>({});
  const [open, setOpen] = createStore<Record<string, boolean>>({});
  const load = async (path: string) => {
    try {
      const r = await props.host.listDir(props.cwd, path);
      setDirs(path, { entries: r.entries, ...(r.more ? { more: true as const } : {}) });
    } catch (e) {
      setDirs(path, { error: errText(e) });
    }
  };
  void load("");
  const toggle = (path: string) => {
    const now = !open[path];
    setOpen(path, now);
    if (now && !dirs[path]) void load(path);
  };
  /** 重读根目录和展开着的文件夹 */
  const refresh = () => {
    const shown = ["", ...Object.keys(open).filter((p) => open[p])];
    setDirs(produce((d) => shown.forEach((p) => delete d[p])));
    for (const p of shown) void load(p);
  };
  const name = () => props.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? props.cwd;

  const Level = (p: { path: string; depth: number }) => (
    <Switch>
      <Match when={!dirs[p.path]}>
        <div class="tree-note t-dim" style={{ "padding-left": `${p.depth * 14 + 26}px` }}>
          {m().loading}
        </div>
      </Match>
      <Match when={dirs[p.path]!.error}>
        {(e) => (
          <div class="tree-note t-error" style={{ "padding-left": `${p.depth * 14 + 26}px` }}>
            {e()}
          </div>
        )}
      </Match>
      <Match when={dirs[p.path]!.entries}>
        {(entries) => (
          <>
            <Show when={entries().length === 0}>
              <div class="tree-note t-dim" style={{ "padding-left": `${p.depth * 14 + 26}px` }}>
                {m().empty}
              </div>
            </Show>
            <For each={entries()}>
              {(e) => {
                const path = p.path ? `${p.path}/${e.name}` : e.name;
                return (
                  <>
                    <button class="tree-row" style={{ "padding-left": `${p.depth * 14 + 8}px` }} title={path} onClick={() => (e.dir ? toggle(path) : props.onOpen(path))}>
                      <span class="tree-twist">{e.dir ? open[path] ? <I.expanded size={13} /> : <I.collapsed size={13} /> : null}</span>
                      {e.dir ? open[path] ? <I.folderOpen size={14} /> : <I.folder size={14} /> : <I.file size={14} />}
                      <span class="tree-name">{e.name}</span>
                    </button>
                    <Show when={e.dir && open[path]}>
                      <Level path={path} depth={p.depth + 1} />
                    </Show>
                  </>
                );
              }}
            </For>
            <Show when={dirs[p.path]!.more}>
              <div class="tree-note t-dim" style={{ "padding-left": `${p.depth * 14 + 26}px` }}>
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
        <Level path="" depth={0} />
      </div>
    </div>
  );
}

const [wrap, setWrap] = createSignal(false);

/** 预览一个文件（只读） */
export function FilePreview(props: { host: PanelHost; cwd: string; path: string; openFile: (cwd: string, path: string) => Promise<void>; toast: (message: string) => void }) {
  const ext = extOf(props.path);
  const image = IMAGES.has(ext);
  const markdown = ext === "md" || ext === "markdown";
  const [rendered, setRendered] = createSignal(true);
  const [text, { refetch }] = createResource(async () => {
    try {
      return await props.host.readText(props.cwd, props.path);
    } catch (e) {
      return { error: errText(e) };
    }
  });
  const [url] = createResource(async () => (image ? props.host.imageUrl(props.cwd, props.path).catch((e: unknown) => ({ error: errText(e) })) : undefined));
  onCleanup(() => {
    const u = url();
    if (typeof u === "string") URL.revokeObjectURL(u);
  });
  const open = () => props.openFile(props.cwd, props.path).catch((e: unknown) => props.toast(errText(e)));
  const t = () => text() as ({ text?: string; binary?: true; tooLarge?: true; error?: string } | undefined);

  return (
    <div class="files">
      <div class="review-bar">
        <span class="review-path" title={props.path}>
          <span class="file-dir">{parts(props.path).dir}</span>
          {parts(props.path).name}
        </span>
        <span class="spacer" />
        <Show when={markdown && t()?.text !== undefined}>
          <div class="segmented small">
            <button class={rendered() ? "on" : ""} onClick={() => setRendered(true)}>
              {m().rendered}
            </button>
            <button class={rendered() ? "" : "on"} onClick={() => setRendered(false)}>
              {m().source}
            </button>
          </div>
        </Show>
        <Show when={!image}>
          <button class={`icon-button ${wrap() ? "on" : ""}`} onClick={() => setWrap(!wrap())} title={wrap() ? m().noWrap : m().wrap} aria-pressed={wrap()}>
            <I.wrap size={14} />
          </button>
          <button class="icon-button" onClick={() => void refetch()} title={m().refresh}>
            <I.update size={14} />
          </button>
        </Show>
        <button class="icon-button" onClick={() => void open()} title={m().openDefault}>
          <I.open size={14} />
        </button>
      </div>
      <div class="preview">
        <Switch>
          <Match when={image}>
            <Switch>
              <Match when={url.loading}>
                <p class="t-dim">{m().loading}</p>
              </Match>
              <Match when={typeof url() === "object" && (url() as { error: string }).error}>{(e) => <p class="t-error">{e()}</p>}</Match>
              <Match when={typeof url() === "string" && (url() as string)}>
                {(src) => <img class="preview-image" src={src()} alt={props.path} onClick={() => viewImage(src(), props.path)} />}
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
          <Match when={markdown && rendered() && t()!.text}>{(s) => <div class="md preview-md" innerHTML={renderMarkdown(s())} />}</Match>
          <Match when={t()!.text !== undefined}>
            <pre class={`preview-code ${wrap() ? "wrap" : ""}`}>
              <code innerHTML={highlight(t()!.text!, langOf(props.path))} />
            </pre>
          </Match>
        </Switch>
      </div>
    </div>
  );
}
