// cost@1（jade/cost）的服务类型；只有类型，没有运行时值。

import type { Usage } from "uncarved";

/** 每百万 token 的单价；cacheRead、cacheWrite 没有时按 input 算 */
export interface Price {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** 货币代码，例如 "USD"、"CNY"；没有时是 "USD" */
  currency?: string;
}

/** 日志里的一个事件（只看用得到的字段，读原始 jsonl 行时也能用） */
export interface UsageSource {
  type?: string;
  origin?: { by?: string; model?: string };
  data?: unknown;
}

/** 一个会话的用量（状态栏的上下文、速度、缓存命中率、累计输入输出）；没有的部分还不知道 */
export interface SessionUsage {
  /** 最近一次回复的输入加输出：下一次请求的大致起点 */
  context?: number;
  /** 会话用的模型的上下文窗口（token）；不知道时没有 */
  limit?: number;
  /** 输出速度（token/s）；live 是回复还在输出、按字数估的 */
  speed?: { tps: number; live?: true };
  /** 缓存命中率（0–1）：last 是上一次请求的，avg 是当前模型在本会话里累计的 */
  cache?: { last: number; avg: number };
  /** 本会话累计的输入和输出（含插件请求、子 Agent 和压缩） */
  spent?: { input: number; output: number };
}

/** cost@1.subscribe 推送的一次变化：哪个会话，变了的那几项 */
export type SessionUsageEvent = SessionUsage & { session: string };

/** cost@1 */
export interface Cost {
  /**
   * 这个模型在 at（默认现在）的单价：先看 models@1.price（/model 里给模型填的，可以分时段），
   * 再看配置里的（名字完全相同的，否则最长的前缀）；都没有时 undefined
   */
  price(model: string, at?: Date): Price | undefined;
  /** 一个事件带来的用量合计和它的模型；只数 token 时用它 */
  usageIn?(e: UsageSource): { model: string; usage: Usage } | undefined;
  /** 算钱用：一个事件的用量按模型分开（含子 Agent 的 byModel） */
  usagesIn?(e: UsageSource): { model: string; usage: Usage }[];
  /** 一份用量按单价是多少钱（单价是每百万 token） */
  costOf?(u: Usage, p: Price): number;
  /** 单价的货币：大写，没有时 USD */
  currencyOf?(p: Price): string;
  /** 货币 → 金额写成一句："$0.12 + ¥0.80" */
  money?(amounts: Record<string, number>): string;
  /**
   * 一个会话（含子 Agent 的会话）现在的用量。这个进程里没开过的会话（例如重启后看一个结束了的子 Agent）先返回 undefined，
   * 同时从它的日志算一次（jade@1.history），算好经 subscribe 推出来
   */
  usage?(session: string): SessionUsage | undefined;
  /** 用量变了时调用（回复输出中大约每 500 ms 一次）；返回取消订阅。浏览器一半经 plugin/event 收到同样的内容 */
  subscribe?(fn: (e: SessionUsageEvent) => void): () => void;
}
