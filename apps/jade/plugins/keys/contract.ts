// keys@1 的约定一致性检查（decoupling.md 第 5 节）：jade/keys 和 replaces 它的插件都要通过。
// 不依赖测试框架，违反约定时抛 AssertionError。检查完撤销自己注册的键。

import assert from "node:assert/strict";
import type { Keys } from "./types.ts";

export default async function checkKeys(keys: Keys): Promise<void> {
  for (const m of ["register", "get", "list"] as const) assert.equal(typeof keys[m], "function", `keys.${m} is a function`);
  const run = () => {};
  for (const key of ["", "x", "ctrl+", "ctrl+shift+x", "meta+a"]) assert.throws(() => keys.register({ key, run }), `register rejects the key ${JSON.stringify(key)}`);
  // 前端自己用的键（ctrl+c 中断、ctrl+d 退出……）不能注册
  for (const key of ["ctrl+c", "ctrl+d"]) assert.throws(() => keys.register({ key, run }), `register rejects the reserved key ${key}`);

  let ran: string | undefined;
  const off = keys.register({ key: "Alt+9", description: "a contract check", run: (ctx) => void (ran = ctx.key) });
  try {
    assert.equal(typeof off, "function", "register returns a revoke function");
    const got = keys.get("alt+9");
    assert.ok(got, "get finds a key whatever the case");
    assert.equal(got.key.description, "a contract check");
    assert.equal(typeof got.plugin, "string", "an entry names the plugin that registered it");
    await got.key.run({ key: "alt+9", signal: new AbortController().signal });
    assert.equal(ran, "alt+9", "the found key's run is the registered one");
    const listed = keys.list().find((k) => k.key.toLowerCase() === "alt+9");
    assert.ok(listed, "list includes a registered key");
    assert.equal(listed.description, "a contract check");
    off();
    assert.equal(keys.get("alt+9")?.key.description === "a contract check", false, "a revoked key is gone");
    off();
  } finally {
    off();
  }
}
