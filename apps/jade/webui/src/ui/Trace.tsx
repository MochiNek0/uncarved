// 轨迹（照 deepseek-harness 的 Trajectory，简化）：按轮分组，照日志顺序列出每次请求、它回来的思考、文字、工具调用，
// 和插件记的事件；每行有开始时间、用时、token。点一行在右边看它完整的输入、输出（trace/details）。
// 停在底部时跟着新的步骤往下走，往上翻了就不跟

import { createEffect, createMemo, createSignal, For, type JSX, on, onCleanup, Show } from "solid-js";
import type { App } from "../app.ts";
import { duration, tokens } from "../format.ts";
import { intlLocale, messages } from "../i18n.ts";
import type { Step, Usage } from "../protocol.ts";
import type { SessionState, TraceState } from "../store.ts";
import { I } from "./icons.tsx";

const m = messages(
  {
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
    running: "running",
    awaiting: "awaiting",
    done: "done",
    error: "error",
    denied: "denied",
    interrupted: "interrupted",
    subagent: "Sub-agent",
    close: "Close (Esc)",
    prompt: "Prompt",
    input: "Input",
    changes: "Changes",
    output: "Output",
    copied: "Copied",
    copy: "Copy",
  },
  {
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
    running: "运行中",
    awaiting: "等待审批",
    done: "完成",
    error: "失败",
    denied: "被拒绝",
    interrupted: "已中断",
    subagent: "子 Agent",
    close: "关闭 (Esc)",
    prompt: "提示词",
    input: "输入",
    changes: "改动",
    output: "输出",
    copied: "已复制",
    copy: "复制",
  },
);

type Filter = "all" | "model" | "tools" | "problems";

const FILTERS: { key: Filter; label: () => string }[] = [
  { key: "all", label: () => m().all },
  { key: "model", label: () => m().model },
  { key: "tools", label: () => m().tools },
  { key: "problems", label: () => m().problems },
];

const PROBLEM = new Set(["error", "denied", "interrupted"]);

export function matches(step: Step, filter: Filter, query: string): boolean {
  if (filter === "model" && !["request", "system", "thinking", "text"].includes(step.kind)) return false;
  if (filter === "tools" && step.kind !== "tool") return false;
  if (filter === "problems" && !PROBLEM.has(step.state ?? "") && !(step.kind === "event" && /retr|error|fail/i.test(step.title))) return false;
  const q = query.trim().toLowerCase();
  return !q || step.title.toLowerCase().includes(q) || (step.preview ?? "").toLowerCase().includes(q);
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString(intlLocale(), { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

/** 每秒走一下：在跑的步骤的用时跟着变 */
const [now, setNow] = createSignal(Date.now());
setInterval(() => setNow(Date.now()), 1000);

const elapsed = (s: Step) => {
  const end = s.end ? Date.parse(s.end) : s.state === "running" || s.state === "awaiting" ? now() : undefined;
  return end === undefined ? undefined : end - Date.parse(s.at);
};

function KindIcon(props: { step: Step }) {
  const icons: Record<Step["kind"], () => JSX.Element> = {
    input: () => <I.user />,
    request: () => <I.model />,
    system: () => <I.prompt />,
    thinking: () => <I.thinking />,
    text: () => <I.chat />,
    tool: () => <I.tool />,
    event: () => <I.event />,
    turn: () => <I.done />,
    session: () => <I.info />,
  };
  return <span class={`k k-${props.step.kind}`}>{icons[props.step.kind]()}</span>;
}

function StateIcon(props: { step: Step }) {
  return (
    <span class={`st st-${props.step.state ?? "none"}`}>
      {(() => {
        switch (props.step.state) {
          case "running":
            return <I.busy spin size={13} />;
          case "awaiting":
            return <I.awaiting size={13} />;
          case "error":
            return <I.error size={13} />;
          case "denied":
            return <I.denied size={13} />;
          case "interrupted":
            return <I.interrupted size={13} />;
          default:
            return null;
        }
      })()}
    </span>
  );
}

const usageText = (u: Usage | undefined) => (u ? m().inOut(tokens(u.inputTokens), tokens(u.outputTokens)) : "");

export function Trace(props: { app: App; s: SessionState }) {
  const t = () => props.s.trace;
  const [filter, setFilter] = createSignal<Filter>("all");
  const [query, setQuery] = createSignal("");
  let list!: HTMLDivElement;
  let follow = true;

  const visible = createMemo(() => (t()?.steps ?? []).filter((x) => matches(x, filter(), query())));
  // 按轮次号画（数字作 key）：来一步时已有的轮次留着，不整个列表重建
  const byTurn = createMemo(() => {
    const out = new Map<number, Step[]>();
    for (const x of visible()) {
      const list = out.get(x.turn);
      if (list) list.push(x);
      else out.set(x.turn, [x]);
    }
    return out;
  });
  const turns = createMemo(() => [...byTurn().keys()]);
  const totals = createMemo(() => {
    const steps = t()?.steps ?? [];
    const req = steps.filter((x) => x.kind === "request");
    return {
      requests: req.length,
      input: req.reduce((n, x) => n + (x.usage?.inputTokens ?? 0), 0),
      output: req.reduce((n, x) => n + (x.usage?.outputTokens ?? 0), 0),
      tools: steps.filter((x) => x.kind === "tool").length,
    };
  });
  const turnSummary = (steps: Step[]) => {
    const req = steps.filter((x) => x.kind === "request").length;
    const first = steps[0];
    const last = steps.at(-1);
    const ms = first && last ? Date.parse(last.end ?? last.at) - Date.parse(first.at) : 0;
    return [req ? m().requests(req) : "", ms > 0 ? duration(ms) : ""].filter(Boolean).join(" · ");
  };

  // 停在底部时跟着新的步骤
  const onScroll = () => {
    follow = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  };
  createEffect(
    on(
      () => t()?.steps.length,
      () => {
        if (follow) queueMicrotask(() => list && (list.scrollTop = list.scrollHeight));
      },
    ),
  );

  const select = (id: string) => void props.app.selectStep(props.s.id, t()?.selected === id ? undefined : id);
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const v = visible();
    if (!v.length) return;
    e.preventDefault();
    const at = v.findIndex((x) => x.id === t()?.selected);
    const next = v[at === -1 ? 0 : Math.min(v.length - 1, Math.max(0, at + (e.key === "ArrowDown" ? 1 : -1)))]!;
    void props.app.selectStep(props.s.id, next.id);
    list.querySelector(`[data-step="${CSS.escape(next.id)}"]`)?.scrollIntoView({ block: "nearest" });
  };

  return (
    <div class={`trace ${t()?.selected ? "inspecting" : ""}`}>
      <div class="trace-main">
        <div class="trace-bar">
          <div class="segmented">
            <For each={FILTERS}>
              {(f) => (
                <button class={filter() === f.key ? "on" : ""} onClick={() => setFilter(f.key)}>
                  {f.label()}
                </button>
              )}
            </For>
          </div>
          <label class="trace-search">
            <I.search size={14} />
            <input value={query()} placeholder={m().searchSteps} onInput={(e) => setQuery(e.currentTarget.value)} />
          </label>
          <span class="spacer" />
          <span class="t-dim trace-totals">
            {m().totals(totals().requests, totals().tools, tokens(totals().input), tokens(totals().output))}
          </span>
        </div>
        <div class="trace-list" ref={list} onScroll={onScroll} tabIndex={0} onKeyDown={onKey}>
          <Show when={t()?.more}>
            <div class="trace-note t-dim">{m().onlyRecent}</div>
          </Show>
          <Show when={t() && !t()!.steps.length}>
            <div class="trace-note t-dim">
              <I.busy spin /> {m().loading}
            </div>
          </Show>
          <Show when={t()?.steps.length && !visible().length}>
            <div class="trace-note t-dim">{m().noMatch}</div>
          </Show>
          <For each={turns()}>
            {(turn) => (
              <section class="trace-turn">
                <div class="trace-turn-head">
                  <span>{turn === 0 ? m().beforeFirst : m().turn(turn)}</span>
                  <span class="t-dim">{turnSummary(byTurn().get(turn) ?? [])}</span>
                </div>
                <For each={byTurn().get(turn) ?? []}>
                  {(x) => (
                    <div class={`trace-row ${x.parent ? "child" : ""} ${t()?.selected === x.id ? "selected" : ""} ${PROBLEM.has(x.state ?? "") ? "problem" : ""}`} data-step={x.id} onClick={() => select(x.id)}>
                      <span class="time t-dim">{clock(x.at)}</span>
                      <KindIcon step={x} />
                      <span class="name">{x.title}</span>
                      <span class="preview t-dim">{x.kind === "request" ? "" : x.preview}</span>
                      <span class="tok t-dim">{x.kind === "request" ? usageText(x.usage) : ""}</span>
                      <span class="dur t-dim">{elapsed(x) !== undefined && (x.kind === "request" || x.kind === "tool") ? duration(elapsed(x)!) : ""}</span>
                      <StateIcon step={x} />
                    </div>
                  )}
                </For>
              </section>
            )}
          </For>
        </div>
      </div>
      <Show when={t()?.selected ? t()!.steps.find((x) => x.id === t()!.selected) : undefined}>{(x) => <Inspector app={props.app} s={props.s} t={t()!} step={x()} />}</Show>
    </div>
  );
}

function Inspector(props: { app: App; s: SessionState; t: TraceState; step: Step }) {
  const d = () => props.t.details[props.step.id];
  const close = () => void props.app.selectStep(props.s.id, undefined);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") close();
  };
  document.addEventListener("keydown", onKey);
  onCleanup(() => document.removeEventListener("keydown", onKey));
  const x = () => props.step;
  const rows = () =>
    [
      [m().started, new Date(x().at).toLocaleString(intlLocale())],
      [m().duration, elapsed(x()) !== undefined ? duration(elapsed(x())!) : ""],
      [m().model, x().model],
      [m().inputTokens, tokens(x().usage?.inputTokens)],
      [m().outputTokens, tokens(x().usage?.outputTokens)],
      [m().cacheRead, x().usage?.cacheReadTokens ? tokens(x().usage!.cacheReadTokens) : ""],
      [m().cacheWrite, x().usage?.cacheWriteTokens ? tokens(x().usage!.cacheWriteTokens) : ""],
      [m().stopReason, x().stopReason],
      [m().decidedBy, x().decidedBy],
      [m().state, x().state && m()[x().state!]],
    ].filter((r): r is [string, string] => !!r[1]);
  return (
    <aside class="inspector">
      <div class="inspector-head">
        <KindIcon step={x()} />
        <span class="title-text">{x().title}</span>
        <span class="spacer" />
        <Show when={x().child}>
          <button class="link" onClick={() => void props.app.watch(props.s.id, x().child!)}>
            <I.subagent /> {m().subagent}
          </button>
        </Show>
        <button class="icon-button" title={m().close} onClick={close}>
          <I.close />
        </button>
      </div>
      <div class="inspector-body">
        <dl class="meta">
          <For each={rows()}>
            {([k, v]) => (
              <>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </>
            )}
          </For>
        </dl>
        <Show when={d()} fallback={<p class="t-dim">{m().loading}</p>}>
          {(v) => (
            <Show when={!("error" in v())} fallback={<p class="t-error">{(v() as { error: string }).error}</p>}>
              {/* 系统提示词：输入是整份，输出是和上一次比加了、去掉了的段落 */}
              <Section label={x().kind === "system" ? m().prompt : m().input} text={(v() as { input?: string }).input} />
              <Section label={x().kind === "system" ? m().changes : m().output} text={(v() as { output?: string }).output} />
            </Show>
          )}
        </Show>
      </div>
    </aside>
  );
}

function Section(props: { label: string; text?: string }) {
  const [copied, setCopied] = createSignal(false);
  const copy = () => {
    void navigator.clipboard?.writeText(props.text ?? "").then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };
  return (
    <Show when={props.text}>
      <div class="section">
        <div class="section-head">
          <span>{props.label}</span>
          <button class="link" onClick={copy}>
            <Show when={copied()} fallback={<I.copy size={13} />}>
              <I.done size={13} />
            </Show>{" "}
            {copied() ? m().copied : m().copy}
          </button>
        </div>
        <pre>{props.text}</pre>
      </div>
    </Show>
  );
}
