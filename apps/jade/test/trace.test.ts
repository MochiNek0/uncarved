import { expect, test } from "bun:test";
import type { LogEvent } from "uncarved";
import { Trace, traceOf } from "../plugins/trace/trace.ts";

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

const steerSaid = (type: string) => type === "jade/steer/said";

test("a plugin event whose renderer says it is the user's words becomes a User step, not a plugin event", () => {
  const t = new Trace(steerSaid);
  t.add(ev("input.received", { kind: "message", content: [text("start")] }, "2026-12-07T10:00:01.000Z", "user"));
  const changed = t.add(ev("jade/steer/said", { text: "also check this" }, "2026-12-07T10:00:02.000Z", "plugin"));
  expect(changed).toHaveLength(1);
  expect(changed[0]).toMatchObject({ kind: "input", title: "User", turn: 1, preview: "also check this" });
  expect(t.details(changed[0]!.id)).toEqual({ input: "also check this" });
});

test("a plugin event that only claims to be the user's in its data stays a plugin event", () => {
  const t = new Trace(steerSaid);
  const changed = t.add(ev("x/fake", { text: "i am the user", as: "user" }, "2026-12-07T10:00:02.000Z", "plugin"));
  expect(changed[0]).toMatchObject({ kind: "event", title: "x/fake" });
});

test("a message sent while a turn runs is a User step in that turn, not a new turn", () => {
  const t = new Trace();
  t.add(ev("input.received", { kind: "message", content: [text("start")] }, "2026-12-07T10:00:01.000Z", "user"));
  const mid = t.add(ev("input.received", { kind: "message", content: [text("also this")] }, "2026-12-07T10:00:02.000Z", "user"));
  expect(mid[0]).toMatchObject({ kind: "input", title: "User", turn: 1, preview: "also this" });
  t.add(ev("turn.ended", { reason: "end" }, "2026-12-07T10:00:03.000Z", "runtime"));
  const next = t.add(ev("input.received", { kind: "message", content: [text("next")] }, "2026-12-07T10:00:04.000Z", "user"));
  expect(next[0]).toMatchObject({ turn: 2 });
});

test("user-input details prefer text and tolerate non-block content", () => {
  const t = new Trace(steerSaid);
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

test("the base64 of images, documents and videos is not kept, also inside tool results", () => {
  const media = (kind: string) => ({ kind, source: { type: "base64", mediaType: "x/y", data: "QUJD".repeat(10) }, origin: { by: "tool" }, trust: "untrusted" });
  const all = [media("image"), media("document"), media("video")];
  seq = 0;
  const e = ev("input.received", { kind: "message", content: [text("look"), ...all, { kind: "tool_result", toolUseId: "u", content: all, origin: { by: "tool" }, trust: "untrusted" }] }, "2026-12-07T10:00:01.000Z", "user");
  let kept: unknown;
  const set = Map.prototype.set;
  Map.prototype.set = function (k, v) {
    if (k === "e1" && Array.isArray(v)) kept = v;
    return set.call(this, k, v);
  };
  let t: Trace;
  try {
    t = traceOf([e]);
  } finally {
    Map.prototype.set = set;
  }
  expect(kept).toBeDefined();
  expect(JSON.stringify(kept)).not.toContain("QUJD");
  expect(t.details("e1")).toEqual({ input: "look\n[image]\n[document]\n[video]\n[image]\n[document]\n[video]" });
});
