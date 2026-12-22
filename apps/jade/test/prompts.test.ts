// jade/prompts：指令文件进系统提示词，并告诉用户读了哪些。

import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Block, LogEvent, Message, Origin } from "uncarved";
import { allInstructions, mainPrompt } from "../plugins/prompts/prompts.ts";
import { explainEmptyResults, whyEmpty } from "../plugins/prompts/results.ts";
import { featureHost, msg, reply, results, tempDir, textOf, use } from "./feature-host.ts";

test("instruction files go into the system prompt and the user is told which were loaded", async () => {
  const home = await tempDir("jade-prompts-home-");
  const cwd = await tempDir("jade-prompts-cwd-");
  await writeFile(path.join(home, "AGENTS.md"), "user rule");
  await writeFile(path.join(cwd, "CLAUDE.md"), "project rule");
  const { host, state } = await featureHost({ home, cwd });
  try {
    state.script.push(reply("ok"));
    const s = await host.sessions.open();
    await s.send(msg("hi"));
    const system = state.requests[0]!.system.map((x) => x.text).join("\n");
    expect(system).toContain("user rule");
    expect(system).toContain("project rule");
    const shownHome = path.join(home, "AGENTS.md").split(path.sep).join("/");
    expect(state.notes).toContain(`loaded instructions: ${shownHome}, CLAUDE.md`);
  } finally {
    await host.close();
  }
});

test("no notice without instruction files", async () => {
  const { host, state } = await featureHost();
  try {
    await host.sessions.open();
    expect(state.notes.filter((n) => n.startsWith("loaded instructions"))).toEqual([]);
  } finally {
    await host.close();
  }
});

test("user instructions fall back to ~/.claude/CLAUDE.md when $JADE_HOME has none", async () => {
  const home = await tempDir("jade-prompts-home-");
  const cwd = await tempDir("jade-prompts-cwd-");
  const userHome = await tempDir("jade-prompts-user-");
  await mkdir(path.join(userHome, ".claude"));
  await writeFile(path.join(userHome, ".claude", "CLAUDE.md"), "claude rule");
  expect((await allInstructions(home, cwd, userHome)).map((i) => [i.source.path, i.trust, i.text.includes("claude rule")])).toEqual([[".claude/CLAUDE.md", "trusted", true]]);
  // $JADE_HOME 里有的优先；关掉（null）时不找
  expect(await allInstructions(home, cwd, null)).toEqual([]);
  await writeFile(path.join(home, "AGENTS.md"), "jade rule");
  expect((await allInstructions(home, cwd, userHome)).map((i) => i.source.path)).toEqual(["AGENTS.md"]);
});

test("an empty error result says why: a tool that does not exist", async () => {
  const { host, state } = await featureHost();
  try {
    state.script.push({ content: [use("u1", "Read", { path: "a.txt" })], stopReason: "tool_use" }, reply("ok"));
    const s = await host.sessions.open();
    await s.send(msg("hi"));
    const [r] = results(state.requests[1]!);
    expect(r!.isError).toBe(true);
    expect(textOf(r!.content)).toContain('There is no tool named "Read"');
    expect(r!.content[0]!.origin).toEqual({ by: "plugin", id: "jade/prompts" });
    // 原因记进了日志：恢复的会话同样能说明
    expect(s.state.derived["jade/prompts/empty-results"]).toEqual({ u1: "unknown-tool" });
  } finally {
    await host.close();
  }
});

test("an empty error result says why: a gate that failed is not mistaken for a missing tool", async () => {
  // 关卡 hook 抛错时内核按拒绝处理，不带 reason
  const BROKEN_GATE = `export default { session(ctx) {
  ctx.kernel.tool({ name: "peek", effect: "read", description: "peek", inputSchema: { type: "object" }, concurrency: "safe", idempotent: true,
    async execute() { return { content: "peek ok" }; } });
  ctx.kernel.hook({ kind: "gate", point: "tool.gate", fn: () => { throw new Error("gate broke"); } });
} };`;
  const { host, state } = await featureHost({ plugins: [{ manifest: { id: "test/broken-gate" }, code: BROKEN_GATE }] });
  try {
    state.script.push({ content: [use("u1", "peek", {})], stopReason: "tool_use" }, reply("ok"));
    const s = await host.sessions.open();
    await s.send(msg("hi"));
    const [r] = results(state.requests[1]!);
    expect(r!.isError).toBe(true);
    expect(textOf(r!.content)).not.toContain("There is no tool named");
    expect(textOf(r!.content)).toContain("gave no reason");
    expect(s.state.derived["jade/prompts/empty-results"]).toBeUndefined();
  } finally {
    await host.close();
  }
});

describe("explainEmptyResults", () => {
  const model = { by: "model", provider: "p", model: "m" } as const;
  const empty = (id: string, origin: Origin): Block => ({ kind: "tool_result", toolUseId: id, content: [], isError: true, origin, trust: "trusted" });
  const call = (id: string): Block => ({ kind: "tool_use", id, name: "bash", input: {}, origin: model, trust: "trusted" });
  const text = (m: Message[]) => m.at(-1)!.content.map((b) => (b.kind === "tool_result" ? textOf(b.content) : ""));

  test("each source gets its own explanation; the log is not touched", () => {
    const messages: Message[] = [
      { role: "assistant", content: [call("a"), call("b"), call("c"), call("d")] },
      { role: "user", content: [empty("a", { by: "runtime" }), empty("b", { by: "runtime" }), empty("c", { by: "user" }), empty("d", { by: "plugin", id: "x" })] },
    ];
    const before = structuredClone(messages);
    const [a, b, c, d] = text(explainEmptyResults(messages, { a: "interrupted" }, "jade/prompts"));
    expect(a).toContain("interrupted while it was running");
    expect(b).toContain("the turn ended before it finished");
    expect(c).toBe("The user declined this call.");
    expect(d).toContain("gave no reason");
    expect(messages).toEqual(before);
  });

  test("results with content, and successful ones, are left alone", () => {
    const messages: Message[] = [
      { role: "assistant", content: [call("a")] },
      {
        role: "user",
        content: [
          // 空的但不是错误
          { kind: "tool_result", toolUseId: "a", content: [], isError: false, origin: { by: "tool", name: "bash" }, trust: "untrusted" },
          // 错误但有内容
          { kind: "tool_result", toolUseId: "b", content: [{ kind: "text", text: "failed", origin: { by: "tool", name: "bash" }, trust: "untrusted" }], isError: true, origin: { by: "tool", name: "bash" }, trust: "untrusted" },
        ],
      },
    ];
    expect(explainEmptyResults(messages, {}, "jade/prompts")).toBe(messages);
  });

  test("whyEmpty only picks the runtime's own denials without a reason and interruptions", () => {
    // 内核写的 tool.decided 一律是 runtime 来源；关卡的决定带 decidedBy
    const ev = (type: string, data: unknown, origin: Origin) => ({ v: 1, id: "e", seq: 1, at: "", type, data, origin }) as LogEvent;
    const runtime: Origin = { by: "runtime" };
    expect(whyEmpty(ev("tool.decided", { toolUseId: "a", decision: "deny" }, runtime))).toEqual({ toolUseId: "a", why: "unknown-tool" });
    // 关卡出错或超时：拒绝、没有 reason，但有 decidedBy
    expect(whyEmpty(ev("tool.decided", { toolUseId: "a", decision: "deny", decidedBy: "jade/approval" }, runtime))).toBeUndefined();
    expect(whyEmpty(ev("tool.decided", { toolUseId: "a", decision: "deny", reason: "no" }, runtime))).toBeUndefined();
    expect(whyEmpty(ev("tool.decided", { toolUseId: "a", decision: "allow" }, runtime))).toBeUndefined();
    expect(whyEmpty(ev("tool.interrupted", { toolUseId: "b" }, { by: "runtime" }))).toEqual({ toolUseId: "b", why: "interrupted" });
  });
});

test("a section added in a session goes only into that session's system prompt; one added in process() goes into every session's", async () => {
  // 子 Agent 的 scratch 目录曾出现在主会话和别的子 Agent 的提示词里，它结束时被去掉，正在跑的兄弟会话的提示缓存从系统提示词起全部失效
  const ADDER = {
    manifest: { id: "test/adder", optional: ["prompts@1"] },
    code: `export default {
  process(ctx) { ctx.service("prompts@1")?.add({ text: "process-wide section" }); },
  session(ctx) {
    ctx.service("prompts@1")?.add({ text: "section of " + ctx.session.id });
    ctx.kernel.tool({ name: "two", effect: "read", description: "two children", inputSchema: { type: "object" }, concurrency: "safe", idempotent: false,
      execute: async (_input, t) => {
        const kids = [await ctx.session.spawn({ parent: t.parent }), await ctx.session.spawn({ parent: t.parent })];
        for (const k of kids) await k.send({ kind: "message", content: [{ kind: "text", text: "go", origin: { by: "user" }, trust: "trusted" }] });
        globalThis.__promptsTestKids = kids.map((k) => k.id);
        for (const k of kids) await k.close();
        return { content: "ok" };
      } });
  },
};`,
  };
  const { host, state } = await featureHost({ plugins: [ADDER] });
  try {
    const s = await host.sessions.open();
    state.script.push({ content: [use("u1", "two", {})], stopReason: "tool_use" }, reply("one"), reply("two"), reply("done"));
    await s.send(msg("hi"));
    const g = globalThis as { __promptsTestKids?: string[] };
    const kids = g.__promptsTestKids!;
    delete g.__promptsTestKids;
    const ids = [s.id, ...kids];
    // 主会话、两个同时开着的子会话、主会话：每个只有自己的段落，进程级的各有一份
    const systems = state.requests.map((r) => r.system.map((x) => x.text).join("\n"));
    expect(systems.length).toBe(4);
    [s.id, kids[0]!, kids[1]!, s.id].forEach((own, i) => {
      expect(systems[i]).toContain(`section of ${own}`);
      for (const other of ids.filter((x) => x !== own)) expect(systems[i]).not.toContain(other);
      expect(systems[i]!.split("process-wide section").length).toBe(2);
    });
    expect(systems[3]).toBe(systems[0]);
  } finally {
    await host.close();
  }
}, 30_000);

describe("mainPrompt", () => {
  const all = ["ask_user", "grep", "glob", "list_dir", "read_file", "edit_file", "write_file", "bash", "task", "web_fetch", "web_search", "todo_write"];

  test("only mentions tools the request has", () => {
    const none = mainPrompt(new Set());
    for (const t of all.filter((t) => t !== "bash" && t !== "task")) expect(none).not.toContain(t);
    expect(none).toContain("There is no shell in this session");
    expect(mainPrompt(new Set(all))).not.toContain("There is no shell in this session");
  });

  // 每次请求都带着它：加一条之前先看能不能并进已有的，或者写在那个工具自己的说明里
  test("stays short", () => {
    expect(mainPrompt(new Set(all)).length).toBeLessThan(3000);
  });
});
