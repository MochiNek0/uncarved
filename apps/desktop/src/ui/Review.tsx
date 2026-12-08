// 右边的改动栏（desktop.md 5.5）：和侧栏一样用标题栏的按钮开关、拖左边缘改宽窄。
// 上面是一轮改了的文件，选一个，下面看它这一轮的 diff（turn/diff，一个一个地取）；没打开过改动时是空的。
// unified / 并排、换行开关在窗口开着时一直记着；"打开"用系统的默认程序（外壳的事，Tauri 一侧做）

import { createSignal, For, Match, Show, Switch } from "solid-js";
import type { App } from "../app.ts";
import { messages } from "../i18n.ts";
import { prefs } from "../prefs.ts";
import type { Review as ReviewState } from "../store.ts";
import { Diff } from "./Blocks.tsx";
import { I } from "./icons.tsx";

const m = messages(
  {
    dragResize: "Drag to resize",
    changes: "Changes",
    files: (n: number) => `${n} file${n === 1 ? "" : "s"}`,
    hideChanges: "Hide changes",
    noChanges: "No changes open",
    noChangesHint: "Click a changed file under a turn in the conversation to see its diff here.",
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
  },
  {
    dragResize: "拖动调整宽度",
    changes: "改动",
    files: (n) => `${n} 个文件`,
    hideChanges: "隐藏改动",
    noChanges: "没有打开的改动",
    noChangesHint: "点对话里某一轮下面改了的文件，在这里看它的 diff。",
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
  },
);

const [split, setSplit] = createSignal(false);
const [wrap, setWrap] = createSignal(false);

const STATUS = { added: "A", deleted: "D", modified: "M" } as const;

/** 路径拆成目录和文件名：文件名是重点，目录淡一些 */
const parts = (path: string) => {
  const i = path.lastIndexOf("/");
  return { dir: i >= 0 ? path.slice(0, i + 1) : "", name: path.slice(i + 1) };
};

export function Review(props: { app: App; r?: ReviewState; openFile: (cwd: string, path: string) => Promise<void>; onClose: () => void }) {
  const a = props.app;
  // 拖左边缘改宽窄
  const resize = (e: PointerEvent) => {
    e.preventDefault();
    const start = e.clientX;
    const width = prefs.reviewWidth();
    const move = (ev: PointerEvent) => prefs.setReviewWidth(width - (ev.clientX - start));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing");
    };
    document.body.classList.add("resizing");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return (
    <aside class="review" style={{ width: `${prefs.reviewWidth()}px` }}>
      <div class="resize-handle left" onPointerDown={resize} title={m().dragResize} />
      <div class="review-top">
        <span class="review-title">{m().changes}</span>
        <Show when={props.r}>{(r) => <span class="t-dim review-count">{m().files(r().changes.length)}</span>}</Show>
        <span class="spacer" />
        <button class="icon-button" onClick={props.onClose} title={m().hideChanges}>
          <I.close />
        </button>
      </div>
      <Show
        when={props.r}
        fallback={
          <div class="review-empty">
            <I.diff size={28} />
            <p>{m().noChanges}</p>
            <p class="t-dim">{m().noChangesHint}</p>
          </div>
        }
      >
        {(r) => <Changes app={a} r={r()} openFile={props.openFile} />}
      </Show>
    </aside>
  );
}

function Changes(props: { app: App; r: ReviewState; openFile: (cwd: string, path: string) => Promise<void> }) {
  const a = props.app;
  const change = () => props.r.changes.find((f) => f.path === props.r.path);
  const file = () => props.r.files[props.r.path];
  const cwd = () => {
    const ws = a.state.sessions[props.r.session]?.ws;
    return ws ? a.state.workspaces[ws]?.cwd : undefined;
  };
  const open = () => {
    const dir = cwd();
    if (dir) props.openFile(dir, props.r.path).catch((e: unknown) => a.toast(e instanceof Error ? e.message : String(e)));
  };
  return (
    <>
      <div class="review-files">
        <For each={props.r.changes}>
          {(f) => (
            <button class={`review-file ${f.path === props.r.path ? "on" : ""}`} title={f.path} onClick={() => void a.reviewFile(f.path)}>
              <span class={`file-status st-${f.status}`}>{STATUS[f.status]}</span>
              <span class="file-path">
                <span class="file-name">{parts(f.path).name}</span>
                <span class="file-dir">{parts(f.path).dir}</span>
              </span>
              <span class="file-num add">+{f.added}</span>
              <span class="file-num del">-{f.removed}</span>
            </button>
          )}
        </For>
      </div>
      <div class="review-bar">
        <span class="review-path" title={props.r.path}>
          {parts(props.r.path).name}
        </span>
        <span class="spacer" />
        <div class="segmented small">
          <button class={split() ? "" : "on"} onClick={() => setSplit(false)} title={m().unified}>
            {m().unified}
          </button>
          <button class={split() ? "on" : ""} onClick={() => setSplit(true)} title={m().sideBySide}>
            {m().split}
          </button>
        </div>
        <button class={`icon-button ${wrap() ? "on" : ""}`} onClick={() => setWrap(!wrap())} title={wrap() ? m().noWrap : m().wrap} aria-pressed={wrap()}>
          <I.wrap size={14} />
        </button>
        <button class="icon-button" onClick={open} disabled={change()?.status === "deleted"} title={m().openDefault}>
          <I.open size={14} />
        </button>
      </div>
      <div class="review-body">
        <Switch>
          <Match when={!file() || file()!.loading}>
            <p class="t-dim">
              <I.busy spin /> {m().loading}
            </p>
          </Match>
          <Match when={file()!.error}>
            <p class="t-error">{file()!.error}</p>
          </Match>
          <Match when={file()!.binary}>
            <p class="t-dim">{m().binary}</p>
          </Match>
          <Match when={file()!.tooLarge}>
            <p class="t-dim">{m().tooLarge}</p>
          </Match>
          <Match when={file()!.patch === ""}>
            <p class="t-dim">{m().unchanged}</p>
          </Match>
          <Match when={file()!.patch}>
            {(patch) => <Diff path={props.r.path} added={change()?.added ?? 0} removed={change()?.removed ?? 0} patch={patch()} split={split()} wrap={wrap()} head={false} />}
          </Match>
        </Switch>
      </div>
    </>
  );
}
