// renderers@1 的约定一致性检查（decoupling.md 第 5 节）：jade/renderers 和 replaces 它的插件都要通过。
// 不依赖测试框架，违反约定时抛 AssertionError。只登记 contract_check_ 开头的工具和事件，检查完撤销。

import assert from "node:assert/strict";
import type { Renderers } from "./types.ts";

export default async function checkRenderers(renderers: Renderers): Promise<void> {
  for (const m of ["tool", "event", "forTool", "forEvent"] as const) assert.equal(typeof renderers[m], "function", `renderers.${m} is a function`);
  const offs: (() => void)[] = [];
  try {
    const off = renderers.tool({ tool: "contract_check_tool", summary: (input) => `summary of ${JSON.stringify(input)}` });
    offs.push(off);
    assert.equal(typeof off, "function", "tool returns a revoke function");
    const found = renderers.forTool("contract_check_tool");
    assert.ok(found, "forTool finds a registered renderer");
    assert.equal(typeof found.plugin, "string", "an entry names the plugin that registered it");
    assert.equal(found.renderer.summary?.({ a: 1 }), 'summary of {"a":1}', "the found renderer is the registered one");
    // 同一个工具已有登记：跳过，先登记的留下
    const dup = renderers.tool({ tool: "contract_check_tool", summary: () => "second" });
    assert.equal(typeof dup, "function", "a skipped registration still returns a function");
    dup();
    assert.equal(renderers.forTool("contract_check_tool")?.renderer.summary?.({}), "summary of {}", "the first renderer for a tool stays");
    off();
    assert.equal(renderers.forTool("contract_check_tool"), undefined, "a revoked renderer is gone");
    off();

    // 事件：登记的是自己的事件名，按 "<插件 id>/<event>" 查
    const offEvent = renderers.event({ event: "contract-check-event", render: (data) => ({ line: `event ${String(data)}` }) });
    offs.push(offEvent);
    assert.equal(typeof offEvent, "function", "event returns a revoke function");
    assert.equal(renderers.forEvent("contract-check-event"), undefined, "an event is not found without its plugin's prefix");
    const plugin = found.plugin;
    const ev = renderers.forEvent(`${plugin}/contract-check-event`);
    assert.ok(ev, "forEvent finds a plugin's event by <plugin id>/<event>");
    assert.equal(ev.plugin, plugin);
    assert.deepEqual(ev.renderer.render("x"), { line: "event x" });
    offEvent();
    assert.equal(renderers.forEvent(`${plugin}/contract-check-event`), undefined, "a revoked event renderer is gone");
    assert.equal(renderers.forTool("contract_check_nothing"), undefined, "forTool of an unknown tool is undefined");
  } finally {
    for (const off of offs) off();
  }
}
