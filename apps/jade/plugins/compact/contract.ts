// compact@1 的约定一致性检查（decoupling.md 第 5 节）：jade/compact 和 replaces 它的插件都要通过。

import assert from "node:assert/strict";
import type { Compact } from "./types.ts";

export default async function checkCompact(compact: Compact): Promise<void> {
  assert.equal(typeof compact.threshold, "function", "compact.threshold is a function");
  const t = compact.threshold();
  assert.ok(typeof t === "number" && Number.isFinite(t) && t > 0, "threshold is a positive number of tokens");
  if (compact.derivedKey !== undefined) assert.ok(typeof compact.derivedKey === "string" && compact.derivedKey.length > 0, "derivedKey is a non-empty string when present");
}
