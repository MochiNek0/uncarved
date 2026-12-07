// 外壳的状态：jade 的通知怎么落进去（desktop.md 第 6 节），diff 块的 patch 怎么拆

import { describe, expect, test } from "bun:test";
import { parsePatch } from "../src/diff.ts";
import type { Item } from "../src/protocol.ts";
import { apply, emptyApp, emptySession, MAX_ITEMS, putItem, putPage } from "../src/store.ts";

const say = (seq: number, text = `a${seq}`): Item => ({ kind: "assistant", id: `a${seq}`, seq, text });
const print = (id: string, after: number): Item => ({ kind: "print", id, after, text: id });

describe("items", () => {
  test("items are kept in log order; a command's print goes after the item it followed, after earlier prints there", () => {
    const s = emptySession("s");
    putItem(s, say(5));
    putItem(s, say(1));
    putItem(s, print("p1", 1));
    putItem(s, print("p2", 1));
    putItem(s, say(3));
    expect(s.items.map((i) => i.id)).toEqual(["a1", "p1", "p2", "a3", "a5"]);
  });

  test("an update replaces the item with the same id where it is", () => {
    const s = emptySession("s");
    putItem(s, say(1));
    putItem(s, say(2));
    putItem(s, { ...say(1), text: "changed" } as Item);
    expect(s.items.map((i) => (i as { text: string }).text)).toEqual(["changed", "a2"]);
  });

  test("past MAX_ITEMS the oldest are dropped and more says there are earlier ones to fetch", () => {
    const s = emptySession("s");
    for (let i = 1; i <= MAX_ITEMS + 3; i++) putItem(s, say(i));
    expect(s.items.length).toBe(MAX_ITEMS);
    expect(s.items[0]!.id).toBe("a4");
    expect(s.more).toBe(true);
  });

  test("a page merges with items that arrived meanwhile; the first page and older pages set more", () => {
    const s = emptySession("s");
    putItem(s, say(9));
    putPage(s, [say(7), say(8)], true, false);
    expect(s.items.map((i) => i.id)).toEqual(["a7", "a8", "a9"]);
    // 不是只有这一页（有通知先到了）：第一页不改 more
    expect(s.more).toBe(false);
    putPage(s, [say(5), say(6)], false, true);
    expect(s.items.map((i) => i.id)).toEqual(["a5", "a6", "a7", "a8", "a9"]);
    expect(s.more).toBe(false);
    const fresh = emptySession("t");
    putPage(fresh, [say(1)], true, false);
    expect(fresh.more).toBe(true);
  });
});

describe("notifications", () => {
  const opened = () => {
    const app = emptyApp();
    app.sessions.s = emptySession("s");
    app.current = "s";
    return app;
  };

  test("deltas build up the streaming text and are dropped when the reply arrives or on reset", () => {
    const app = opened();
    apply(app, "delta", { session: "s", kind: "text", text: "Hel" });
    apply(app, "delta", { session: "s", kind: "text", text: "lo" });
    expect(app.sessions.s!.delta).toEqual({ kind: "text", text: "Hello" });
    apply(app, "delta", { session: "s", kind: "thinking", text: "hm" });
    expect(app.sessions.s!.delta).toEqual({ kind: "thinking", text: "hm" });
    apply(app, "item/add", { session: "s", item: say(3, "Hello") });
    expect(app.sessions.s!.delta).toBeUndefined();
    apply(app, "delta", { session: "s", kind: "text", text: "x" });
    apply(app, "delta", { session: "s", kind: "reset" });
    expect(app.sessions.s!.delta).toBeUndefined();
  });

  test("a tool's progress line goes when it stops running", () => {
    const app = opened();
    const tool = { kind: "tool", id: "c1", seq: 2, toolUseId: "c1", name: "bash", call: "bash(ls)", state: "running" } as const;
    apply(app, "item/add", { session: "s", item: tool });
    apply(app, "progress", { session: "s", toolUseId: "c1", line: "50%" });
    expect(app.sessions.s!.progress).toEqual({ c1: "50%" });
    apply(app, "item/update", { session: "s", item: { ...tool, state: "done" } });
    expect(app.sessions.s!.progress).toEqual({});
  });

  test("phase, status, panels, attention and the draft land on their session; unknown sessions and methods are ignored", () => {
    const app = opened();
    apply(app, "session/phase", { session: "s", busy: "Working", queued: ["next"] });
    apply(app, "status", { session: "s", plugin: "p", segment: { text: "ok" } });
    apply(app, "panel", { session: "s", plugin: "p", text: "panel" });
    apply(app, "session/attention", { session: "s", waiting: true });
    apply(app, "draft/set", { session: "s", text: "taken back" });
    apply(app, "item/add", { session: "other", item: say(1) });
    apply(app, "something/new", { session: "s" });
    const s = app.sessions.s!;
    expect([s.busy, s.queued, s.status, s.panels, s.attention, s.draft]).toEqual(["Working", ["next"], { p: { text: "ok" } }, { p: "panel" }, true, { text: "taken back", version: 1 }]);
    apply(app, "status", { session: "s", plugin: "p" });
    apply(app, "session/phase", { session: "s", queued: [] });
    expect([s.busy, s.status]).toEqual([undefined, {}]);
  });

  test("a notice is rewritten in place by its id; model and mode are the window's", () => {
    const app = opened();
    apply(app, "notice", { id: "n", message: "one", level: "info" });
    apply(app, "notify", { message: "other", level: "warning" });
    apply(app, "notice", { id: "n", message: "two", level: "info" });
    expect(app.toasts.map((t) => t.message)).toEqual(["two", "other"]);
    apply(app, "model", { model: { kind: "k", model: "m" } });
    apply(app, "mode", { mode: "plan" });
    expect([app.model, app.mode]).toEqual([{ kind: "k", model: "m" }, "plan"]);
  });

  test("/clear replaces the tab's session; /exit closes it", () => {
    const app = opened();
    apply(app, "session/replaced", { session: "s", next: { session: "t", messages: 0 } });
    expect(Object.keys(app.sessions)).toEqual(["t"]);
    expect(app.current).toBe("t");
    apply(app, "session/closed", { session: "t" });
    expect(app.sessions).toEqual({});
    expect(app.current).toBeUndefined();
  });
});

test("a patch is split into rows with old and new line numbers", () => {
  expect(parsePatch("@@ -2,3 +2,3 @@\n a\n-b\n+B\n c\n\\ … 4 more lines")).toEqual([
    { kind: "hunk", text: "@@ -2,3 +2,3 @@" },
    { kind: "ctx", text: "a", old: 2, new: 2 },
    { kind: "del", text: "b", old: 3 },
    { kind: "add", text: "B", new: 3 },
    { kind: "ctx", text: "c", old: 4, new: 4 },
    { kind: "note", text: "… 4 more lines" },
  ]);
  expect(parsePatch("@@ -0,0 +1,2 @@\n+one\n+two").filter((r) => r.kind === "add").map((r) => r.new)).toEqual([1, 2]);
});
