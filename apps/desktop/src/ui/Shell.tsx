// 窗口的布局（照 deepseek-harness）：左边侧栏是"工作区 → 会话"，中间是对话和输入框，底下是状态栏。
// 一个工作区都没有时是欢迎页；选中的工作区的 jade 起不来、退出了时说明原因，可以重试。
// 标题栏上是模型和权限模式；子 Agent 的对话是只读的，标题栏上可以回到打开它的会话

import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import type { App } from "../app.ts";
import type { SessionState, WorkspaceState } from "../store.ts";
import { Composer, type Files } from "./Composer.tsx";
import { Conversation } from "./Conversation.tsx";
import { Dialogs } from "./Dialogs.tsx";
import { keySpec } from "../keys.ts";
import { I } from "./icons.tsx";
import { Review } from "./Review.tsx";
import { Jobs, ModelPicker, ModeMenu } from "./Toolbar.tsx";
import { Txt } from "./Txt.tsx";
// 吉祥物：jade 的 logo（apps/jade/assets/logo.svg），应用图标也是从它画的
import mascot from "../../../jade/assets/logo.svg";

/** 外壳（Tauri 一侧）给窗口的：选文件夹、打开文件、图片附件 */
export interface Host {
  pickFolder(): Promise<string | undefined>;
  openFile(cwd: string, path: string): Promise<void>;
  files?: Files;
}


export function Shell(props: { app: App; host: Host }) {
  const a = props.app;
  const st = a.state;
  const choose = async () => {
    const dir = await props.host.pickFolder();
    if (dir) await a.addFolder(dir);
  };
  const session = () => (st.current ? st.sessions[st.current] : undefined);
  const selected = () => (st.selected ? st.workspaces[st.selected] : undefined);

  // 插件的键（keys@1）：现在看的工作区的 jade 登记了的才接
  const onKey = (e: KeyboardEvent) => {
    const spec = keySpec(e);
    const ws = a.currentWs();
    if (!spec || !ws || st.dialogs.length) return;
    if (!st.workspaces[ws]?.keys?.includes(spec)) return;
    e.preventDefault();
    void a.runKey(ws, spec);
  };
  window.addEventListener("keydown", onKey);
  onCleanup(() => window.removeEventListener("keydown", onKey));

  return (
    <div class="shell">
      <Show when={Object.keys(st.workspaces).length > 0} fallback={<Welcome choose={choose} />}>
        <Sidebar app={a} choose={choose} />
        <main>
          <Show
            when={session()}
            fallback={
              <Show
                when={selected()}
                fallback={
                  <div class="empty">
                    <p class="t-dim">Choose a session or a folder on the left.</p>
                  </div>
                }
              >
                {(w) => (
                  <Show when={w().process !== "failed"} fallback={<Failure app={a} ws={st.selected!} w={w()} />}>
                    <Empty app={a} w={w()} files={props.host.files} />
                  </Show>
                )}
              </Show>
            }
          >
            {(s) => (
              <>
                <Header app={a} s={s()} />
                <Conversation app={a} s={s()} />
                <Show when={!s().watch}>
                  <Composer app={a} s={s()} files={props.host.files} />
                </Show>
              </>
            )}
          </Show>
          <StatusBar app={a} />
        </main>
        {/* 审阅跟着它的会话：看别的会话时收起来（还记着） */}
        <Show when={st.review && st.review.session === st.current ? st.review : undefined}>{(r) => <Review app={a} r={r()} openFile={props.host.openFile} />}</Show>
      </Show>
      <Dialogs app={a} />
      <Toasts app={a} />
    </div>
  );
}

/** 标题栏：会话的标题和文件夹，模型和权限模式；子 Agent 的对话是"回到…"和它的说明 */
function Header(props: { app: App; s: SessionState }) {
  const st = props.app.state;
  const titleOf = (id: string) => st.sessions[id]?.title ?? st.workspaces[st.sessions[id]?.ws ?? ""]?.sessions.find((x) => x.id === id)?.title ?? "New session";
  return (
    <header class="title">
      <Show
        when={props.s.watch}
        fallback={
          <>
            <span class="title-text">{titleOf(props.s.id)}</span>
            <span class="t-dim where">{baseName(st.workspaces[props.s.ws]?.cwd ?? "")}</span>
            <span class="spacer" />
            <ModeMenu app={props.app} ws={props.s.ws} />
            <ModelPicker app={props.app} s={props.s} />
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
              <span class="t-dim where">of {titleOf(w().parent)} · read only</span>
              <Show when={running()}>
                <span class="badge busy" title="Working">
                  <I.busy spin />
                </span>
              </Show>
            </>
          );
        }}
      </Show>
    </header>
  );
}

function Welcome(props: { choose: () => void }) {
  return (
    <div class="welcome">
      <img class="logo" src={mascot} alt="" />
      <h1>Jade</h1>
      <p>Open a folder to start working in it.</p>
      <button class="primary" onClick={props.choose}>
        <I.folderAdd /> Open folder…
      </button>
    </div>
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

/** 选中了工作区、没有打开的会话：直接打字就在这里开一个新的 */
function Empty(props: { app: App; w: WorkspaceState; files?: Files }) {
  return (
    <>
      <div class="empty">
        <img class="logo" src={mascot} alt="" />
        <p>What should jade do in {baseName(props.w.cwd)}?</p>
        <Show when={props.w.process === "starting"}>
          <p class="t-dim">
            <I.busy spin /> Starting jade…
          </p>
        </Show>
      </div>
      <Show when={props.w.process === "ready"}>
        <Composer app={props.app} files={props.files} />
      </Show>
    </>
  );
}

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? p;

/** 侧栏上工作区的名字：文件夹名；同名的加上上一层（"project · demo2"） */
function displayName(st: App["state"], ws: string): { name: string; parent?: string } {
  const cwd = st.workspaces[ws]?.cwd ?? ws;
  const name = baseName(cwd);
  const clash = Object.entries(st.workspaces).some(([k, w]) => k !== ws && baseName(w.cwd).toLowerCase() === name.toLowerCase());
  if (!clash) return { name };
  return { name, parent: cwd.replace(/[\\/]+$/, "").split(/[\\/]/).at(-2) };
}

function Sidebar(props: { app: App; choose: () => void }) {
  const st = props.app.state;
  /** 工作区的顺序：用户加的按加的顺序在前，只从索引来的按最近用过排在后面 */
  const order = createMemo(() => {
    const recent = (k: string) => st.workspaces[k]?.sessions[0]?.at ?? "";
    const others = Object.keys(st.workspaces)
      .filter((k) => !st.folders.includes(k))
      .sort((x, y) => recent(y).localeCompare(recent(x)));
    return [...st.folders.filter((k) => st.workspaces[k]), ...others];
  });
  const more = () => Object.values(st.workspaces).some((w) => w.more);
  return (
    <aside class="sidebar">
      <div class="sidebar-head">
        <span class="name">Workspaces</span>
        <button class="link" onClick={props.choose} title="Add a folder">
          <I.folderAdd /> Folder
        </button>
      </div>
      <div class="workspaces">
        <For each={order()}>{(ws) => <Workspace app={props.app} ws={ws} />}</For>
        <Show when={more()}>
          <button class="link more" onClick={() => void props.app.showMore()}>
            Show more sessions
          </button>
        </Show>
      </div>
    </aside>
  );
}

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
        <span class="badge busy" title={typeof props.busy === "string" ? props.busy : "Working"}>
          <I.busy spin />
        </span>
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
      .map((s) => ({ id: s.id, title: s.title ?? "New session" }));
    return [...fresh, ...w().sessions.map((x) => ({ id: x.id, title: x.title }))];
  });
  /** 正看着的会话：子 Agent 的对话算在打开它的会话上 */
  const viewing = () => {
    const s = st.current ? st.sessions[st.current] : undefined;
    return s?.watch ? s.watch.parent : st.current;
  };
  return (
    <div class="workspace">
      <div class={`workspace-row ${st.selected === props.ws && !st.current ? "current" : ""}`} title={w().cwd} onClick={() => props.app.select(props.ws)}>
        <button
          class="twisty"
          onClick={(e) => {
            e.stopPropagation();
            setChosen(!open());
          }}
        >
          <Show when={open()} fallback={<I.collapsed size={14} />}>
            <I.expanded size={14} />
          </Show>
        </button>
        <span class="name">
          {displayName(st, props.ws).name}
          <Show when={displayName(st, props.ws).parent}>{(p) => <span class="t-dim parent"> · {p()}</span>}</Show>
        </span>
        <Show when={!open()}>
          <Marks attention={mine().some((s) => s.attention)} busy={mine().some((s) => s.busy)} />
        </Show>
        <span class={`proc p-${w().process}`} title={`jade: ${w().process}`} />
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
        <Show when={w().pinned}>
          <button
            class="icon-button close"
            title="Remove this folder from the list"
            onClick={(e) => {
              e.stopPropagation();
              void props.app.removeFolder(props.ws);
            }}
          >
            <I.close />
          </button>
        </Show>
      </div>
      <Show when={open()}>
        <div class="sessions">
          <For each={rows()}>
            {(r) => {
              const s = () => st.sessions[r.id];
              return (
                <div class={`session ${viewing() === r.id ? "current" : ""} ${s() ? "open" : ""}`} onClick={() => void props.app.openSession(props.ws, r.id)}>
                  <span class="session-title">{s()?.title ?? r.title}</span>
                  <Marks attention={s()?.attention} busy={s()?.busy} />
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
      <Show when={s()?.busy}>
        <span class="busy">
          <I.busy spin /> {s()!.busy}
        </span>
      </Show>
      <Show when={w()?.info?.branch}>
        <span title="Git branch">
          <I.branch /> {w()!.info!.branch}
        </span>
      </Show>
      <Jobs app={props.app} ws={ws()} />
      <span class="spacer" />
      <For each={Object.values(s()?.status ?? {})}>{(seg) => <span class={seg.tone ? `t-${seg.tone}` : ""}>{seg.text}</span>}</For>
    </footer>
  );
}

const TOAST_ICON = { info: I.info, warning: I.warning, error: I.error } as const;

function Toasts(props: { app: App }) {
  // 普通的提示过一会儿自己消失（原地改写的 notice 也是：从第一次出现算）；警告和错误要点掉
  const timed = new Set<number>();
  createEffect(() => {
    for (const t of props.app.state.toasts) {
      if (t.level !== "info" || timed.has(t.key)) continue;
      timed.add(t.key);
      setTimeout(() => props.app.dismiss(t.key), 6000);
    }
  });
  return (
    <div class="toasts">
      <For each={props.app.state.toasts}>
        {(t) => {
          const Icon = TOAST_ICON[t.level as keyof typeof TOAST_ICON] ?? I.info;
          return (
            <div class={`toast ${t.level}`} onClick={() => props.app.dismiss(t.key)}>
              <Icon />
              <span>
                <Txt t={t.message} />
              </span>
            </div>
          );
        }}
      </For>
    </div>
  );
}
