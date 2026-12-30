// roles@1 的约定一致性检查（decoupling.md 第 5 节）：jade/roles 和 replaces 它的插件都要通过。
// 选模式要有会话（test/roles.test.ts）；这里守住调用方不开会话就能依赖的。

import assert from "node:assert/strict";
import type { Role, Roles } from "./types.ts";

export default async function checkRoles(roles: Roles): Promise<void> {
  for (const m of ["add", "current", "state", "choose", "subscribe"] as const) assert.equal(typeof roles[m], "function", `roles.${m} is a function`);
  const none = "contract-check-no-session";
  const ids = () => roles.state(none).roles.map((r) => r.id);
  assert.equal(roles.current(none), "standard", "an unknown session is standard");
  assert.equal(roles.state(none).locked, true, "an unknown session is locked");
  assert.ok(ids().includes("standard"), "standard is listed");
  assert.throws(() => roles.choose(none, "standard"), "choose refuses an unknown session");
  const role: Role = { id: "contract-check", title: "Check", description: "a check" };
  const off = roles.add(role);
  try {
    assert.ok(ids().includes(role.id), "an added role is listed");
    roles.add(role)();
    assert.equal(ids().filter((x) => x === role.id).length, 1, "a role that is there already is skipped, and revoking the second does not remove the first");
  } finally {
    off();
    off();
  }
  assert.ok(!ids().includes(role.id), "a revoked role is gone");
  for (const bad of [{ ...role, id: "Not Valid" }, { ...role, title: "" }, { ...role, project: false as const }]) assert.throws(() => roles.add(bad), "add refuses a role that is not valid");
  const unsub = roles.subscribe(() => {});
  assert.equal(typeof unsub, "function", "subscribe returns an unsubscribe function");
  unsub();
  unsub();
}
