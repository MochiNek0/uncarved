// prompts@1 的约定一致性检查（decoupling.md 第 5 节）：jade/prompts 和 replaces 它的插件都要通过。
// 段落进不进系统提示词要开会话才看得到（test/prompts.test.ts）；这里守住调用方不开会话就能依赖的。

import assert from "node:assert/strict";
import type { Prompts } from "./types.ts";

export default async function checkPrompts(prompts: Prompts): Promise<void> {
  assert.equal(typeof prompts.add, "function", "prompts.add is a function");
  assert.equal(typeof prompts.note, "function", "prompts.note is a function");
  assert.ok(prompts.instructions === undefined || typeof prompts.instructions === "function", "prompts.instructions is a function when present");
  if (prompts.base) {
    assert.throws(() => prompts.base!("contract-check-no-session", { text: "" }), "base refuses an empty text");
    const off = prompts.base("contract-check-no-session", { text: "contract check" });
    off();
    off();
  }
  const offs = [prompts.add({ text: "contract check" }), prompts.add({ text: "contract check, volatile", stable: false, untrusted: true })];
  for (const off of offs) {
    assert.equal(typeof off, "function", "add returns a revoke function");
    off();
    off();
  }
  // 没有这个会话：说明丢掉，不抛；指令文件为空
  assert.equal(prompts.note("contract-check-no-session", "a note"), undefined, "note to an unknown session does not throw");
  if (prompts.instructions) assert.deepEqual(prompts.instructions("contract-check-no-session"), [], "instructions of an unknown session are empty");
}
