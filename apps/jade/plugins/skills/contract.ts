// skills@1 的约定一致性检查（decoupling.md 第 5 节）：jade/skills 和 replaces 它的插件都要通过。
// skill 列没列给模型要开会话才看得到（test/skills.test.ts）；这里守住调用方不开会话就能依赖的。

import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import type { Skills } from "./types.ts";

export default async function checkSkills(skills: Skills): Promise<void> {
  assert.equal(typeof skills.add, "function", "skills.add is a function");
  // 目录还不存在也收
  const off = skills.add(path.join(os.tmpdir(), "jade-contract-check-no-skills"));
  assert.equal(typeof off, "function", "add returns a revoke function");
  off();
  off();
  if (skills.only) {
    const undo = skills.only("contract-check-no-session", []);
    assert.equal(typeof undo, "function", "only returns a revoke function");
    undo();
    undo();
  }
  for (const bad of ["", "relative/skills", undefined]) assert.throws(() => skills.add(bad as string), `add refuses ${JSON.stringify(bad)}`);
}
