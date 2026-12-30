// 桌面协议冻结（decoupling.md 4.2）：做功能不加协议方法，经 plugin/call、plugin/event 和插槽。
// 这里冻住 plugins/desktop/protocol.ts 的三张表。要改它们就是改协议：升 PROTOCOL、改 docs/design/desktop.md，再改这里。

import { afterEach, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { digest, JADE_REQUESTS, METHODS, NOTIFICATIONS } from "../plugins/desktop/protocol.ts";
import { digest as windowDigest } from "../webui/src/protocol.ts";
import { cleanup, desktop } from "./desktop-harness.ts";

afterEach(cleanup);

test("the protocol's names are frozen", () => {
  expect([...METHODS].sort()).toEqual([
    "commands/list",
    "completions/candidates",
    "completions/list",
    "draft/changed",
    "initialize",
    "item/details",
    "job/output",
    "job/stop",
    "keys/list",
    "keys/run",
    "plugin/call",
    "plugin/subscribe",
    "plugin/unsubscribe",
    "session/abort",
    "session/close",
    "session/delete",
    "session/items",
    "session/list",
    "session/open",
    "session/plugins",
    "session/rename",
    "session/submit",
    "session/unqueue",
    "session/unwatch",
    "session/watch",
    "workspaces/list",
  ]);
  expect([...NOTIFICATIONS].sort()).toEqual([
    "command/progress",
    "copy",
    "delta",
    "draft/hint",
    "draft/insert",
    "draft/set",
    "item/add",
    "item/update",
    "job/add",
    "job/remove",
    "job/update",
    "notice",
    "notify",
    "panel",
    "plugin/event",
    "progress",
    "session/attention",
    "session/closed",
    "session/phase",
    "session/replaced",
    "session/started",
    "sessions/changed",
    "status",
    "window/conceal",
  ]);
  expect([...JADE_REQUESTS].sort()).toEqual(["ui/ask", "ui/input", "ui/select", "window/conceal"]);
});

test("the window's copy of digest gives the same as jade's", () => {
  for (const item of [{ kind: "user", id: "u1", seq: 1, text: "héllo 😀 中" }, { id: "x", card: [{ type: "image", ref: "A".repeat(5000) }] }, {}]) expect(windowDigest(item)).toBe(digest(item));
  expect(digest({ a: 1 })).not.toBe(digest({ a: 2 }));
});

test("every listed method is answered, and names outside the list (including the removed ones) are not", async () => {
  const d = await desktop([]);
  await d.call("initialize", { protocol: 4, client: { name: "test", version: "0" } });
  for (const method of METHODS) {
    if (method === "initialize") continue;
    const r = await d.call(method, {});
    // 参数不对可以，但不能是"没有这个方法"
    expect({ method, code: r?.error?.code }).not.toEqual({ method, code: -32601 });
  }
  for (const method of ["activity", "turn/diff", "session/trace", "trace/details", "plugins/list", "plugins/set", "made/up"]) {
    expect({ method, r: await d.call(method, {}) }).toMatchObject({ method, r: { error: { code: -32601 } } });
  }
  d.end();
  expect(await d.exited).toBe(0);
}, 60_000);

test("jade/desktop asks the shell only the listed requests and sends only the listed notifications", async () => {
  const dir = path.join(import.meta.dir, "../plugins/desktop");
  const asked = new Set<string>();
  const sent = new Set<string>();
  for (const f of await readdir(dir)) {
    if (!f.endsWith(".ts")) continue;
    const text = await readFile(path.join(dir, f), "utf8");
    for (const m of text.matchAll(/\.request\(\s*"([^"]+)"/g)) asked.add(m[1]!);
    for (const m of text.matchAll(/(?:^|[^\w])(?:this\.#|\.)?notify\(\s*"([^"]+)"/gm)) sent.add(m[1]!);
  }
  expect([...asked].sort()).toEqual([...JADE_REQUESTS].sort());
  const allowed = new Set<string>(NOTIFICATIONS);
  // 部分通知按前缀模板发送（如 item/${change}、draft/${kind}、job/${kind}）；所有字面量调用必须在冻结表里
  expect([...sent].filter((n) => !allowed.has(n))).toEqual([]);
  expect(sent.size).toBeGreaterThan(0);
});
