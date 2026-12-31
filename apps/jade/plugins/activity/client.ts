// jade/activity 的浏览器一半（decoupling.md 4.2）：概览页的活跃度方块图，原来写在界面里（ui/Overview.tsx）。
// 同 GitHub 的提交图：一列一周，一格一天，颜色越深那天的数越多；几个指标可切换（默认正常完成的轮次），底下几个数。
// 数据经 ctx.call("activity@1", "summary") 取，每次概览页挂上这张卡片时取一次（刚才那个会话的消息算进去）。

import type { WebAPI, WebContext } from "@uncarved/jade-api/web";
import { type ActivityData, type Cell, costOn, daysOf, heatmap, type Metric, metricsOf, moneyText, stats } from "./heatmap.ts";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** 1234 → 1.2K（同界面的写法） */
function shortTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}K`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

const strings = (num: (n: number) => string) => ({
  en: {
    activity: "Activity",
    counting: "Counting your turns…",
    failed: (why: string) => `Couldn't count: ${why}`,
    retry: "Retry",
    lastYear: (text: string) => `${text} in the last year`,
    turns: (n: number) => `${num(n)} turn${n === 1 ? "" : "s"}`,
    messages: (n: number) => `${num(n)} message${n === 1 ? "" : "s"}`,
    tokens: (n: number) => `${shortTokens(n)} token${n === 1 ? "" : "s"}`,
    noActivity: "Nothing",
    noDataYet: "No activity yet",
    noPrices: "No prices set: add one under a model's price in Settings → Models",
    onDate: (date: string) => ` on ${date}`,
    month: (i: number) => MONTHS[i]!,
    mon: "Mon",
    wed: "Wed",
    fri: "Fri",
    tabs: { turns: "Turns", messages: "Messages", tokens: "Tokens", cost: "Cost" } as Record<Metric, string>,
    activeDays: "active days",
    streak: "day streak",
    longest: "longest streak",
    interrupted: "interrupted",
    busiest: "on the busiest day",
    mostExpensive: "on the most expensive day",
    less: "Less",
    more: "More",
  },
  zh: {
    activity: "活跃度",
    counting: "正在统计你的轮次…",
    failed: (why: string) => `统计失败：${why}`,
    retry: "重试",
    lastYear: (text: string) => `过去一年 ${text}`,
    turns: (n: number) => `${num(n)} 个轮次`,
    messages: (n: number) => `${num(n)} 条消息`,
    tokens: (n: number) => `${shortTokens(n)} Token`,
    noActivity: "没有",
    noDataYet: "还没有活动",
    noPrices: "还没有设置单价：在设置 → 模型里给模型填价格",
    onDate: (date: string) => `，${date}`,
    month: (i: number) => `${i + 1}月`,
    mon: "周一",
    wed: "周三",
    fri: "周五",
    tabs: { turns: "轮次", messages: "消息", tokens: "Token", cost: "费用" } as Record<Metric, string>,
    activeDays: "天活跃",
    streak: "天连续使用",
    longest: "天最长连续",
    interrupted: "次中断",
    busiest: "最多的一天",
    mostExpensive: "最贵的一天",
    less: "少",
    more: "多",
  },
});

function h<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, ...children: (Node | string | undefined | false)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  for (const c of children) if (c !== undefined && c !== false) el.append(typeof c === "string" ? document.createTextNode(c) : c);
  return el;
}

/** 上回取到的：回到概览页先画它，再去取新的 */
let lastData: ActivityData | undefined;

function renderCard(root: HTMLElement, ctx: WebContext): () => void {
  let data = lastData;
  /** 这次挂上以后取到了没有 */
  let loaded = false;
  let error: string | undefined;
  /** 正在取：subscribe 来的重取不叠在一起 */
  let loading = false;
  let metric: Metric = "turns";
  let disposed = false;
  let tip: HTMLElement | undefined;
  let scrolled = false;

  const msg = () => {
    const num = (n: number) => n.toLocaleString(ctx.intlLocale);
    const all = strings(num);
    return ctx.locale === "zh" ? all.zh : all.en;
  };
  /** 长日期：英文 "Tue, Dec 8, 2026"，中文 "2026年12月8日周二" */
  const longDate = (d: Date) => d.toLocaleDateString(ctx.intlLocale, { weekday: "short", year: "numeric", month: "short", day: "numeric" });

  const load = async () => {
    error = undefined;
    loading = true;
    draw();
    try {
      // 不为画这张卡片起 jade：概览页随时会挂载，闲置时结束了的 jade 不该因此又起来；jade 起来时（subscribe）再取
      const raw = await ctx.call("activity@1", "summary", [], { start: false });
      if (disposed) return;
      data = lastData = metricsOf(raw);
      loaded = true;
    } catch (e) {
      if (disposed) return;
      // 取过的留着照旧画
      if (data === undefined) error = e instanceof Error ? e.message : String(e);
    } finally {
      loading = false;
    }
    draw();
  };

  const hideTip = () => {
    tip?.remove();
    tip = undefined;
  };
  /** 原生 title 的提示框出在鼠标正下方，会被指针挡住：自己画一个，放在格子上方居中；碰到窗口左右边往里挪，上面放不下放到下面 */
  const showTip = (cell: HTMLElement, count: string, date: string) => {
    hideTip();
    tip = h("div", "heatmap-tip", h("b", undefined, count), msg().onDate(date));
    root.append(tip);
    const r = cell.getBoundingClientRect();
    const gap = 6;
    const w = tip.offsetWidth;
    const ht = tip.offsetHeight;
    tip.style.left = `${Math.max(gap, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - gap))}px`;
    tip.style.top = `${r.top - ht - gap >= gap ? r.top - ht - gap : r.bottom + gap}px`;
  };

  const draw = () => {
    if (disposed) return;
    const m = msg();
    const keepScroll = root.querySelector<HTMLElement>(".heatmap-scroll")?.scrollLeft;
    hideTip();
    root.textContent = "";
    const d: ActivityData = data ?? { messages: {}, turns: {}, interrupted: {}, tokens: {}, costs: {} };
    const days = daysOf(d, metric);
    const numbers = stats(days);
    /** 过去一年的费用按货币合计（stats 只给一个数） */
    const yearCost: Record<string, number> = {};
    for (const [currency, byDay] of Object.entries(d.costs)) {
      const total = stats(byDay).total;
      if (total > 0) yearCost[currency] = total;
    }
    /** 一个数按当前指标写成一句话（cost 看那一天的金额） */
    const label = (n: number, day?: string): string =>
      metric === "cost" ? moneyText(day === undefined ? yearCost : costOn(d, day)) : metric === "messages" ? m.messages(n) : metric === "tokens" ? m.tokens(n) : m.turns(n);

    // 标题和一句总结
    const summary = h("span", "t-dim");
    if (error) {
      const retry = h("button", "link", m.retry);
      retry.addEventListener("click", () => void load());
      summary.append(m.failed(error), " · ", retry);
    } else if (!data) summary.append(ctx.icon("busy", { size: 13, spin: true }), ` ${m.counting}`);
    else if (numbers.total > 0) summary.append(m.lastYear(label(numbers.total)));
    else summary.append(metric === "cost" && stats(d.tokens).total > 0 ? m.noPrices : m.noDataYet);
    root.append(h("div", "overview-card-head", h("span", "set-title", m.activity), summary));

    // 指标
    const tabs = h("div", "segmented overview-metrics");
    for (const k of ["turns", "messages", "tokens", "cost"] as Metric[]) {
      const b = h("button", metric === k ? "on" : "", m.tabs[k]);
      b.addEventListener("click", () => {
        metric = k;
        draw();
      });
      tabs.append(b);
    }
    root.append(tabs);

    // 方块图
    const grid = h("div", "heatmap", h("div", "heatmap-days", h("span"), h("span", undefined, m.mon), h("span"), h("span", undefined, m.wed), h("span"), h("span", undefined, m.fri), h("span")));
    /** 列上的月份：这一列里有某月 1 号时写那个月 */
    const monthOf = (week: Cell[], i: number) => {
      const first = week.find((c) => c.date.getDate() === 1);
      if (first) return m.month(first.date.getMonth());
      return i === 0 ? m.month(week[0]!.date.getMonth()) : "";
    };
    heatmap(days).weeks.forEach((week, i) => {
      const col = h("div", "heatmap-week", h("span", "heatmap-month", monthOf(week, i)));
      for (const c of week) {
        const cell = h("span", `heatmap-cell l${c.level} ${c.future ? "future" : ""}`);
        if (!c.future) {
          cell.addEventListener("mouseenter", () => showTip(cell, c.count ? label(c.count, c.key) : m.noActivity, longDate(c.date)));
          cell.addEventListener("mouseleave", hideTip);
        }
        col.append(cell);
      }
      grid.append(col);
    });
    const scroller = h("div", "heatmap-scroll", grid);
    root.append(scroller);
    // 窄的时候方块图横着滚：第一次停在最右边（最近的几周），之后重画保持原来的位置
    // 马上放好：等下一帧的话先画出一帧停在最左边的
    const place = () => {
      if (disposed) return;
      scroller.scrollLeft = scrolled && keepScroll !== undefined ? keepScroll : scroller.scrollWidth;
      scrolled = true;
    };
    if (scroller.clientWidth) place();
    else requestAnimationFrame(place);

    // 底下几个数和图例
    const stat = (n: number | string, text: string, title?: string) => {
      const s = h("span", undefined, h("b", undefined, String(n)), ` ${text}`);
      if (title) s.title = title;
      return s;
    };
    const interrupted = stats(d.interrupted).total;
    const statsRow = h(
      "div",
      "overview-stats",
      stat(numbers.active, m.activeDays),
      stat(numbers.current, m.streak),
      stat(numbers.longest, m.longest),
      numbers.best && stat(label(numbers.best.count, numbers.best.key), metric === "cost" ? m.mostExpensive : m.busiest, longDate(new Date(`${numbers.best.key}T00:00`))),
      metric === "turns" && interrupted > 0 && stat(interrupted, m.interrupted),
    );
    const legend = h("div", "heatmap-legend", m.less, ...[0, 1, 2, 3, 4].map((l) => h("span", `heatmap-cell l${l}`)), m.more);
    root.append(h("div", "heatmap-foot", statsRow, legend));
  };

  // 换了语言时重画（数据不用重取）；还没取到时（jade 没在运行）jade 起来、重连时再取
  let lastLocale = ctx.locale;
  const unsub = ctx.subscribe(() => {
    if (!loaded && !loading) {
      void load();
      return;
    }
    if (ctx.locale === lastLocale) return;
    lastLocale = ctx.locale;
    draw();
  });

  void load();
  return () => {
    disposed = true;
    hideTip();
    unsub();
  };
}

export default function (web: WebAPI) {
  web.overview({ id: "activity", order: 0, render: renderCard });
}
