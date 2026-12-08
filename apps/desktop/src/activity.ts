// 空白页的方块图（ui/Overview.tsx）怎么算：一格一天、一列一周，颜色分四档；过去一年的几个数。
// activity 给的是日期 YYYY-MM-DD（本机时区）→ 那天发的消息数

/** 方块图画多少周（加上这一周） */
const WEEKS = 52;

/** 本机时区的 YYYY-MM-DD（同 jade 那边数的） */
export function dayKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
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
 * 方块图的格子：一列一周（周日在上），最后一列是这一周；颜色的四档按有消息的那些天的分位数分，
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

/** 过去一年的几个数：消息、有消息的天数、连着的天数（今天还没发也接着昨天算）、最多的一天 */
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
