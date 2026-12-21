// provider@1 的约定一致性检查（decoupling.md 第 5 节）：provider@1 是内核的 Provider，核心开会话时取它（jade.md 3.4）。
// 默认提供者是 jade/models；replaces 它的插件也要通过。不联网：只看形状和中止时是否及时放手。

import assert from "node:assert/strict";
import type { Provider } from "uncarved";

export default async function checkProvider(provider: Provider): Promise<void> {
  assert.equal(typeof provider.id, "string", "provider.id is a string");
  assert.ok(provider.id.length > 0, "provider.id is not empty");
  assert.equal(typeof provider.complete, "function", "provider.complete is a function");
  // 已经中止了的请求：reject，不发请求、不一直等
  const request = { system: [], messages: [{ role: "user" as const, content: [{ kind: "text" as const, text: "contract check", origin: { by: "user" as const }, trust: "trusted" as const }] }], tools: [] };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    provider.complete(request, { signal: AbortSignal.abort() }).then(
      () => "resolved",
      () => "rejected",
    ),
    new Promise<string>((r) => (timer = setTimeout(() => r("pending"), 5000))),
  ]);
  clearTimeout(timer);
  assert.equal(settled, "rejected", "complete with an aborted signal rejects promptly");
}
