// 没选文件夹时中间的页：活跃度的方块图（同 GitHub 的提交图：一列一周，一格一天，颜色越深那天发的消息越多），
// 几个数字，和最近用过的文件夹；选一个文件夹（或加一个）之后才有输入框。数据来自 jade 的 activity（全部目录的会话日志）

import { createEffect, createMemo, createSignal, For, onMount, Show } from "solid-js";
import type { App } from "../app.ts";
import { ago } from "../format.ts";
import { heatmap, stats } from "../activity.ts";
import { shownWorkspaces } from "../store.ts";
import { I } from "./icons.tsx";
// 吉祥物：jade 的 logo（apps/jade/assets/logo.svg）
import mascot from "../../../jade/assets/logo.svg";

/** 最近用过的文件夹列几个 */
const RECENT = 6;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
const longDate = (d: Date) => d.toLocaleDateString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric" });
const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? p;
const parentOf = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).slice(0, -1).join("\\") || p;

export function Overview(props: { app: App; choose: () => void }) {
  const st = props.app.state;
  // jade 起来之前 boot 已经在取；之后每次回到这页再取一次（刚才那个会话的消息算进去）
  onMount(() => void props.app.loadActivity());
  const map = createMemo(() => heatmap(st.activity ?? {}));
  const numbers = createMemo(() => stats(st.activity ?? {}));
  /** 列上的月份：这一列里有某月 1 号时写那个月 */
  const monthOf = (week: { date: Date }[], i: number) => {
    const first = week.find((c) => c.date.getDate() === 1);
    if (first) return MONTHS[first.date.getMonth()];
    return i === 0 ? MONTHS[week[0]!.date.getMonth()] : "";
  };
  const recent = createMemo(() =>
    shownWorkspaces(st)
      .map((k) => ({ key: k, w: st.workspaces[k]! }))
      .slice(0, RECENT),
  );
  const [tip, setTip] = createSignal<{ count: string; date: string; x: number; y: number; bottom: number }>();
  /** 气泡放在格子上方居中；碰到窗口左右边就往里挪，上面放不下就放到格子下面 */
  const placeTip = (el: HTMLDivElement) => {
    const t = tip();
    if (!t) return;
    const gap = 6;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    el.style.left = `${Math.max(gap, Math.min(t.x - w / 2, window.innerWidth - w - gap))}px`;
    el.style.top = `${t.y - h - gap >= gap ? t.y - h - gap : t.bottom + gap}px`;
  };
  let scroller: HTMLDivElement | undefined;
  // 窄的时候方块图横着滚：先停在最右边（最近的几周）
  onMount(() => requestAnimationFrame(() => scroller && (scroller.scrollLeft = scroller.scrollWidth)));

  return (
    <div class="overview">
      <div class="overview-inner">
        <div class="overview-hello">
          <img class="logo" src={mascot} alt="" />
          <div>
            <h1>Welcome back</h1>
            <p class="t-dim">Pick a folder to start a session in it.</p>
          </div>
        </div>

        <section class="overview-card">
          <div class="overview-card-head">
            <span class="set-title">Activity</span>
            <span class="t-dim">
              <Show when={st.activity} fallback={<><I.busy spin size={13} /> Counting your messages…</>}>
                {plural(numbers().total, "message")} in the last year
              </Show>
            </span>
          </div>
          <div class="heatmap-scroll" ref={scroller}>
            <div class="heatmap">
              <div class="heatmap-days">
                <span />
                <span>Mon</span>
                <span />
                <span>Wed</span>
                <span />
                <span>Fri</span>
                <span />
              </div>
              <For each={map().weeks}>
                {(week, i) => (
                  <div class="heatmap-week">
                    <span class="heatmap-month">{monthOf(week, i())}</span>
                    <For each={week}>
                      {(c) => (
                        <span
                          class={`heatmap-cell l${c.level} ${c.future ? "future" : ""}`}
                          onMouseEnter={(e) => {
                            if (c.future) return;
                            const r = e.currentTarget.getBoundingClientRect();
                            setTip({ count: c.count ? plural(c.count, "message") : "No messages", date: longDate(c.date), x: r.left + r.width / 2, y: r.top, bottom: r.bottom });
                          }}
                          onMouseLeave={() => setTip()}
                        />
                      )}
                    </For>
                  </div>
                )}
              </For>
            </div>
          </div>
          {/* 原生 title 的提示框出在鼠标正下方，会被指针挡住：自己画一个，放在格子上方 */}
          <Show when={tip()}>
            {(t) => (
              <div
                class="heatmap-tip"
                ref={(el) => createEffect(() => (t(), placeTip(el)))}
              >
                <b>{t().count}</b> on {t().date}
              </div>
            )}
          </Show>
          <div class="heatmap-foot">
            <div class="overview-stats">
              <span>
                <b>{numbers().active}</b> active days
              </span>
              <span>
                <b>{numbers().current}</b> day streak
              </span>
              <span>
                <b>{numbers().longest}</b> longest streak
              </span>
              <Show when={numbers().best}>
                {(b) => (
                  <span title={longDate(new Date(`${b().key}T00:00`))}>
                    <b>{b().count}</b> on the busiest day
                  </span>
                )}
              </Show>
            </div>
            <div class="heatmap-legend">
              Less
              <For each={[0, 1, 2, 3, 4]}>{(l) => <span class={`heatmap-cell l${l}`} />}</For>
              More
            </div>
          </div>
        </section>

        <section class="overview-card">
          <div class="overview-card-head">
            <span class="set-title">Folders</span>
            <button class="primary small" onClick={props.choose}>
              <I.folderAdd size={14} /> Choose a folder…
            </button>
          </div>
          <Show
            when={recent().length}
            fallback={
              <Show when={!st.listing} fallback={<div class="t-dim set-loading"><I.busy spin /> Loading</div>}>
                <div class="set-empty">
                  <I.folderOpen size={20} />
                  <div>No folders yet</div>
                  <div class="set-row-hint">Choose the folder of a project: jade works in it and keeps its sessions under it.</div>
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
                      {r.w.sessions.length ? `${r.w.more ? `${r.w.sessions.length}+` : r.w.sessions.length} session${r.w.sessions.length === 1 && !r.w.more ? "" : "s"} · ${ago(r.w.sessions[0]!.at)}` : "no sessions yet"}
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
