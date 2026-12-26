// 界面上用的几个格式化、排序（不带界面，测试直接用）

import { intlLocale, messages } from "./i18n.ts";

const m = messages(
  {
    now: "now",
    minutes: (n: number) => `${n}m`,
    hours: (n: number) => `${n}h`,
    days: (n: number) => `${n}d`,
    h: "h ",
    m: "m ",
    s: "s",
  },
  {
    now: "刚刚",
    minutes: (n) => `${n} 分钟`,
    hours: (n) => `${n} 小时`,
    days: (n) => `${n} 天`,
    h: "小时",
    m: "分",
    s: "秒",
  },
);

/** 用时：320 ms、12.3 s、1m 40s */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const min = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return min < 60 ? `${min}m ${s}s` : `${Math.floor(min / 60)}h ${min % 60}m`;
}

/** 一轮用了多久（同 dsh 的 formatRunDuration）：12s、1m 3s、1h 0m 5s；中文 12秒、1分3秒。不到 1 s 算 1 s */
export function runTime(ms: number): string {
  const total = Math.max(1, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const min = Math.floor(total / 60) % 60;
  const t = m();
  return `${h ? `${h}${t.h}` : ""}${total >= 60 ? `${min}${t.m}` : ""}${total % 60}${t.s}`;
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
  const min = Math.floor(ms / 60_000);
  if (min < 1) return m().now;
  if (min < 60) return m().minutes(min);
  const h = Math.floor(min / 60);
  if (h < 24) return m().hours(h);
  const d = Math.floor(h / 24);
  if (d < 30) return m().days(d);
  return new Date(iso).toLocaleDateString(intlLocale());
}

/** 上一级目录，分隔符照原样；已经是根目录时就是它自己 */
export function parentOf(p: string): string {
  const s = p.replace(/[\\/]+$/, "");
  const at = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  if (at < 0) return p;
  const dir = s.slice(0, at);
  // /app 的上一级是 /，C:\app 的是 C:\（C: 是当前目录，不是根）
  return dir === "" || /^[A-Za-z]:$/.test(dir) ? s.slice(0, at + 1) : dir;
}
