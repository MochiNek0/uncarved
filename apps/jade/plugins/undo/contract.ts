// undo@1 的约定一致性检查（decoupling.md 第 5 节）：jade/undo 和 replaces 它的插件都要通过。
// 记录改动要工具真的写文件（test/undo.test.ts、test/desktop.test.ts）；这里守住调用方不开会话就能依赖的。

import assert from "node:assert/strict";
import type { Undo } from "./types.ts";

const NONE = "jade-contract-check-no-session";

export default async function checkUndo(undo: Undo): Promise<void> {
  assert.equal(typeof undo.track, "function", "undo.track is a function");
  for (const m of ["changes", "diff", "written", "turnDiff", "patch"] as const) assert.ok(undo[m] === undefined || typeof undo[m] === "function", `undo.${m} is a function when present`);
  assert.equal(await undo.track(NONE, "contract check", async () => 42), 42, "track returns what fn returns");
  await assert.rejects(() => undo.track(NONE, "contract check", async () => Promise.reject(new Error("boom"))), /boom/, "track passes on what fn throws");

  if (undo.patch) {
    const p = undo.patch("a\nb\n", "a\nc\nb\nd\n");
    assert.equal(p.added, 2, "patch counts added lines");
    assert.equal(p.removed, 0, "patch counts removed lines");
    assert.ok(p.patch.startsWith("@@"), "patch is hunks without file headers");
    assert.ok(p.patch.includes("+c") && p.patch.includes("+d"), "patch shows the added lines");
    assert.deepEqual(undo.patch("same\n", "same\n"), { added: 0, removed: 0, patch: "" }, "the patch of no change is empty");
  }
  if (undo.changes) {
    const c = await undo.changes(NONE, []);
    assert.deepEqual(c.files, [], "no calls changed no files");
    assert.equal(typeof c.snapshot, "boolean");
  }
  if (undo.diff) assert.equal(await undo.diff(NONE, ["c"], "a.txt"), undefined, "the diff of a file nothing changed is undefined");
  if (undo.written) assert.equal(await undo.written(NONE, "c"), undefined, "a call that wrote nothing has no written file");
  if (undo.turnDiff) await assert.rejects(() => undo.turnDiff!(NONE, "t1"), "turnDiff of a turn that does not exist rejects");
}
