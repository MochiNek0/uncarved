// 右栏：用标题栏最右边的按钮开关、拖左边缘改宽窄（宽度和开没开记在设置里）。里面是一排 tab：
// 改动（在对话里点一轮改了的文件时打开）、工作区文件、文件预览、终端。tab 按工作区分开，看哪个工作区的会话就显示哪个的。
// 一个 tab 都没有时给两个入口：工作区文件、新建终端；"+" 也能开。tab 的状态在 panel.ts

import { createResource, For, type JSX, Match, Show, Switch } from "solid-js";
import type { App } from "../app.ts";
import { messages } from "../i18n.ts";
import { DIFF, panel, type PanelHost, type Tab } from "../panel.ts";
import { prefs } from "../prefs.ts";
import { FilePreview, FileTree } from "./Files.tsx";
import { I } from "./icons.tsx";
import { Menu } from "./Menu.tsx";
import { Changes, parts } from "./Review.tsx";
import { Terminal } from "./Terminal.tsx";

const m = messages(
  {
    dragResize: "Drag to resize",
    hide: "Hide the panel",
    changes: "Changes",
    files: "Workspace files",
    newTerminal: "New terminal",
    newTab: "New tab",
    chooseShell: "Choose a shell",
    close: "Close",
    noFolder: "Choose a folder to browse its files or open a terminal in it.",
  },
  {
    dragResize: "拖动调整宽度",
    hide: "隐藏右栏",
    changes: "改动",
    files: "工作区文件",
    newTerminal: "新建终端",
    newTab: "新建 tab",
    chooseShell: "选择 shell",
    close: "关闭",
    noFolder: "选一个文件夹后，可以在这里浏览它的文件、开终端。",
  },
);

let shellList: Promise<{ id: string; label: string }[]> | undefined;

export function Panel(props: { app: App; host?: PanelHost; openFile: (cwd: string, path: string) => Promise<void>; onClose: () => void }) {
  const a = props.app;
  const st = a.state;
  const ws = () => a.currentWs();
  const cwd = (w: string) => st.workspaces[w]?.cwd ?? "";
  /** 改动 tab：只在看它那个会话时有 */
  const review = () => (st.review && st.review.session === st.current ? st.review : undefined);
  const [shells] = createResource(
    () => props.host,
    (h) => (shellList ??= h.shells().catch(() => [])),
  );
  const ids = () => [...(review() ? [DIFF] : []), ...panel.tabsOf(ws()).map((t) => t.id)];
  /** 选中的 tab：记着的那个还在就是它，不然是最后一个 */
  const active = () => {
    const id = panel.active(ws());
    return id && ids().includes(id) ? id : ids().at(-1);
  };
  const openFiles = () => {
    const w = ws();
    if (w) panel.openFiles(w);
  };
  const openTerm = (shell?: { id: string; label: string }) => {
    const w = ws();
    const s = shell ?? shells()?.[0];
    if (w && s) panel.openTerm(w, s);
  };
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

  const label = (t: Tab) => (t.kind === "files" ? m().files : t.kind === "file" ? parts(t.path).name : t.label);
  const icon = (t: Tab) => (t.kind === "files" ? <I.folder size={14} /> : t.kind === "file" ? <I.file size={14} /> : <I.terminal size={14} />);
  const TabButton = (p: { id: string; icon: JSX.Element; label: string; title?: string; onClose: () => void }) => (
    <div class={`panel-tab ${active() === p.id ? "on" : ""}`} title={p.title ?? p.label} onClick={() => ws() && panel.activate(ws()!, p.id)} onAuxClick={(e) => e.button === 1 && p.onClose()}>
      {p.icon}
      <span class="panel-tab-label">{p.label}</span>
      <button
        class="icon-button panel-tab-close"
        title={m().close}
        onClick={(e) => {
          e.stopPropagation();
          p.onClose();
        }}
      >
        <I.close size={12} />
      </button>
    </div>
  );
  /** 选 shell 的菜单项 */
  const ShellItems = (p: { close: () => void }) => (
    <For each={shells() ?? []}>
      {(s) => (
        <button
          class="menu-item"
          onClick={() => {
            p.close();
            openTerm(s);
          }}
        >
          <I.terminal size={14} /> {s.label}
        </button>
      )}
    </For>
  );

  return (
    <aside class="review" style={{ width: `${prefs.reviewWidth()}px` }}>
      <div class="resize-handle left" onPointerDown={resize} title={m().dragResize} />
      <div class="panel-tabs">
        <div class="panel-tab-list">
          <Show when={review()}>
            {(r) => <TabButton id={DIFF} icon={<I.diff size={14} />} label={m().changes} title={`${m().changes} · ${r().path}`} onClose={() => a.closeReview()} />}
          </Show>
          <For each={panel.tabsOf(ws())}>{(t) => <TabButton id={t.id} icon={icon(t)} label={label(t)} {...(t.kind === "file" ? { title: t.path } : {})} onClose={() => panel.close(t.id)} />}</For>
        </div>
        <Show when={props.host && ws()}>
          <Menu class="panel-new" align="right" title={m().newTab} button={<I.new size={15} />}>
            {(close) => (
              <div class="menu-list">
                <button
                  class="menu-item"
                  onClick={() => {
                    close();
                    openFiles();
                  }}
                >
                  <I.folder size={14} /> {m().files}
                </button>
                <ShellItems close={close} />
              </div>
            )}
          </Menu>
        </Show>
        <button class="icon-button" onClick={props.onClose} title={m().hide}>
          <I.close />
        </button>
      </div>
      <div class="panel-body">
        <Show when={!active()}>
          <div class="review-empty">
            <Show when={props.host && ws()} fallback={<p class="t-dim">{m().noFolder}</p>}>
              <div class="panel-start">
                <button class="panel-start-item" onClick={openFiles}>
                  <I.folder size={20} />
                  <span>{m().files}</span>
                </button>
                <div class="panel-start-item split">
                  <button class="panel-start-main" onClick={() => openTerm()} disabled={!shells()?.length}>
                    <I.terminal size={20} />
                    <span>{m().newTerminal}</span>
                  </button>
                  <Show when={(shells()?.length ?? 0) > 1}>
                    <Menu class="panel-start-more" align="right" title={m().chooseShell} button={<I.menu size={14} />}>
                      {(close) => (
                        <div class="menu-list">
                          <ShellItems close={close} />
                        </div>
                      )}
                    </Menu>
                  </Show>
                </div>
              </div>
            </Show>
          </div>
        </Show>
        <Show when={active() === DIFF && review()}>{(r) => <Changes app={a} r={r()} openFile={props.openFile} />}</Show>
        {/* 全部工作区的 tab 都挂着，只显示选中的：终端换 tab、换会话都不断，文件树记着展开到哪 */}
        <Show when={props.host}>
          {(host) => (
            <For each={panel.all()}>
              {(t) => (
                <div class="panel-pane" hidden={!(t.ws === ws() && active() === t.id)}>
                  <Switch>
                    <Match when={t.kind === "files"}>
                      <FileTree host={host()} cwd={cwd(t.ws)} onOpen={(path) => panel.openFile(t.ws, path)} />
                    </Match>
                    <Match when={t.kind === "file" && t}>
                      {(f) => <FilePreview host={host()} cwd={cwd(t.ws)} path={f().path} openFile={props.openFile} toast={(msg) => a.toast(msg)} />}
                    </Match>
                    <Match when={t.kind === "term" && t}>{(term) => <Terminal host={host()} cwd={cwd(t.ws)} shell={term().shell} shown={t.ws === ws() && active() === t.id} />}</Match>
                  </Switch>
                </div>
              )}
            </For>
          )}
        </Show>
      </div>
    </aside>
  );
}
