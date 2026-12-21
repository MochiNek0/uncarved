// cost@1 的约定一致性检查（decoupling.md 第 5 节）：jade/cost 和 replaces 它的插件都要通过。
// 不依赖测试框架，违反约定时抛 AssertionError。只看换算：不开会话，不依赖配置里的单价。

import assert from "node:assert/strict";
import type { Cost } from "./types.ts";

export default async function checkCost(cost: Cost): Promise<void> {
  assert.equal(typeof cost.price, "function", "cost.price is a function");
  for (const m of ["usageIn", "usagesIn", "costOf", "currencyOf", "money", "usage", "subscribe"] as const) {
    assert.ok(cost[m] === undefined || typeof cost[m] === "function", `cost.${m} is a function when present`);
  }
  assert.equal(cost.price("jade-contract-check-no-such-model"), undefined, "a model without a price has none");

  const reply = { type: "model.responded", origin: { by: "model", model: "m1" }, data: { usage: { inputTokens: 10, outputTokens: 2 } } };
  if (cost.usageIn) {
    assert.deepEqual(cost.usageIn(reply), { model: "m1", usage: { inputTokens: 10, outputTokens: 2 } }, "usageIn reads a model reply's usage and model");
    assert.equal(cost.usageIn({ type: "x/other", origin: { by: "user" }, data: { usage: { inputTokens: 5 } } }), undefined, "a user's event has no usage");
    assert.equal(cost.usageIn({}), undefined, "an event without usage has none");
  }
  if (cost.usagesIn) {
    const all = cost.usagesIn(reply);
    assert.ok(Array.isArray(all), "usagesIn returns an array");
    assert.deepEqual(all, [{ model: "m1", usage: { inputTokens: 10, outputTokens: 2 } }], "usagesIn of a plain reply is its one usage");
    assert.deepEqual(cost.usagesIn({}), [], "usagesIn of an event without usage is empty");
  }
  // 单价是每百万 token
  if (cost.costOf) assert.equal(cost.costOf({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, { input: 3, output: 15 }), 18, "costOf prices per million tokens");
  if (cost.currencyOf) {
    assert.equal(cost.currencyOf({ input: 1, output: 1 }), "USD", "a price without a currency is in USD");
    assert.equal(cost.currencyOf({ input: 1, output: 1, currency: "cny" }), "CNY", "the currency is upper case");
  }
  if (cost.money) {
    assert.equal(typeof cost.money({ USD: 0.12 }), "string", "money writes the amounts as a string");
    assert.ok(cost.money({ USD: 0.12 }).includes("0.12"), "money shows the amount");
  }
  if (cost.usage) assert.equal(cost.usage("jade-contract-check-no-session"), undefined, "the usage of a session never seen is undefined");
  if (cost.subscribe) {
    const off = cost.subscribe(() => {});
    assert.equal(typeof off, "function", "subscribe returns an unsubscribe function");
    off();
    off();
  }
}
