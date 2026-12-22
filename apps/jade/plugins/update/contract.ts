// updates@1 的约定一致性检查（decoupling.md 第 5 节）：jade/update 和 replaces 它的插件都要通过。
// 不联网、不改配置：check、install 会连 npm，这里只看参数不对时的拒绝；status、log、state 只读本地。

import assert from "node:assert/strict";
import type { Updates } from "./types.ts";

export default async function checkUpdates(updates: Updates): Promise<void> {
  for (const m of ["check", "install", "status", "log"] as const) assert.equal(typeof updates[m], "function", `updates.${m} is a function`);
  for (const m of ["state", "configure"] as const) assert.ok(updates[m] === undefined || typeof updates[m] === "function", `updates.${m} is a function when present`);
  await assert.rejects(async () => updates.check("nightly" as never), "check rejects a channel that does not exist");
  await assert.rejects(async () => updates.install(""), "install rejects an empty version");

  const s = await updates.status();
  assert.equal(typeof s.busy, "boolean", "status says whether an update is running");
  assert.equal(typeof s.logPath, "string", "status names the log file");
  const log = await updates.log(5);
  assert.ok(Array.isArray(log.lines) && log.lines.length <= 5, "log gives at most the lines asked for");
  assert.equal(typeof log.truncated, "boolean");
  if (updates.state) {
    const st = await updates.state();
    assert.equal(typeof st.version, "string", "state has the running version");
    for (const k of ["enabled", "auto", "busy"] as const) assert.equal(typeof st[k], "boolean", `state.${k} is a boolean`);
    assert.ok(st.channel === "stable" || st.channel === "prerelease", "state.channel is stable or prerelease");
  }
  if (updates.configure) await assert.rejects(async () => updates.configure!("nope" as never, true), "configure rejects a setting that does not exist");
}
