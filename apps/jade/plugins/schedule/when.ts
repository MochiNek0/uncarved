// 定时任务页的"什么时候"：常用的几种（每天、工作日、每周几、每小时、只一次）和 cron 互相换算，自定义的直接写 cron。
// cron 是 jade/schedule 的五字段（分 时 日 月 星期，本机时区）；对不对、下几次是什么时候由 jade/schedule 的 schedule@1.preview 算

export type Freq = "daily" | "weekdays" | "weekly" | "hourly" | "once" | "custom";

export interface When {
  freq: Freq;
  /** HH:MM：每天、工作日、每周、只一次 */
  time: string;
  /** 每周的哪几天，0 是周日 */
  days: number[];
  /** 每小时的第几分 */
  minute: number;
  /** YYYY-MM-DD：只一次 */
  date: string;
  /** 自定义 */
  cron: string;
  /** 自定义的只运行一次 */
  once: boolean;
}

const pad = (n: number) => String(n).padStart(2, "0");
/** YYYY-MM-DD，本机时区 */
export const dateOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** 日历上一个月的格子：周一在前，六行，前后用相邻月份的日子补满；month 从 0 数 */
export function monthDays(year: number, month: number): Date[] {
  const lead = (new Date(year, month, 1).getDay() + 6) % 7;
  return Array.from({ length: 42 }, (_, i) => new Date(year, month, 1 - lead + i));
}

/** 新建时的默认：每天 09:00 */
export function defaultWhen(now = new Date()): When {
  return { freq: "daily", time: "09:00", days: [1], minute: 0, date: dateOf(now), cron: "0 9 * * *", once: false };
}

const hm = (time: string): [number, number] => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error("time");
  return [Number(m[1]), Number(m[2])];
};

/** 换成 cron；填得不对（没有时间、每周一天都没选）时抛错，message 是哪一项 */
export function toCron(w: When): { cron: string; recurring: boolean } {
  switch (w.freq) {
    case "daily":
    case "weekdays":
    case "weekly": {
      const [h, m] = hm(w.time);
      if (w.freq === "weekly" && w.days.length === 0) throw new Error("days");
      const dow = w.freq === "daily" ? "*" : w.freq === "weekdays" ? "1-5" : [...new Set(w.days)].sort((a, b) => a - b).join(",");
      return { cron: `${m} ${h} * * ${dow}`, recurring: true };
    }
    case "hourly":
      if (!Number.isInteger(w.minute) || w.minute < 0 || w.minute > 59) throw new Error("minute");
      return { cron: `${w.minute} * * * *`, recurring: true };
    case "once": {
      const [h, m] = hm(w.time);
      const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(w.date);
      if (!d || !onceAt(w)) throw new Error("date");
      return { cron: `${m} ${h} ${Number(d[3])} ${Number(d[2])} *`, recurring: false };
    }
    case "custom": {
      const cron = w.cron.trim().split(/\s+/).join(" ");
      if (!cron) throw new Error("cron");
      return { cron, recurring: !w.once };
    }
  }
}

/** 只一次的那个时间点（本机时区）；不是只一次、填得不对或日历溢出（如 2 月 30 日）时 undefined */
export function onceAt(w: When): Date | undefined {
  if (w.freq !== "once") return undefined;
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(w.date);
  const t = /^(\d{1,2}):(\d{2})$/.exec(w.time);
  if (!d || !t) return undefined;
  const y = Number(d[1]);
  const mo = Number(d[2]);
  const day = Number(d[3]);
  const h = Number(t[1]);
  const mi = Number(t[2]);
  if (mo < 1 || mo > 12 || day < 1 || day > 31 || h > 23 || mi > 59) return undefined;
  const out = new Date(y, mo - 1, day, h, mi);
  if (out.getFullYear() !== y || out.getMonth() !== mo - 1 || out.getDate() !== day) return undefined;
  return out;
}

/**
 * 从任务的 cron 认出是常用的哪一种（编辑时照着摆好）；认不出的是自定义。
 * next 是任务的下一次（ISO）：只一次的 cron 里没有年份，从它取
 */
export function fromCron(cron: string, recurring: boolean, next?: string): When {
  const base = { ...defaultWhen(), cron, once: !recurring };
  const p = cron.trim().split(/\s+/);
  const num = (s: string | undefined, max: number, min = 0) =>
    s !== undefined && /^\d{1,2}$/.test(s) && Number(s) >= min && Number(s) <= max ? Number(s) : undefined;
  const [mi, ho, dom, mon, dow] = p;
  const minute = num(mi, 59);
  const hour = num(ho, 23);
  if (p.length !== 5 || minute === undefined) return { ...base, freq: "custom" };
  const time = hour === undefined ? base.time : `${pad(hour)}:${pad(minute)}`;
  if (recurring && ho === "*" && dom === "*" && mon === "*" && dow === "*") return { ...base, freq: "hourly", minute };
  if (hour === undefined) return { ...base, freq: "custom" };
  if (recurring && dom === "*" && mon === "*") {
    if (dow === "*") return { ...base, freq: "daily", time };
    if (dow === "1-5") return { ...base, freq: "weekdays", time };
    if (dow && /^[0-7](,[0-7])*$/.test(dow)) return { ...base, freq: "weekly", time, days: [...new Set(dow.split(",").map((d) => Number(d) % 7))].sort((a, b) => a - b) };
  }
  const day = num(dom, 31, 1);
  const month = num(mon, 12, 1);
  if (!recurring && day !== undefined && month !== undefined && dow === "*") {
    const at = next ? new Date(next) : undefined;
    let year: number;
    if (at && at.getMonth() + 1 === month && at.getDate() === day) {
      year = at.getFullYear();
    } else {
      // 下一个有这一天、且还没过的年份：2 月 29 日要等到闰年；4 月 31 日这类日历里没有的认不出
      const now = new Date();
      year = now.getFullYear();
      for (;;) {
        const cand = new Date(year, month - 1, day, hour, minute);
        if (cand.getMonth() === month - 1 && cand.getTime() > now.getTime()) break;
        if (++year > now.getFullYear() + 8) return { ...base, freq: "custom" };
      }
    }
    return { ...base, freq: "once", time, date: `${year}-${pad(month)}-${pad(day)}` };
  }
  return { ...base, freq: "custom" };
}
