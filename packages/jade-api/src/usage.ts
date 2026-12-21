/**
 * @deprecated 已迁到 `jade/cost`（`cost@1` 服务提供 `usageIn`、`usagesIn`、`costOf`、`currencyOf`、`money`，web.md 第 7 节）。
 * 本子路径为 1.x 兼容保留，将在 2.0 删除。
 */
// 日志里的用量怎么认、怎么按单价折算、金额怎么写（1.x 兼容保留）。

import type { Usage } from "uncarved";
import type { Price } from "./services.ts";

/** 插件自己发的请求（压缩、审查）在日志里没有模型名：按当前模型定价。子 Agent 的用量带 byModel 时按各自的模型 */
export const PLUGIN_REQUEST = "";

const FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;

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
 * 一个事件带来的用量（合计）和它的模型：model.responded 是模型的回复；插件发的事件 data.usage 是插件自己的请求，
 * 模型是 PLUGIN_REQUEST。别的事件、不带用量的 undefined。只数 token 时用它；算钱用 usagesIn
 */
export function usageIn(e: UsageSource): { model: string; usage: Usage } | undefined {
  const usage = usageOf((e.data as { usage?: unknown } | null | undefined)?.usage);
  if (!usage) return undefined;
  if (e.type === "model.responded") return { model: e.origin?.by === "model" ? (e.origin.model ?? PLUGIN_REQUEST) : PLUGIN_REQUEST, usage };
  return e.origin?.by === "plugin" ? { model: PLUGIN_REQUEST, usage } : undefined;
}

/**
 * 算钱用：一个事件的用量按模型分开。插件的事件除了合计 data.usage，还可以带 data.byModel（模型名 → 用量，
 * 例如子 Agent 用的是另一个模型）：各自按自己的模型；合计里 byModel 没分到的部分（旧的、写错的）还是 PLUGIN_REQUEST。
 * 没有 byModel 时同 usageIn
 */
export function usagesIn(e: UsageSource): { model: string; usage: Usage }[] {
  const one = usageIn(e);
  if (!one) return [];
  const raw = e.type === "model.responded" ? undefined : (e.data as { byModel?: unknown } | null | undefined)?.byModel;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [one];
  const out: { model: string; usage: Usage }[] = [];
  const left: Usage = { ...one.usage };
  for (const [model, value] of Object.entries(raw)) {
    const usage = usageOf(value);
    if (!usage) continue;
    // 不超过合计：分出去的每项最多是合计还剩的
    const part: Usage = {};
    for (const k of FIELDS) {
      const n = Math.min(usage[k] ?? 0, left[k] ?? 0);
      if (n > 0) {
        part[k] = n;
        left[k] = (left[k] ?? 0) - n;
      }
    }
    if (Object.keys(part).length) out.push({ model, usage: part });
  }
  const rest: Usage = {};
  for (const k of FIELDS) if ((left[k] ?? 0) > 0) rest[k] = left[k];
  if (Object.keys(rest).length) out.push({ model: PLUGIN_REQUEST, usage: rest });
  return out.length ? out : [one];
}

/**
 * 子 Agent 一路上的用量：合计和按模型分的（model 是 PLUGIN_REQUEST 时不知道是哪个）。
 * 记进父会话的事件写 { usage: total, byModel }，usagesIn 据此按各自的模型算钱
 */
export function usageTally() {
  const total: Required<Usage> = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const byModel: Record<string, Usage> = {};
  return {
    total,
    byModel,
    add(model: string, u: Usage | undefined) {
      if (!u) return;
      for (const k of FIELDS) total[k] += u[k] ?? 0;
      addUsage((byModel[model] ??= {}), u);
    },
  };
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
