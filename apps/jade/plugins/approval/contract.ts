// approval@1 的约定一致性检查（decoupling.md 第 5 节）：jade/approval 和 replaces 它的插件都要通过。
// 核心不调用 approval@1，只看它的提供者是谁（jade.md 第 7 节）；这里守住别的插件（task、skills、shell……）用到的方法。
// 不依赖测试框架，违反约定时抛 AssertionError。会换审批模式，检查完换回原来的；检查要以用户层插件的身份调用。

import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import type { Approval, ApprovalMode } from "./types.ts";

const MODES: ApprovalMode[] = ["ask", "auto", "plan", "readonly", "yolo"];

export default async function checkApproval(approval: Approval): Promise<void> {
  for (const m of ["mode", "setMode", "allowRead", "allowWrite", "addApprover", "allows"] as const) assert.equal(typeof approval[m], "function", `approval.${m} is a function`);
  for (const m of ["readOnly", "recordAnswer"] as const) assert.ok(approval[m] === undefined || typeof approval[m] === "function", `approval.${m} is a function when present`);
  const was = approval.mode();
  assert.ok(MODES.includes(was), "mode is one of ask, auto, plan, readonly, yolo");
  try {
    approval.setMode("readonly");
    assert.equal(approval.mode(), "readonly", "setMode changes the mode");
    assert.throws(() => approval.setMode("jade-contract-check" as ApprovalMode), "setMode rejects a mode that does not exist");
    assert.equal(approval.mode(), "readonly", "a rejected setMode changes nothing");
  } finally {
    approval.setMode(was);
  }
  const dir = path.join(os.tmpdir(), "jade-contract-check-dir");
  for (const off of [approval.allowRead(dir), approval.allowWrite(dir), approval.addApprover(async () => undefined)]) {
    assert.equal(typeof off, "function", "allowRead, allowWrite and addApprover return a revoke function");
    off();
    off();
  }
  const call = { tool: { name: "read_file", effect: "read", concurrency: "safe", idempotent: true, description: "", inputSchema: {} }, call: { toolUseId: "c", name: "read_file", input: { path: dir } } };
  assert.equal(approval.allows("jade-contract-check-no-session", call as never), false, "allows for a session that does not exist is false");
  if (approval.readOnly) {
    const off = approval.readOnly("jade-contract-check-no-session");
    assert.equal(typeof off, "function", "readOnly returns a revoke function");
    off();
  }
  approval.recordAnswer?.("jade-contract-check-no-session", "c", ["yes"]);
}
