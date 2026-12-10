import { expect, test } from "bun:test";
import type { LogEvent } from "uncarved";
import { Trace, traceOf } from "../plugins/desktop/trace.ts";

const MODEL = { by: "model", provider: "p", model: "m1" } as const;
let seq = 0;
const ev = (type: string, data: unknown, at: string, by = "runtime"): LogEvent => ({ v: 1, id: `id${++seq}`, seq, at, type, data, origin: { by } } as LogEvent);
const text = (t: string) => ({ kind: "text", text: t, origin: { by: "user" }, trust: "trusted" });

function log(): LogEvent[] {
  seq = 0;
  return [
    ev("session.started", { plugins: [] }, "2026-12-07T10:00:00.000Z"),
    ev("input.received", { kind: "message", content: [text("fix  the\nbug")] }, "2026-12-07T10:00:01.000Z", "user"),
    ev("model.requested", { requestHash: "h" }, "2026-12-07T10:00:01.010Z"),
    ev(
      "model.responded",
      {
        content: [
          { kind: "thinking", text: "let me look", origin: MODEL, trust: "trusted" },
          { kind: "text", text: "Reading it.", origin: MODEL, trust: "trusted" },
          { kind: "tool_use", id: "u1", name: "read", input: { path: "a.ts" }, origin: MODEL, trust: "trusted" },
          { kind: "tool_use", id: "u2", name: "bash", input: { command: "rm -rf /" }, origin: MODEL, trust: "trusted" },
        ],
        stopReason: "tool_use",
        usage: { inputTokens: 100, outputTokens: 20 },
      },
      "2026-12-07T10:00:03.000Z",
    ),
    ev("tool.decided", { toolUseId: "u1", decision: "allow", input: { path: "a.ts" }, decidedBy: "jade/approval" }, "2026-12-07T10:00:03.100Z"),
    ev("tool.decided", { toolUseId: "u2", decision: "deny", input: { command: "rm -rf /" }, reason: "not allowed", decidedBy: "jade/approval" }, "2026-12-07T10:00:03.100Z"),
    ev("tool.completed", { toolUseId: "u1", content: [text("line 1")], isError: false }, "2026-12-07T10:00:03.600Z", "tool"),
    ev("jade/models/retried", { retries: [{ attempt: 1, error: "timeout" }] }, "2026-12-07T10:00:04.000Z", "plugin"),
    ev("model.requested", { requestHash: "h2" }, "2026-12-07T10:00:04.000Z"),
    ev("turn.ended", { reason: "aborted" }, "2026-12-07T10:00:05.000Z"),
  ];
}

test("each request, the blocks it returned, each tool call and plugin events become steps with their times", () => {
  const t = traceOf(log());
  expect(t.steps.map((s) => [s.kind, s.title, s.turn, s.state])).toEqual([
    ["session", "session.started", 0, undefined],
    ["input", "User", 1, undefined],
    ["request", "Request 1", 1, "done"],
    ["thinking", "Thinking", 1, undefined],
    ["text", "Reply", 1, undefined],
    ["tool", "read", 1, "done"],
    ["tool", "bash", 1, "denied"],
    ["event", "jade/models/retried", 1, undefined],
    ["request", "Request 2", 1, "interrupted"],
    ["turn", "Turn ended: aborted", 1, undefined],
  ]);
  const [, input, req, , , read, bash] = t.steps;
  expect(input!.preview).toBe("fix the bug");
  expect(req).toMatchObject({ at: "2026-12-07T10:00:01.010Z", end: "2026-12-07T10:00:03.000Z", model: "m1", usage: { inputTokens: 100, outputTokens: 20 }, stopReason: "tool_use", preview: "Reading it. · read · bash" });
  // 工具从放行算起
  expect(read).toMatchObject({ id: "tu1", parent: req!.id, at: "2026-12-07T10:00:03.100Z", end: "2026-12-07T10:00:03.600Z", decidedBy: "jade/approval", preview: '{ "path": "a.ts" }' });
  expect(bash!.end).toBe("2026-12-07T10:00:03.100Z");
});

test("a plugin event marked as user input becomes a User step, not a plugin event", () => {
  const t = new Trace();
  t.add(ev("input.received", { kind: "message", content: [text("start")] }, "2026-12-07T10:00:01.000Z", "user"));
  const changed = t.add(ev("jade/steer/said", { text: "also check this", as: "user" }, "2026-12-07T10:00:02.000Z", "plugin"));
  expect(changed).toHaveLength(1);
  expect(changed[0]).toMatchObject({ kind: "input", title: "User", turn: 1, preview: "also check this" });
  expect(t.details(changed[0]!.id)).toEqual({ input: "also check this" });
});

test("steer events logged before as: user was added still become User steps", () => {
  const t = new Trace();
  t.add(ev("input.received", { kind: "message", content: [text("start")] }, "2026-12-07T10:00:01.000Z", "user"));
  const changed = t.add(ev("jade/steer/said", { text: "old steer" }, "2026-12-07T10:00:02.000Z", "plugin"));
  expect(changed).toHaveLength(1);
  expect(changed[0]).toMatchObject({ kind: "input", title: "User", turn: 1, preview: "old steer" });
  expect(t.details(changed[0]!.id)).toEqual({ input: "old steer" });
});

test("user-input details prefer text and tolerate non-block content", () => {
  const t = new Trace();
  t.add(ev("input.received", { kind: "message", content: [text("start")] }, "2026-12-07T10:00:01.000Z", "user"));
  const changed = t.add(ev("jade/steer/said", { text: "also check this", as: "user", content: "not-blocks" }, "2026-12-07T10:00:02.000Z", "plugin"));
  expect(changed).toHaveLength(1);
  expect(t.details(changed[0]!.id)).toEqual({ input: "also check this" });
});

test("details give the full input and output of a step", () => {
  const t = traceOf(log());
  expect(t.details("tu1")).toEqual({ input: '{\n  "path": "a.ts"\n}', output: "line 1" });
  expect(t.details("tu2")).toEqual({ input: '{\n  "command": "rm -rf /"\n}', output: "not allowed" });
  expect(t.details(t.steps[3]!.id)).toEqual({ output: "let me look" });
  expect(t.details(t.steps[2]!.id)!.output).toContain("[tool_use read]");
  expect(t.details("nope")).toBeUndefined();
});

test("fed one event at a time, add returns the steps that event created or changed", () => {
  const events = log();
  const t = new Trace();
  const changed = events.map((e) => t.add(e).map((s) => s.id));
  expect(changed[3]).toEqual(["e3", "e4.0", "e4.1", "tu1", "tu2"]);
  expect(changed[6]).toEqual(["tu1"]);
  expect(changed[9]).toEqual(["e9", "e10"]);
});
