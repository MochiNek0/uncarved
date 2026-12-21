// withdraw@1 的约定一致性检查（decoupling.md 第 5 节）：jade/withdraw 和 replaces 它的插件都要通过。
// 撤回本身要一轮真的在跑（见 test/withdraw*.test.ts）；这里守住调用方在没有这一轮时能依赖的返回值。

import assert from "node:assert/strict";
import type { Withdraw } from "./types.ts";

export default async function checkWithdraw(withdraw: Withdraw): Promise<void> {
  assert.equal(typeof withdraw.arm, "function", "withdraw.arm is a function");
  assert.equal(withdraw.arm("contract-check-no-session"), false, "arm for a session with no running turn returns false");
}
