// 定时任务页的"什么时候"和 cron 的换算（plugins/schedule/when.ts）

import { expect, test } from "bun:test";
import path from "node:path";
import { dateOf, defaultWhen, fromCron, monthDays, onceAt, toCron, type When } from "../plugins/schedule/when.ts";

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

test("next runs across daylight saving changes are never in the past", async () => {
  // 时区只在进程启动时读：另起一个进程
  const file = path.join(import.meta.dir, "../plugins/schedule/cron.ts").replaceAll("\\", "/");
  const run = async (zone: string, cases: [cron: string, from: string][]) => {
    const code = `import { nextRun } from ${JSON.stringify(file)};
      console.log(JSON.stringify([Intl.DateTimeFormat().resolvedOptions().timeZone, ...${JSON.stringify(cases)}.map(([c, f]) => nextRun(c, new Date(f)))]));`;
    const p = Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, TZ: zone }, stdout: "pipe", stderr: "inherit" });
    return JSON.parse(await new Response(p.stdout).text());
  };
  // 2026-11-01 纽约 01:00-02:00 走两遍：第一遍从 05:00Z，第二遍从 06:00Z；2026-03-08 没有 02:00-03:00
  expect(
    await run("America/New_York", [
      ["*/5 * * * *", "2026-11-01T06:10:30Z"],
      ["* * * * *", "2026-11-01T05:59:00Z"],
      ["30 1 * * *", "2026-11-01T05:10:00Z"],
      ["30 1 * * *", "2026-11-01T05:30:00Z"],
      ["30 1 * * *", "2026-11-01T06:10:00Z"],
      ["0 9 * * *", "2026-11-01T06:10:00Z"],
      ["0 * * * *", "2026-03-08T06:30:00Z"],
    ]),
  ).toEqual(["America/New_York", "2026-11-01T06:15:00.000Z", "2026-11-01T06:00:00.000Z", "2026-11-01T05:30:00.000Z", "2026-11-02T06:30:00.000Z", "2026-11-02T06:30:00.000Z", "2026-11-01T14:00:00.000Z", "2026-03-08T07:00:00.000Z"]);
  // 豪勋爵岛只拨半小时：2026-04-05 的 01:30-02:00 走两遍（第二遍从 15:00Z）；加尔各答差半小时、没有夏令时
  expect(await run("Australia/Lord_Howe", [["*/10 * * * *", "2026-04-04T15:05:00Z"], ["40 1 * * *", "2026-04-04T15:05:00Z"]])).toEqual(["Australia/Lord_Howe", "2026-04-04T15:10:00.000Z", "2026-04-05T15:10:00.000Z"]);
  expect((await run("Asia/Kolkata", [["0 9 * * *", "2026-04-04T15:05:00Z"]]))[1]).toBe("2026-04-05T03:30:00.000Z");
});

test("the calendar shows six weeks from Monday, filled with the neighbouring months", () => {
  // 2026 年 12 月 1 日是周二；2027 年 2 月 1 日是周一；2026 年 11 月 1 日是周日
  for (const [y, m, first, last] of [
    [2026, 11, "2026-11-30", "2027-01-10"],
    [2027, 1, "2027-02-01", "2027-03-14"],
    [2026, 10, "2026-10-26", "2026-12-06"],
  ] as const) {
    const days = monthDays(y, m);
    expect(days.length).toBe(42);
    expect(days[0]!.getDay()).toBe(1);
    expect([dateOf(days[0]!), dateOf(days[41]!)]).toEqual([first, last]);
    expect(new Set(days.map(dateOf)).size).toBe(42);
  }
});
