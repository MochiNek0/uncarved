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
}
