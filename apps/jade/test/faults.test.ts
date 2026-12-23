// 故障注入（decoupling.md 第 5 节）：每个 hook 点、这一轮经过的每个服务方法，依次让它抛错或挂住。
// 要求：这一轮能结束（挂住的，按 esc 中止后能结束）；进程不退出，没有归不到插件的错误；
// 受影响的只有出错的那一方（hook 的插件，或者服务的提供者和调用它的插件）；之后再发一条也能结束。
//
// 服务方法的故障经 HostOptions.inject 注入：先干净地跑一轮，记下经过了哪些服务方法（含启动和开会话），再逐个注入。
// hook 的故障由一个用户层插件在每个 hook 点上注册一个出错或超时的 hook。

import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { ModelRequest } from "uncarved";
import type { HostOptions, PluginHost, Session } from "../src/index.ts";
import { msg, say, scripted, use } from "./scripted-host.ts";

type Fault = "throw" | "hang";

/** 模型：没有工具结果时读 a.txt，有了就回答 */
const step = (req: ModelRequest) => (JSON.stringify(req.messages.at(-1)).includes("tool_result") ? say("done") : use([`u${req.messages.length}`, "read_file", { path: "a.txt" }]));
const SCRIPT = Array(40).fill(step);

const within = (p: Promise<unknown>, ms: number) =>
  Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

/** 发一条消息，等这一轮结束；等不到就中止，再等一会儿。返回怎么结束的 */
async function settle(s: Session, text: string): Promise<"ended" | "aborted" | "stuck"> {
  const done = (async () => {
    await s.send(msg(text)).catch(() => {});
    await s.idle().catch(() => {});
  })();
  if (await within(done, 5000)) return "ended";
  s.abort("fault injection: interrupted");
  return (await within(done, 5000)) ? "aborted" : "stuck";
}

const activeIds = (host: PluginHost) => new Set(host.status().flatMap((p) => (p.state === "active" && p.id ? [p.id] : [])));

interface Run {
  first: "ended" | "aborted" | "stuck";
  second: "ended" | "aborted" | "stuck";
  /** 关会话是否按时结束（session.end 故障在关会话时触发） */
  closed: boolean;
  /** 干净的一轮之后还在、这次不在了的插件 */
  lost: string[];
  reports: string[];
}

/** 跑一个场景：注入（或者装上故障插件），发一条；去掉注入，再发一条 */
async function scenario(
  opts: {
    inject?: HostOptions["inject"];
    plugins?: NonNullable<Parameters<typeof scripted>[1]>["plugins"];
    on: { value: boolean };
    script?: typeof SCRIPT;
  },
  baseline: Set<string>,
): Promise<Run> {
  const { host, cwd, reports } = await scripted(opts.script ?? SCRIPT, { ...(opts.inject ? { inject: opts.inject } : {}), ...(opts.plugins ? { plugins: opts.plugins } : {}) });
  const uninstall = host.installProcessHandlers();
  try {
    await writeFile(path.join(cwd, "a.txt"), "hello\n");
    let s: Session | undefined;
    const opened = (async () => (s = await host.sessions.open()))().catch(() => {});
    let first: Run["first"] = "stuck";
    if (await within(opened, 5000)) first = s ? await settle(s, "read it") : "ended";
    opts.on.value = false;
    // 开会话就失败了的：去掉注入后再开一个
    s ??= await host.sessions.open();
    const second = await settle(s, "read it again");
    const now = activeIds(host);
    return { first, second, closed: true, lost: [...baseline].filter((id) => !now.has(id)).sort(), reports };
  } finally {
    opts.on.value = false;
    uninstall();
    // 关不掉的宿主会把命令留在进程里，后面的测试文件用到的是它的
    expect(await within(host.close(), 10_000)).toBe(true);
  }
}

/** 干净地跑一轮：经过的服务方法（提供者、调用方、是不是异步的）和之后在运行的插件 */
async function discover() {
  const calls = new Map<string, { service: string; method: string; provider: string; callers: Set<string>; async: boolean }>();
  const { host, cwd } = await scripted(SCRIPT, {
    inject: (c) => (run) => {
      const r = run();
      const key = `${c.service}.${c.method}`;
      const e = calls.get(key) ?? { service: c.service, method: c.method, provider: c.provider, callers: new Set<string>(), async: false };
      e.callers.add(c.caller);
      e.async ||= r instanceof Promise;
      calls.set(key, e);
      return r;
    },
  });
  try {
    await writeFile(path.join(cwd, "a.txt"), "hello\n");
    const s = await host.sessions.open();
    expect(await settle(s, "read it")).toBe("ended");
    return { calls: [...calls.values()].sort((a, b) => `${a.service}.${a.method}`.localeCompare(`${b.service}.${b.method}`)), baseline: activeIds(host) };
  } finally {
    await host.close();
  }
}

const found = await discover();

describe("fault injection: a service method that throws or hangs", () => {
  test("a clean turn goes through the services the injection covers", () => {
    // 这一轮至少经过模型、提示词、命令、渲染、界面：清单变短说明注入没接上
    const names = found.calls.map((c) => `${c.service}.${c.method}`);
    for (const n of ["provider@1.complete", "prompts@1.add", "commands@1.register", "renderers@1.tool", "ui@1.session"]) expect(names).toContain(n);
  });

  for (const c of found.calls) {
    for (const fault of ["throw", "hang"] as const) {
      // 同步的方法挂不住（同步代码一直不返回就是整个进程卡死，不是插件能隔离的）
      if (fault === "hang" && !c.async) continue;
      test(`${c.service}.${c.method} ${fault === "throw" ? "throws" : "never settles"}`, async () => {
        const on = { value: true };
        let fired = 0;
        const inject: HostOptions["inject"] = (call) =>
          on.value && call.service === c.service && call.method === c.method
            ? fault === "throw"
              ? () => {
                  fired++;
                  throw new Error(`fault injected into ${c.service}.${c.method}`);
                }
              : () => {
                  fired++;
                  return new Promise(() => {});
                }
            : undefined;
        const r = await scenario({ inject, on }, found.baseline);
        expect(fired).toBeGreaterThan(0);
        expect(r.first).not.toBe("stuck");
        expect(r.second).toBe("ended");
        expect(r.reports.filter((m) => m.includes("not attributable"))).toEqual([]);
        // 受影响的只有这次调用的双方
        const parties = new Set([c.provider, ...c.callers]);
        expect(r.lost.filter((id) => !parties.has(id))).toEqual([]);
      }, 30_000);
    }
  }
});

const HOOKS: { point: string; kind: "transform" | "gate" | "observe"; ok: string }[] = [
  { point: "context.project", kind: "transform", ok: "return undefined" },
  { point: "context.build", kind: "transform", ok: "return undefined" },
  { point: "model.before", kind: "transform", ok: "return undefined" },
  { point: "tool.before", kind: "transform", ok: "return undefined" },
  { point: "tool.after", kind: "transform", ok: "return undefined" },
  { point: "tool.gate", kind: "gate", ok: 'return { decision: "abstain" }' },
  { point: "turn.continue", kind: "gate", ok: 'return { decision: "abstain" }' },
  { point: "session.start", kind: "observe", ok: "" },
  { point: "session.end", kind: "observe", ok: "" },
  { point: "model.after", kind: "observe", ok: "" },
  { point: "event", kind: "observe", ok: "" },
];

describe("fault injection: a plugin's hook that throws or times out", () => {
  for (const h of HOOKS) {
    for (const fault of ["throw", "hang"] as const) {
      test(`${h.point} (${h.kind}) ${fault === "throw" ? "throws" : "times out"}`, async () => {
        const on = { value: true };
        const fired = { count: 0 };
        const g = globalThis as { __jadeFaultOn?: { value: boolean }; __jadeFaultFired?: { count: number } };
        g.__jadeFaultOn = on;
        g.__jadeFaultFired = fired;
        // 挂住的 hook 不理会 signal：只能靠内核的超时
        const body = fault === "throw" ? `throw new Error("fault injected into ${h.point}")` : "await new Promise(() => {})";
        const code = `export default { session(ctx) {
          ctx.kernel.hook({ kind: ${JSON.stringify(h.kind)}, point: ${JSON.stringify(h.point)}, timeoutMs: 300, async fn() {
            if (globalThis.__jadeFaultOn?.value) { globalThis.__jadeFaultFired.count++; ${body} }
            ${h.ok}
          } });
        } };`;
        try {
          // 顶层会话离开时只 detach，不会触发 session.end；子会话（jade/task）结束时才走 Runtime.close() 触发 session.end
          const childScript =
            h.point === "session.end"
              ? [use(["u1", "task", { description: "sub", prompt: "say hi" }]), say("sub done"), say("done"), ...SCRIPT]
              : undefined;
          const r = await scenario({ plugins: { faulty: { manifest: { id: "test/faulty" }, code } }, on, ...(childScript ? { script: childScript } : {}) }, found.baseline);
          expect(fired.count).toBeGreaterThan(0);
          expect(r.closed).toBe(true);
          expect(r.first).not.toBe("stuck");
          expect(r.second).toBe("ended");
          expect(r.reports.filter((m) => m.includes("not attributable"))).toEqual([]);
          // 自带的插件一个都不受影响
          expect(r.lost).toEqual([]);
        } finally {
          delete g.__jadeFaultOn;
          delete g.__jadeFaultFired;
        }
      }, 30_000);
    }
  }
});
