// 右侧的 diff 审阅（desktop.md 5.5）：一轮改了的文件，选一个看它这一轮的 diff（turn/diff，一个一个地取）。
// unified / 并排、换行开关在窗口开着时一直记着；"打开"用系统的默认程序（外壳的事，Tauri 一侧做）

import { createSignal, For, Match, Show, Switch } from "solid-js";
import type { App } from "../app.ts";
import type { Review as ReviewState } from "../store.ts";
import { Diff } from "./Blocks.tsx";
import { I } from "./icons.tsx";

const [split, setSplit] = createSignal(false);
const [wrap, setWrap] = createSignal(false);

export function Review(props: { app: App; r: ReviewState; openFile: (cwd: string, path: string) => Promise<void> }) {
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
    <aside class="review">
      <div class="review-head">
        <select value={props.r.path} onChange={(e) => void a.reviewFile(e.currentTarget.value)} title="Files this turn changed">
          <For each={props.r.changes}>
            {(f) => (
              <option value={f.path}>
                {f.status === "added" ? "A" : f.status === "deleted" ? "D" : "M"} {f.path} (+{f.added} -{f.removed})
              </option>
            )}
          </For>
        </select>
        <div class="segmented">
          <button class={split() ? "" : "on"} onClick={() => setSplit(false)} title="Unified">
            <I.unified /> Unified
          </button>
          <button class={split() ? "on" : ""} onClick={() => setSplit(true)} title="Side by side">
            <I.split /> Split
          </button>
        </div>
        <label class="toggle" title="Wrap long lines">
          <input type="checkbox" checked={wrap()} onChange={(e) => setWrap(e.currentTarget.checked)} />
          <I.wrap /> Wrap
        </label>
        <button onClick={open} disabled={change()?.status === "deleted"} title="Open with the default program">
          <I.open /> Open
        </button>
        <button class="icon-button" onClick={() => a.closeReview()} title="Close">
          <I.close />
        </button>
      </div>
      <div class="review-body">
        <Switch>
          <Match when={!file() || file()!.loading}>
            <p class="t-dim">
              <I.busy spin /> Loading…
            </p>
          </Match>
          <Match when={file()!.error}>
            <p class="t-error">{file()!.error}</p>
          </Match>
          <Match when={file()!.binary}>
            <p class="t-dim">A binary file: no diff to show.</p>
          </Match>
          <Match when={file()!.tooLarge}>
            <p class="t-dim">The diff is larger than 1 MB. Open the file to look at it.</p>
          </Match>
          <Match when={file()!.patch === ""}>
            <p class="t-dim">The content did not change.</p>
          </Match>
          <Match when={file()!.patch}>
            {(patch) => <Diff path={props.r.path} added={change()?.added ?? 0} removed={change()?.removed ?? 0} patch={patch()} split={split()} wrap={wrap()} head={false} />}
          </Match>
        </Switch>
      </div>
    </aside>
  );
}
