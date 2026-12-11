// 日志里的用量怎么认、怎么按单价折算、金额怎么写：jade/cost、桌面版的方块图和状态栏共用这一份，算法不会各自走偏。
// 纯函数，不依赖运行时；外壳（apps/desktop）也直接用源码。

import type { Usage } from "uncarved";
import type { Price } from "./services.ts";

/** 插件自己发的请求（压缩、审查、子 Agent）在日志里没有模型名：按当前模型定价 */
export const PLUGIN_REQUEST = "";

/** 只取 Usage 的四个数字字段（有限、非负）；一个都没有时 undefined */
export function usageOf(value: unknown): Usage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const out: Usage = {};
  for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
    const v = (value as Record<string, unknown>)[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 日志里的一个事件（只看用得到的字段，读原始 jsonl 行时也能用） */
export interface UsageSource {
  type?: string;
  origin?: { by?: string; model?: string };
  data?: unknown;
}

/**
 * 一个事件带来的用量和它的模型：model.responded 是模型的回复；插件发的事件 data.usage 是插件自己的请求，
 * 模型是 PLUGIN_REQUEST。别的事件、不带用量的 undefined
 */
export function usageIn(e: UsageSource): { model: string; usage: Usage } | undefined {
  const usage = usageOf((e.data as { usage?: unknown } | null | undefined)?.usage);
  if (!usage) return undefined;
  if (e.type === "model.responded") return { model: e.origin?.by === "model" ? (e.origin.model ?? PLUGIN_REQUEST) : PLUGIN_REQUEST, usage };
  return e.origin?.by === "plugin" ? { model: PLUGIN_REQUEST, usage } : undefined;
}

/** 两份用量相加（没有的字段当 0，结果只留出现过的字段） */
export function addUsage(to: Usage, u: Usage): Usage {
  for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
    const v = u[k];
    if (typeof v === "number" && Number.isFinite(v)) to[k] = (to[k] ?? 0) + v;
  }
  return to;
}

/** 一份用量按单价是多少钱（单价是每百万 token）。inputTokens 含缓存命中和写入的部分（Usage 的约定） */
export function costOf(u: Usage, p: Price): number {
  const n = (v: number | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const read = n(u.cacheReadTokens);
  const write = n(u.cacheWriteTokens);
  const plain = Math.max(0, n(u.inputTokens) - read - write);
  return (plain * p.input + read * (p.cacheRead ?? p.input) + write * (p.cacheWrite ?? p.input) + n(u.outputTokens) * p.output) / 1_000_000;
}

/** 单价的货币：大写，没有时 USD */
export const currencyOf = (p: Price): string => (p.currency ?? "USD").toUpperCase();

const SYMBOLS: Record<string, string> = { USD: "$", CNY: "¥" };

/** 货币 → 金额写成一句："$0.12 + ¥0.80"，没有符号的货币写成 "0.12 EUR"；很小但不为零的留四位。负数、不是数的不写 */
export function money(amounts: Record<string, number>): string {
  return Object.entries(amounts)
    .filter(([, n]) => Number.isFinite(n) && n >= 0)
    .map(([c, n]) => {
      const shown = n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2);
      return SYMBOLS[c] ? `${SYMBOLS[c]}${shown}` : `${shown} ${c}`;
    })
    .join(" + ");
}
