// jade/activity 的方块图怎么算（heatmap.ts）：格子、深浅、几个数、各指标。原来在 webui/test/store.test.ts。

import { describe, expect, test } from "bun:test";
import { costOn, dayKey, daysOf, heatmap, metricsOf, moneyText, stats } from "../plugins/activity/heatmap.ts";

describe("the activity heatmap", () => {
  // 2026-12-08 是星期二
  const today = new Date(2026, 11, 8, 15);
  test("53 columns of a week each, Sunday first, ending with this week; later days are marked", () => {
    const { weeks } = heatmap({}, today);
    expect(weeks).toHaveLength(53);
    expect(weeks.every((w) => w.length === 7)).toBe(true);
    expect(weeks[0]![0]!.date.getDay()).toBe(0);
    const last = weeks.at(-1)!;
    expect(last[2]!.key).toBe("2026-12-08");
    expect(last[2]!.future).toBe(false);
    expect(last[3]!.future).toBe(true);
  });
  test("four shades by quartiles of the days with messages, so one busy day does not wash out the rest", () => {
    const days: Record<string, number> = { "2026-12-01": 1, "2026-12-02": 2, "2026-12-03": 3, "2026-12-04": 4, "2026-12-05": 200 };
    const cells = new Map(heatmap(days, today).weeks.flat().map((c) => [c.key, c.level]));
    expect([1, 2, 3, 4, 5].map((d) => cells.get(`2026-12-0${d}`))).toEqual([1, 1, 2, 3, 4]);
    expect(cells.get("2026-12-06")).toBe(0);
    // 方块图之外的天不算
    expect(heatmap({ "2020-01-01": 9 }, today).max).toBe(0);
  });
  test("totals, active days, the current streak (today may still be empty) and the longest one", () => {
    const days = { "2026-12-07": 2, "2026-12-06": 1, "2026-12-05": 4, "2026-12-01": 1, "2026-11-30": 1, "2026-11-29": 1, "2026-11-28": 1, "2025-01-01": 50 };
    expect(stats(days, today)).toEqual({ total: 11, active: 7, current: 3, longest: 4, best: { key: "2026-12-05", count: 4 } });
    expect(stats({ ...days, "2026-12-08": 1 }, today).current).toBe(4);
    expect(stats({}, today)).toEqual({ total: 0, active: 0, current: 0, longest: 0, best: undefined });
    expect(dayKey(new Date(2026, 0, 2))).toBe("2026-01-02");
  });
  test("the metrics from activity@1; the cost metric adds up every currency", () => {
    const fresh = metricsOf({ messages: { "2026-12-01": 3 }, turns: { "2026-12-01": 2 }, interrupted: {}, tokens: { "2026-12-01": 5000 }, costs: { USD: { "2026-12-01": 0.5 }, CNY: { "2026-12-01": 2 } } });
    expect(daysOf(fresh, "turns")).toEqual({ "2026-12-01": 2 });
    expect(daysOf(fresh, "tokens")).toEqual({ "2026-12-01": 5000 });
    // 不同货币不相加：各自按占自己合计的份额
    expect(daysOf(fresh, "cost")).toEqual({ "2026-12-01": 2 });
    const two = metricsOf({ costs: { USD: { "2026-12-01": 1, "2026-12-02": 3 }, CNY: { "2026-12-02": 100 } } });
    expect(daysOf(two, "cost")).toEqual({ "2026-12-01": 0.25, "2026-12-02": 1.75 });
    expect(costOn(fresh, "2026-12-01")).toEqual({ USD: 0.5, CNY: 2 });
    expect(moneyText({ USD: 0.5, CNY: 2, EUR: 0.001 })).toBe("$0.50 + ¥2.00 + 0.0010 EUR");
    // 什么都没有时全是空的
    expect(metricsOf(undefined)).toEqual({ messages: {}, turns: {}, interrupted: {}, tokens: {}, costs: {} });
  });
});
