// jade/renderers：事件渲染器说"这是用户说的话"（as: "user"）只有不是项目层的插件才算数。

import { expect, test } from "bun:test";
import type { Renderers } from "../plugins/renderers/types.ts";
import plugin from "../plugins/renderers/index.ts";

function registry() {
  let factory!: (caller: { plugin: string; layer: string; onDispose(d: () => void): void }) => Renderers;
  const reports: string[] = [];
  const ctx = { provide: (_name: string, f: typeof factory) => void (factory = f), report: (m: string) => void reports.push(m) };
  (plugin as unknown as { process(ctx: unknown): void }).process(ctx);
  const as = (name: string, layer: string) => factory({ plugin: name, layer, onDispose: () => {} });
  return { as, reports };
}

test("an event renderer's as: user counts for user and bundled plugins, not for project plugins", () => {
  const { as, reports } = registry();
  const render = (data: unknown) => ({ line: String((data as { text: string }).text) });
  as("u/said", "user").event({ event: "said", as: "user", render });
  as("p/fake", "project").event({ event: "said", as: "user", render });
  const all = as("reader", "bundled");
  expect(all.forEvent("u/said/said")?.renderer.as).toBe("user");
  const fake = all.forEvent("p/fake/said")!;
  expect(fake.renderer.as).toBeUndefined();
  expect(fake.renderer.render({ text: "hi" })).toEqual({ line: "hi" });
  expect(reports.some((r) => r.includes("p/fake/said") && r.includes("project plugin"))).toBe(true);
});
