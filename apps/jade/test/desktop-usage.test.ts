import { expect, test } from "bun:test";
import type { LogEvent, Usage } from "uncarved";
import { UsageMeter } from "../plugins/desktop/usage.ts";

const responded = (usage: Usage | undefined, model = "m1"): LogEvent =>
  ({ seq: 1, type: "model.responded", at: "", origin: { by: "model", provider: "p", model }, data: { content: [], usage } }) as unknown as LogEvent;

test("usage: context and cache hit rate from a reply, the average over this model's requests", () => {
  const m = new UsageMeter();
  expect(m.responded(responded({ inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0 }))).toEqual({ context: 1200, cache: { last: 0, avg: 0 } });
  // 报过缓存之后没带字段：没命中
  expect(m.responded(responded({ inputTokens: 1000, outputTokens: 0, cacheReadTokens: 900 }))?.cache).toEqual({ last: 0.9, avg: 0.45 });
  expect(m.responded(responded({ inputTokens: 1000, outputTokens: 0 }))?.cache).toEqual({ last: 0, avg: 0.3 });
  // 换了模型：重新累计；这个模型没报过缓存，不显示
  expect(m.responded(responded({ inputTokens: 500, outputTokens: 0 }, "m2"))).toEqual({ context: 500 });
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
