// modes@1 的约定一致性检查（decoupling.md 第 5 节）：jade/modes 和 replaces 它的插件都要通过。
// 不依赖测试框架，违反约定时抛 AssertionError。会换模式，检查完换回原来的。

import assert from "node:assert/strict";
import type { Modes } from "./types.ts";

export default async function checkModes(modes: Modes): Promise<void> {
  for (const m of ["current", "list", "set", "cycle", "subscribe"] as const) assert.equal(typeof modes[m], "function", `modes.${m} is a function`);
  const list = modes.list();
  assert.ok(Array.isArray(list) && list.length > 0, "list has modes");
  for (const m of list) {
    assert.equal(typeof m.name, "string");
    assert.equal(typeof m.description, "string", "each mode has a description");
  }
  const names = list.map((m) => m.name);
  const was = modes.current();
  assert.ok(names.includes(was), "the current mode is one of the listed");
  if (modes.state) assert.deepEqual(modes.state(), { current: was, modes: list }, "state is current and list together");

  const seen: string[] = [];
  const off = modes.subscribe((m) => void seen.push(m));
  try {
    assert.equal(typeof off, "function", "subscribe returns an unsubscribe function");
    assert.throws(() => modes.set("jade-contract-check-no-such-mode"), "set rejects a mode that is not listed");
    assert.equal(modes.current(), was, "a rejected set changes nothing");
    const other = names.find((n) => n !== was);
    if (other !== undefined) {
      modes.set(other);
      assert.equal(modes.current(), other, "set changes the current mode");
      assert.ok(seen.includes(other), "subscribers hear about the change");
    }
    const next = modes.cycle();
    assert.ok(names.includes(next), "cycle returns a listed mode");
    assert.equal(modes.current(), next, "cycle changes the current mode to what it returns");
  } finally {
    off();
    off();
    modes.set(was);
  }
}
