// voice@1 的约定一致性检查（decoupling.md 第 5 节）。

import assert from "node:assert/strict";
import type { Voice } from "./types.ts";

export default async function checkVoice(voice: Voice): Promise<void> {
  const s = voice.state();
  assert.equal(typeof s.supported, "boolean", "state().supported is a boolean");
  assert.equal(typeof s.installed, "boolean", "state().installed is a boolean");
  assert.equal(typeof s.hold, "boolean", "state().hold is a boolean");
  assert.equal(typeof s.interrupt, "boolean", "state().interrupt is a boolean");
  assert.ok(Number.isFinite(s.downloadMB), "state().downloadMB is a number");
  assert.equal(typeof s.natural.installed, "boolean", "state().natural.installed is a boolean");
  assert.ok(Number.isFinite(s.natural.downloadMB), "state().natural.downloadMB is a number");
  await assert.rejects(async () => voice.speak(""), "speak refuses when there is nothing to say");
  await assert.rejects(async () => voice.hear("no such recording", ""), "hear refuses a recording that was not started");
  await assert.rejects(async () => voice.finish("no such recording", null), "finish refuses a recording that was not started");
  assert.doesNotThrow(() => voice.cancel("no such recording"), "cancel of what is not there does nothing");
  assert.throws(() => voice.subscribe(1 as never), "subscribe refuses something that is not a function");
  const off = voice.subscribe(() => {});
  assert.equal(typeof off, "function", "subscribe returns a function");
  off();
}
