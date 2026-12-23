// computer-use 评测台里不碰屏幕的部分：从会话日志算指标、汇总比较、本地网页服务。

import { describe, expect, test } from "bun:test";
import { childSessions, metrics, parseLog, summarize, table, timeTable, type RunResult } from "../scripts/bench-computer/metrics.ts";
import { CATCH_TARGETS, catchPlan, circles, startSite } from "../scripts/bench-computer/site.ts";

const line = (type: string, data: unknown, origin: unknown = { by: "runtime" }) => JSON.stringify({ v: 1, id: "x", seq: 1, at: "", type, data, origin });
const model = { by: "model", provider: "p", model: "m1" };
const img = (data: string) => ({ kind: "image", source: { type: "base64", media_type: "image/png", data } });

const LOG = [
  line("input.received", { kind: "message", content: [] }, { by: "user" }),
  line(
    "model.responded",
    { content: [{ kind: "tool_use", id: "1", name: "computer", input: { action: "screenshot" } }], usage: { inputTokens: 7000, outputTokens: 50, cacheReadTokens: 0 } },
    model,
  ),
  line("tool.completed", { isError: false, content: [{ kind: "text", text: "Screenshot." }, img("aaaa")] }),
  line(
    "model.responded",
    {
      content: [
        { kind: "tool_use", id: "2", name: "computer", input: { actions: [{ action: "click", x: 1, y: 2 }, { action: "type", text: "hi" }] } },
        { kind: "tool_use", id: "3", name: "bash", input: { command: "ls" } },
      ],
      usage: { inputTokens: 8000, outputTokens: 80, cacheReadTokens: 6000, cacheWriteTokens: 10 },
    },
    model,
  ),
  line("jade/approval/reviewed", { toolUseId: "3", usage: { inputTokens: 900, outputTokens: 100 } }, { by: "plugin", id: "jade/approval" }),
  line("tool.completed", { isError: false, content: [img("bbbbbb")] }),
  line("tool.completed", { isError: true, content: "denied" }),
  line("model.responded", { content: [{ kind: "text", text: "Done: 42" }], usage: { inputTokens: 9000, outputTokens: 5 } }, model),
  line("turn.ended", { reason: "end" }),
  '{"v":1,"type":"half a line',
].join("\n");

describe("metrics", () => {
  test("time: model requests from requested to responded, and the computer timing events summed", () => {
    const at = (iso: string, type: string, data: unknown, origin: unknown = { by: "runtime" }) => ({ v: 1 as const, id: "x", seq: 1, at: iso, type, data, origin }) as never;
    const t = { ms: 900, capture: 100, ui: 200, ocr: 0, read: 0, act: 300, settle: 250, wait: 0, unchanged: 40, commands: 6 };
    const events = [
      at("2026-12-16T00:00:00.000Z", "model.requested", { requestHash: "a" }),
      at("2026-12-16T00:00:02.500Z", "model.responded", { content: [], usage: {} }, model),
      at("2026-12-16T00:00:03.000Z", "jade/computer/timing", { toolUseId: "1", ...t }, { by: "plugin", id: "jade/computer" }),
      at("2026-12-16T00:00:03.000Z", "jade/computer/timing", { toolUseId: "2", ...t }, { by: "plugin", id: "jade/computer" }),
      at("2026-12-16T00:00:04.000Z", "model.requested", { requestHash: "b" }),
      at("2026-12-16T00:00:05.000Z", "model.responded", { content: [], usage: {} }, model),
    ];
    const m = metrics(events);
    expect(m.modelMs).toBe(3500);
    expect(m.tool).toEqual({ ms: 1800, capture: 200, ui: 400, ocr: 0, read: 0, act: 600, settle: 500, wait: 0, unchanged: 80 });
    // 计时事件不算插件的用量
    expect(m.plugins.input).toBe(0);
    const rows = summarize([{ task: "form", run: 1, ok: true, detail: "", seconds: 10, logBytes: 0, metrics: m }]);
    expect(rows[0]!.modelS).toBe(3.5);
    expect(rows[0]!.toolS).toBe(1.8);
    const out = timeTable(rows);
    expect(out).toContain("| task | seconds | model | tool | capture | ui | ocr | read | act | settle | wait | unchanged |");
    expect(out).toContain("| form | 10 | 3.5 | 1.8 | 0.2 | 0.4 | 0.0 | 0.0 | 0.6 | 0.5 | 0.0 | 0.1 |");
  });

  test("screenshots stored as separate files (blobs) count like inline ones when the blob directory is given", async () => {
    const { JsonlLogStore } = await import("@uncarved/store-jsonl");
    const { mkdtemp, readFile, rm } = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = await mkdtemp(path.join(os.tmpdir(), "jade-bench-blobs-"));
    try {
      const store = new JsonlLogStore(dir, { blobMinChars: 4 });
      const events = parseLog(LOG).map((e, i) => ({ ...e, seq: i + 1 }));
      await store.append("s1", events);
      const text = await readFile(path.join(dir, "s1.jsonl"), "utf8");
      expect(text).toContain("$blob");
      // "bbbbbb" 不是规范的 base64，留在行里；"aaaa" 存成了文件
      expect(metrics(parseLog(text)).imageBytes).toBe(6);
      expect(metrics(parseLog(text, path.join(dir, "blobs"))).imageBytes).toBe(10);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("counts rounds, tokens, steps and screenshots from the log", () => {
    const m = metrics(parseLog(LOG));
    expect(m.rounds).toBe(3);
    expect(m.model).toEqual({ input: 24000, output: 135, cacheRead: 6000, cacheWrite: 10 });
    expect(m.plugins).toEqual({ input: 900, output: 100, cacheRead: 0, cacheWrite: 0 });
    expect(m.computerCalls).toBe(2);
    expect(m.steps).toBe(2);
    expect(m.screenshots).toBe(2);
    expect(m.imageBytes).toBe(10);
    expect(m.toolErrors).toBe(1);
    expect(m.otherTools).toEqual(["bash"]);
    expect(m.reply).toBe("Done: 42");
    expect(m.ended).toBe("end");
  });

  test("in computer mode the child's log is counted, use_computer is allowed, and the child's usage event is not counted twice", () => {
    const main = parseLog(
      [
        line("model.responded", { content: [{ kind: "tool_use", id: "u", name: "use_computer", input: { task: "x" } }], usage: { inputTokens: 7000, outputTokens: 30 } }, model),
        line("jade/computer/subagent", { toolUseId: "u", usage: { inputTokens: 2000, outputTokens: 40 } }, { by: "plugin", id: "jade/computer" }),
        line("tool.completed", { isError: false, content: [{ kind: "text", text: "report" }], child: { sessionId: "kid", seq: 9 } }),
        line("model.responded", { content: [{ kind: "text", text: "all done" }], usage: { inputTokens: 7100, outputTokens: 5 } }, model),
        line("turn.ended", { reason: "end" }),
      ].join("\n"),
    );
    expect(childSessions(main)).toEqual(["kid"]);
    const child = parseLog(
      [
        line("model.responded", { content: [{ kind: "tool_use", id: "c", name: "computer", input: { actions: [{ action: "click", element: 1 }] } }], usage: { inputTokens: 1000, outputTokens: 20 } }, model),
        line("tool.completed", { isError: false, content: [img("aa")] }),
        line("model.responded", { content: [{ kind: "text", text: "report" }], usage: { inputTokens: 1000, outputTokens: 20 } }, model),
        line("turn.ended", { reason: "end" }),
      ].join("\n"),
    );
    const m = metrics([...child, ...main]);
    expect(m).toMatchObject({ rounds: 4, computerCalls: 1, steps: 1, screenshots: 1, useComputerCalls: 1, otherTools: [], reply: "all done", ended: "end" });
    expect(m.model).toEqual({ input: 16100, output: 75, cacheRead: 0, cacheWrite: 0 });
    expect(m.plugins.input).toBe(0);
  });

  test("summarizes per task and compares with a baseline", () => {
    const m = metrics(parseLog(LOG));
    const runs: RunResult[] = [
      { task: "a", run: 1, ok: true, detail: "", seconds: 10, logBytes: 2048, metrics: m },
      { task: "a", run: 2, ok: false, detail: "", seconds: 20, logBytes: 2048, metrics: { ...m, model: { ...m.model, input: 12000 } } },
      { task: "b", run: 1, ok: false, detail: "close it first", seconds: 0, logBytes: 0 },
    ];
    const rows = summarize(runs);
    expect(rows.map((r) => r.task)).toEqual(["a", "b", "(all)"]);
    expect(rows[0]).toMatchObject({ runs: 2, passed: 1, rounds: 3, input: 18000, seconds: 15, logKB: 2 });
    // 没有日志的运行不拉低 token 的平均
    expect(rows[2]).toMatchObject({ runs: 3, passed: 1, input: 18000 });
    const before = summarize([{ ...runs[0]!, metrics: { ...m, model: { ...m.model, input: 36000 } } }]);
    const t = table(rows.slice(0, 1), before);
    expect(t).toContain("1/2 (was 1/1)");
    expect(t).toContain("18.0k (-50%)");
  });
});

describe("site", () => {
  test("the catch round is the same for a token: 20 targets and 6 decoys over about a minute, none on top of another", () => {
    for (const token of ["abc123", "x", "8f2e91"]) {
      const plan = catchPlan(token);
      expect(catchPlan(token)).toEqual(plan);
      expect(plan.filter((p) => !p.decoy)).toHaveLength(CATCH_TARGETS);
      expect(plan.filter((p) => p.decoy)).toHaveLength(6);
      const end = Math.max(...plan.map((p) => p.at + p.life));
      expect(end).toBeGreaterThan(35_000);
      expect(end).toBeLessThan(75_000);
      // 同时在场的两个不叠在一起
      for (const [i, p] of plan.entries())
        for (const q of plan.slice(i + 1))
          if (p.at < q.at + q.life && q.at < p.at + p.life) expect(Math.abs(p.x - q.x) >= 72 || Math.abs(p.y - q.y) >= 72).toBe(true);
    }
    expect(catchPlan("other")).not.toEqual(catchPlan("abc123"));
  });

  test("circles are deterministic per token and do not overlap", () => {
    const c = circles("abc123");
    expect(circles("abc123")).toEqual(c);
    expect(circles("other")).not.toEqual(c);
    for (const [i, p] of c.entries()) for (const q of c.slice(i + 1)) expect(Math.hypot(p[0] - q[0], p[1] - q[1])).toBeGreaterThanOrEqual(90);
  });

  test("serves the pages and records reports per run", async () => {
    const site = await startSite();
    try {
      site.reset("t1");
      const page = await (await fetch(site.url("/scroll"))).text();
      expect(page).toContain(`The secret word is ${site.secret()}.`);
      expect((await fetch(site.url("/nope"))).status).toBe(404);
      for (const word of ["x", "y"]) await fetch(site.url("/report/scroll"), { method: "POST", body: JSON.stringify({ word }) });
      expect(site.last("scroll")).toEqual({ word: "y" });
      expect(site.all("scroll")).toHaveLength(2);
      site.reset("t2");
      expect(site.last("scroll")).toBeUndefined();
    } finally {
      await site.close();
    }
  });
});
