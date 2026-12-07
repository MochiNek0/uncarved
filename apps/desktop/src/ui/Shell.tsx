// 窗口的布局（照 deepseek-harness）：左边侧栏是"工作区 → 会话"，中间是对话和输入框，底下是状态栏。
// 一个工作区都没有时是欢迎页；选中的工作区的 jade 起不来、退出了时说明原因，可以重试。

import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { App } from "../app.ts";
import type { WorkspaceState } from "../store.ts";
import { Composer } from "./Composer.tsx";
import { Conversation } from "./Conversation.tsx";
import { Dialogs } from "./Dialogs.tsx";
import { Review } from "./Review.tsx";
import { Txt } from "./Txt.tsx";
// 吉祥物：jade 的 logo（apps/jade/assets/logo.svg），应用图标也是从它画的
import mascot from "../../../jade/assets/logo.svg";

export function Shell(props: { app: App; pickFolder: () => Promise<string | undefined>; openFile: (cwd: string, path: string) => Promise<void> }) {
  const a = props.app;
  const st = a.state;
  const choose = async () => {
    const dir = await props.pickFolder();
    if (dir) await a.addFolder(dir);
  };
  const session = () => (st.current ? st.sessions[st.current] : undefined);
  const selected = () => (st.selected ? st.workspaces[st.selected] : undefined);
  return (
    <div class="shell">
      <Show when={Object.keys(st.workspaces).length > 0} fallback={<Welcome choose={choose} />}>
        <Sidebar app={a} choose={choose} />
        <main>
          <Show
            when={session()}
            fallback={
              <Show when={selected()} fallback={<div class="empty"><p class="t-dim">Choose a session or a folder on the left.</p></div>}>
                {(w) => (
                  <Show when={w().process !== "failed"} fallback={<Failure app={a} ws={st.selected!} w={w()} />}>
                    <Empty app={a} w={w()} />
                  </Show>
                )}
              </Show>
            }
          >
            {(s) => (
              <>
                <header class="title">
                  <span>{s().title ?? st.workspaces[s().ws]?.sessions.find((x) => x.id === s().id)?.title ?? "New session"}</span>
                  <span class="t-dim where">{baseName(st.workspaces[s().ws]?.cwd ?? "")}</span>
                </header>
                <Conversation app={a} s={s()} />
                <Composer app={a} s={s()} />
              </>
            )}
          </Show>
          <StatusBar app={a} />
        </main>
        {/* 审阅跟着它的会话：看别的会话时收起来（还记着） */}
        <Show when={st.review && st.review.session === st.current ? st.review : undefined}>{(r) => <Review app={a} r={r()} openFile={props.openFile} />}</Show>
      </Show>
      <Dialogs app={a} />
      <Toasts app={a} />
    </div>
  );
}

function Welcome(props: { choose: () => void }) {
  return (
    <div class="welcome">
      <img class="logo" src={mascot} alt="" />
      <h1>Jade</h1>
      <p>Open a folder to start working in it.</p>
      <button class="primary" onClick={props.choose}>
        Open folder…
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
function Empty(props: { app: App; w: WorkspaceState }) {
  return (
    <>
      <div class="empty">
        <img class="logo" src={mascot} alt="" />
        <p>What should jade do in {baseName(props.w.cwd)}?</p>
        <Show when={props.w.process === "starting"}>
          <p class="t-dim">Starting jade…</p>
        </Show>
      </div>
      <Show when={props.w.process === "ready"}>
        <Composer app={props.app} />
      </Show>
    </>
  );
}

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? p;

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
          + Folder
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

function Workspace(props: { app: App; ws: string }) {
  const st = props.app.state;
  const w = () => st.workspaces[props.ws]!;
  // 选中的、或者有会话开着的展开；用户点过就照用户的
  const [chosen, setChosen] = createSignal<boolean | undefined>(undefined);
  const mine = createMemo(() => Object.values(st.sessions).filter((s) => s.ws === props.ws));
  const open = () => chosen() ?? (st.selected === props.ws || mine().length > 0 || w().pinned);
  /** 会话：索引里的，加上开着、还没进索引的（新会话发第一条消息之前） */
  const rows = createMemo(() => {
    const listed = new Set(w().sessions.map((x) => x.id));
    const fresh = mine()
      .filter((s) => !listed.has(s.id))
      .map((s) => ({ id: s.id, title: s.title ?? "New session" }));
    return [...fresh, ...w().sessions.map((x) => ({ id: x.id, title: x.title }))];
  });
  const attention = () => mine().some((s) => s.attention);
  const busy = () => mine().some((s) => s.busy);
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
          {open() ? "▾" : "▸"}
        </button>
        <span class="name">{baseName(w().cwd)}</span>
        <Show when={!open() && attention()}>
          <span class="badge attention" title="Waiting for your answer">
            ●
          </span>
        </Show>
        <Show when={!open() && !attention() && busy()}>
          <span class="badge busy" title="Working">
            ◌
          </span>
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
          +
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
            ×
          </button>
        </Show>
      </div>
      <Show when={open()}>
        <div class="sessions">
          <For each={rows()}>
            {(r) => {
              const s = () => st.sessions[r.id];
              return (
                <div class={`session ${st.current === r.id ? "current" : ""} ${s() ? "open" : ""}`} onClick={() => void props.app.openSession(props.ws, r.id)}>
                  <span class="session-title">{s()?.title ?? r.title}</span>
                  <Show when={s()?.attention}>
                    <span class="badge attention" title="Waiting for your answer">
                      ●
                    </span>
                  </Show>
                  <Show when={!s()?.attention && s()?.busy}>
                    <span class="badge busy" title={s()?.busy}>
                      ◌
                    </span>
                  </Show>
                  <Show when={s()}>
                    <button
                      class="icon-button close"
                      title="Close (it can be resumed)"
                      onClick={(e) => {
                        e.stopPropagation();
                        void props.app.closeSession(r.id);
                      }}
                    >
                      ×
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
  const w = () => {
    const ws = s()?.ws ?? st.selected;
    return ws ? st.workspaces[ws] : undefined;
  };
  return (
    <footer class="statusbar">
      <Show when={s()?.busy}>
        <span class="busy">◌ {s()!.busy}</span>
      </Show>
      <Show when={w()?.model}>
        <span title="Model">{w()!.model!.model}</span>
      </Show>
      <Show when={w()?.mode}>
        <span title="Permission mode">{w()!.mode}</span>
      </Show>
      <Show when={w()?.info?.branch}>
        <span title="Git branch">⎇ {w()!.info!.branch}</span>
      </Show>
      <span class="spacer" />
      <For each={Object.values(s()?.status ?? {})}>{(seg) => <span class={seg.tone ? `t-${seg.tone}` : ""}>{seg.text}</span>}</For>
    </footer>
  );
}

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
        {(t) => (
          <div class={`toast ${t.level}`} onClick={() => props.app.dismiss(t.key)}>
            <Txt t={t.message} />
          </div>
        )}
      </For>
    </div>
  );
}
