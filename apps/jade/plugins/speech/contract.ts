// speech@1 的约定一致性检查（decoupling.md 第 5 节）：jade/speech 和 replaces 它的插件都要通过。不下载、不真的识别。

import assert from "node:assert/strict";
import type { SpeechService } from "./types.ts";

export default async function checkSpeech(speech: SpeechService): Promise<void> {
  const s = speech.state();
  assert.equal(typeof s.supported, "boolean", "state().supported is a boolean");
  assert.equal(typeof s.installed, "boolean", "state().installed is a boolean");
  assert.ok(Number.isFinite(s.downloadMB) && s.downloadMB >= 0, "state().downloadMB is a number");
  assert.equal(typeof s.dir, "string", "state().dir is a string");
  assert.ok(s.supported || !s.installed, "what is not supported is not installed");
  assert.equal(typeof speech.install, "function", "speech.install is a function");
  if (s.installed) return;
  const { signal } = new AbortController();
  // 没装时说出来，不当作没听到话
  await assert.rejects(async () => speech.dictate(new Uint8Array(3200), signal), "dictate rejects when it is not installed");
  await assert.rejects(async () => speech.transcribe("missing.wav", signal), "transcribe rejects when it is not installed");
}
