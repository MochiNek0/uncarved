// 右栏：用标题栏最右边的按钮开关、拖左边缘改宽窄（宽度和开没开记在设置里）。里面是一排 tab：
// 改动（在对话里点一轮改了的文件时打开）、工作区文件、文件预览、终端。tab 按工作区分开，看哪个工作区的会话就显示哪个的。
// 一个 tab 都没有时给两个入口：工作区文件、新建终端；"+" 也能开。tab 的状态在 panel.ts

import { createEffect, createResource, createSignal, For, type JSX, lazy, Match, on, onMount, Show, Suspense, Switch } from "solid-js";
import type { App } from "../app.ts";
import { locale, messages } from "../i18n.ts";
import { DIFF, panel, type PanelHost, type Tab } from "../panel.ts";
import { prefs } from "../prefs.ts";
import { resolveText, slots } from "../slots.ts";
import { FilePreview, FileTree, parts, settled } from "./Files.tsx";
import { I } from "./icons.tsx";
import { Menu } from "./Menu.tsx";
import { createWebContext, SlotIcon, SlotMount } from "./Slots.tsx";

// xterm 是这个界面里最重的一块（约 330 kB）：只有真的开了终端 tab 才加载它和它的样式
const Terminal = lazy(() => import("./Terminal.tsx").then((m) => ({ default: m.Terminal })));

const m = messages(
  {
    dragResize: "Drag to resize",
    hide: "Hide the panel",
    changes: "Changes",
    files: "Workspace files",
    newTerminal: "New terminal",
    newTab: "New tab",
    browse: "Browse",
    defaultShell: "Default",
    close: "Close",
    noFolder: "Choose a folder to browse its files or open a terminal in it.",
    filesHint: "Browse the files in this workspace",
    terminal: "Terminal",
    terminalHint: (shell: string) => `Run commands in this workspace (${shell})`,
    plugins: "Plugins",
  },
  {
    dragResize: "拖动调整宽度",
    hide: "隐藏右栏",
    changes: "改动",
    files: "工作区文件",
    newTerminal: "新建终端",
    newTab: "新建 tab",
    browse: "浏览",
    defaultShell: "默认",
    close: "关闭",
    noFolder: "选一个文件夹后，可以在这里浏览它的文件、开终端。",
    filesHint: "浏览这个工作区的文件",
    terminal: "终端",
    terminalHint: (shell) => `在这个工作区里运行命令（${shell}）`,
    plugins: "插件",
  },
);

let shellList: Promise<{ id: string; label: string }[]> | undefined;

/**
 * @param props.shown 开着：关着时滑到窗口右边外面（还挂着，终端不断），拿不到焦点
 * @param props.width 摆出来的宽（Shell 按 panelLayout 算，不一定是用户拖的那个）
 * @param props.overlay 盖满窗口（窄窗口）：标题栏上的开关被盖住了，右栏自己给一个隐藏按钮
 */
export function Panel(props: { app: App; host?: PanelHost; shown: boolean; animateOnMount?: boolean; width: number; overlay: boolean; openFile?: ((cwd: string, path: string) => Promise<void>) | undefined; onClose: () => void }) {
  const [entered, setEntered] = createSignal(!(props.animateOnMount && props.shown));
  let aside!: HTMLElement;
  onMount(() => {
    if (entered()) return;
    // 懒加载首次以打开态挂载时，先提交一帧收起布局（margin-right: -var(--panel-w)），下一帧再加 .open 触发滑入过渡
    void aside.offsetWidth;
    requestAnimationFrame(() => setEntered(true));
  });
  const isOpen = () => props.shown && entered();
  const a = props.app;
  const st = a.state;
  const ws = () => a.currentWs();
  const cwd = (w: string) => st.workspaces[w]?.cwd ?? "";
  /** 改动 tab：只在看它那个会话时有，由声明了 turnChanges 的插件（jade/undo）画 */
  const changesKind = () => slots.panels().find((k) => k.turnChanges);
  const review = () => (st.review && st.review.session === st.current && changesKind() ? st.review : undefined);
  /** "+"菜单和空白页上列的插件 tab：看一轮改动的那种只从对话里打开 */
  const openable = () => slots.panels().filter((k) => !k.turnChanges);
  const [shellsRes] = createResource(
    () => props.host,
    // 失败了不记着：下回打开右栏再问一遍，不然到重开窗口前一直没有终端
    (h) =>
      (shellList ??= h.shells().catch(() => {
        shellList = undefined;
        return [];
      })),
  );
  /** 不挂起右栏外面的 Suspense（见 settled） */
  const shells = () => settled(shellsRes);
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
  /** dir：工作区里的子文件夹（文件树里"在这里开终端"） */
  const openTerm = (shell?: { id: string; label: string }, dir?: string) => {
    const w = ws();
    const s = shell ?? shells()?.[0];
    if (w && s) panel.openTerm(w, s, dir);
  };
  const resize = (e: PointerEvent) => {
    e.preventDefault();
    const start = e.clientX;
    // 从现在看到的宽度起算：并排放不下时右栏比用户拖的窄，从记着的宽度算会一下跳回去
    const width = props.width;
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

  const openPluginPanel = (panelId: string) => {
    const w = ws();
    if (w) panel.openPlugin(w, panelId);
  };
  const label = (t: Tab) => {
    if (t.kind === "files") return m().files;
    if (t.kind === "file") return parts(t.path).name;
    if (t.kind === "plugin") {
      const k = slots.panel(t.panelId);
      return k ? resolveText(k.title, locale()) : t.panelId;
    }
    return t.label;
  };
  const icon = (t: Tab) => {
    if (t.kind === "files") return <I.folder size={14} />;
    if (t.kind === "file") return <I.file size={14} />;
    if (t.kind === "plugin") return <SlotIcon name={slots.panel(t.panelId)?.icon} size={14} />;
    return <I.terminal size={14} />;
  };
  /** loose：没固定的预览 tab，斜体，双击固定；exited：shell 退出了的终端，调暗 */
  const TabButton = (p: { id: string; icon: JSX.Element; label: string; title?: string; loose?: boolean; exited?: boolean; onClose: () => void }) => (
    <div
      class={`panel-tab ${active() === p.id ? "on" : ""} ${p.loose ? "loose" : ""} ${p.exited ? "exited" : ""}`}
      data-tab={p.id}
      title={p.title ?? p.label}
      onClick={() => ws() && panel.activate(ws()!, p.id)}
      onDblClick={() => p.loose && panel.pin(p.id)}
      onAuxClick={(e) => e.button === 1 && p.onClose()}
    >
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
  /** "+" 菜单：浏览（工作区文件）、新建终端（每个 shell 一行，第一个是默认的） */
  const Openers = (p: { close: () => void }) => {
    const run = (f: () => void) => () => {
      p.close();
      f();
    };
    return (
      <>
        <div class="menu-group">{m().browse}</div>
        <button class="menu-item" onClick={run(openFiles)}>
          <I.folder size={15} />
          <span>{m().files}</span>
        </button>
        <Show when={shells()?.length}>
          <div class="menu-group">{m().newTerminal}</div>
          <For each={shells()}>
            {(s, k) => (
              <button class="menu-item" onClick={run(() => openTerm(s))}>
                <I.terminal size={15} />
                <span>{s.label}</span>
                <Show when={k() === 0 && shells()!.length > 1}>
                  <span class="hint">{m().defaultShell}</span>
                </Show>
              </button>
            )}
          </For>
        </Show>
        <Show when={openable().length}>
          <div class="menu-group">{m().plugins}</div>
          <For each={openable()}>
            {(kind) => (
              <button class="menu-item" onClick={run(() => openPluginPanel(kind.id))}>
                <SlotIcon name={kind.icon} size={15} />
                <span>{resolveText(kind.title, locale())}</span>
              </button>
            )}
          </For>
        </Show>
      </>
    );
  };

  // tab 多了排不下时横着滚：选中的（新开的、切过去的）滚进来；竖着的滚轮也横着滚
  let tabList!: HTMLDivElement;
  createEffect(
    on([active, () => props.shown], ([id, shown]) => {
      if (id && shown) requestAnimationFrame(() => tabList.querySelector(`[data-tab="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" }));
    }),
  );
  const wheel = (e: WheelEvent) => {
    if (e.deltaX !== 0 || e.deltaY === 0 || tabList.scrollWidth <= tabList.clientWidth) return;
    e.preventDefault();
    tabList.scrollLeft += e.deltaY;
  };
  /** 终端在哪个文件夹里开：工作区，或者它里面的子文件夹 */
  const termCwd = (t: Tab & { kind: "term" }) => (t.dir ? `${cwd(t.ws)}/${t.dir}` : cwd(t.ws));

  return (
    <aside ref={aside} class={`review ${isOpen() ? "open" : ""}`} style={{ width: `${props.width}px`, "--panel-w": `${props.width}px` }} inert={!props.shown} aria-hidden={!props.shown}>
      <div class="resize-handle left" onPointerDown={resize} title={m().dragResize} />
      <div class={`panel-tabs ${active() ? "" : "empty"}`}>
        <div class="panel-tab-list" ref={tabList} onWheel={wheel}>
          <Show when={review()}>
            {(r) => <TabButton id={DIFF} icon={<SlotIcon name={changesKind()!.icon ?? "diff"} size={14} />} label={resolveText(changesKind()!.title, locale())} title={`${resolveText(changesKind()!.title, locale())} · ${r().path}`} onClose={() => a.closeReview()} />}
          </Show>
          <For each={panel.tabsOf(ws())}>{(t) => <TabButton id={t.id} icon={icon(t)} label={label(t)} loose={t.kind === "file" && !t.pinned} exited={t.kind === "term" && !!t.exited} {...(t.kind === "file" ? { title: t.path } : t.kind === "term" && t.dir ? { title: `${t.label} · ${t.dir}` } : {})} onClose={() => panel.close(t.id)} />}</For>
        </div>
        <Show when={props.host && ws()}>
          <Menu class="panel-new" align="right" title={m().newTab} button={<I.new size={15} />}>
            {(close) => (
              <div class="menu-list panel-openers">
                <Openers close={close} />
              </div>
            )}
          </Menu>
        </Show>
        <Show when={props.overlay}>
          <button class="icon-button panel-hide" onClick={props.onClose} title={m().hide}>
            <I.changes size={15} />
          </button>
        </Show>
      </div>
      <div class="panel-body">
        <Show when={!active()}>
          <Show
            when={props.host && ws()}
            fallback={
              <div class="review-empty">
                <p class="t-dim">{m().noFolder}</p>
              </div>
            }
          >
            {/* 照 deepseek-harness 右栏的"开始"：淡色的指南针水印，下面一列入口卡片（图标、名字、一行说明），整列居中略偏上，不加标题。
                终端用默认的 shell，别的从"+"里选 */}
            <div class="panel-start">
              <span class="panel-start-hero">
                <I.compass size={56} />
              </span>
              <button class="panel-start-entry" onClick={openFiles}>
                <span class="panel-start-icon">
                  <I.folder size={24} />
                </span>
                <span class="panel-start-text">
                  <span class="panel-start-title">{m().files}</span>
                  <span class="panel-start-desc">{m().filesHint}</span>
                </span>
              </button>
              <Show when={shells()?.[0]}>
                {(s) => (
                  <button class="panel-start-entry" onClick={() => openTerm()}>
                    <span class="panel-start-icon">
                      <I.terminal size={24} />
                    </span>
                    <span class="panel-start-text">
                      <span class="panel-start-title">{m().terminal}</span>
                      <span class="panel-start-desc">{m().terminalHint(s().label)}</span>
                    </span>
                  </button>
                )}
              </Show>
              <For each={openable()}>
                {(kind) => (
                  <button class="panel-start-entry" onClick={() => openPluginPanel(kind.id)}>
                    <span class="panel-start-icon">
                      <SlotIcon name={kind.icon} size={24} />
                    </span>
                    <span class="panel-start-text">
                      <span class="panel-start-title">{resolveText(kind.title, locale())}</span>
                      <Show when={kind.description}>
                        <span class="panel-start-desc">{resolveText(kind.description!, locale())}</span>
                      </Show>
                    </span>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </Show>
        {/* 改动：插件画（换了轮次、文件或替换了提供者插件时重新挂载） */}
        <Show when={active() === DIFF && changesKind() && review()}>
          {(r) => (
            <Show when={changesKind() ? `${changesKind()!.plugin}:${changesKind()!.id}\0${r().session}\0${r().turn}\0${r().path}` : undefined} keyed>
              {(_key) => {
                const kind = changesKind()!;
                const args = { session: r().session, turn: r().turn, path: r().path, changes: r().changes.map((f) => ({ ...f })) };
                return <SlotMount class="slot-page" plugin={kind.plugin} key={_key} context={() => createWebContext(a, kind.plugin, ws())} render={(el, ctx) => kind.render(el, ctx, args)} />;
              }}
            </Show>
          )}
        </Show>
        {/* 全部工作区的 tab 都挂着，只显示选中的：终端换 tab、换会话都不断，文件树记着展开到哪 */}
        <Show when={props.host}>
          {(host) => (
            <For each={panel.all()}>
              {(t) => (
                <div class="panel-pane" hidden={!(t.ws === ws() && active() === t.id)}>
                  <Switch>
                    <Match when={t.kind === "files"}>
                      <FileTree
                        host={host()}
                        cwd={cwd(t.ws)}
                        changed={panel.changed(t.ws)}
                        shown={props.shown && t.ws === ws() && active() === t.id}
                        onOpen={(path, pin) => panel.openFile(t.ws, path, pin)}
                        {...(shells()?.length ? { onTerminal: (dir: string) => openTerm(undefined, dir) } : {})}
                        toast={(msg) => a.toast(msg)}
                      />
                    </Match>
                    <Match when={t.kind === "file" && t}>
                      {(f) => <FilePreview host={host()} cwd={cwd(t.ws)} path={f().path} line={f().line} jump={f().jump ?? 0} changed={panel.changed(t.ws)} shown={props.shown && t.ws === ws() && active() === t.id} openFile={props.openFile} toast={(msg) => a.toast(msg)} />}
                    </Match>
                    <Match when={t.kind === "term" && t}>
                      {(term) => (
                        <Show when={cwd(t.ws)}>
                          <Suspense fallback={null}>
                            <Terminal
                              host={host()}
                              cwd={termCwd(term())}
                              shell={term().shell}
                              {...(term().termId ? { termId: term().termId } : {})}
                              shown={props.shown && t.ws === ws() && active() === t.id}
                              onExit={(x) => panel.setExited(t.id, x)}
                              onTermId={(id) => panel.setTermId(t.id, id)}
                            />
                          </Suspense>
                        </Show>
                      )}
                    </Match>
                    <Match when={t.kind === "plugin" && slots.panel(t.panelId)}>
                      {(kind) => {
                        const safeArgsKey = (v: unknown) => {
                          try {
                            return JSON.stringify(v ?? null) ?? "null";
                          } catch {
                            return String(v);
                          }
                        };
                        return (
                          <Show when={safeArgsKey((t as { args?: unknown }).args)} keyed>
                            {(argsKey) => <SlotMount class="slot-page" plugin={kind().plugin} key={`${t.id}:${kind().plugin}:${argsKey}`} context={() => createWebContext(a, kind().plugin, t.ws)} render={(el, ctx) => kind().render(el, ctx, (t as { args?: unknown }).args)} />}
                          </Show>
                        );
                      }}
                    </Match>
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
