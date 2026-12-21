// 没选文件夹时中间的页：活跃度的方块图（同 GitHub 的提交图：一列一周，一格一天，颜色越深那天的数越多），
// 几个指标可切换（默认正常完成的轮次），几个数字，和最近用过的文件夹；选一个文件夹（或加一个）之后才有输入框。
// 数据来自 jade 的 activity（全部目录的会话日志）

import { createEffect, createMemo, createSignal, For, onMount, Show } from "solid-js";
import type { App } from "../app.ts";
import { ago, tokens as shortTokens } from "../format.ts";
import { type ActivityData, costOn, type Metric, daysOf, heatmap, moneyText, stats } from "../activity.ts";
import { intlLocale, locale, messages } from "../i18n.ts";
import { resolveText, slots } from "../slots.ts";
import { shownWorkspaces } from "../store.ts";
import { I } from "./icons.tsx";
import { createWebContext, SlotMount } from "./Slots.tsx";
// 吉祥物：jade 的 logo（apps/jade/assets/logo.svg）
import mascot from "../../../assets/logo.svg";

/** 最近用过的文件夹列几个 */
const RECENT = 6;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const num = (n: number) => n.toLocaleString(intlLocale());

const m = messages(
  {
    welcome: "Welcome back",
    pickFolder: "Pick a folder to start a session in it.",
    activity: "Activity",
    counting: "Counting your turns…",
    lastYear: (text: string) => `${text} in the last year`,
    turns: (n: number) => `${num(n)} turn${n === 1 ? "" : "s"}`,
    messages: (n: number) => `${num(n)} message${n === 1 ? "" : "s"}`,
    tokens: (n: number) => `${shortTokens(n)} token${n === 1 ? "" : "s"}`,
    cost: (text: string) => text,
    noActivity: "Nothing",
    noDataYet: "No activity yet",
    noPrices: "No prices set: add one under a model's price in Settings → Models",
    onDate: (date: string) => ` on ${date}`,
    month: (i: number) => MONTHS[i]!,
    mon: "Mon",
    wed: "Wed",
    fri: "Fri",
    tabTurns: "Turns",
    tabMessages: "Messages",
    tabTokens: "Tokens",
    tabCost: "Cost",
    activeDays: "active days",
    streak: "day streak",
    longest: "longest streak",
    interrupted: "interrupted",
    busiest: "on the busiest day",
    mostExpensive: "on the most expensive day",
    less: "Less",
    more: "More",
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
    activity: "活跃度",
    counting: "正在统计你的轮次…",
    lastYear: (text) => `过去一年 ${text}`,
    turns: (n) => `${num(n)} 个轮次`,
    messages: (n) => `${num(n)} 条消息`,
    tokens: (n) => `${shortTokens(n)} Token`,
    cost: (text) => text,
    noActivity: "没有",
    noDataYet: "还没有活动",
    noPrices: "还没有设置单价：在设置 → 模型里给模型填价格",
    onDate: (date) => `，${date}`,
    month: (i) => `${i + 1}月`,
    mon: "周一",
    wed: "周三",
    fri: "周五",
    tabTurns: "轮次",
    tabMessages: "消息",
    tabTokens: "Token",
    tabCost: "费用",
    activeDays: "天活跃",
    streak: "天连续使用",
    longest: "天最长连续",
    interrupted: "次中断",
    busiest: "最多的一天",
    mostExpensive: "最贵的一天",
    less: "少",
    more: "多",
    folders: "文件夹",
    choose: "选择文件夹…",
    loading: "正在加载",
    noFolders: "还没有文件夹",
    noFoldersHint: "选一个项目的文件夹：jade 在里面工作，会话也存在它下面。",
    sessions: (n, more) => `${more ? `${n}+` : n} 个会话`,
    noSessions: "还没有会话",
  },
);

/** 长日期：英文 "Tue, Dec 8, 2026"，中文 "2026年12月8日周二" */
const longDate = (d: Date) => d.toLocaleDateString(intlLocale(), { weekday: "short", year: "numeric", month: "short", day: "numeric" });
const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? p;
const parentOf = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).slice(0, -1).join("\\") || p;

const EMPTY: ActivityData = { messages: {}, turns: {}, interrupted: {}, tokens: {}, costs: {} };

export function Overview(props: { app: App; choose: () => void }) {
  const st = props.app.state;
  // jade 起来之前 boot 已经在取；之后每次回到这页再取一次（刚才那个会话的消息算进去）
  onMount(() => void props.app.loadActivity());
  const data = createMemo(() => st.activity ?? EMPTY);
  const [metric, setMetric] = createSignal<Metric>("turns");
  const days = createMemo(() => daysOf(data(), metric()));
  const map = createMemo(() => heatmap(days()));
  const numbers = createMemo(() => stats(days()));
  /** 过去一年的费用按货币合计（stats 只给一个数） */
  const yearCost = createMemo(() => {
    const out: Record<string, number> = {};
    for (const [currency, byDay] of Object.entries(data().costs)) {
      const total = stats(byDay).total;
      if (total > 0) out[currency] = total;
    }
    return out;
  });
  const interrupted = createMemo(() => stats(data().interrupted).total);
  /** 一个数按当前指标写成一句话（cost 看那一天的金额） */
  const label = (n: number, day?: string): string => {
    switch (metric()) {
      case "cost":
        return m().cost(day === undefined ? moneyText(yearCost()) : moneyText(costOn(data(), day)));
      case "messages":
        return m().messages(n);
      case "tokens":
        return m().tokens(n);
      default:
        return m().turns(n);
    }
  };
  /** 列上的月份：这一列里有某月 1 号时写那个月 */
  const monthOf = (week: { date: Date }[], i: number) => {
    const first = week.find((c) => c.date.getDate() === 1);
    if (first) return m().month(first.date.getMonth());
    return i === 0 ? m().month(week[0]!.date.getMonth()) : "";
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
            <h1>{m().welcome}</h1>
            <p class="t-dim">{m().pickFolder}</p>
          </div>
        </div>

        <section class="overview-card">
          <div class="overview-card-head">
            <span class="set-title">{m().activity}</span>
            <span class="t-dim">
              <Show when={st.activity} fallback={<><I.busy spin size={13} /> {m().counting}</>}>
                <Show when={numbers().total > 0} fallback={metric() === "cost" && stats(data().tokens).total > 0 ? m().noPrices : m().noDataYet}>
                  {m().lastYear(label(numbers().total))}
                </Show>
              </Show>
            </span>
          </div>
          <div class="segmented overview-metrics">
            <button classList={{ on: metric() === "turns" }} onClick={() => { setTip(); setMetric("turns"); }}>
              {m().tabTurns}
            </button>
            <button classList={{ on: metric() === "messages" }} onClick={() => { setTip(); setMetric("messages"); }}>
              {m().tabMessages}
            </button>
            <button classList={{ on: metric() === "tokens" }} onClick={() => { setTip(); setMetric("tokens"); }}>
              {m().tabTokens}
            </button>
            <button classList={{ on: metric() === "cost" }} onClick={() => { setTip(); setMetric("cost"); }}>
              {m().tabCost}
            </button>
          </div>
          <div class="heatmap-scroll" ref={scroller}>
            <div class="heatmap">
              <div class="heatmap-days">
                <span />
                <span>{m().mon}</span>
                <span />
                <span>{m().wed}</span>
                <span />
                <span>{m().fri}</span>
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
                            setTip({ count: c.count ? label(c.count, c.key) : m().noActivity, date: longDate(c.date), x: r.left + r.width / 2, y: r.top, bottom: r.bottom });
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
                <b>{t().count}</b>
                {m().onDate(t().date)}
              </div>
            )}
          </Show>
          <div class="heatmap-foot">
            <div class="overview-stats">
              <span>
                <b>{numbers().active}</b> {m().activeDays}
              </span>
              <span>
                <b>{numbers().current}</b> {m().streak}
              </span>
              <span>
                <b>{numbers().longest}</b> {m().longest}
              </span>
              <Show when={numbers().best}>
                {(b) => (
                  <span title={longDate(new Date(`${b().key}T00:00`))}>
                    <b>{label(b().count, b().key)}</b> {m()[metric() === "cost" ? "mostExpensive" : "busiest"]}
                  </span>
                )}
              </Show>
              <Show when={metric() === "turns" && interrupted() > 0}>
                <span>
                  <b>{interrupted()}</b> {m().interrupted}
                </span>
              </Show>
            </div>
            <div class="heatmap-legend">
              {m().less}
              <For each={[0, 1, 2, 3, 4]}>{(l) => <span class={`heatmap-cell l${l}`} />}</For>
              {m().more}
            </div>
          </div>
        </section>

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

        {/* 插件注册的概览页自定义卡片（overview 插槽） */}
        <For each={slots.overview()}>
          {(card) => (
            <section class="overview-card overview-slot">
              <Show when={card.title}>
                <div class="overview-card-head">
                  <span class="set-title">{resolveText(card.title!, locale())}</span>
                </div>
              </Show>
              <SlotMount
                plugin={card.plugin}
                key={`${card.plugin}:${card.id}`}
                context={() => createWebContext(props.app, card.plugin)}
                render={(el, ctx) => card.render(el, ctx)}
              />
            </section>
          )}
        </For>
      </div>
    </div>
  );
}
