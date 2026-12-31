// jade/trace 的浏览器一半（decoupling.md 4.2）：会话视图插槽里的"轨迹"，原来是界面里的 ui/Trace.tsx。
// 照 deepseek-harness 的 Trajectory，简化：按轮分组，照日志顺序列出每次请求、它回来的思考、文字、工具调用，
// 和插件记的事件；每行有开始时间、用时、token。点一行在右边看它完整的输入、输出（trace@1.details）。
// 停在底部时跟着新的步骤往下走，往上翻了就不跟。样式用宿主的 trace-*、inspector 类。

import type { WebAPI, WebContext } from "@uncarved/jade-api/web";
import { type Filter, matches, PROBLEM, putSteps, type TraceState } from "./steps.ts";
import type { Step, StepDetails, TraceUpdate } from "./types.ts";

const EN = {
  title: "Trace",
  hint: "Every step jade took: requests, tool calls, timings and tokens",
  all: "All",
  model: "Model",
  tools: "Tools",
  problems: "Problems",
  inOut: (i: string, o: string) => `${i} in · ${o} out`,
  requests: (n: number) => `${n} request${n > 1 ? "s" : ""}`,
  totals: (req: number, tools: number, i: string, o: string) => `${req} requests · ${tools} tool calls · ${i} in · ${o} out`,
  searchSteps: "Search steps",
  onlyRecent: "Only the most recent steps are shown.",
  loading: "Loading",
  failed: (why: string) => `Couldn't read the trace: ${why}`,
  noMatch: "No steps match.",
  beforeFirst: "Before the first message",
  turn: (n: number) => `Turn ${n}`,
  started: "Started",
  duration: "Duration",
  inputTokens: "Input tokens",
  outputTokens: "Output tokens",
  cacheRead: "Cache read",
  cacheWrite: "Cache write",
  stopReason: "Stop reason",
  decidedBy: "Decided by",
  state: "State",
  states: { running: "running", awaiting: "awaiting", done: "done", error: "error", denied: "denied", interrupted: "interrupted" } as Record<string, string>,
  subagent: "Sub-agent",
  close: "Close (Esc)",
  prompt: "Prompt",
  input: "Input",
  changes: "Changes",
  output: "Output",
  copied: "Copied",
  copy: "Copy",
};
const ZH: typeof EN = {
  title: "轨迹",
  hint: "jade 走的每一步：请求、工具调用、耗时和 token",
  all: "全部",
  model: "模型",
  tools: "工具",
  problems: "问题",
  inOut: (i, o) => `输入 ${i} · 输出 ${o}`,
  requests: (n) => `${n} 次请求`,
  totals: (req, tools, i, o) => `${req} 次请求 · ${tools} 次工具调用 · 输入 ${i} · 输出 ${o}`,
  searchSteps: "搜索步骤",
  onlyRecent: "只显示最近的步骤。",
  loading: "正在加载",
  failed: (why) => `读不出轨迹：${why}`,
  noMatch: "没有匹配的步骤。",
  beforeFirst: "第一条消息之前",
  turn: (n) => `第 ${n} 轮`,
  started: "开始",
  duration: "用时",
  inputTokens: "输入 token",
  outputTokens: "输出 token",
  cacheRead: "缓存读取",
  cacheWrite: "缓存写入",
  stopReason: "停止原因",
  decidedBy: "决定者",
  state: "状态",
  states: { running: "运行中", awaiting: "等待审批", done: "完成", error: "失败", denied: "被拒绝", interrupted: "已中断" },
  subagent: "子 Agent",
  close: "关闭 (Esc)",
  prompt: "提示词",
  input: "输入",
  changes: "改动",
  output: "输出",
  copied: "已复制",
  copy: "复制",
};

const FILTERS: Filter[] = ["all", "model", "tools", "problems"];

const KIND_ICON: Record<Step["kind"], string> = {
  input: "user",
  request: "model",
  system: "prompt",
  thinking: "thinking",
  text: "chat",
  tool: "tool",
  event: "event",
  turn: "done",
  session: "info",
};
const STATE_ICON: Record<string, string> = { awaiting: "awaiting", error: "error", denied: "denied", interrupted: "interrupted" };

/** 1234 → 1.2K（同界面的写法） */
function tokens(n: number | undefined): string {
  if (n === undefined) return "";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}K`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** 用时：850 ms、3.2 s、2m 5s、1h 3m（同界面的写法） */
function duration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const min = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return min < 60 ? `${min}m ${s}s` : `${Math.floor(min / 60)}h ${min % 60}m`;
}

const elapsed = (s: Step, now = Date.now()) => {
  const end = s.end ? Date.parse(s.end) : s.state === "running" || s.state === "awaiting" ? now : undefined;
  return end === undefined ? undefined : end - Date.parse(s.at);
};

function h<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, ...children: (Node | string | undefined | false)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  for (const c of children) if (c !== undefined && c !== false) el.append(typeof c === "string" ? document.createTextNode(c) : c);
  return el;
}

/**
 * 切回对话再切回来时视图会重新挂载：按会话记着最近几个视图的步骤、选中的一步、取来的详情、筛选和滚动位置，
 * 重新挂载时接着用（步骤再从 trace@1.steps 对一遍）
 */
interface Kept {
  t: TraceState;
  filter: Filter;
  query: string;
  follow: boolean;
  scroll: number;
}
const views = new Map<string, Kept>();
const VIEWS_KEPT = 8;

function renderTrace(root: HTMLElement, ctx: WebContext): () => void {
  const session = ctx.session;
  if (!session) return () => {};
  const had = views.get(session);
  views.delete(session);
  const t: TraceState = had?.t ?? { steps: [], more: false, details: {} };
  let loaded = had !== undefined;
  let error: string | undefined;
  let filter: Filter = had?.filter ?? "all";
  let query = had?.query ?? "";
  let follow = had?.follow ?? true;
  /** 挂载之后经 trace@1 的事件更新过的步骤：比 steps 的回复新，回复里的不盖掉它们 */
  const pushed = new Set<string>();
  let disposed = false;
  let frame = 0;
  const m = () => (ctx.locale === "zh" ? ZH : EN);
  const clock = (iso: string) => new Date(iso).toLocaleTimeString(ctx.intlLocale, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

  // ---------- 骨架：筛选条、列表、详情 ----------
  const box = h("div", "trace");
  const main = h("div", "trace-main");
  const bar = h("div", "trace-bar");
  const filters = h("div", "segmented");
  const search = h("input");
  const totals = h("span", "t-dim trace-totals");
  const list = h("div", "trace-list");
  list.tabIndex = 0;
  bar.append(filters, h("label", "trace-search", ctx.icon("search", { size: 14 }), search), h("span", "spacer"), totals);
  main.append(bar, list);
  box.append(main);
  root.append(box);
  let inspector: HTMLElement | undefined;
  search.value = query;

  search.addEventListener("input", () => {
    query = search.value;
    drawList();
  });
  list.addEventListener("scroll", () => {
    follow = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  });

  const visible = () => t.steps.filter((x) => matches(x, filter, query));

  const drawBar = () => {
    const msg = m();
    filters.textContent = "";
    for (const f of FILTERS) {
      const b = h("button", filter === f ? "on" : "", msg[f]);
      b.addEventListener("click", () => {
        filter = f;
        drawBar();
        drawList();
      });
      filters.append(b);
    }
    search.placeholder = msg.searchSteps;
    const req = t.steps.filter((x) => x.kind === "request");
    totals.textContent = msg.totals(
      req.length,
      t.steps.filter((x) => x.kind === "tool").length,
      tokens(req.reduce((n, x) => n + (x.usage?.inputTokens ?? 0), 0)),
      tokens(req.reduce((n, x) => n + (x.usage?.outputTokens ?? 0), 0)),
    );
  };

  const turnSummary = (steps: Step[]) => {
    const req = steps.filter((x) => x.kind === "request").length;
    const first = steps[0];
    const last = steps.at(-1);
    const ms = first && last ? Date.parse(last.end ?? last.at) - Date.parse(first.at) : 0;
    return [req ? m().requests(req) : "", ms > 0 ? duration(ms) : ""].filter(Boolean).join(" · ");
  };

  const kindIcon = (x: Step) => h("span", `k k-${x.kind}`, ctx.icon(KIND_ICON[x.kind]));
  const stateIcon = (x: Step) => {
    const name = x.state === "running" ? "busy" : x.state ? STATE_ICON[x.state] : undefined;
    return h("span", `st st-${x.state ?? "none"}`, name && ctx.icon(name, { size: 13, ...(x.state === "running" ? { spin: true } : {}) }));
  };
  /** 请求、工具的用时；在跑的每秒更新（data-running） */
  const durCell = (x: Step) => {
    const el = h("span", "dur t-dim");
    if (x.kind === "request" || x.kind === "tool") {
      const ms = elapsed(x);
      if (ms !== undefined) el.textContent = duration(ms);
      if (!x.end && (x.state === "running" || x.state === "awaiting")) el.dataset.running = x.at;
    }
    return el;
  };

  /** 画过的行：每来一步都重画列表，没变的行接着用 */
  const rows = new Map<string, { key: string; row: HTMLElement }>();
  const drawList = () => {
    const msg = m();
    const keep = list.scrollTop;
    list.textContent = "";
    if (error) list.append(h("div", "trace-note t-error", msg.failed(error)));
    else if (!loaded) list.append(h("div", "trace-note t-dim", ctx.icon("busy", { spin: true }), ` ${msg.loading}`));
    if (t.more) list.append(h("div", "trace-note t-dim", msg.onlyRecent));
    const v = visible();
    if (t.steps.length && !v.length) list.append(h("div", "trace-note t-dim", msg.noMatch));
    const byTurn = new Map<number, Step[]>();
    for (const x of v) {
      const turn = byTurn.get(x.turn);
      if (turn) turn.push(x);
      else byTurn.set(x.turn, [x]);
    }
    for (const [turn, steps] of byTurn) {
      const section = h("section", "trace-turn", h("div", "trace-turn-head", h("span", undefined, turn === 0 ? msg.beforeFirst : msg.turn(turn)), h("span", "t-dim", turnSummary(steps))));
      for (const x of steps) {
        const key = JSON.stringify([ctx.locale, x]);
        const had = rows.get(x.id);
        if (had?.key === key) {
          had.row.classList.toggle("selected", t.selected === x.id);
          section.append(had.row);
          continue;
        }
        const row = h(
          "div",
          `trace-row ${x.parent ? "child" : ""} ${t.selected === x.id ? "selected" : ""} ${PROBLEM.has(x.state ?? "") ? "problem" : ""}`,
          h("span", "time t-dim", clock(x.at)),
          kindIcon(x),
          h("span", "name", x.title),
          h("span", "preview t-dim", x.kind === "request" ? "" : (x.preview ?? "")),
          h("span", "tok t-dim", x.kind === "request" && x.usage ? msg.inOut(tokens(x.usage.inputTokens), tokens(x.usage.outputTokens)) : ""),
          durCell(x),
          stateIcon(x),
        );
        row.dataset.step = x.id;
        row.addEventListener("click", () => select(t.selected === x.id ? undefined : x.id));
        rows.set(x.id, { key, row });
        section.append(row);
      }
      list.append(section);
    }
    list.scrollTop = follow ? list.scrollHeight : keep;
  };

  // ---------- 详情 ----------
  const section = (label: string, text: string | undefined) => {
    if (!text) return undefined;
    const copy = h("button", "link");
    const setCopy = (done: boolean) => {
      copy.textContent = "";
      copy.append(ctx.icon(done ? "done" : "copy", { size: 13 }), ` ${done ? m().copied : m().copy}`);
    };
    setCopy(false);
    copy.addEventListener("click", () => {
      void navigator.clipboard?.writeText(text).then(() => {
        setCopy(true);
        setTimeout(() => !disposed && setCopy(false), 1200);
      });
    });
    return h("div", "section", h("div", "section-head", h("span", undefined, label), copy), h("pre", undefined, text));
  };

  /** 详情现在画的是什么：没变就不重画，选中的字、滚到哪都留着 */
  let inspected = "";
  const drawInspector = () => {
    const x = t.selected ? t.steps.find((s) => s.id === t.selected) : undefined;
    const now = x ? JSON.stringify([ctx.locale, x, t.details[x.id]]) : "";
    if (inspector && now === inspected) return;
    inspected = now;
    // 同一步的更新：滚到哪留着
    const top = inspector?.dataset.step === x?.id ? (inspector?.querySelector(".inspector-body")?.scrollTop ?? 0) : 0;
    inspector?.remove();
    inspector = undefined;
    box.classList.toggle("inspecting", !!x);
    if (!x) return;
    const msg = m();
    const head = h("div", "inspector-head", kindIcon(x), h("span", "title-text", x.title), h("span", "spacer"));
    if (x.child) {
      const child = x.child;
      const open = h("button", "link", ctx.icon("subagent"), ` ${msg.subagent}`);
      open.addEventListener("click", () => ctx.openSession(child));
      head.append(open);
    }
    const close = h("button", "icon-button", ctx.icon("close"));
    close.title = msg.close;
    close.addEventListener("click", () => select(undefined));
    head.append(close);
    const ms = elapsed(x);
    const rows: [string, string | undefined][] = [
      [msg.started, new Date(x.at).toLocaleString(ctx.intlLocale)],
      [msg.duration, ms !== undefined ? duration(ms) : ""],
      [msg.model, x.model],
      [msg.inputTokens, tokens(x.usage?.inputTokens)],
      [msg.outputTokens, tokens(x.usage?.outputTokens)],
      [msg.cacheRead, x.usage?.cacheReadTokens ? tokens(x.usage.cacheReadTokens) : ""],
      [msg.cacheWrite, x.usage?.cacheWriteTokens ? tokens(x.usage.cacheWriteTokens) : ""],
      [msg.stopReason, x.stopReason],
      [msg.decidedBy, x.decidedBy],
      [msg.state, x.state && msg.states[x.state]],
    ];
    const meta = h("dl", "meta");
    for (const [k, v] of rows) if (v) meta.append(h("dt", undefined, k), h("dd", undefined, v));
    const body = h("div", "inspector-body", meta);
    const d = t.details[x.id];
    if (!d) body.append(h("p", "t-dim", msg.loading));
    else if ("error" in d) body.append(h("p", "t-error", d.error));
    else {
      // 系统提示词：输入是整份，输出是和上一次比加了、去掉了的段落
      const a = section(x.kind === "system" ? msg.prompt : msg.input, d.input);
      const b = section(x.kind === "system" ? msg.changes : msg.output, d.output);
      if (a) body.append(a);
      if (b) body.append(b);
    }
    inspector = h("aside", "inspector", head, body);
    inspector.dataset.step = x.id;
    box.append(inspector);
    if (top) body.scrollTop = top;
  };

  /** 拉取某一步的完整输入、输出（出错的结果不永久缓存；运行中步骤完成后会失效重取） */
  const detailSeq = new Map<string, number>();
  const fetchDetails = (id: string) => {
    const seq = (detailSeq.get(id) ?? 0) + 1;
    detailSeq.set(id, seq);
    ctx.call<StepDetails>("trace@1", "details", [session, id]).then(
      (d) => {
        if (detailSeq.get(id) !== seq) return;
        t.details[id] = d;
        if (!disposed && t.selected === id) drawInspector();
      },
      (e: unknown) => {
        if (detailSeq.get(id) !== seq) return;
        t.details[id] = { error: e instanceof Error ? e.message : String(e) };
        if (!disposed && t.selected === id) drawInspector();
      },
    );
  };

  /** 选中一步，取它完整的输入、输出（成功的缓存起来，出错的重选时再试） */
  const select = (id: string | undefined) => {
    t.selected = id;
    if (id !== undefined && t.details[id] && "error" in t.details[id]!) delete t.details[id];
    for (const row of list.querySelectorAll<HTMLElement>(".trace-row")) row.classList.toggle("selected", row.dataset.step === id);
    drawInspector();
    if (id === undefined || t.details[id]) return;
    fetchDetails(id);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && t.selected) {
      select(undefined);
      return;
    }
    if (e.target !== list || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    const v = visible();
    if (!v.length) return;
    e.preventDefault();
    const at = v.findIndex((x) => x.id === t.selected);
    const next = v[at === -1 ? 0 : Math.min(v.length - 1, Math.max(0, at + (e.key === "ArrowDown" ? 1 : -1)))]!;
    select(next.id);
    list.querySelector(`[data-step="${CSS.escape(next.id)}"]`)?.scrollIntoView({ block: "nearest" });
  };
  document.addEventListener("keydown", onKey);

  /** 步骤变了：下一帧画一次（一连到好几步时只画一次） */
  const changed = () => {
    if (frame || disposed) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (disposed) return;
      drawBar();
      drawList();
      if (t.selected) drawInspector();
    });
  };

  // 在跑的步骤的用时每秒走一下
  const tick = setInterval(() => {
    for (const el of list.querySelectorAll<HTMLElement>("[data-running]")) el.textContent = duration(Math.max(0, Date.now() - Date.parse(el.dataset.running!)));
  }, 1000);

  /** 步骤换成新版本：状态、结束时间变了的，记着的详情作废（选中的马上重取） */
  const update = (steps: readonly Step[]) => {
    const prev = new Map(t.steps.map((x) => [x.id, x]));
    putSteps(t, steps);
    for (const s of steps) {
      const old = prev.get(s.id);
      if (old && (old.state !== s.state || old.end !== s.end) && t.details[s.id]) {
        delete t.details[s.id];
        if (t.selected === s.id) fetchDetails(s.id);
      }
    }
  };

  // 先订阅再取：回复之前到的步骤也落得进来，挂载后经事件更新过的步骤不拿回复里的盖掉；
  // 重新挂载时记着的步骤可能旧了，用回复里的换掉
  let loadSeq = 0;
  const loadSteps = () => {
    const mine = ++loadSeq;
    ctx.call<{ steps: Step[]; more: boolean }>("trace@1", "steps", [session]).then(
      (r) => {
        if (disposed || mine !== loadSeq) return;
        update(r.steps.filter((x) => !pushed.has(x.id)));
        t.more ||= r.more;
        error = undefined;
        loaded = true;
        changed();
      },
      (e: unknown) => {
        if (disposed || mine !== loadSeq) return;
        error = e instanceof Error ? e.message : String(e);
        changed();
      },
    );
  };
  const off = ctx.on<TraceUpdate>("trace@1", (u) => {
    if (!u || u.session !== session) return;
    for (const s of u.steps) pushed.add(s.id);
    update(u.steps);
    changed();
  });
  loadSteps();

  // 换了语言时重画；别的变化（工作区重启、重连，插件加载完……）合在一起，稍后重新调 trace@1.steps 对一遍
  let lastLocale = ctx.locale;
  let reload: ReturnType<typeof setTimeout> | undefined;
  const unsub = ctx.subscribe(() => {
    if (ctx.locale !== lastLocale) {
      lastLocale = ctx.locale;
      changed();
      return;
    }
    clearTimeout(reload);
    reload = setTimeout(loadSteps, 300);
  });

  drawBar();
  drawList();
  if (had && !had.follow) list.scrollTop = had.scroll;
  if (t.selected) {
    if (!t.details[t.selected] || "error" in t.details[t.selected]!) fetchDetails(t.selected);
    drawInspector();
  }
  return () => {
    disposed = true;
    clearTimeout(reload);
    views.set(session, { t, filter, query, follow, scroll: list.scrollTop });
    while (views.size > VIEWS_KEPT) views.delete(views.keys().next().value!);
    if (frame) cancelAnimationFrame(frame);
    clearInterval(tick);
    document.removeEventListener("keydown", onKey);
    off();
    unsub();
  };
}

export default function (web: WebAPI) {
  web.view({
    id: "trace",
    title: (locale) => (locale === "zh" ? ZH : EN).title,
    description: (locale) => (locale === "zh" ? ZH : EN).hint,
    order: 10,
    render: renderTrace,
  });
}
