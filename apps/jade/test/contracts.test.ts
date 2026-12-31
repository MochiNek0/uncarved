// 约定一致性（decoupling.md 第 5 节）：每个服务一套检查，内置的提供者和 replaces 它们的第三方插件都要通过。
// 检查在 src/contracts/（核心定义的约定，例如 ui@1）和 plugins/<name>/contract.ts（插件的约定）里，不依赖测试框架，
// 第三方插件可以拿同一份检查自己。每份检查还要能认出一个故意违反约定的实现，免得它什么也没查。

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { conform } from "./contract-host.ts";

const ROOT = path.resolve(import.meta.dir, "..");
// plugins@1 另起一个和自己同一个入口的 jade：测试进程的入口不是 jade
const argv1 = process.argv[1]!;
process.argv[1] = path.join(ROOT, "bin/jade.js");
afterAll(() => void (process.argv[1] = argv1));
const kit = (p: string) => path.join(ROOT, p);
const check = async (p: string) => (await import(kit(p))).default as (svc: unknown) => Promise<void>;

/** 服务 → 检查和要检查的内置提供者（flags 选前端） */
const KITS: Record<string, { kit: string; providers: [plugin: string, flags?: string[]][]; broken: () => unknown; realModel?: true }> = {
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
  "speech@1": {
    kit: "plugins/speech/contract.ts",
    providers: [["jade/speech"]],
    // 没装时当作没听到话
    broken: () => ({ state: () => ({ supported: true, installed: false, downloadMB: 1, dir: "x" }), install: async () => {}, transcribe: async () => ({ speech: [] }), listen: () => ({ write: () => {}, finish: async () => "", close: () => {} }) }),
  },
  "voice@1": {
    kit: "plugins/voice/contract.ts",
    providers: [["jade/voice"]],
    // 什么都收
    broken: () => ({ state: () => ({ supported: false, installed: false, downloadMB: 0, hold: true, natural: { installed: false, downloadMB: 0 } }), install: async () => {}, speak: async () => "", listen: () => "1", hear: () => {}, finish: async () => ({ text: "", inserted: false }), cancel: () => {}, subscribe: () => () => {} }),
  },
  "withdraw@1": {
    kit: "plugins/withdraw/contract.ts",
    providers: [["jade/withdraw"]],
    broken: () => ({ arm: () => true }),
  },
  "roles@1": {
    kit: "plugins/roles/contract.ts",
    providers: [["jade/roles"]],
    // 没有这个会话也说选好了
    broken: () => ({ add: () => () => {}, current: () => "standard", state: () => ({ current: "standard", locked: true, roles: [{ id: "standard" }] }), choose: () => {}, subscribe: () => () => {} }),
  },
  "documents@1": {
    kit: "plugins/documents/contract.ts",
    providers: [["jade/documents"]],
    // 看不了的文件给零页，不说原因
    broken: () => ({ pages: async () => ({ stamp: "", engine: "x", pages: 0, images: [] }), install: async () => ({ installed: true }), subscribe: () => () => {} }),
  },
  "office@1": {
    kit: "plugins/office/contract.ts",
    providers: [["jade/office"]],
    // 坏文件也说读好了
    broken: () => ({ maxBytes: 1000, handles: (f: string) => f.endsWith(".docx"), read: async () => ({ content: "1\tcontract text" }) }),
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
  "skills@1": {
    kit: "plugins/skills/contract.ts",
    providers: [["jade/skills"]],
    // 相对路径也收
    broken: () => ({ add: () => () => {} }),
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
  "cost@1": {
    kit: "plugins/cost/contract.ts",
    providers: [["jade/cost"]],
    // 单价按每千 token 算
    broken: () => ({ price: () => undefined, costOf: (u: { inputTokens?: number; outputTokens?: number }, p: { input: number; output: number }) => ((u.inputTokens ?? 0) * p.input + (u.outputTokens ?? 0) * p.output) / 1000 }),
  },
  "modes@1": {
    kit: "plugins/modes/contract.ts",
    providers: [["jade/modes"]],
    // 不认识的模式也收
    broken: () => {
      let m = "a";
      return { current: () => m, list: () => [{ name: "a", description: "" }, { name: "b", description: "" }], set: (x: string) => void (m = x), cycle: () => (m = m === "a" ? "b" : "a"), subscribe: () => () => {} };
    },
  },
  "plugins@1": {
    kit: "plugins/plugins/contract.ts",
    providers: [["jade/plugins"]],
    // 什么名字都收
    broken: () => ({ installed: async () => [], add: async () => "", update: async () => [], remove: async () => "", enable: async () => "", disable: async () => "" }),
  },
  "settings@1": {
    kit: "plugins/settings/contract.ts",
    providers: [["jade/settings"]],
    // 没有标题的面板也收
    broken: () => ({ register: () => () => {}, list: () => [] }),
  },
  "approval@1": {
    kit: "plugins/approval/contract.ts",
    providers: [["jade/approval"]],
    // 不存在的会话也放行
    broken: () => {
      let m = "ask";
      return { mode: () => m, setMode: (x: string) => {
        if (!["ask", "auto", "plan", "readonly", "yolo"].includes(x)) throw new Error("bad");
        m = x;
      }, allowRead: () => () => {}, allowWrite: () => () => {}, addApprover: () => () => {}, allows: () => true };
    },
  },
  "undo@1": {
    kit: "plugins/undo/contract.ts",
    providers: [["jade/undo"]],
    // track 吞掉 fn 的错误
    broken: () => ({ track: async (_s: string, _l: string, fn: () => Promise<unknown>) => fn().catch(() => undefined) }),
  },
  "activity@1": {
    kit: "plugins/activity/contract.ts",
    providers: [["jade/activity"]],
    broken: () => ({ summary: async () => ({ messages: { today: 1 }, turns: {}, interrupted: {}, tokens: {}, costs: {} }) }),
  },
  "trace@1": {
    kit: "plugins/trace/contract.ts",
    providers: [["jade/trace"]],
    // 没有的步骤给个空的
    broken: () => ({ steps: async () => ({ steps: [], more: false }), details: async () => ({}), subscribe: () => () => {} }),
  },
  "schedule@1": {
    kit: "plugins/schedule/contract.ts",
    providers: [["jade/schedule"]],
    // 写错的 cron 不报错
    broken: () => ({ list: async () => [], create: async () => ({}), edit: async () => undefined, preview: () => [], message: async () => "" }),
  },
  "frontend@1": {
    kit: "src/contracts/frontend.ts",
    providers: [["jade/tui"], ["jade/print", ["-p"]], ["jade/serve", ["--serve"]], ["jade/desktop", ["--desktop"]], ["jade/webui", ["--web"]]],
    broken: () => ({ start: async () => 0 }),
  },
  "provider@1": {
    kit: "src/contracts/provider.ts",
    providers: [["jade/models"]],
    realModel: true,
    // 不管 signal
    broken: () => ({ id: "x", complete: () => new Promise(() => {}) }),
  },
  "models@1": {
    kit: "plugins/models/contract.ts",
    providers: [["jade/models"]],
    realModel: true,
    broken: () => ({ current: () => ({ kind: "x", model: "m" }), complete: async () => ({}), list: async () => [] }),
  },
  "updates@1": {
    kit: "plugins/update/contract.ts",
    providers: [["jade/update"]],
    // 不认识的渠道也去查
    broken: () => ({ check: async () => ({}), install: async () => ({}), status: async () => ({ busy: false, logPath: "" }), log: async () => ({ lines: [], truncated: false }) }),
  },
};

for (const [service, { kit: file, providers, broken, realModel }] of Object.entries(KITS)) {
  describe(`${service} (${file})`, () => {
    for (const [plugin, flags] of providers) {
      test(`${plugin} keeps the contract`, async () => {
        const r = await conform(service, kit(file), { ...(flags ? { flags } : {}), ...(realModel ? { fakeModel: false } : {}) });
        expect(r.provider).toBe(plugin);
        expect(r.failure).toBeUndefined();
      }, 30_000);
    }
    test("the check catches a provider that breaks the contract", async () => {
      expect(await (await check(file))(broken()).then(() => "passed", (e: unknown) => String(e))).toContain("AssertionError");
    }, 10_000);
  });
}

test("every service a bundled plugin provides has a contract check", () => {
  const plugins = path.join(ROOT, "plugins");
  const provided = new Set<string>();
  for (const d of readdirSync(plugins)) {
    const m = path.join(plugins, d, "plugin.json");
    if (!existsSync(m)) continue;
    for (const s of (JSON.parse(readFileSync(m, "utf8")) as { provides?: string[] }).provides ?? []) provided.add(s);
  }
  expect([...provided].filter((s) => !KITS[s]).sort()).toEqual([]);
});
