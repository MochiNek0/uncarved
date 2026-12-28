// 窗口的设置以 jade 那边记的为准（prefs.ts 的 sync，web.tsx 启动时接上 $JADE_HOME/state/web.json）

import { afterAll, expect, test } from "bun:test";
import { prefs } from "../src/prefs.ts";

afterAll(() => {
  prefs.sync({}, () => {});
});

test("never saved on the jade side: the whole local copy is handed up once", () => {
  const got: unknown[] = [];
  prefs.sync(null, (p) => got.push(p));
  expect(got).toHaveLength(1);
  expect(got[0]).toMatchObject({ theme: prefs.theme(), language: prefs.language() });
});

test("saved on the jade side: it wins over the local copy, and later changes go up as patches", () => {
  const got: unknown[] = [];
  prefs.sync({ theme: "dark", sidebarWidth: 300 }, (p) => got.push(p));
  expect(got).toEqual([]);
  expect(prefs.theme()).toBe("dark");
  expect(prefs.sidebarWidth()).toBe(300);
  expect(prefs.fontSize()).toBe("default");
  prefs.setFontSize("large");
  expect(got).toEqual([{ fontSize: "large" }]);
});

test("not reachable: local values stay, changes still go up as patches only", () => {
  prefs.sync({ theme: "light" }, () => {});
  const got: unknown[] = [];
  prefs.sync(undefined, (p) => got.push(p));
  expect(prefs.theme()).toBe("light");
  prefs.setTheme("dark");
  expect(got).toEqual([{ theme: "dark" }]);
});

test("on another device: how this screen is laid out stays here, the rest is shared", () => {
  prefs.sync({ theme: "dark", sidebarCollapsed: false, reviewOpen: false }, () => {});
  prefs.setSidebarCollapsed(true);
  const got: unknown[] = [];
  prefs.sync({ theme: "light", sidebarCollapsed: false, reviewOpen: true }, (p) => got.push(p), true);
  expect(prefs.theme()).toBe("light");
  expect([prefs.sidebarCollapsed(), prefs.reviewOpen()]).toEqual([true, false]);
  prefs.setReviewOpen(true);
  prefs.setFontSize("small");
  expect(got).toEqual([]);
  prefs.setTheme("dark");
  expect(got).toEqual([{ theme: "dark" }]);
  // 从来没记过时交上去的那一份也不带
  prefs.sync(null, (p) => got.push(p), true);
  expect(got[1]).not.toHaveProperty("sidebarCollapsed");
});

test("site storage is blocked (reading localStorage throws): settings still work and go up to jade", () => {
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new Error("SecurityError");
    },
  });
  try {
    const got: unknown[] = [];
    prefs.sync({ theme: "dark" }, (p) => got.push(p));
    prefs.setTheme("light");
    expect(prefs.theme()).toBe("light");
    expect(got).toEqual([{ theme: "light" }]);
  } finally {
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});
