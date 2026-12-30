// 桌面协议的全部名字（docs/design/desktop.md，decoupling.md 4.2）：外壳发给 jade 的请求、jade 发给外壳的通知和请求。
// 协议冻结在这几张表上：做功能经 plugin/call、plugin/subscribe、plugin/event 和插槽，不加新名字。
// 表里加、删一个名字是协议的改动：升 PROTOCOL（frontend.ts），同时改 desktop.md 和 test/protocol.test.ts 里冻住的那份。
// 不在 METHODS 里的请求一律回 -32601；发通知的函数只收 NOTIFICATIONS 里的名字（类型检查）。

/** 外壳 → jade 的请求 */
export const METHODS = [
  "initialize",
  "workspaces/list",
  "session/list",
  "session/open",
  "session/close",
  "session/delete",
  "session/rename",
  "session/plugins",
  "session/watch",
  "session/unwatch",
  "session/items",
  "item/details",
  "session/submit",
  "session/abort",
  "session/unqueue",
  "draft/changed",
  "commands/list",
  "completions/list",
  "completions/candidates",
  "keys/list",
  "keys/run",
  "job/stop",
  "job/output",
  "plugin/call",
  "plugin/subscribe",
  "plugin/unsubscribe",
] as const;

/** jade → 外壳的通知 */
export const NOTIFICATIONS = [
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
] as const;

/** jade → 外壳的请求（ui/ask 要外壳在 initialize 的 features 里报告） */
export const JADE_REQUESTS = ["ui/ask", "ui/input", "ui/select", "window/conceal"] as const;

export type Method = (typeof METHODS)[number];
export type Notification = (typeof NOTIFICATIONS)[number];
export type JadeRequest = (typeof JADE_REQUESTS)[number];

/**
 * session/items、session/watch 的 known 里一项的摘要（53 位）：和这边算出来的一样时只回 { id, same: true }，不再发整项。
 * 算的是这一项的 JSON。界面不 import 插件，那边照抄了一份（webui/src/protocol.ts，test/protocol.test.ts 比对）
 */
export function digest(item: unknown): string {
  const s = JSON.stringify(item);
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

const methods: ReadonlySet<string> = new Set(METHODS);
export const isMethod = (m: string): m is Method => methods.has(m);
