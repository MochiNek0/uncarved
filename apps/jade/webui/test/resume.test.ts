import { afterEach, beforeEach, expect, test } from "bun:test";
import { createApp } from "../src/app.ts";
import { flushDrafts, savedDraft, savedPlace, savedUnread, saveDraft, savePlace, saveUnread } from "../src/resume.ts";

const g = globalThis as { sessionStorage?: unknown };
const before = g.sessionStorage;
beforeEach(() => {
  const m = new Map<string, string>();
  g.sessionStorage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), get length() { return m.size; } };
});
afterEach(() => {
  g.sessionStorage = before;
});

test("the conversation and the unsent text survive a reload, and are forgotten once cleared", () => {
  expect(savedPlace()).toBeUndefined();
  savePlace({ ws: "w", session: "s" });
  expect(savedPlace()).toEqual({ ws: "w", session: "s" });
  saveDraft("s", "half a sen");
  saveDraft("ws:w", "other");
  expect(savedDraft("s")).toBe("half a sen");
  // 停下来、切到后台时才写
  const stored = () => (g.sessionStorage as { getItem(k: string): string | null }).getItem("jade.drafts");
  expect(stored()).toBeNull();
  flushDrafts();
  expect(JSON.parse(stored()!)).toEqual({ s: "half a sen", "ws:w": "other" });
  saveDraft("s", "");
  expect(savedDraft("s")).toBeUndefined();
  expect(savedDraft("ws:w")).toBe("other");
  saveDraft("ws:w", "");
  savePlace(undefined);
  flushDrafts();
  expect((g.sessionStorage as { length: number }).length).toBe(0);
});

test("unread sessions survive a reload and go once it is looked at", () => {
  saveUnread(["a", "b"]);
  const app = createApp(async () => { throw new Error("no jade"); });
  expect(app.state.unread).toEqual({ a: true, b: true });
  app.showPage(undefined);
  expect(savedUnread()).toEqual(["a", "b"]);
  saveUnread([]);
  expect((g.sessionStorage as { length: number }).length).toBe(0);
});

test("without storage nothing breaks", () => {
  g.sessionStorage = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => {} };
  saveDraft("s", "x");
  flushDrafts();
  savePlace({ ws: "w", session: "s" });
  expect(savedPlace()).toBeUndefined();
});
