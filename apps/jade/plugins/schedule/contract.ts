// schedule@1 的约定一致性检查（decoupling.md 第 5 节）：jade/schedule 和 replaces 它的插件都要通过。
// 不依赖测试框架，违反约定时抛 AssertionError。建一个暂停的任务再删掉（不会到点运行）。

import assert from "node:assert/strict";
import os from "node:os";
import type { Schedules } from "./types.ts";

export default async function checkSchedules(schedules: Schedules): Promise<void> {
  for (const m of ["list", "create", "edit", "preview", "message"] as const) assert.equal(typeof schedules[m], "function", `schedule.${m} is a function`);
  const next = schedules.preview("0 9 * * 1", 2);
  assert.equal(next.length, 2, "preview gives count times");
  for (const t of next) assert.ok(!Number.isNaN(Date.parse(t)) && Date.parse(t) > Date.now(), "preview times are ISO and in the future");
  assert.ok(Date.parse(next[0]!) < Date.parse(next[1]!), "preview times are in order");
  assert.equal(schedules.preview("0 9 * * 1").length, 3, "preview gives 3 by default");
  assert.throws(() => schedules.preview("not a cron"), "preview rejects a bad cron");

  const before = (await schedules.list()).length;
  const t = await schedules.create({ prompt: "jade contract check", cron: "0 9 1 1 *", title: "Contract check", recurring: true, cwd: os.tmpdir() });
  try {
    for (const k of ["id", "title", "prompt", "cron", "cwd", "createdAt", "updatedAt"] as const) assert.equal(typeof t[k], "string", `a task has ${k}`);
    assert.equal(t.prompt, "jade contract check");
    assert.equal(t.status, "active", "a new task is active");
    assert.ok((await schedules.list()).some((x) => x.id === t.id), "list includes a created task");
    const paused = await schedules.edit(t.id, "pause");
    assert.equal(paused?.status, "paused", "pause pauses");
    assert.equal(paused?.next, undefined, "a paused task has no next run");
    const renamed = await schedules.edit(t.id, "update", { title: "Contract check, renamed" });
    assert.equal(renamed?.title, "Contract check, renamed", "update changes the title");
    assert.equal(typeof (await schedules.message(t.id)), "string", "message is the text sent to the session");
  } finally {
    assert.equal(await schedules.edit(t.id, "delete"), undefined, "delete returns undefined");
  }
  assert.ok(!(await schedules.list()).some((x) => x.id === t.id), "a deleted task is gone");
  assert.equal((await schedules.list()).length, before);
}
