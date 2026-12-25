// 没选文件夹时中间的页：问候、插件登记的卡片（overview 插槽，例如 jade/activity 的活跃度方块图）和最近用过的文件夹；
// 选一个文件夹（或加一个）之后才有输入框。

import { createMemo, For, Show } from "solid-js";
import type { App } from "../app.ts";
import { ago } from "../format.ts";
import { locale, messages } from "../i18n.ts";
import { resolveText, slots } from "../slots.ts";
import { reuse } from "../steps.ts";
import { shownWorkspaces, type WorkspaceState } from "../store.ts";
import { I } from "./icons.tsx";
import { createWebContext, SlotMount } from "./Slots.tsx";
// 吉祥物：jade 的 logo（apps/jade/assets/logo.svg）
import mascot from "../../../assets/logo.svg";

/** 最近用过的文件夹列几个 */
const RECENT = 6;

const m = messages(
  {
    welcome: "Welcome back",
    pickFolder: "Pick a folder to start a session in it.",
    folders: "Folders",
    choose: "Choose a folder…",
    loading: "Loading",
    noFolders: "No folders yet",
    noFoldersHint: "Choose the folder of a project: jade works in it and keeps its sessions under it.",
    sessions: (n: number, more: boolean) => `${more ? `${n}+` : n} session${n === 1 && !more ? "" : "s"}`,
    noSessions: "no sessions yet",
  },
  {
    welcome: "欢迎回来",
    pickFolder: "选一个文件夹，在里面开始会话。",
    folders: "文件夹",
    choose: "选择文件夹…",
    loading: "正在加载",
    noFolders: "还没有文件夹",
    noFoldersHint: "选一个项目的文件夹：jade 在里面工作，会话也存在它下面。",
    sessions: (n, more) => `${more ? `${n}+` : n} 个会话`,
    noSessions: "还没有会话",
  },
);

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? p;
const parentOf = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).slice(0, -1).join("\\") || p;

export function Overview(props: { app: App; choose: () => void }) {
  const st = props.app.state;
  const recent = createMemo<{ key: string; w: WorkspaceState }[]>(
    (prev) =>
      reuse(
        prev,
        shownWorkspaces(st)
          .slice(0, RECENT)
          .map((k) => ({ key: k, w: st.workspaces[k]! })),
        (r) => r.key,
        (a, b) => a.w === b.w,
      ),
    [],
  );

  return (
    <div class="overview">
      <div class="overview-inner">
        <div class="overview-hello">
          <img class="logo" src={mascot} alt="" />
          <div>
            <h1>{m().welcome}</h1>
            <p class="t-dim">{m().pickFolder}</p>
          </div>
        </div>

        {/* 插件登记的卡片（overview 插槽，按 order 排），排在文件夹前面 */}
        <For each={slots.overview()}>
          {(card) => (
            <section class="overview-card overview-slot">
              <Show when={card.title}>
                <div class="overview-card-head">
                  <span class="set-title">{resolveText(card.title!, locale())}</span>
                </div>
              </Show>
              <SlotMount
                class="overview-slot-body"
                plugin={card.plugin}
                key={`${card.plugin}:${card.id}`}
                context={() => createWebContext(props.app, card.plugin)}
                render={(el, ctx) => card.render(el, ctx)}
              />
            </section>
          )}
        </For>

        <section class="overview-card">
          <div class="overview-card-head">
            <span class="set-title">{m().folders}</span>
            <button class="primary small" onClick={props.choose}>
              <I.folderAdd size={14} /> {m().choose}
            </button>
          </div>
          <Show
            when={recent().length}
            fallback={
              <Show when={!st.listing} fallback={<div class="t-dim set-loading"><I.busy spin /> {m().loading}</div>}>
                <div class="set-empty">
                  <I.folderOpen size={20} />
                  <div>{m().noFolders}</div>
                  <div class="set-row-hint">{m().noFoldersHint}</div>
                </div>
              </Show>
            }
          >
            <div class="list-card">
              <For each={recent()}>
                {(r) => (
                  <button class="folder-pick" onClick={() => props.app.select(r.key)} title={r.w.cwd}>
                    <I.folder size={16} />
                    <span class="folder-pick-text">
                      <span class="folder-pick-name">{baseName(r.w.cwd)}</span>
                      <span class="set-row-hint">{parentOf(r.w.cwd)}</span>
                    </span>
                    <span class="t-dim folder-pick-meta">
                      {r.w.sessions.length ? `${m().sessions(r.w.sessions.length, !!r.w.more)} · ${ago(r.w.sessions[0]!.at)}` : m().noSessions}
                    </span>
                    <I.collapsed size={14} class="chev" />
                  </button>
                )}
              </For>
            </div>
          </Show>
        </section>

      </div>
    </div>
  );
}
