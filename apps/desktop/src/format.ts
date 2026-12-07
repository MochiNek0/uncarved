// 界面上用的几个格式化、排序（不带界面，测试直接用）

/** 用时：320 ms、12.3 s、1m 40s */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return m < 60 ? `${m}m ${s}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** token 数：850、12.3K、1.2M */
export function tokens(n: number | undefined): string {
  if (n === undefined) return "";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}K`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** 会话最后用过是多久以前：刚刚、5m、3h、2d、日期 */
export function ago(iso: string | undefined, now = Date.now()): string {
  if (!iso) return "";
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d`;
  return new Date(iso).toLocaleDateString();
}

/** 名字按查询排：开头就对上的在前，其次是包含的，再次是按顺序含有这些字母的 */
export function rankModels<T extends { name: string }>(list: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return list;
  const score = (n: string) => {
    const s = n.toLowerCase();
    if (s.startsWith(q)) return 0;
    if (s.includes(q)) return 1;
    let i = 0;
    for (const ch of s) if (ch === q[i]) i++;
    return i === q.length ? 2 : -1;
  };
  return list
    .map((m, i) => ({ m, i, sc: score(m.name) }))
    .filter((x) => x.sc >= 0)
    .sort((a, b) => a.sc - b.sc || a.i - b.i)
    .map((x) => x.m);
}
