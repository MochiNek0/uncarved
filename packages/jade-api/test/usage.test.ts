import { expect, test } from "bun:test";
import { addUsage, costOf, money, PLUGIN_REQUEST, usageIn, usageOf } from "../src/usage.ts";

test("usageIn: a model reply carries its model; a plugin's own request has none; other events and junk count nothing", () => {
  expect(usageIn({ type: "model.responded", origin: { by: "model", model: "m1" }, data: { usage: { inputTokens: 10, outputTokens: 2 } } })).toEqual({
    model: "m1",
    usage: { inputTokens: 10, outputTokens: 2 },
  });
  expect(usageIn({ type: "x/compacted", origin: { by: "plugin" }, data: { usage: { inputTokens: 5 } } })).toEqual({ model: PLUGIN_REQUEST, usage: { inputTokens: 5 } });
  expect(usageIn({ type: "x/said", origin: { by: "user" }, data: { usage: { inputTokens: 5 } } })).toBeUndefined();
  expect(usageIn({ type: "x/compacted", origin: { by: "plugin" }, data: { usage: { inputTokens: "lots", outputTokens: -1 } } })).toBeUndefined();
  expect(usageOf({ inputTokens: 3, cacheReadTokens: Number.NaN })).toEqual({ inputTokens: 3 });
});

test("costOf prices cache reads and writes apart from the rest of the input; addUsage sums field by field", () => {
  expect(costOf({ inputTokens: 1_000_000, cacheReadTokens: 400_000, outputTokens: 100_000 }, { input: 10, output: 20, cacheRead: 1 })).toBeCloseTo(6 + 0.4 + 2, 6);
  expect(addUsage({ inputTokens: 1 }, { inputTokens: 2, outputTokens: 3 })).toEqual({ inputTokens: 3, outputTokens: 3 });
});

test("money: symbols for USD and CNY, four places when tiny, zero shown, negatives dropped", () => {
  expect(money({ USD: 0.12, CNY: 0.8, EUR: 1 })).toBe("$0.12 + ¥0.80 + 1.00 EUR");
  expect(money({ USD: 0.001 })).toBe("$0.0010");
  expect(money({ USD: 0 })).toBe("$0.00");
  expect(money({ USD: -1 })).toBe("");
});
