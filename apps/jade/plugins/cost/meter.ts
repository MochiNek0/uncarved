// 状态栏的用量（desktop.md 5.6）：上下文用量、输出速度、缓存命中率、会话累计的输入输出，同终端界面（tui/transcript.ts）的算法。
// 跟着会话的运行时通知算：增量来时估速度，model.responded 到了用服务端报的数换成准确值。
// 原来在 jade/desktop 里，2026-12-21 搬进 jade/cost（decoupling.md 4.2）：每轮结束时 snapshot 记进 derived，恢复会话时 restore。

import type { EventDataMap, LogEvent, Usage } from "uncarved";

const USAGE_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;

function pluginUsageOf(e: LogEvent): Usage | undefined {
  if (e.origin.by !== "plugin") return undefined;
  const raw = (e.data as { usage?: unknown } | null | undefined)?.usage;
  if (typeof raw !== "object" || raw === null) return undefined;
  const out: Usage = {};
  for (const k of USAGE_FIELDS) {
    const v = (raw as Record<string, unknown>)[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 用量：没有的部分不变 */
export interface UsageInfo {
  /** 会话用的模型的上下文窗口（token）；不知道时没有 */
  limit?: number;
  /** 最近一次回复的输入加输出：下一次请求的大致起点 */
  context?: number;
  /** 输出速度（token/s）；live 是回复还在输出、按字数估的 */
  speed?: { tps: number; live?: true };
  /** 缓存命中率（0–1）：last 是上一次请求的，avg 是当前模型在本会话里累计的 */
  cache?: { last: number; avg: number };
  /** 本会话累计的输入和输出（含插件请求、子 Agent 和压缩） */
  spent?: { input: number; output: number };
}

/** UsageMeter.snapshot()：记进 derived，恢复会话时接着算 */
export interface MeterSnapshot {
  spent: { input: number; output: number };
  cached: { input: number; read: number };
  reportsCache?: string;
  context?: number;
  lastCache?: number;
}

/** 输出中多久发一次估计的速度 */
const LIVE_MS = 500;

export class UsageMeter {
  #first = 0;
  #estimate = 0;
  #shown = 0;
  #spent = { input: 0, output: 0 };
  /** 报过缓存命中数的 provider/模型：有的服务只在命中时带这个字段，报过之后没带就是没命中；换模型重新看 */
  #reportsCache: string | undefined;
  #cached = { input: 0, read: 0 };
  #context: number | undefined;
  #lastCache: number | undefined;

  /** 一段增量（文字、思考、工具参数都算输出）；到了该更新的时候返回估计的速度。从第一个增量开始计时，不算等首个 token */
  delta(text: string): UsageInfo | undefined {
    const now = Date.now();
    if (!this.#first) this.#first = now;
    const wide = text.match(/[^\x00-\x7f]/g)?.length ?? 0;
    this.#estimate += (text.length - wide) / 4 + wide;
    if (now - this.#shown < LIVE_MS || now - this.#first < 1000) return undefined;
    this.#shown = now;
    return { speed: { tps: this.#estimate / ((now - this.#first) / 1000), live: true } };
  }

  /** 重新开始的回复（delta reset）：估计作废，不清累计用量 */
  reset(): void {
    this.#first = 0;
    this.#estimate = 0;
  }

  /** 一份用量加进会话合计 */
  #add(u: Usage): UsageInfo {
    if (typeof u.inputTokens === "number" && Number.isFinite(u.inputTokens)) this.#spent.input += u.inputTokens;
    if (typeof u.outputTokens === "number" && Number.isFinite(u.outputTokens)) this.#spent.output += u.outputTokens;
    return { spent: { ...this.#spent } };
  }

  /** 一条日志事件：模型回复，或者插件请求（压缩、审查、子 Agent）的用量 */
  event(e: LogEvent): UsageInfo | undefined {
    if (e.type === "model.responded") return this.responded(e);
    // 插件自己的请求：同 jade/cost 认的那些
    const u = pluginUsageOf(e);
    return u ? this.#add(u) : undefined;
  }

  /** 一次回复到了：准确的速度（收到过增量才算）、上下文用量、缓存命中率、累计用量 */
  responded(e: LogEvent): UsageInfo | undefined {
    const u = (e.data as EventDataMap["model.responded"]).usage;
    const info: UsageInfo = {};
    const seconds = (Date.now() - this.#first) / 1000;
    const tokens = u?.outputTokens ?? Math.round(this.#estimate);
    if (this.#first && tokens > 0 && seconds >= 0.2) info.speed = { tps: tokens / seconds };
    this.reset();
    if (u) Object.assign(info, this.#add(u));
    if (u?.inputTokens !== undefined) {
      info.context = this.#context = u.inputTokens + (u.outputTokens ?? 0);
      const by = e.origin.by === "model" ? `${e.origin.provider}/${e.origin.model}` : "";
      if (u.cacheReadTokens !== undefined && this.#reportsCache !== by) {
        this.#reportsCache = by;
        this.#cached = { input: 0, read: 0 };
      }
      if (this.#reportsCache === by && u.inputTokens > 0) {
        this.#cached.input += u.inputTokens;
        this.#cached.read += u.cacheReadTokens ?? 0;
        this.#lastCache = (u.cacheReadTokens ?? 0) / u.inputTokens;
        info.cache = { last: this.#lastCache, avg: this.#cached.read / this.#cached.input };
      }
    }
    return Object.keys(info).length ? info : undefined;
  }

  /** 记进 derived 的部分：累计用量、上下文、缓存命中（速度不记） */
  snapshot(): MeterSnapshot {
    return {
      spent: { ...this.#spent },
      cached: { ...this.#cached },
      ...(this.#reportsCache !== undefined ? { reportsCache: this.#reportsCache } : {}),
      ...(this.#context !== undefined ? { context: this.#context } : {}),
      ...(this.#lastCache !== undefined ? { lastCache: this.#lastCache } : {}),
    };
  }

  /** 从 snapshot 接着算；内容不对的部分忽略。返回恢复出来的用量 */
  restore(saved: unknown): UsageInfo {
    const s = (typeof saved === "object" && saved !== null ? saved : {}) as Partial<Record<keyof MeterSnapshot, unknown>>;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
    const pair = (v: unknown, a: string, b: string) => {
      const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
      const x = n(o[a]);
      const y = n(o[b]);
      return x !== undefined && y !== undefined ? [x, y] as const : undefined;
    };
    const info: UsageInfo = {};
    const spent = pair(s.spent, "input", "output");
    if (spent) {
      this.#spent = { input: spent[0], output: spent[1] };
      info.spent = { ...this.#spent };
    }
    const cached = pair(s.cached, "input", "read");
    if (cached && typeof s.reportsCache === "string") {
      this.#cached = { input: cached[0], read: cached[1] };
      this.#reportsCache = s.reportsCache;
      const last = n(s.lastCache);
      if (last !== undefined && this.#cached.input > 0) {
        this.#lastCache = last;
        info.cache = { last, avg: this.#cached.read / this.#cached.input };
      }
    }
    const context = n(s.context);
    if (context !== undefined) info.context = this.#context = context;
    return info;
  }

  /** 从会话日志重算：恢复会话时把上下文、缓存和累计用量一起带回来 */
  replay(events: readonly LogEvent[]): UsageInfo {
    this.reset();
    this.#shown = 0;
    this.#spent = { input: 0, output: 0 };
    this.#reportsCache = undefined;
    this.#cached = { input: 0, read: 0 };
    this.#context = this.#lastCache = undefined;
    let info: UsageInfo = {};
    for (const e of events) {
      const next = this.event(e);
      if (next) info = { ...info, ...next };
    }
    return info;
  }
}
