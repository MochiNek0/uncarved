// 约定一致性（decoupling.md 第 5 节）：每个服务一套检查，内置的提供者和 replaces 它们的第三方插件都要通过。
// 检查在 src/contracts/（核心定义的约定，例如 ui@1）和 plugins/<name>/contract.ts（插件的约定）里，不依赖测试框架，
// 第三方插件可以拿同一份检查自己。每份检查还要能认出一个故意违反约定的实现，免得它什么也没查。

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { conform } from "./contract-host.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const kit = (p: string) => path.join(ROOT, p);
const check = async (p: string) => (await import(kit(p))).default as (svc: unknown) => Promise<void>;

/** 服务 → 检查和要检查的内置提供者（flags 选前端） */
const KITS: Record<string, { kit: string; providers: [plugin: string, flags?: string[]][]; broken: () => unknown }> = {
  "ui@1": {
    kit: "src/contracts/ui.ts",
    providers: [["jade/tui"], ["jade/print", ["-p"]], ["jade/serve", ["--serve"]], ["jade/desktop", ["--desktop"]], ["jade/webui", ["--web"]]],
    // 中止了的问题一直不回答
    broken: () => ({ interactive: true, notify: () => {}, select: () => new Promise(() => {}), input: async () => undefined }),
  },
  "commands@1": {
    kit: "plugins/commands/contract.ts",
    providers: [["jade/commands"]],
    // 不分大小写的查找做成了分大小写
    broken: () => {
      const m = new Map<string, { command: { name: string }; plugin: string }>();
      return {
        register: (c: { name: string; run?: unknown }) => {
          if (!/^[a-z0-9][a-z0-9_-]*$/i.test(c.name) || typeof c.run !== "function") throw new Error("bad");
          m.set(c.name, { command: c, plugin: "x" });
          return () => m.delete(c.name);
        },
        get: (n: string) => m.get(n),
        list: () => [...m.values()].map((e) => ({ name: e.command.name, plugin: e.plugin })),
        byPrefix: () => undefined,
      };
    },
  },
  "completions@1": {
    kit: "plugins/completions/contract.ts",
    providers: [["jade/completions"]],
    // 撤销函数什么也不做
    broken: () => {
      const all: { completion: { trigger: string }; plugin: string }[] = [];
      return {
        register: (c: { trigger: string }) => {
          if ([...c.trigger].length !== 1) throw new Error("bad");
          all.push({ completion: c, plugin: "x" });
          return () => {};
        },
        list: () => all,
      };
    },
  },
  "keys@1": {
    kit: "plugins/keys/contract.ts",
    providers: [["jade/keys"]],
    // 保留键也收
    broken: () => ({ register: (k: { key: string }) => {
      if (!/^(ctrl|alt)\+[a-z0-9]$/i.test(k.key)) throw new Error("bad");
      return () => {};
    }, get: () => undefined, list: () => [] }),
  },
  "steer@1": {
    kit: "plugins/steer/contract.ts",
    providers: [["jade/steer"]],
    // 没有这个会话也说收下了
    broken: () => ({ push: () => true, pending: () => [], take: () => [], subscribe: () => () => {} }),
  },
  "withdraw@1": {
    kit: "plugins/withdraw/contract.ts",
    providers: [["jade/withdraw"]],
    broken: () => ({ arm: () => true }),
  },
  "tools@1": {
    kit: "plugins/tools/contract.ts",
    providers: [["jade/tools"]],
    // 不管 when
    broken: () => {
      const all = new Map<string, unknown>();
      return { register: (t: { name: string }) => (all.set(t.name, t), () => all.delete(t.name)), list: () => [...all.values()] };
    },
  },
  "renderers@1": {
    kit: "plugins/renderers/contract.ts",
    providers: [["jade/renderers"]],
    // 事件不按 "<插件>/<事件>" 查
    broken: () => {
      const tools = new Map<string, unknown>();
      const events = new Map<string, unknown>();
      return {
        tool: (r: { tool: string }) => (tools.has(r.tool) ? () => {} : (tools.set(r.tool, r), () => tools.delete(r.tool))),
        event: (r: { event: string }) => (events.set(r.event, r), () => events.delete(r.event)),
        forTool: (t: string) => (tools.has(t) ? { renderer: tools.get(t), plugin: "x" } : undefined),
        forEvent: (t: string) => (events.has(t) ? { renderer: events.get(t), plugin: "x" } : undefined),
      };
    },
  },
  "prompts@1": {
    kit: "plugins/prompts/contract.ts",
    providers: [["jade/prompts"]],
    // add 不给撤销函数
    broken: () => ({ add: () => undefined, note: () => {} }),
  },
  "sessions@1": {
    kit: "plugins/sessions/contract.ts",
    providers: [["jade/sessions"]],
    // 不存在的目录也列出东西
    broken: () => ({ list: async () => [{ id: "x", cwd: "/", title: "x", at: "2026-01-01T00:00:00Z" }] }),
  },
  "shell@1": {
    kit: "plugins/shell/contract.ts",
    providers: [["jade/shell"]],
    // 退出码总是 0
    broken: () => ({ executable: "sh", run: async () => ({ code: 0, output: "jade-contract-check", timedOut: false }), which: () => undefined }),
  },
  "compact@1": {
    kit: "plugins/compact/contract.ts",
    providers: [["jade/compact"]],
    broken: () => ({ threshold: () => 0 }),
  },
  "pdf@1": {
    kit: "plugins/fs/contract.ts",
    providers: [["jade/fs"]],
    // 坏文件也当成功
    broken: () => ({ maxBytes: 1, read: async () => ({ content: "" }), overview: async () => ({ pages: 2, preview: "contract page 1" }) }),
  },
};

for (const [service, { kit: file, providers, broken }] of Object.entries(KITS)) {
  describe(`${service} (${file})`, () => {
    for (const [plugin, flags] of providers) {
      test(`${plugin} keeps the contract`, async () => {
        const r = await conform(service, kit(file), flags ? { flags } : {});
        expect(r.provider).toBe(plugin);
        expect(r.failure).toBeUndefined();
      }, 30_000);
    }
    test("the check catches a provider that breaks the contract", async () => {
      expect(await (await check(file))(broken()).then(() => "passed", (e: unknown) => String(e))).toContain("AssertionError");
    }, 10_000);
  });
}

/** 还没写检查的服务：写一个就从这里删掉一个，最后应当为空 */
const PENDING = new Set<string>([
  "activity@1",
  "approval@1",
  "cost@1",
  "frontend@1",
  "models@1",
  "modes@1",
  "provider@1",
  "schedule@1",
  "settings@1",
  "trace@1",
  "undo@1",
  "updates@1",
]);

test("every service a bundled plugin provides has a contract check, or is listed as pending", () => {
  const plugins = path.join(ROOT, "plugins");
  const provided = new Set<string>();
  for (const d of readdirSync(plugins)) {
    const m = path.join(plugins, d, "plugin.json");
    if (!existsSync(m)) continue;
    for (const s of (JSON.parse(readFileSync(m, "utf8")) as { provides?: string[] }).provides ?? []) provided.add(s);
  }
  const missing = [...provided].filter((s) => !KITS[s] && !PENDING.has(s)).sort();
  expect(missing).toEqual([]);
  // 写了检查的不再算待做
  expect([...PENDING].filter((s) => KITS[s])).toEqual([]);
});
