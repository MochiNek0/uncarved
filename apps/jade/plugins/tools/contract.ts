// tools@1 的约定一致性检查（decoupling.md 第 5 节）：jade/tools 和 replaces 它的插件都要通过。
// 不依赖测试框架，违反约定时抛 AssertionError。只登记 contract_check_ 开头的工具，检查完撤销。

import assert from "node:assert/strict";
import type { Tool } from "uncarved";
import type { Tools } from "./types.ts";

const tool = (name: string, description: string): Tool => ({
  name,
  description,
  inputSchema: { type: "object", properties: {} },
  effect: "read",
  concurrency: "safe",
  idempotent: true,
  execute: async () => ({ content: description }),
});

export default async function checkTools(tools: Tools): Promise<void> {
  for (const m of ["register", "list"] as const) assert.equal(typeof tools[m], "function", `tools.${m} is a function`);
  const mine = (name: string) => tools.list().filter((t) => t.name === name);
  const off = tools.register(tool("contract_check_a", "first"));
  let shown = true;
  const offWhen = tools.register(tool("contract_check_when", "conditional"), { when: () => shown });
  try {
    assert.equal(typeof off, "function", "register returns a revoke function");
    assert.equal(mine("contract_check_a").length, 1, "list includes a registered tool");
    const [t] = mine("contract_check_a");
    assert.equal(t!.description, "first");
    assert.equal(t!.effect, "read", "a listed tool keeps its declared effect");
    const r = await t!.execute({}, { toolUseId: "c", signal: new AbortController().signal, parent: { id: "contract-check", seq: 0 }, progress: () => {} } as never);
    assert.equal(r.content, "first", "a listed tool runs the registered execute");
    // when：每次 list 时再问
    assert.equal(mine("contract_check_when").length, 1, "a tool whose when() is true is listed");
    shown = false;
    assert.equal(mine("contract_check_when").length, 0, "a tool whose when() is false is not listed");
    shown = true;
    off();
    assert.equal(mine("contract_check_a").length, 0, "a revoked tool is gone from list");
    off();
  } finally {
    off();
    offWhen();
  }
}
