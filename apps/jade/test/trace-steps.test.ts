// jade/trace 浏览器一侧的轨迹状态（plugins/trace/steps.ts）。原来在 webui/test/store.test.ts。

import { describe, expect, test } from "bun:test";
import { type Filter, MAX_STEPS, matches, putSteps, type TraceState } from "../plugins/trace/steps.ts";
import type { Step } from "../plugins/trace/types.ts";

describe("the trace in the browser", () => {
  const step = (id: string, seq: number, extra: Partial<Step> = {}): Step => ({ id, seq, turn: 1, kind: "tool", at: "2026-12-07T10:00:00.000Z", title: id, ...extra });

  test("steps from trace@1 events replace the ones with the same id and go in seq order", () => {
    const t: TraceState = { steps: [], more: false, details: {} };
    putSteps(t, [step("c", 5), step("a", 1, { state: "running" })]);
    putSteps(t, [step("b", 3), step("a", 1, { state: "done" })]);
    expect(t.steps.map((x) => [x.id, x.state])).toEqual([
      ["a", "done"],
      ["b", undefined],
      ["c", undefined],
    ]);
  });

  test("past MAX_STEPS the oldest steps are dropped and more says the trace is not whole", () => {
    const t: TraceState = { steps: [], more: false, details: {} };
    putSteps(t, Array.from({ length: MAX_STEPS + 2 }, (_, i) => step(`s${i}`, i)));
    expect(t.steps.length).toBe(MAX_STEPS);
    expect(t.steps[0]!.id).toBe("s2");
    expect(t.more).toBe(true);
    // 丢掉的步骤，取来的详情也丢掉
    t.details = { s2: { input: "a" }, s3: { input: "b" } };
    putSteps(t, [step("new", 1e6)]);
    expect(Object.keys(t.details)).toEqual(["s3"]);
  });

  test("the filters keep model steps, tool calls or problems; the search looks at titles and previews", () => {
    const steps = [step("r", 1, { kind: "request", title: "Request 1" }), step("t", 2, { title: "read_file", preview: "a.txt" }), step("x", 3, { state: "error", title: "shell" }), step("e", 4, { kind: "event", title: "jade/retry/retrying" })];
    const ids = (f: Filter, q = "") => steps.filter((x) => matches(x, f, q)).map((x) => x.id);
    expect(ids("all")).toEqual(["r", "t", "x", "e"]);
    expect(ids("model")).toEqual(["r"]);
    expect(ids("tools")).toEqual(["t", "x"]);
    expect(ids("problems")).toEqual(["x", "e"]);
    expect(ids("all", "A.TXT")).toEqual(["t"]);
  });
});
