// voice@1 的约定一致性检查（decoupling.md 第 5 节）。

import assert from "node:assert/strict";
import type { Voice } from "./types.ts";

export default async function checkVoice(voice: Voice): Promise<void> {
  const s = voice.state();
  assert.equal(typeof s.supported, "boolean", "state().supported is a boolean");
  assert.equal(typeof s.installed, "boolean", "state().installed is a boolean");
  assert.ok(Number.isFinite(s.downloadMB), "state().downloadMB is a number");
  await assert.rejects(async () => voice.dictate("s", 1 as never), "dictate refuses a recording that is not a string");
  assert.throws(() => voice.subscribe(1 as never), "subscribe refuses something that is not a function");
  const off = voice.subscribe(() => {});
  assert.equal(typeof off, "function", "subscribe returns a function");
  off();
}
