// 模型的单价在设置页里的写法（ui/Price.tsx 编辑）：输入框里的字和要存的 ModelPrice 互换，写错时说哪里错；
// 列表和模型选择器里的一句话。存之前 jade/models 还会再检查一遍

import { messages } from "./i18n.ts";
import type { ModelPrice, PriceRule } from "./protocol.ts";

const m = messages(
  {
    days: "Sun Mon Tue Wed Thu Fri Sat",
    notNumber: (what: string, got: string) => `${what} must be a number of 0 or more, got "${got}"`,
    inputPrice: "the input price",
    outputPrice: "the output price",
    cacheReadPrice: "the cache read price",
    cacheWritePrice: "the cache write price",
    needBoth: "a price needs both the input and the output price",
    rule: (n: number) => `time-based price ${n}`,
    badTimes: (rule: string, got: string) => `${rule}: write times as HH:MM-HH:MM, got "${got}"`,
    share: (rule: string) => `${rule}: the share of the base price`,
    needShare: (rule: string) => `${rule}: write the share of the base price, e.g. 50 for half price`,
    ruleInput: (rule: string) => `${rule}: the input price`,
    ruleOutput: (rule: string) => `${rule}: the output price`,
    ruleCacheRead: (rule: string) => `${rule}: the cache read price`,
    ruleCacheWrite: (rule: string) => `${rule}: the cache write price`,
    needOne: (rule: string) => `${rule}: write at least one price, or a share of the base price`,
    summary: (input: string, output: string, rules: number) => `${input} in · ${output} out${rules ? ` · ${rules} time-based price${rules > 1 ? "s" : ""}` : ""}`,
  },
  {
    days: "周日 周一 周二 周三 周四 周五 周六",
    notNumber: (what, got) => `${what}要是 0 或更大的数，现在是「${got}」`,
    inputPrice: "输入价格",
    outputPrice: "输出价格",
    cacheReadPrice: "缓存读取价格",
    cacheWritePrice: "缓存写入价格",
    needBoth: "价格要同时有输入和输出价格",
    rule: (n) => `第 ${n} 条按时间的价格`,
    badTimes: (rule, got) => `${rule}：时段写成 HH:MM-HH:MM，现在是「${got}」`,
    share: (rule) => `${rule}：基础价格的百分比`,
    needShare: (rule) => `${rule}：写上基础价格的百分比，例如半价写 50`,
    ruleInput: (rule) => `${rule}：输入价格`,
    ruleOutput: (rule) => `${rule}：输出价格`,
    ruleCacheRead: (rule) => `${rule}：缓存读取价格`,
    ruleCacheWrite: (rule) => `${rule}：缓存写入价格`,
    needOne: (rule) => `${rule}：至少写一个价格，或者基础价格的百分比`,
    summary: (input, output, rules) => `输入 ${input} · 输出 ${output}${rules ? ` · ${rules} 条按时间的价格` : ""}`,
  },
);

export type Currency = ModelPrice["currency"];

/** 编辑中的一条按时间的单价：数字都是输入框里的字 */
export interface RuleDraft {
  days: number[];
  /** "00:30-08:30, 12:00-13:00"；空的是整天 */
  times: string;
  tz: string;
  mode: "scale" | "rates";
  /** 百分比，"50" 是半价 */
  scale: string;
  input: string;
  output: string;
  cacheRead: string;
  cacheWrite: string;
  /** 设置页不改，原样带回去 */
  since?: string;
  until?: string;
}

export interface PriceDraft {
  currency: Currency;
  input: string;
  output: string;
  cacheRead: string;
  cacheWrite: string;
  rules: RuleDraft[];
}

export const SYMBOL: Record<Currency, string> = { USD: "$", CNY: "¥" };
/** 星期几的短名，从星期日起（跟着界面语言） */
export const days = (): string[] => m().days.split(" ");
const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;

const text = (n: number | undefined) => (n === undefined ? "" : String(n));
/** 0.5 → "50"；浮点的零头去掉 */
const percent = (scale: number) => String(Math.round(scale * 10000) / 100);

export function priceDraft(p: ModelPrice | undefined): PriceDraft {
  return {
    currency: p?.currency ?? "USD",
    input: text(p?.input),
    output: text(p?.output),
    cacheRead: text(p?.cacheRead),
    cacheWrite: text(p?.cacheWrite),
    rules: (p?.rules ?? []).map(ruleDraft),
  };
}

function ruleDraft(r: PriceRule): RuleDraft {
  return {
    days: r.days ?? [],
    times: (r.times ?? []).map((t) => `${t.from ?? "00:00"}-${t.to ?? "24:00"}`).join(", "),
    tz: r.tz ?? "",
    mode: r.scale !== undefined ? "scale" : "rates",
    scale: r.scale !== undefined ? percent(r.scale) : "",
    input: text(r.input),
    output: text(r.output),
    cacheRead: text(r.cacheRead),
    cacheWrite: text(r.cacheWrite),
    ...(r.since ? { since: r.since } : {}),
    ...(r.until ? { until: r.until } : {}),
  };
}

/** 峰谷价的起点：每天 00:30–08:30 半价（DeepSeek 的优惠时段是北京时间这一段） */
export const offPeak = (): RuleDraft => ({ days: [], times: "00:30-08:30", tz: "", mode: "scale", scale: "50", input: "", output: "", cacheRead: "", cacheWrite: "" });

/** 一个价格：空的是 undefined，写错时抛出 */
function amount(v: string, what: string): number | undefined {
  const t = v.trim();
  if (!t) return undefined;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) throw new Error(m().notNumber(what, t));
  return n;
}

/** 编辑中的写法换成要存的单价：什么都没填时 undefined；写错时抛出原因 */
export function priceFromDraft(d: PriceDraft): ModelPrice | undefined {
  const input = amount(d.input, m().inputPrice);
  const output = amount(d.output, m().outputPrice);
  const cacheRead = amount(d.cacheRead, m().cacheReadPrice);
  const cacheWrite = amount(d.cacheWrite, m().cacheWritePrice);
  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined && d.rules.length === 0) return undefined;
  if (input === undefined || output === undefined) throw new Error(m().needBoth);
  const rules = d.rules.map((r, i) => {
    const n = m().rule(i + 1);
    const out: PriceRule = {};
    if (r.days.length && r.days.length < 7) out.days = [...r.days].sort();
    const ranges = r.times
      .split(/[,，]/)
      .map((x) => x.trim())
      .filter(Boolean);
    if (ranges.length) {
      out.times = ranges.map((x) => {
        const [from = "", to = ""] = x.split(/\s*[-–~]\s*/);
        const ok = (t: string) => TIME.test(t) || t === "24:00";
        if (!ok(from) || !ok(to)) throw new Error(m().badTimes(n, x));
        return { from: from === "24:00" ? "00:00" : from, ...(to === "24:00" ? {} : { to }) };
      });
    }
    if (r.tz.trim()) out.tz = r.tz.trim();
    if (r.since) out.since = r.since;
    if (r.until) out.until = r.until;
    if (r.mode === "scale") {
      const pct = amount(r.scale, m().share(n));
      if (pct === undefined) throw new Error(m().needShare(n));
      out.scale = pct / 100;
    } else {
      const rates = { input: amount(r.input, m().ruleInput(n)), output: amount(r.output, m().ruleOutput(n)), cacheRead: amount(r.cacheRead, m().ruleCacheRead(n)), cacheWrite: amount(r.cacheWrite, m().ruleCacheWrite(n)) };
      const set = Object.entries(rates).filter(([, v]) => v !== undefined);
      if (!set.length) throw new Error(m().needOne(n));
      Object.assign(out, Object.fromEntries(set));
    }
    return out;
  });
  return { currency: d.currency, input, output, ...(cacheRead !== undefined ? { cacheRead } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {}), ...(rules.length ? { rules } : {}) };
}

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
