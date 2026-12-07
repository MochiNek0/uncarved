// 窗口的布局（照 deepseek-harness）：左边侧栏是工作区和它的会话，中间是对话和输入框，底下是状态栏。
// 还没选文件夹时是欢迎页；jade 起不来、退出了时说明原因，可以重试。

import { createEffect, createMemo, For, Show } from "solid-js";
import type { App } from "../app.ts";
import { Composer } from "./Composer.tsx";
import { Conversation } from "./Conversation.tsx";
import { Dialogs } from "./Dialogs.tsx";
import { Txt } from "./Txt.tsx";
// 吉祥物：jade 的 logo（apps/jade/assets/logo.svg），应用图标也是从它画的
import mascot from "../../../jade/assets/logo.svg";

export function Shell(props: { app: App; pickFolder: () => Promise<string | undefined> }) {
  const a = props.app;
  const st = a.state;
  const choose = async () => {
    const dir = await props.pickFolder();
    if (dir) await a.openFolder(dir);
  };
  return (
    <div class="shell">
      <Show when={st.cwd} fallback={<Welcome choose={choose} />}>
        <Sidebar app={a} choose={choose} />
        <main>
          <Show when={!st.failure} fallback={<Failure app={a} choose={choose} />}>
            <Show when={st.current ? st.sessions[st.current] : undefined} fallback={<Empty app={a} />}>
              {(s) => (
                <>
                  <header class="title">{s().title ?? a.state.list.find((x) => x.id === s().id)?.title ?? "New session"}</header>
                  <Conversation app={a} s={s()} />
                  <Composer app={a} s={s()} />
                </>
              )}
            </Show>
          </Show>
          <StatusBar app={a} />
        </main>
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

function Failure(props: { app: App; choose: () => void }) {
  return (
    <div class="failure">
      <h2>jade is not running</h2>
      <pre>{props.app.state.failure}</pre>
      <div class="row">
        <button class="primary" onClick={() => props.app.state.cwd && props.app.openFolder(props.app.state.cwd)}>
          Try again
        </button>
        <button onClick={props.choose}>Open another folder…</button>
      </div>
    </div>
  );
}

/** 没有打开的会话：直接打字就开一个新的 */
function Empty(props: { app: App }) {
  return (
    <>
      <div class="empty">
        <img class="logo" src={mascot} alt="" />
        <p>What should jade do in {baseName(props.app.state.cwd ?? "")}?</p>
      </div>
      <Show when={props.app.state.info}>
        <Composer app={props.app} />
      </Show>
    </>
  );
}

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? p;

function Sidebar(props: { app: App; choose: () => void }) {
  const st = props.app.state;
  /** 侧栏：会话索引里的，加上开着、还没进索引的（新会话发第一条消息之前） */
  const rows = createMemo(() => {
    const listed = new Set(st.list.map((x) => x.id));
    const fresh = Object.values(st.sessions)
      .filter((s) => !listed.has(s.id))
      .map((s) => ({ id: s.id, title: s.title ?? "New session" }));
    return [...fresh, ...st.list.map((x) => ({ id: x.id, title: x.title }))];
  });
  return (
    <aside class="sidebar">
      <div class="workspace" title={st.cwd}>
        <span class="name">{baseName(st.cwd ?? "")}</span>
        <button class="link" onClick={props.choose} title="Open another folder">
          ⇄
        </button>
      </div>
      <button class="new" disabled={!st.info} onClick={() => void props.app.newSession()}>
        + New session
      </button>
      <div class="sessions">
        <For each={rows()}>
          {(r) => {
            const s = () => st.sessions[r.id];
            return (
              <div class={`session ${st.current === r.id ? "current" : ""} ${s() ? "open" : ""}`} onClick={() => void props.app.openSession(r.id)}>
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
                    class="close"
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
      </div>
    </aside>
  );
}

function StatusBar(props: { app: App }) {
  const st = props.app.state;
  const s = () => (st.current ? st.sessions[st.current] : undefined);
  return (
    <footer class="statusbar">
      <Show when={s()?.busy}>
        <span class="busy">◌ {s()!.busy}</span>
      </Show>
      <Show when={st.model}>
        <span title="Model">{st.model!.model}</span>
      </Show>
      <Show when={st.mode}>
        <span title="Permission mode">{st.mode}</span>
      </Show>
      <Show when={st.info?.branch}>
        <span title="Git branch">⎇ {st.info!.branch}</span>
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
