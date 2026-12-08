// 窗口的布局（照 deepseek-harness）：左边侧栏是"工作区 → 会话"，底部是设置；中间是对话（或轨迹）和输入框，底下是状态栏。
// 侧栏可以收起（Ctrl+B）、拖宽窄；窄窗口里它是盖在上面的抽屉。
// 没选文件夹时中间是活跃度的方块图和最近的文件夹（Overview.tsx）；选中的工作区的 jade 起不来、退出了时说明原因，可以重试。
// 模型和权限模式在输入框下面；子 Agent 的对话是只读的，标题栏上可以回到打开它的会话

import { createEffect, createMemo, createSignal, For, type JSX, Match, on, onCleanup, Show, Switch } from "solid-js";
import type { App } from "../app.ts";
import { ago, tokens } from "../format.ts";
import { type SessionState, shownWorkspaces, type UsageInfo, type WorkspaceState } from "../store.ts";
import { Composer, type Files } from "./Composer.tsx";
import { Conversation } from "./Conversation.tsx";
import { Dialogs } from "./Dialogs.tsx";
import { keySpec } from "../keys.ts";
import { I } from "./icons.tsx";
import { Review } from "./Review.tsx";
import { narrow, prefs } from "../prefs.ts";
import { Settings } from "./Settings.tsx";
import { Overview } from "./Overview.tsx";
import { Jobs } from "./Toolbar.tsx";
import { Trace } from "./Trace.tsx";
import { Txt } from "./Txt.tsx";
import { WindowControls } from "./Window.tsx";
// 吉祥物：jade 的 logo（apps/jade/assets/logo.svg），应用图标也是从它画的
import mascot from "../../../jade/assets/logo.svg";

/** 外壳（Tauri 一侧）给窗口的：选文件夹、打开文件、图片附件 */
export interface Host {
  pickFolder(): Promise<string | undefined>;
  openFile(cwd: string, path: string): Promise<void>;
  files?: Files;
}


/** 侧栏开着没有、开关它：宽窗口记在设置里，窄窗口是抽屉（不记） */
interface Side {
  shown: () => boolean;
  toggle: () => void;
}

export function Shell(props: { app: App; host: Host }) {
  const a = props.app;
  const st = a.state;
  const choose = async () => {
    const dir = await props.host.pickFolder();
    if (dir) await a.addFolder(dir);
  };
  const session = () => (st.current ? st.sessions[st.current] : undefined);
  /** 右边的改动栏：和侧栏一样用按钮开关，记着开没开；在对话里点了改了的文件时自己打开 */
  const changes: Side = {
    shown: () => prefs.reviewOpen(),
    toggle: () => prefs.setReviewOpen(!prefs.reviewOpen()),
  };
  createEffect(on([() => st.review, () => st.review?.path], ([r]) => r && prefs.setReviewOpen(true), { defer: true }));
  /** 没有会话开着时中间显示的工作区：选中的；没选时是方块图 */
  const stage = () => (st.selected ? st.workspaces[st.selected] : undefined);
  const [drawer, setDrawer] = createSignal(false);
  const side: Side = {
    shown: () => (narrow() ? drawer() : !prefs.sidebarCollapsed()),
    toggle: () => (narrow() ? setDrawer(!drawer()) : prefs.setSidebarCollapsed(!prefs.sidebarCollapsed())),
  };
  // 窄窗口里选了会话、文件夹：抽屉收起来，让出地方
  createEffect(on([() => st.current, () => st.selected], () => setDrawer(false), { defer: true }));
  createEffect(on(narrow, () => setDrawer(false), { defer: true }));

  // 插件的键（keys@1）：现在看的工作区的 jade 登记了的才接；没人登记的 Ctrl+B 开关侧栏
  const onKey = (e: KeyboardEvent) => {
    const spec = keySpec(e);
    const ws = a.currentWs();
    if (!spec || st.dialogs.length) return;
    if (ws && st.workspaces[ws]?.keys?.includes(spec)) {
      e.preventDefault();
      void a.runKey(ws, spec);
    } else if (spec === "ctrl+b") {
      e.preventDefault();
      side.toggle();
    }
  };
  window.addEventListener("keydown", onKey);
  onCleanup(() => window.removeEventListener("keydown", onKey));

  return (
    <div class={`shell ${side.shown() ? "side-shown" : "side-hidden"} ${narrow() ? "narrow" : ""}`} style={{ "--side-w": `${prefs.sidebarWidth()}px` }}>
      <Sidebar app={a} choose={choose} side={side} openSettings={() => {
        setDrawer(false);
        a.openSettings();
      }} />
      <Show when={narrow() && drawer()}>
        <div class="drawer-mask" onClick={() => setDrawer(false)} />
      </Show>
      {/* 右边一块：最上面一行只有窗口的按钮（拖动窗口用），下面是对话和改动栏 */}
      <div class="work">
        <div class="window-bar" data-tauri-drag-region>
          <WindowControls />
        </div>
        <div class="work-body">
          <main>
            <Show
              when={session()}
              fallback={
                <>
                  <TopBar side={side} />
                  <Show when={stage()} fallback={<Overview app={a} choose={() => void choose()} />}>
                    {(w) => (
                      <Show when={w().process !== "failed"} fallback={<Failure app={a} ws={st.selected!} w={w()} />}>
                        <Empty app={a} w={w()} files={props.host.files} />
                      </Show>
                    )}
                  </Show>
                </>
              }
            >
              {(s) => (
                <>
                  <Header app={a} s={s()} side={side} changes={changes} />
                  {/* 刚开的空会话：和没开会话时一样，问句和输入框在中间，不是一大片空白 */}
                  <Show
                    when={blank(s())}
                    fallback={
                      <>
                        <Show when={s().view === "trace"} fallback={<Conversation app={a} s={s()} />}>
                          <Trace app={a} s={s()} />
                        </Show>
                        <Show when={!s().watch && s().view !== "trace"}>
                          <Composer app={a} s={s()} files={props.host.files} />
                        </Show>
                      </>
                    }
                  >
                    <Stage cwd={st.workspaces[s().ws]?.cwd ?? ""}>
                      <Composer app={a} s={s()} files={props.host.files} />
                    </Stage>
                  </Show>
                </>
              )}
            </Show>
            <StatusBar app={a} />
          </main>
          {/* 改动跟着它的会话：看别的会话时栏是空的（还记着） */}
          <Show when={changes.shown()}>
            <Review app={a} r={st.review && st.review.session === st.current ? st.review : undefined} openFile={props.host.openFile} onClose={changes.toggle} />
          </Show>
        </div>
      </div>
      <Show when={st.settings}>
        <Settings app={a} />
      </Show>
      <Dialogs app={a} />
      <Toasts app={a} />
    </div>
  );
}

/** 侧栏收起时标题栏最左边的按钮：平时是吉祥物，指上去变成侧栏的图标 */
function SideToggle(props: { side: Side }) {
  return (
    <Show when={!props.side.shown()}>
      <button class="icon-button side-toggle" title="Show the sidebar (Ctrl+B)" onClick={props.side.toggle}>
        <img class="side-toggle-logo" src={mascot} alt="" />
        <I.sidebar class="side-toggle-icon" />
      </button>
    </Show>
  );
}

/** 没有会话时的标题栏：拖动窗口用，侧栏收起时有开侧栏的按钮 */
function TopBar(props: { side: Side; children?: JSX.Element }) {
  return (
    <header class="title bare" data-tauri-drag-region>
      <SideToggle side={props.side} />
    </header>
  );
}

/** 标题栏里的会话标题最多这么多字，完整的在提示里 */
const TITLE_CHARS = 10;
const short = (t: string) => {
  const chars = [...t];
  return chars.length > TITLE_CHARS ? `${chars.slice(0, TITLE_CHARS).join("")}…` : t;
};

/** 标题栏最右边：开关右边的改动栏 */
function ChangesToggle(props: { changes: Side }) {
  return (
    <button class={`icon-button changes-toggle ${props.changes.shown() ? "on" : ""}`} title={props.changes.shown() ? "Hide changes" : "Show changes"} onClick={props.changes.toggle}>
      <I.changes size={16} />
    </button>
  );
}

/** 对话和轨迹的切换：标题栏里的两个标签，选中的下面一道线 */
function Views(props: { app: App; s: SessionState }) {
  const view = () => props.s.view ?? "chat";
  return (
    <nav class="view-tabs" role="tablist">
      <button role="tab" aria-selected={view() === "chat"} class={view() === "chat" ? "on" : ""} title="Conversation" onClick={() => void props.app.showView(props.s.id, "chat")}>
        Chat
      </button>
      <button role="tab" aria-selected={view() === "trace"} class={view() === "trace" ? "on" : ""} title="Every step jade took: requests, tool calls, timings and tokens" onClick={() => void props.app.showView(props.s.id, "trace")}>
        Trace
      </button>
    </nav>
  );
}

/** 标题栏：会话的标题和文件夹，对话和轨迹的切换；子 Agent 的对话是"回到…"和它的说明 */
function Header(props: { app: App; s: SessionState; side: Side; changes: Side }) {
  const st = props.app.state;
  const titleOf = (id: string) => st.sessions[id]?.title ?? st.workspaces[st.sessions[id]?.ws ?? ""]?.sessions.find((x) => x.id === id)?.title ?? "New session";
  return (
    <header class="title" data-tauri-drag-region>
      <SideToggle side={props.side} />
      <Show
        when={props.s.watch}
        fallback={
          <>
            <span class="title-text" title={titleOf(props.s.id)} data-tauri-drag-region>
              {short(titleOf(props.s.id))}
            </span>
            <span class="t-dim where" data-tauri-drag-region>
              {baseName(st.workspaces[props.s.ws]?.cwd ?? "")}
            </span>
            <Views app={props.app} s={props.s} />
            <span class="spacer" data-tauri-drag-region />
            <ChangesToggle changes={props.changes} />
          </>
        }
      >
        {(w) => {
          // 子会话的忙不忙不发通知：看父会话里那次调用还在不在跑
          const running = () => st.sessions[w().parent]?.items.some((i) => i.kind === "tool" && i.child === props.s.id && i.state === "running");
          return (
            <>
              <button class="icon-button back" title="Back" onClick={() => void props.app.unwatch(props.s.id)}>
                <I.back />
              </button>
              <I.subagent />
              <span class="title-text">Sub-agent</span>
              <span class="t-dim where" title={titleOf(w().parent)}>
                of {short(titleOf(w().parent))} · read only
              </span>
              <Show when={running()}>
                <span class="badge busy" title="Working">
                  <I.busy spin />
                </span>
              </Show>
              <Views app={props.app} s={props.s} />
              <span class="spacer" data-tauri-drag-region />
              <ChangesToggle changes={props.changes} />
            </>
          );
        }}
      </Show>
    </header>
  );
}

function Failure(props: { app: App; ws: string; w: WorkspaceState }) {
  return (
    <div class="failure">
      <h2>jade is not running in {baseName(props.w.cwd)}</h2>
      <pre>{props.w.failure}</pre>
      <div class="row">
        <button class="primary" onClick={() => props.app.retry(props.ws)}>
          Try again
        </button>
      </div>
    </div>
  );
}

/** 会话里还什么都没有：没在加载、没在跑、没有更早的项，看的是对话 */
const blank = (s: SessionState) =>
  !s.loading && !s.watch && !s.more && !s.busy && !s.delta && s.view !== "trace" && s.items.length === 0 && s.queued.length === 0;

/** 照 deepseek-harness：标志、问句和输入框一起在中间 */
function Stage(props: { cwd: string; children: JSX.Element }) {
  return (
    <div class="stage">
      <img class="logo" src={mascot} alt="" />
      <p class="stage-ask">What should jade do in {baseName(props.cwd)}?</p>
      {props.children}
    </div>
  );
}

/** 选中了工作区、没有打开的会话：直接打字就在这里开一个新的 */
function Empty(props: { app: App; w: WorkspaceState; files?: Files }) {
  return (
    <Stage cwd={props.w.cwd}>
      <Show
        when={props.w.process !== "starting"}
        fallback={
          <p class="t-dim stage-wait">
            <I.busy spin /> Starting jade…
          </p>
        }
      >
        <Composer app={props.app} files={props.files} />
      </Show>
    </Stage>
  );
}

/** 侧栏先列这么多个工作区 */
const FOLDERS = 8;

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? p;

/** 侧栏上工作区的名字：文件夹名；同名的加上上一层（"project · demo2"） */
function displayName(st: App["state"], ws: string): { name: string; parent?: string } {
  const cwd = st.workspaces[ws]?.cwd ?? ws;
  const name = baseName(cwd);
  const clash = Object.entries(st.workspaces).some(([k, w]) => k !== ws && baseName(w.cwd).toLowerCase() === name.toLowerCase());
  if (!clash) return { name };
  return { name, parent: cwd.replace(/[\\/]+$/, "").split(/[\\/]/).at(-2) };
}

function Sidebar(props: { app: App; choose: () => void; side: Side; openSettings: () => void }) {
  const st = props.app.state;
  const order = createMemo(() => shownWorkspaces(st));
  /** 先列这么多个工作区，"更多"再多列；现在看的那个排在后面也列出来 */
  const [folders, setFolders] = createSignal(FOLDERS);
  const shown = createMemo(() => {
    const first = order().slice(0, folders());
    const here = props.app.currentWs();
    return here && !first.includes(here) && order().includes(here) ? [...first, here] : first;
  });
  /** 新会话开在现在看的文件夹里；没选文件夹时先选一个 */
  const fresh = () => {
    const ws = props.app.currentWs();
    if (ws) void props.app.newSession(ws);
    else props.choose();
  };
  // 拖右边缘改宽窄
  const resize = (e: PointerEvent) => {
    e.preventDefault();
    const start = e.clientX;
    const width = prefs.sidebarWidth();
    const move = (m: PointerEvent) => prefs.setSidebarWidth(width + m.clientX - start);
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
    <aside class="sidebar" aria-hidden={!props.side.shown()}>
      <div class="brand" data-tauri-drag-region>
        {/* 点标志回到没选文件夹的页（方块图） */}
        <button class="brand-home" title="Overview" onClick={() => props.app.showOverview()}>
          <img class="brand-logo" src={mascot} alt="" />
          <span class="brand-name">Jade</span>
        </button>
        <span class="spacer" data-tauri-drag-region />
        <button class="icon-button" title="Hide the sidebar (Ctrl+B)" onClick={props.side.toggle}>
          <I.sidebar />
        </button>
      </div>
      <button class="new-session" onClick={fresh}>
        <I.newSession /> New session
      </button>
      <div class="sidebar-head">
        <span class="name">Workspaces</span>
        <button class="icon-button" onClick={props.choose} title="Add a folder">
          <I.folderAdd />
        </button>
      </div>
      <div class="workspaces">
        {/* 第一次的列表还没到：几行占位在闪，不写字 */}
        <Show when={st.listing && order().length === 0}>
          <div class="skeleton" aria-label="Loading sessions">
            <For each={[62, 80, 48, 70, 56]}>{(w) => <div class="skeleton-row" style={{ width: `${w}%` }} />}</For>
          </div>
        </Show>
        <For each={shown()}>{(ws) => <Workspace app={props.app} ws={ws} />}</For>
        <Show when={order().length > shown().length}>
          <button class="link more" onClick={() => setFolders(folders() + FOLDERS)}>
            Show more folders
          </button>
        </Show>
      </div>
      <div class="sidebar-foot">
        <button class="nav-item" onClick={props.openSettings}>
          <I.settings /> <span>Settings</span>
        </button>
      </div>
      <div class="resize-handle" onPointerDown={resize} title="Drag to resize" />
    </aside>
  );
}

/** 开着的会话处在哪一步：侧栏标题左边的点按它上色 */
type Phase = "attention" | "busy" | "failed" | "idle";
function phaseOf(s: SessionState): Phase {
  if (s.attention) return "attention";
  if (s.busy) return "busy";
  for (let i = s.items.length - 1; i >= 0; i--) {
    const item = s.items[i]!;
    if (item.kind === "turn") return item.reason === "error" ? "failed" : "idle";
  }
  return "idle";
}
const PHASE_TITLE: Record<Phase, string> = {
  attention: "Open · waiting for your answer",
  busy: "Open · working",
  failed: "Open · the last turn failed",
  idle: "Open · idle",
};

/** 会话的标记：在等回答、在跑 */
function Marks(props: { attention?: boolean; busy?: boolean | string }) {
  return (
    <Switch>
      <Match when={props.attention}>
        <span class="badge attention" title="Waiting for your answer">
          <I.attention />
        </span>
      </Match>
      <Match when={props.busy}>
        <span class="badge busy-dot" title={typeof props.busy === "string" ? props.busy : "Working"} />
      </Match>
    </Switch>
  );
}

function Workspace(props: { app: App; ws: string }) {
  const st = props.app.state;
  const w = () => st.workspaces[props.ws]!;
  // 选中的、或者有会话开着的展开；用户点过就照用户的
  const [chosen, setChosen] = createSignal<boolean | undefined>(undefined);
  /** 这个工作区在标签页里开着的会话（子 Agent 的对话不算，它不列在侧栏） */
  const mine = createMemo(() => Object.values(st.sessions).filter((s) => s.ws === props.ws && !s.watch));
  const open = () => chosen() ?? (st.selected === props.ws || mine().length > 0 || w().pinned);
  /** 会话：索引里的，加上开着、还没进索引的（新会话发第一条消息之前） */
  const rows = createMemo(() => {
    const listed = new Set(w().sessions.map((x) => x.id));
    const fresh = mine()
      .filter((s) => !listed.has(s.id))
      .map((s) => ({ id: s.id, title: s.title ?? "New session", at: undefined as string | undefined }));
    return [...fresh, ...w().sessions.map((x) => ({ id: x.id, title: x.title, at: x.at }))];
  });
  /** 正看着的会话：子 Agent 的对话算在打开它的会话上 */
  const viewing = () => {
    const s = st.current ? st.sessions[st.current] : undefined;
    return s?.watch ? s.watch.parent : st.current;
  };
  return (
    <div class="workspace">
      <div class={`workspace-row ${st.selected === props.ws && !st.current ? "current" : ""}`} title={w().cwd} onClick={() => setChosen(!open())}>
        {/* 平时是文件夹（展开时是打开的文件夹），指上去换成箭头 */}
        <span class={`twisty ${open() ? "open" : ""}`}>
          <Show when={open()} fallback={<I.folder size={14} class="folder" />}>
            <I.folderOpen size={14} class="folder" />
          </Show>
          <I.collapsed size={14} class="chev" />
        </span>
        <span class="name">
          {displayName(st, props.ws).name}
          <Show when={displayName(st, props.ws).parent}>{(p) => <span class="t-dim parent"> · {p()}</span>}</Show>
        </span>
        <Show when={!open()}>
          <Marks attention={mine().some((s) => s.attention)} busy={mine().some((s) => s.busy)} />
        </Show>
        <Show when={w().process === "failed"}>
          <span class="badge failed" title={`jade is not running: ${w().failure ?? ""}`}>
            <I.error size={13} />
          </span>
        </Show>
        <button
          class="icon-button"
          title="New session in this folder"
          onClick={(e) => {
            e.stopPropagation();
            void props.app.newSession(props.ws);
          }}
        >
          <I.new />
        </button>
        <button
          class="icon-button"
          title="Delete this folder's sessions and remove it from the list"
          onClick={(e) => {
            e.stopPropagation();
            void props.app.deleteFolder(props.ws);
          }}
        >
          <I.remove />
        </button>
      </div>
      <Show when={open()}>
        <div class="sessions">
          <For each={rows()}>
            {(r) => {
              const s = () => st.sessions[r.id];
              return (
                <div
                  class={`session ${viewing() === r.id ? "current" : ""} ${s() ? `open ${phaseOf(s()!)}` : ""}`}
                  title={s() ? PHASE_TITLE[phaseOf(s()!)] : undefined}
                  onClick={() => void props.app.openSession(props.ws, r.id)}
                >
                  <span class="session-title">{s()?.title ?? r.title}</span>
                  <Show when={!s()?.attention && !s()?.busy}>
                    <span class="when t-dim">{ago(r.at)}</span>
                  </Show>
                  {/* 在跑：左边的点在闪，不再加转圈 */}
                  <Marks attention={s()?.attention} />
                  <button
                    class="icon-button"
                    title="Delete this session"
                    onClick={(e) => {
                      e.stopPropagation();
                      void props.app.deleteSession(props.ws, r.id);
                    }}
                  >
                    <I.remove />
                  </button>
                  <Show when={s()}>
                    <button
                      class="icon-button close"
                      title="Close (it can be resumed)"
                      onClick={(e) => {
                        e.stopPropagation();
                        void props.app.closeSession(r.id);
                      }}
                    >
                      <I.close />
                    </button>
                  </Show>
                </div>
              );
            }}
          </For>
          <Show when={rows().length === 0}>
            <div class="session t-dim">No sessions yet</div>
          </Show>
          <Show when={w().more}>
            <button class="link more" onClick={() => void props.app.showMore(props.ws)}>
              Show more
            </button>
          </Show>
        </div>
      </Show>
    </div>
  );
}

function StatusBar(props: { app: App }) {
  const st = props.app.state;
  const s = () => (st.current ? st.sessions[st.current] : undefined);
  const ws = () => s()?.ws ?? st.selected;
  const w = () => (ws() ? st.workspaces[ws()!] : undefined);
  return (
    <footer class="statusbar">
      <Show when={w()?.info?.branch}>
        <span title="Git branch">
          <I.branch /> {w()!.info!.branch}
        </span>
      </Show>
      <Jobs app={props.app} ws={ws()} />
      <span class="spacer" />
      <Show when={s()}>{(x) => <UsageSegments u={x().usage} limit={w()?.model?.contextWindow} />}</Show>
      <For each={Object.values(s()?.status ?? {})}>{(seg) => <span class={seg.tone ? `t-${seg.tone}` : ""}>{seg.text}</span>}</For>
    </footer>
  );
}

/** 0.952 → 95.2%（最多一位小数） */
const percent = (r: number) => `${Math.round(r * 1000) / 10}%`;

/** 状态栏的用量：上下文、输出速度、缓存命中率（同终端界面） */
function UsageSegments(props: { u: UsageInfo; limit?: number }) {
  /** 占上下文窗口的百分比；不知道窗口多大时 undefined */
  const pct = () => (props.u.context !== undefined && props.limit ? Math.round((props.u.context / props.limit) * 100) : undefined);
  const speed = () => props.u.speed;
  const cache = () => props.u.cache;
  // 这一次命中不到一半、又比平均低：缓存多半断了或过期了
  const cacheLow = () => {
    const c = cache();
    return c !== undefined && c.last < 0.5 && c.last < c.avg;
  };
  return (
    <>
      <Show when={props.u.context !== undefined}>
        <span
          class={(pct() ?? 0) >= 80 ? "t-warn" : ""}
          title="Context: the last reply's input plus output, roughly where the next request starts, out of the model's context window"
        >
          ctx {tokens(props.u.context)}
          <Show when={pct() !== undefined}>
            /{tokens(props.limit)} ({pct()}%)
          </Show>
        </span>
      </Show>
      <Show when={speed()}>
        {(v) => (
          <span class="usage-speed" title={v().live ? "Output speed, estimated while the reply streams" : "Output speed of the last reply"}>
            {v().live ? "~" : ""}
            {v().tps >= 100 ? Math.round(v().tps) : v().tps.toFixed(1)} tok/s
          </span>
        )}
      </Show>
      <Show when={cache()}>
        {(c) => (
          <span class={cacheLow() ? "t-warn" : ""} title="Prompt cache hit rate: the last request's, and the average for this model in this session">
            cache {percent(c().last)} (avg {percent(c().avg)})
          </span>
        )}
      </Show>
    </>
  );
}

/** 提示：输入框上方居中的一条小胶囊，最多三条，过一会儿自己消失；鼠标停在上面时不消失，点一下就关 */
function Toasts(props: { app: App }) {
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  const [hover, setHover] = createSignal(false);
  const life = (level: string) => (level === "info" ? 4000 : 8000);
  createEffect(() => {
    const list = props.app.state.toasts;
    const keep = new Set(list.map((t) => t.key));
    for (const [k, timer] of timers) if (!keep.has(k)) (clearTimeout(timer), timers.delete(k));
    if (hover()) return;
    for (const t of list) {
      if (timers.has(t.key)) continue;
      timers.set(
        t.key,
        setTimeout(() => {
          timers.delete(t.key);
          props.app.dismiss(t.key);
        }, life(t.level)),
      );
    }
  });
  // 停在上面：先不走，移开后重新计时
  createEffect(
    on(hover, (h) => {
      if (!h) return;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    }),
  );
  onCleanup(() => timers.forEach(clearTimeout));
  return (
    <div class="toasts" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <For each={props.app.state.toasts.slice(-3)}>
        {(t) => (
          <div class={`toast ${t.level}`} role={t.level === "error" ? "alert" : "status"} onClick={() => props.app.dismiss(t.key)}>
            <Txt t={t.message} />
          </div>
        )}
      </For>
    </div>
  );
}
