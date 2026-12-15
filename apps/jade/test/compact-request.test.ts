// jade/compact：/compact 时对话还太短、没有能压缩的部分，这个请求就此作罢，不留到之后不相干的请求时自己总结。

import { expect, test } from "bun:test";
import type { Message } from "uncarved";
import { compactor } from "../plugins/compact/compact.ts";

test("a /compact request with nothing to compact is dropped, not carried over to a later request", async () => {
  let summaries = 0;
  const c = compactor({
    complete: async () => {
      summaries += 1;
      return { content: [{ kind: "text", text: "summary", origin: { by: "model" }, trust: "untrusted" }], stopReason: "end_turn" } as never;
    },
    threshold: () => 1_000_000,
    keepTokens: 1,
    writes: () => undefined,
  });
  const hook = { sessionId: "s", signal: new AbortController().signal, derived: {}, record: async () => {}, emit: async () => {} };
  const text = (role: Message["role"], t: string): Message => ({ role, content: [{ kind: "text", text: t, origin: { by: "user" }, trust: "trusted" }] });
  c.request("keep the plan");
  // 只有一条用户消息：没有切点
  await c.project([text("user", "hello")], hook);
  expect(summaries).toBe(0);
  // 之后对话长了、但远没到阈值：不总结
  await c.project([text("user", "hello"), text("assistant", "hi"), text("user", "more"), text("assistant", "sure"), text("user", "again")], hook);
  expect(summaries).toBe(0);
});
