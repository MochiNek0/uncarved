// 选文件夹（浏览器里：手机、别的电脑、本机的网页）：浏览器拿不到电脑上的路径，经 /api/browse 一层一层看。
// 桌面版用系统的窗口。看到的是运行 jade 的那台电脑上的文件夹，只列文件夹

import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { messages } from "../i18n.ts";
import { I } from "./icons.tsx";

const m = messages(
  {
    title: "Add a folder",
    path: "Path on the computer that runs Jade",
    go: "Go",
    up: "Up one level",
    drives: "Drives",
    empty: "No folders in here.",
    more: "Only the first 2000 are listed. Type a path to reach the others.",
    use: "Use this folder",
    cancel: "Cancel",
  },
  {
    title: "添加文件夹",
    path: "运行 Jade 的电脑上的路径",
    go: "前往",
    up: "上一层",
    drives: "磁盘",
    empty: "里面没有文件夹。",
    more: "只列出前 2000 个。别的请直接输入路径。",
    use: "用这个文件夹",
    cancel: "取消",
  },
);

export interface FolderList {
  /** "" 是磁盘列表（只有 Windows 有） */
  path: string;
  /** 最上面一层没有 */
  parent?: string;
  dirs: { name: string; path: string }[];
  more?: true;
}

/** @param props.browse 没给路径时从用户目录开始；props.done 不带路径是取消 */
export function Folders(props: { start?: string | undefined; browse(path?: string): Promise<FolderList>; done(path?: string): void }) {
  const [at, setAt] = createSignal<FolderList>();
  const [typed, setTyped] = createSignal("");
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  let list!: HTMLDivElement;
  let box!: HTMLDivElement;
  /** 点得快时只认最后一次的 */
  let run = 0;
  const go = async (path?: string): Promise<boolean> => {
    const mine = ++run;
    setBusy(true);
    try {
      const next = await props.browse(path);
      if (mine !== run) return true;
      setAt(next);
      setTyped(next.path);
      setError("");
      list.scrollTop = 0;
      return true;
    } catch (e) {
      if (mine !== run) return true;
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      if (mine === run) setBusy(false);
    }
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.isComposing) return;
    e.preventDefault();
    props.done();
  };
  onMount(() => {
    box.focus();
    window.addEventListener("keydown", onKey);
    // 上次的地方可能已经没有了：从用户目录开始
    void go(props.start).then((ok) => {
      if (!ok && props.start !== undefined) void go();
    });
  });
  onCleanup(() => {
    run++;
    window.removeEventListener("keydown", onKey);
  });
  return (
    <div class="overlay">
      <div class="dialog folders" role="dialog" aria-label={m().title} tabIndex={-1} ref={box}>
        <div class="dialog-title">{m().title}</div>
        <form
          class="folders-path"
          onSubmit={(e) => {
            e.preventDefault();
            void go(typed().trim() || undefined);
          }}
        >
          <button type="button" class="icon-button" title={m().up} aria-label={m().up} disabled={at()?.parent === undefined} onClick={() => void go(at()!.parent)}>
            <I.back size={16} />
          </button>
          <input value={typed()} placeholder={at()?.path === "" ? m().drives : m().path} aria-label={m().path} autocapitalize="off" autocomplete="off" spellcheck={false} onInput={(e) => setTyped(e.currentTarget.value)} />
          <Show when={typed().trim() !== (at()?.path ?? "")}>
            <button class="small">{m().go}</button>
          </Show>
        </form>
        <Show when={error()}>
          <div class="form-error">
            <I.error size={14} /> <span>{error()}</span>
          </div>
        </Show>
        <div class="folders-list" classList={{ busy: busy() }} ref={list}>
          <For each={at()?.dirs} fallback={<Show when={at()}>{<div class="folders-none t-dim">{m().empty}</div>}</Show>}>
            {(d) => (
              <button class="folders-item" onClick={() => void go(d.path)}>
                <I.folder size={15} />
                <span>{d.name}</span>
                <I.collapsed size={14} />
              </button>
            )}
          </For>
          <Show when={at()?.more}>
            <div class="folders-none t-dim">{m().more}</div>
          </Show>
        </div>
        <div class="dialog-actions">
          <button onClick={() => props.done()}>{m().cancel}</button>
          <button class="primary" disabled={!at()?.path || busy()} onClick={() => props.done(at()!.path)}>
            {m().use}
          </button>
        </div>
      </div>
    </div>
  );
}
