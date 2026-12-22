// steer@1 的约定一致性检查（decoupling.md 第 5 节）：jade/steer 和 replaces 它的插件都要通过。
// steer@1 已经过时（一轮中途的话直接是内核里的用户消息），这里只守住调用方还能依赖的：没有这个会话时的返回值。

import assert from "node:assert/strict";
import type { Steer } from "./types.ts";

export default async function checkSteer(steer: Steer): Promise<void> {
  for (const m of ["push", "pending", "take", "subscribe"] as const) assert.equal(typeof steer[m], "function", `steer.${m} is a function`);
  assert.equal(steer.push("contract-check-no-session", "hi"), false, "push to a session that is not running returns false");
  assert.deepEqual(steer.pending("contract-check-no-session"), [], "pending of an unknown session is empty");
  assert.deepEqual(steer.take("contract-check-no-session"), [], "take of an unknown session is empty");
  const off = steer.subscribe(() => {});
  assert.equal(typeof off, "function", "subscribe returns an unsubscribe function");
  off();
  off();
}
