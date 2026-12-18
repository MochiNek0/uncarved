// 模型选择器里的单价简写与摘要（Toolbar.tsx）。完整的单价草稿编辑和校验在 plugins/models/price-draft.ts

import { messages } from "./i18n.ts";
import type { ModelPrice } from "./protocol.ts";

const m = messages(
  {
    summary: (input: string, output: string, rules: number) => `${input} in · ${output} out${rules ? ` · ${rules} time-based price${rules > 1 ? "s" : ""}` : ""}`,
  },
  {
    summary: (input, output, rules) => `输入 ${input} · 输出 ${output}${rules ? ` · ${rules} 条按时间的价格` : ""}`,
  },
);

const SYMBOL: Record<ModelPrice["currency"], string> = { USD: "$", CNY: "¥" };

/** 一句话：例如 "$3 in · $15 out · 1 time-based price"；没有单价时空的 */
export function priceSummary(p: ModelPrice | undefined): string {
  if (!p) return "";
  const s = SYMBOL[p.currency];
  return m().summary(`${s}${p.input}`, `${s}${p.output}`, p.rules?.length ?? 0);
}

/** 模型选择器里的短写：例如 "$3 / $15"，有按时间的单价时加个 "+" */
export function priceShort(p: ModelPrice | undefined): string {
  if (!p) return "";
  const s = SYMBOL[p.currency];
  return `${s}${p.input} / ${s}${p.output}${p.rules?.length ? "+" : ""}`;
}
