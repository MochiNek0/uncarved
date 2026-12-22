import { expect, test } from "bun:test";
// jade/cost 的用量换算（plugins/cost/usage.ts，原来在 @uncarved/jade-api/usage）。

import { addUsage, costOf, money, PLUGIN_REQUEST, usageIn, usageOf, usagesIn } from "../plugins/cost/usage.ts";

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

test("usagesIn: a sub-agent's usage is split by the models it used; what byModel leaves out stays a plugin request", () => {
  const ev = (data: unknown) => ({ type: "jade/task/subagent", origin: { by: "plugin" }, data });
  // 没有 byModel（旧日志、压缩）：同 usageIn
  expect(usagesIn(ev({ usage: { inputTokens: 5 } }))).toEqual([{ model: PLUGIN_REQUEST, usage: { inputTokens: 5 } }]);
  expect(usagesIn(ev({ usage: { inputTokens: 5 }, byModel: "x" }))).toEqual([{ model: PLUGIN_REQUEST, usage: { inputTokens: 5 } }]);
  // 子 Agent 的合计和按模型分的（jade/task、jade/computer 记的样子）
  const t = {
    total: { inputTokens: 170, outputTokens: 10, cacheReadTokens: 30, cacheWriteTokens: 0 },
    byModel: { cheap: { inputTokens: 150, outputTokens: 10, cacheReadTokens: 30 }, read: { inputTokens: 20 } },
  };
  expect(usagesIn(ev({ usage: t.total, byModel: t.byModel }))).toEqual([
    { model: "cheap", usage: { inputTokens: 150, outputTokens: 10, cacheReadTokens: 30 } },
    { model: "read", usage: { inputTokens: 20 } },
  ]);
  // 分出去的不超过合计，剩下的按插件请求；写错的条目跳过
  expect(usagesIn(ev({ usage: { inputTokens: 100, outputTokens: 4 }, byModel: { a: { inputTokens: 60 }, b: { inputTokens: 60 }, bad: { inputTokens: "x" } } }))).toEqual([
    { model: "a", usage: { inputTokens: 60 } },
    { model: "b", usage: { inputTokens: 40 } },
    { model: PLUGIN_REQUEST, usage: { outputTokens: 4 } },
  ]);
  // 模型的回复不看 byModel；别人发的事件、没有用量的什么都没有
  expect(usagesIn({ type: "model.responded", origin: { by: "model", model: "m" }, data: { usage: { inputTokens: 1 }, byModel: { z: { inputTokens: 1 } } } })).toEqual([{ model: "m", usage: { inputTokens: 1 } }]);
  expect(usagesIn({ type: "x/said", origin: { by: "user" }, data: { usage: { inputTokens: 1 } } })).toEqual([]);
});
