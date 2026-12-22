// activity@1 的约定一致性检查（decoupling.md 第 5 节）：jade/activity 和 replaces 它的插件都要通过。

import assert from "node:assert/strict";
import type { Activity } from "./types.ts";

const isCounts = (r: unknown) => typeof r === "object" && r !== null && !Array.isArray(r) && Object.values(r).every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0);

export default async function checkActivity(activity: Activity): Promise<void> {
  assert.equal(typeof activity.summary, "function", "activity.summary is a function");
  const a = await activity.summary();
  for (const k of ["messages", "turns", "interrupted", "tokens"] as const) {
    assert.ok(isCounts(a[k]), `summary().${k} maps days to counts`);
    for (const day of Object.keys(a[k])) assert.match(day, /^\d{4}-\d{2}-\d{2}$/, `summary().${k} is keyed by YYYY-MM-DD`);
  }
  assert.ok(typeof a.costs === "object" && a.costs !== null, "summary().costs is an object");
  for (const [currency, days] of Object.entries(a.costs)) {
    assert.match(currency, /^[A-Z]{3}$/, "costs are keyed by an upper-case currency");
    assert.ok(isCounts(days), "each currency maps days to amounts");
  }
  // 再取一次：没变的日志用缓存，结果一样
  assert.deepEqual(await activity.summary(), a, "a second summary with no new logs is the same");
}
