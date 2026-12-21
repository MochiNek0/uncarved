// completions@1 的约定一致性检查（decoupling.md 第 5 节）：jade/completions 和 replaces 它的插件都要通过。
// 不依赖测试框架，违反约定时抛 AssertionError。只用不常用的触发字符，检查完撤销自己登记的。

import assert from "node:assert/strict";
import type { Completions } from "./types.ts";

export default async function checkCompletions(completions: Completions): Promise<void> {
  for (const m of ["register", "list"] as const) assert.equal(typeof completions[m], "function", `completions.${m} is a function`);
  const candidates = async (dir?: string) => (dir ? [`${dir}x`] : ["a/", "b.txt"]);
  for (const trigger of ["", "ab"]) assert.throws(() => completions.register({ trigger, label: "x", candidates }), `register rejects the trigger ${JSON.stringify(trigger)}`);

  const off = completions.register({ trigger: "¤", label: "contract", hint: "a contract check", candidates });
  try {
    assert.equal(typeof off, "function", "register returns a revoke function");
    const mine = () => completions.list().filter((c) => c.completion.trigger === "¤");
    assert.equal(mine().length, 1, "list includes a registered completion");
    const [entry] = mine();
    assert.equal(entry!.completion.label, "contract");
    assert.equal(typeof entry!.plugin, "string", "an entry names the plugin that registered it");
    assert.deepEqual(await entry!.completion.candidates(), ["a/", "b.txt"], "a listed completion's candidates are the registered ones");
    assert.deepEqual(await entry!.completion.candidates("../"), ["../x"], "candidates gets the directory");
    // 同一个调用方再用同一个触发字符：先登记的留下
    const dup = completions.register({ trigger: "¤", label: "second", candidates });
    assert.equal(typeof dup, "function", "a skipped register still returns a function");
    dup();
    assert.deepEqual(mine().map((c) => c.completion.label), ["contract"], "the first of two registrations of a trigger stays");
    off();
    assert.equal(mine().length, 0, "a revoked completion is gone from list");
    off();
  } finally {
    off();
  }
}
