// 评测台的指标：全部从会话日志（$JADE_HOME/sessions/<id>.jsonl）算出来，不另外埋点（I-5：日志能重建整个过程）。
// computer 模式下真正操作屏幕的是 use_computer 开的子会话：子会话的日志和主会话的合在一起算（子会话的在前，回复取主会话的）。

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Block, LogEvent, Usage } from "uncarved";
import { BUCKETS, type Bucket } from "../../plugins/computer/timing.ts";

const BLOB_NAME = /^[0-9a-f]{64}\.[a-z0-9]+$/;

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface Metrics {
  /** 主模型的回复次数 */
  rounds: number;
  /** 主模型的用量 */
  model: Tokens;
  /** 插件自己调用模型的用量（auto 模式的审批审查） */
  plugins: Tokens;
  /** computer 工具的调用次数、其中的动作数、返回的截图数 */
  computerCalls: number;
  steps: number;
  screenshots: number;
  /** 截图的 base64 合计（字节），日志大小的主要来源 */
  imageBytes: number;
  /** 出错的工具调用 */
  toolErrors: number;
  /** 主会话调用 use_computer 的次数：不止一次就是拆开交了 */
  useComputerCalls: number;
  /** computer、use_computer 之外用过的工具：评测只看操作屏幕，用了别的（bash、write）算没通过 */
  otherTools: string[];
  /** 最后一次回复的文字 */
  reply: string;
  /** 这一轮怎么结束的（turn.ended 的 reason） */
  ended?: string;
  /** 模型请求花的时间合计（毫秒）：每次 model.requested 到 model.responded 的 at，主会话和子会话都算 */
  modelMs: number;
  /**
   * computer 调用里各段花的时间合计（毫秒），来自 jade/computer/timing 事件（timing.ts）：ms 是调用的墙上时间，
   * 各段之间会重叠（读字和拼图同时跑）。没有这个事件的旧日志全是 0
   */
  tool: Record<Bucket | "ms", number>;
}

const zero = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

function add(t: Tokens, u: Usage | undefined): void {
  if (!u) return;
  t.input += u.inputTokens ?? 0;
  t.output += u.outputTokens ?? 0;
  t.cacheRead += u.cacheReadTokens ?? 0;
  t.cacheWrite += u.cacheWriteTokens ?? 0;
}

/**
 * blobDir：日志里单独存放的截图（行里是 "$blob": 文件名，见 @uncarved/store-jsonl 的 blobMinChars）所在的目录，
 * 给了就把内容放回 data，截图的字节数照旧能算；找不到的文件留着引用
 */
export function parseLog(jsonl: string, blobDir?: string): LogEvent[] {
  const out: LogEvent[] = [];
  const revive = (_k: string, v: unknown): unknown => {
    const o = v as { type?: unknown; $blob?: unknown } | null;
    if (!blobDir || o === null || typeof o !== "object" || o.type !== "base64" || typeof o.$blob !== "string" || !BLOB_NAME.test(o.$blob)) return v;
    const file = path.join(blobDir, o.$blob);
    if (!existsSync(file)) return v;
    const { $blob: _, ...rest } = o;
    return { ...rest, data: readFileSync(file).toString("base64") };
  };
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line, revive) as LogEvent);
    } catch {
      // 进程被杀时最后一行可能只写了一半
    }
  }
  return out;
}

export function metrics(events: LogEvent[]): Metrics {
  const m: Metrics = {
    rounds: 0,
    model: zero(),
    plugins: zero(),
    computerCalls: 0,
    steps: 0,
    screenshots: 0,
    imageBytes: 0,
    toolErrors: 0,
    useComputerCalls: 0,
    otherTools: [],
    reply: "",
    modelMs: 0,
    tool: Object.fromEntries(["ms", ...BUCKETS].map((b) => [b, 0])) as Metrics["tool"],
  };
  const other = new Set<string>();
  // 上一次 model.requested 的时刻：子会话、主会话的日志先后合在一起，每个会话里请求和回复成对出现
  let requested: number | undefined;
  for (const e of events) {
    const data = e.data as Record<string, unknown> | null;
    if (e.type === "model.requested") {
      requested = Date.parse(e.at);
    } else if (e.type === "model.responded") {
      const at = Date.parse(e.at);
      if (requested !== undefined && Number.isFinite(requested) && Number.isFinite(at)) m.modelMs += at - requested;
      requested = undefined;
      m.rounds++;
      const { content, usage } = data as { content: Block[]; usage?: Usage };
      add(m.model, usage);
      const text = content.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n");
      if (text) m.reply = text;
      for (const b of content) {
        if (b.kind !== "tool_use") continue;
        if (b.name === "use_computer") {
          m.useComputerCalls++;
          continue;
        }
        if (b.name !== "computer") {
          other.add(b.name);
          continue;
        }
        m.computerCalls++;
        const input = (b.input ?? {}) as { action?: string; actions?: unknown[] };
        m.steps += Array.isArray(input.actions) ? input.actions.length : input.action === "screenshot" ? 0 : 1;
      }
    } else if (e.type === "tool.completed") {
      const d = data as { isError?: boolean; content?: Block[] | string };
      if (d.isError) m.toolErrors++;
      if (Array.isArray(d.content)) {
        for (const b of d.content) {
          if (b.kind !== "image") continue;
          m.screenshots++;
          const src = b.source as { type: string; data?: string };
          if (src.type === "base64" && typeof src.data === "string") m.imageBytes += src.data.length;
        }
      }
    } else if (e.type === "jade/computer/timing" && data) {
      for (const b of ["ms", ...BUCKETS] as const) m.tool[b] += typeof data[b] === "number" ? data[b] : 0;
    } else if (e.type === "turn.ended") {
      m.ended = (data as { reason?: string }).reason;
    } else if (e.origin.by === "plugin" && !e.type.endsWith("/subagent") && data && typeof data === "object" && "usage" in data) {
      // 子会话的用量事件不算：子会话的日志已经合进来了
      add(m.plugins, data.usage as Usage);
    }
  }
  m.otherTools = [...other].sort();
  return m;
}

/** 主会话日志里引用的子会话（工具结果的 child），不重复：同一轮里几次 use_computer 接着用同一个子会话 */
export function childSessions(events: LogEvent[]): string[] {
  return [...new Set(events.flatMap((e) => {
    const id = e.type === "tool.completed" ? (e.data as { child?: { sessionId?: string } }).child?.sessionId : undefined;
    return id ? [id] : [];
  }))];
}

// ---- 汇总和比较 ----

export interface RunResult {
  task: string;
  run: number;
  ok: boolean;
  /** 没通过的原因，或通过时的说明 */
  detail: string;
  seconds: number;
  logBytes: number;
  session?: string;
  metrics?: Metrics;
}

export interface Report {
  label: string;
  startedAt: string;
  mode: string;
  /** --computer 给的 "jade/computer" 配置 */
  computer?: Record<string, unknown>;
  model?: string;
  runs: RunResult[];
}

export interface Summary {
  task: string;
  runs: number;
  passed: number;
  rounds: number;
  input: number;
  output: number;
  cacheRead: number;
  plugins: number;
  seconds: number;
  logKB: number;
  /** 模型请求、computer 调用和它里面各段的秒数（每次运行的合计取平均） */
  modelS: number;
  toolS: number;
  parts: Record<Bucket, number>;
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** 每个任务一行，数字是平均值；最后一行是全部任务合在一起 */
export function summarize(runs: RunResult[]): Summary[] {
  const tasks = [...new Set(runs.map((r) => r.task))];
  const row = (task: string, rs: RunResult[]): Summary => {
    const ms = rs.flatMap((r) => (r.metrics ? [r.metrics] : []));
    return {
      task,
      runs: rs.length,
      passed: rs.filter((r) => r.ok).length,
      rounds: avg(ms.map((m) => m.rounds)),
      input: avg(ms.map((m) => m.model.input)),
      output: avg(ms.map((m) => m.model.output)),
      cacheRead: avg(ms.map((m) => m.model.cacheRead)),
      plugins: avg(ms.map((m) => m.plugins.input + m.plugins.output)),
      seconds: avg(rs.map((r) => r.seconds)),
      logKB: avg(rs.map((r) => r.logBytes / 1024)),
      modelS: avg(ms.map((m) => (m.modelMs ?? 0) / 1000)),
      toolS: avg(ms.map((m) => (m.tool?.ms ?? 0) / 1000)),
      parts: Object.fromEntries(BUCKETS.map((b) => [b, avg(ms.map((m) => (m.tool?.[b] ?? 0) / 1000))])) as Record<Bucket, number>,
    };
  };
  const rows = tasks.map((t) => row(t, runs.filter((r) => r.task === t)));
  if (tasks.length > 1) rows.push(row("(all)", runs));
  return rows;
}

const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : n.toFixed(0));

function delta(now: number, before: number | undefined, fmt: (n: number) => string): string {
  if (before === undefined) return fmt(now);
  if (before === 0) return now === 0 ? fmt(now) : `${fmt(now)} (new)`;
  const pct = ((now - before) / before) * 100;
  return `${fmt(now)} (${pct >= 0 ? "+" : ""}${pct.toFixed(0)}%)`;
}

/** Markdown 表格；给了 baseline 时每个数字后面带上相对它的变化 */
export function table(rows: Summary[], baseline?: Summary[]): string {
  const head = "| task | passed | rounds | input | output | cache read | review | seconds | log |";
  const lines = [head, "|---|---|---|---|---|---|---|---|---|"];
  for (const r of rows) {
    const b = baseline?.find((x) => x.task === r.task);
    lines.push(
      `| ${r.task} | ${r.passed}/${r.runs}${b ? ` (was ${b.passed}/${b.runs})` : ""} | ${delta(r.rounds, b?.rounds, (n) => n.toFixed(1))} | ` +
        `${delta(r.input, b?.input, k)} | ${delta(r.output, b?.output, k)} | ${delta(r.cacheRead, b?.cacheRead, k)} | ` +
        `${delta(r.plugins, b?.plugins, k)} | ${delta(r.seconds, b?.seconds, (n) => n.toFixed(0))} | ${delta(r.logKB, b?.logKB, (n) => `${n.toFixed(0)}KB`)} |`,
    );
  }
  return lines.join("\n");
}

/**
 * 时间花在哪：每个任务一行，秒数（平均）。model 是模型请求，tool 是 computer 调用，后面是 tool 里的各段（会重叠，见 timing.ts）；
 * 剩下的（seconds 减去 model 和 tool）是主会话交接、审批、进程启动这些
 */
export function timeTable(rows: Summary[], baseline?: Summary[]): string {
  const head = `| task | seconds | model | tool | ${BUCKETS.join(" | ")} |`;
  const lines = [head, `|---|---|---|---|${BUCKETS.map(() => "---|").join("")}`];
  const s = (n: number) => n.toFixed(1);
  for (const r of rows) {
    const b = baseline?.find((x) => x.task === r.task);
    lines.push(
      `| ${r.task} | ${delta(r.seconds, b?.seconds, (n) => n.toFixed(0))} | ${delta(r.modelS, b?.modelS, s)} | ${delta(r.toolS, b?.toolS, s)} | ` +
        BUCKETS.map((k) => delta(r.parts[k], b?.parts?.[k], s)).join(" | ") +
        " |",
    );
  }
  return lines.join("\n");
}
