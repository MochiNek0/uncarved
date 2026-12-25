import { afterEach, beforeEach, expect, test } from "bun:test";
import { savedDraft, savedPlace, saveDraft, savePlace } from "../src/resume.ts";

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
  saveDraft("s", "");
  expect(savedDraft("s")).toBeUndefined();
  expect(savedDraft("ws:w")).toBe("other");
  saveDraft("ws:w", "");
  savePlace(undefined);
  expect((g.sessionStorage as { length: number }).length).toBe(0);
});

test("without storage nothing breaks", () => {
  g.sessionStorage = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => {} };
  saveDraft("s", "x");
  savePlace({ ws: "w", session: "s" });
  expect(savedDraft("s")).toBeUndefined();
  expect(savedPlace()).toBeUndefined();
});
