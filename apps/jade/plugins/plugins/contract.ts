// plugins@1 的约定一致性检查（decoupling.md 第 5 节）：jade/plugins 和 replaces 它的插件都要通过。
// 不依赖测试框架，违反约定时抛 AssertionError。只查列表和拒绝坏的参数，不安装、不删除任何东西。

import assert from "node:assert/strict";
import type { Plugins } from "./types.ts";

export default async function checkPlugins(plugins: Plugins): Promise<void> {
  for (const m of ["installed", "add", "update", "remove", "enable", "disable"] as const) assert.equal(typeof plugins[m], "function", `plugins.${m} is a function`);
  const all = await plugins.installed();
  assert.ok(Array.isArray(all), "installed returns a list");
  for (const p of all) {
    assert.equal(typeof p.id, "string", "an installed plugin has an id");
    assert.equal(typeof p.enabled, "boolean", "an installed plugin says whether it is enabled");
    assert.ok(p.layer === "user" || p.layer === "project", "bundled plugins are not listed");
  }
  // 名字会变成命令行参数和目录名：选项、路径都不收
  for (const bad of ["", "--force", "../x", "a/../b"]) {
    await assert.rejects(async () => plugins.remove(bad), `remove rejects ${JSON.stringify(bad)}`);
    await assert.rejects(async () => plugins.update([bad]), `update rejects ${JSON.stringify(bad)}`);
    await assert.rejects(async () => plugins.disable(bad), `disable rejects ${JSON.stringify(bad)}`);
  }
  for (const bad of ["", " ", "--link"]) await assert.rejects(async () => plugins.add(bad), `add rejects ${JSON.stringify(bad)}`);
}
