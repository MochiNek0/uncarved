// 空白页的方块图（ui/Overview.tsx）怎么算：一格一天、一列一周，颜色分四档；过去一年的几个数。
// activity 给的是日期 YYYY-MM-DD（本机时区）→ 那天的数（人工消息、完成的轮次、Token、费用），按选的指标切换

const SYMBOLS: Record<string, string> = { USD: "$", CNY: "¥" };
function money(amounts: Record<string, number>): string {
  return Object.entries(amounts)
    .filter(([, n]) => Number.isFinite(n) && n >= 0)
    .map(([c, n]) => {
      const shown = n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2);
      return SYMBOLS[c] ? `${SYMBOLS[c]}${shown}` : `${shown} ${c}`;
    })
    .join(" + ");
}

/** 方块图画多少周（加上这一周） */
const WEEKS = 52;

/** 本机时区的 YYYY-MM-DD（同 jade 那边数的） */
export function dayKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** jade 的 activity 回的东西：几个指标各自按日期分组 */
export interface ActivityData {
  /** 人工消息（不含插件的自动续写、提醒，含一轮中途说的话） */
  messages: Record<string, number>;
  /** 正常完成的轮次 */
  turns: Record<string, number>;
  /** 中断或报错的轮次 */
  interrupted: Record<string, number>;
  /** 输入加输出的 Token 数 */
  tokens: Record<string, number>;
  /** 货币 → 日期 → 金额 */
  costs: Record<string, Record<string, number>>;
}

/** 方块图与底下的数按哪个指标看 */
export type Metric = "turns" | "messages" | "tokens" | "cost";

/** 旧外壳只认的 activity 结果：日期 → 消息数（没有新指标时退回它） */
export interface LegacyActivity {
  days?: Record<string, number>;
}

/** 把 jade 回的东西换成各指标的日期 → 数；费用按货币分开 */
export function metricsOf(raw: unknown): ActivityData {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Partial<ActivityData> & LegacyActivity;
  const obj = (v: unknown) => (typeof v === "object" && v !== null ? (v as Record<string, number>) : {});
  const costs: Record<string, Record<string, number>> = {};
  for (const [currency, days] of Object.entries(obj(r.costs))) costs[currency] = obj(days);
  const legacy = obj(r.days);
  const data: ActivityData = {
    messages: Object.keys(obj(r.messages)).length ? obj(r.messages) : legacy,
    turns: obj(r.turns),
    interrupted: obj(r.interrupted),
    tokens: obj(r.tokens),
    costs,
  };
  return data;
}

/**
 * 一个指标的全部日期 → 数（方块图和统计都按它算）。
 * 费用的不同货币不能直接相加：每种货币先除以它自己的合计，再把各货币的份额加起来，只用来排深浅、找最贵的一天；
 * 显示出来的金额另外按货币写（costOn、moneyText）
 */
export function daysOf(data: ActivityData, metric: Metric): Record<string, number> {
  if (metric !== "cost") return data[metric];
  const out: Record<string, number> = {};
  for (const days of Object.values(data.costs)) {
    const total = Object.values(days).reduce((a, n) => a + (n > 0 ? n : 0), 0);
    if (total <= 0) continue;
    for (const [day, n] of Object.entries(days)) if (n > 0) out[day] = (out[day] ?? 0) + n / total;
  }
  return out;
}

/** 某一天各货币的金额：货币 → 金额（费用指标的气泡、合计用） */
export function costOn(data: ActivityData, day: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [currency, days] of Object.entries(data.costs)) {
    const n = days[day];
    if (n) out[currency] = n;
  }
  return out;
}

/** 各货币的金额写成一句话：$0.42、¥3.10、0.05 EUR；很小但不为零的留四位，为零的不写（写法同 jade/cost） */
export function moneyText(amounts: Record<string, number>): string {
  return money(Object.fromEntries(Object.entries(amounts).filter(([, n]) => n > 0)));
}

export interface Cell {
  key: string;
  date: Date;
  count: number;
  /** 0 是没有，1–4 越来越深 */
  level: number;
  future: boolean;
}

/**
 * 方块图的格子：一列一周（周日在上），最后一列是这一周；颜色的四档按有数的那些天的分位数分，
 * 一两天特别多的不会把别的天都压成最淡的
 */
export function heatmap(days: Record<string, number>, today = new Date()): { weeks: Cell[][]; max: number } {
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const start = new Date(end);
  start.setDate(end.getDate() - end.getDay() - WEEKS * 7);
  const counts: number[] = [];
  const cells: Cell[] = [];
  for (const d = new Date(start); cells.length < (WEEKS + 1) * 7; d.setDate(d.getDate() + 1)) {
    const key = dayKey(d);
    const future = d > end;
    const count = future ? 0 : (days[key] ?? 0);
    if (count > 0) counts.push(count);
    cells.push({ key, date: new Date(d), count, level: 0, future });
  }
  counts.sort((a, b) => a - b);
  const at = (q: number) => counts[Math.min(counts.length - 1, Math.floor(q * counts.length))] ?? 0;
  const cuts = [at(0.25), at(0.5), at(0.75)];
  for (const c of cells) if (c.count > 0) c.level = 1 + cuts.filter((x) => c.count > x).length;
  const weeks: Cell[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return { weeks, max: counts.at(-1) ?? 0 };
}

/** 过去一年的几个数：合计、有活动的天数、连着的天数（今天还没有也接着昨天算）、最多的一天 */
export function stats(days: Record<string, number>, today = new Date()) {
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const since = new Date(end);
  since.setDate(end.getDate() - 364);
  let total = 0;
  let active = 0;
  let longest = 0;
  let run = 0;
  let best: { key: string; count: number } | undefined;
  for (const d = new Date(since); d <= end; d.setDate(d.getDate() + 1)) {
    const key = dayKey(d);
    const n = days[key] ?? 0;
    total += n;
    if (n > 0) {
      active++;
      run++;
      longest = Math.max(longest, run);
      if (!best || n > best.count) best = { key, count: n };
    } else run = 0;
  }
  let current = 0;
  const d = new Date(end);
  if (!days[dayKey(d)]) d.setDate(d.getDate() - 1);
  while (days[dayKey(d)]) {
    current++;
    d.setDate(d.getDate() - 1);
  }
  return { total, active, current, longest, best };
}
