import { expect, test } from "bun:test";
import type { LogEvent, Usage } from "uncarved";
import { UsageMeter } from "../plugins/cost/meter.ts";

const responded = (usage: Usage | undefined, model = "m1"): LogEvent =>
  ({ seq: 1, type: "model.responded", at: "", origin: { by: "model", provider: "p", model }, data: { content: [], usage } }) as unknown as LogEvent;
const plugin = (usage: unknown): LogEvent =>
  ({ seq: 2, type: "test/used", at: "", origin: { by: "plugin", id: "test/p" }, data: { usage } }) as unknown as LogEvent;

test("usage: context and cache hit rate from a reply, the average over this model's requests", () => {
  const m = new UsageMeter();
  expect(m.responded(responded({ inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0 }))).toEqual({ context: 1200, cache: { last: 0, avg: 0 }, spent: { input: 1000, output: 200 } });
  // 报过缓存之后没带字段：没命中
  expect(m.responded(responded({ inputTokens: 1000, outputTokens: 0, cacheReadTokens: 900 }))?.cache).toEqual({ last: 0.9, avg: 0.45 });
  expect(m.responded(responded({ inputTokens: 1000, outputTokens: 0 }))?.cache).toEqual({ last: 0, avg: 0.3 });
  // 换了模型：重新累计；这个模型没报过缓存，不显示
  expect(m.responded(responded({ inputTokens: 500, outputTokens: 0 }, "m2"))).toEqual({ context: 500, spent: { input: 3500, output: 200 } });
});

test("usage: plugin requests count toward the session total; replay rebuilds it from the log", () => {
  const m = new UsageMeter();
  expect(m.event(responded({ inputTokens: 100, outputTokens: 20 }))?.spent).toEqual({ input: 100, output: 20 });
  expect(m.event(plugin({ inputTokens: 30, outputTokens: 4, cacheReadTokens: 10 }))?.spent).toEqual({ input: 130, output: 24 });
  expect(m.event(plugin({ inputTokens: "lots" }))).toBeUndefined();
  expect(m.replay([responded({ inputTokens: 100, outputTokens: 20 }), plugin({ inputTokens: 30, outputTokens: 4 }), responded({ inputTokens: 50, outputTokens: 5 })])).toEqual({
    context: 55,
    spent: { input: 180, output: 29 },
  });
});

test("usage: speed counts from the first delta, the exact one uses the reported output tokens", async () => {
  const m = new UsageMeter();
  expect(m.responded(responded({ inputTokens: 10, outputTokens: 50 }))?.speed).toBeUndefined();
  expect(m.delta("hello")).toBeUndefined();
  await Bun.sleep(250);
  const speed = m.responded(responded({ inputTokens: 10, outputTokens: 50 }))?.speed;
  expect(speed?.live).toBeUndefined();
  expect(speed!.tps).toBeGreaterThan(50);
  expect(speed!.tps).toBeLessThan(220);
  // reset 之后上一段不算
  m.delta("x");
  m.reset();
  expect(m.responded(responded({ inputTokens: 10, outputTokens: 50 }))?.speed).toBeUndefined();
});

test("usage: a snapshot brings back the totals, the context and the cache average, not the speed", () => {
  const m = new UsageMeter();
  m.responded(responded({ inputTokens: 1000, outputTokens: 200, cacheReadTokens: 500 }));
  const saved = JSON.parse(JSON.stringify(m.snapshot()));
  const n = new UsageMeter();
  expect(n.restore(saved)).toEqual({ context: 1200, cache: { last: 0.5, avg: 0.5 }, spent: { input: 1000, output: 200 } });
  // 接着算：缓存平均值接着上次的
  expect(n.responded(responded({ inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0 }))?.cache).toEqual({ last: 0, avg: 0.25 });
  expect(n.restore({ nonsense: true })).toEqual({});
});

test("usage: a sub-agent's usage comes from the jade/task/subagent event", () => {
  const m = new UsageMeter();
  const subagent = { seq: 3, type: "jade/task/subagent", at: "", origin: { by: "plugin", id: "jade/task" }, data: { toolUseId: "t1", usage: { inputTokens: 40, outputTokens: 4 } } } as unknown as LogEvent;
  const completed = { seq: 4, type: "tool.completed", at: "", origin: { by: "kernel" }, data: { toolUseId: "t1", content: [], child: { sessionId: "child-1" } } } as unknown as LogEvent;
  expect(m.replay([completed, subagent])).toEqual({ spent: { input: 40, output: 4 } });
});
