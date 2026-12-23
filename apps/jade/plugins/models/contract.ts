// models@1 的约定一致性检查（decoupling.md 第 5 节）：jade/models 和 replaces 它的插件都要通过。
// 不联网、不改配置：只看读出来的形状，以及中止了的请求是否及时 reject。

import assert from "node:assert/strict";
import type { Models } from "./types.ts";

const isModel = (m: unknown) => {
  const x = m as Record<string, unknown>;
  return typeof x?.kind === "string" && typeof x.model === "string" && typeof x.via === "string" && typeof x.contextWindow === "number" && typeof x.vision === "boolean";
};

export default async function checkModels(models: Models): Promise<void> {
  for (const m of ["current", "complete", "list"] as const) assert.equal(typeof models[m], "function", `models.${m} is a function`);
  const optional = ["describe", "withEffort", "price", "saved", "options", "catalog", "choose", "setEffort", "services", "saveService", "deleteService", "fetchModelList", "listService", "subscribe"] as const;
  for (const m of optional) assert.ok(models[m] === undefined || typeof models[m] === "function", `models.${m} is a function when present`);

  const current = models.current();
  if (current !== undefined) assert.ok(isModel(current), "current() has kind, model, via, contextWindow and vision");
  const list = await models.list();
  assert.ok(Array.isArray(list) && list.every((x) => typeof x === "string"), "list returns model names");
  if (models.describe) {
    const d = models.describe("jade-contract-check/no-such-model");
    if (d !== undefined) assert.ok(isModel(d), "describe has the same shape as current");
  }
  if (models.withEffort) {
    const req = { system: [], messages: [], tools: [] };
    const out = models.withEffort(req, "low", { unlessSet: true });
    assert.ok(Array.isArray(out.messages) && Array.isArray(out.tools), "withEffort returns a request");
    assert.deepEqual(req, { system: [], messages: [], tools: [] }, "withEffort does not change the request it is given");
  }
  if (models.price) assert.equal(models.price("jade-contract-check/no-such-model", new Date()), undefined, "a model nobody priced has no price");
  if (models.saved) {
    const saved = await models.saved();
    assert.ok(Array.isArray(saved) && saved.every((x) => typeof x === "string"), "saved returns model names");
  }
  if (models.options) {
    const o = await models.options();
    assert.ok(Array.isArray(o.saved), "options has saved");
    if (o.groups) for (const g of o.groups) assert.equal(typeof g.name, "string", "each group has a name");
  }
  if (models.catalog) assert.ok(Array.isArray(await models.catalog()), "catalog returns groups");
  if (models.services) {
    const services = await models.services();
    assert.ok(Array.isArray(services), "services returns a list");
    for (const s of services) assert.ok(!("apiKey" in s) || typeof (s as { apiKey?: unknown }).apiKey !== "string" || (s as { apiKey: string }).apiKey === "", "services does not give out keys");
  }
  if (models.subscribe) {
    const off = models.subscribe(() => {});
    assert.equal(typeof off, "function", "subscribe returns an unsubscribe function");
    off();
    off();
  }
  // 已经中止了的请求：reject，不发请求、不一直等
  const request = { system: [], messages: [{ role: "user" as const, content: [{ kind: "text" as const, text: "contract check", origin: { by: "user" as const }, trust: "trusted" as const }] }], tools: [] };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    models.complete(request, { signal: AbortSignal.abort(), retries: 0 }).then(
      () => "resolved",
      () => "rejected",
    ),
    new Promise<string>((r) => (timer = setTimeout(() => r("pending"), 5000))),
  ]);
  clearTimeout(timer);
  assert.equal(settled, "rejected", "complete with an aborted signal rejects promptly");
}
