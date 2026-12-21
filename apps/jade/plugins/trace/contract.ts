// trace@1 的约定一致性检查（decoupling.md 第 5 节）：jade/trace 和 replaces 它的插件都要通过。
// 轨迹的内容要会话真的跑过（test/trace.test.ts）；这里守住调用方不开会话就能依赖的。

import assert from "node:assert/strict";
import type { TraceService } from "./types.ts";

export default async function checkTrace(trace: TraceService): Promise<void> {
  for (const m of ["steps", "details", "subscribe"] as const) assert.equal(typeof trace[m], "function", `trace.${m} is a function`);
  assert.deepEqual(await trace.steps("jade-contract-check-no-session"), { steps: [], more: false }, "steps of an unknown session is empty");
  await assert.rejects(() => trace.steps(""), "steps rejects an empty session id");
  await assert.rejects(() => trace.details("jade-contract-check-no-session", "s1"), "details of a step that does not exist rejects");
  const off = trace.subscribe(() => {});
  assert.equal(typeof off, "function", "subscribe returns an unsubscribe function");
  off();
  off();
}
