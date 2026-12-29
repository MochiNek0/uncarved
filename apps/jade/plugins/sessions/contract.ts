// sessions@1 的约定一致性检查（decoupling.md 第 5 节）：jade/sessions 和 replaces 它的插件都要通过。
// 不依赖测试框架，违反约定时抛 AssertionError。不写会话：只看一个没有会话的目录、一个不存在的会话。

import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import type { SessionIndex } from "./types.ts";

export default async function checkSessions(index: SessionIndex): Promise<void> {
  assert.equal(typeof index.list, "function", "sessions.list is a function");
  for (const m of ["all", "search", "rename", "subscribe"] as const) assert.ok(index[m] === undefined || typeof index[m] === "function", `sessions.${m} is a function when present`);
  const empty = path.join(os.tmpdir(), "jade-contract-check-no-sessions-here");
  assert.deepEqual(await index.list(empty), [], "a directory with no sessions lists none");
  if (index.all) {
    const groups = await index.all();
    assert.ok(Array.isArray(groups), "all returns an array");
    for (const g of groups) {
      assert.equal(typeof g.cwd, "string", "each group has its cwd");
      assert.ok(Array.isArray(g.sessions) && g.sessions.length > 0, "each group has sessions");
      const at = g.sessions.map((s) => s.at);
      assert.deepEqual(at, [...at].sort().reverse(), "a group's sessions are most recent first");
      for (const s of g.sessions) for (const k of ["id", "cwd", "title", "at"] as const) assert.equal(typeof s[k], "string", `a session summary has ${k}`);
    }
  }
  if (index.search) assert.deepEqual(await index.search("  "), [], "an empty query finds nothing");
  // 还没进索引的会话也可以改名，不抛
  if (index.rename) await index.rename("contract-check-not-indexed", "");
  if (index.subscribe) {
    const off = index.subscribe(() => {});
    assert.equal(typeof off, "function", "subscribe returns an unsubscribe function");
    off();
    off();
  }
}
