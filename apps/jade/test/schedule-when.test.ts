// 定时任务页的"什么时候"和 cron 的换算（plugins/schedule/when.ts）

import { expect, test } from "bun:test";
import { defaultWhen, fromCron, onceAt, toCron, type When } from "../plugins/schedule/when.ts";

const w = (p: Partial<When>): When => ({ ...defaultWhen(new Date(2026, 11, 17)), ...p });

test("the common choices become cron, and come back as the same choice", () => {
  const cases: [Partial<When>, string, boolean][] = [
    [{ freq: "daily", time: "09:05" }, "5 9 * * *", true],
    [{ freq: "weekdays", time: "18:30" }, "30 18 * * 1-5", true],
    [{ freq: "weekly", time: "08:00", days: [5, 1, 3, 1] }, "0 8 * * 1,3,5", true],
    [{ freq: "hourly", minute: 15 }, "15 * * * *", true],
    [{ freq: "once", time: "07:45", date: "2027-01-02" }, "45 7 2 1 *", false],
  ];
  for (const [when, cron, recurring] of cases) {
    expect(toCron(w(when))).toEqual({ cron, recurring });
    const back = fromCron(cron, recurring, when.freq === "once" ? new Date(2027, 0, 2, 7, 45).toISOString() : undefined);
    expect(back.freq).toBe(when.freq!);
    expect(toCron(back)).toEqual({ cron, recurring });
  }
});

test("a cron that is none of the common choices is custom, and keeps whether it runs once", () => {
  expect(fromCron("*/10 9-17 * * 1-5", true)).toMatchObject({ freq: "custom", cron: "*/10 9-17 * * 1-5", once: false });
  expect(fromCron("0 9 * * *", false)).toMatchObject({ freq: "custom", once: true });
  expect(fromCron("0 9 1 * *", true).freq).toBe("custom");
  expect(toCron(w({ freq: "custom", cron: "  0   9 * *  1 ", once: true }))).toEqual({ cron: "0 9 * * 1", recurring: false });
  // 星期 7 也是周日
  expect(fromCron("0 9 * * 7,1", true)).toMatchObject({ freq: "weekly", days: [0, 1] });
});

test("what is missing is named", () => {
  expect(() => toCron(w({ freq: "weekly", days: [] }))).toThrow("days");
  expect(() => toCron(w({ freq: "daily", time: "" }))).toThrow("time");
  expect(() => toCron(w({ freq: "hourly", minute: 60 }))).toThrow("minute");
  expect(() => toCron(w({ freq: "hourly", minute: Number.NaN }))).toThrow("minute");
  expect(() => toCron(w({ freq: "once", date: "" }))).toThrow("date");
  expect(() => toCron(w({ freq: "custom", cron: " " }))).toThrow("cron");
});

test("a one-time task's year comes from its next run", () => {
  expect(fromCron("0 9 3 1 *", false, new Date(2028, 0, 3, 9, 0).toISOString())).toMatchObject({ freq: "once", date: "2028-01-03", time: "09:00" });
  expect(onceAt(w({ freq: "once", date: "2027-03-04", time: "10:20" }))).toEqual(new Date(2027, 2, 4, 10, 20));
  expect(onceAt(w({ freq: "daily" }))).toBeUndefined();
  expect(onceAt(w({ freq: "once", date: "2026-02-30", time: "10:00" }))).toBeUndefined();
  expect(() => toCron(w({ freq: "once", date: "2026-02-30", time: "10:00" }))).toThrow("date");
  expect(fromCron("0 9 0 1 *", false).freq).toBe("custom");
  expect(fromCron("0 9 1 0 *", false).freq).toBe("custom");
});

test("a paused or finished one-time task on Feb 29 picks the next leap year; a date no calendar has is custom", () => {
  const leap = fromCron("0 9 29 2 *", false);
  expect(leap.freq).toBe("once");
  const at = onceAt(leap)!;
  expect(at).toBeDefined();
  expect([at.getMonth(), at.getDate()]).toEqual([1, 29]);
  expect(at.getTime()).toBeGreaterThan(Date.now());
  expect(fromCron("0 9 31 4 *", false).freq).toBe("custom");
});
