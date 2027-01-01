// 窗口的设置以 jade 那边记的为准（prefs.ts 的 sync，web.tsx 启动时接上 $JADE_HOME/state/web.json）

import { afterAll, expect, test } from "bun:test";
import { isWebKit, prefs } from "../src/prefs.ts";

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

test("which folders are open is remembered, one by one, and only for this screen", () => {
  const got: Record<string, unknown>[] = [];
  prefs.sync({ folderOpen: { a: true, b: false } }, (p) => got.push(p));
  expect([prefs.folderOpen("a"), prefs.folderOpen("b"), prefs.folderOpen("c")]).toEqual([true, false, undefined]);
  prefs.setFolderOpen("a", false);
  prefs.setFolderOpen("c", true);
  prefs.setFolderOpen("c", true);
  expect(got).toEqual([{ folderOpen: { a: false, b: false } }, { folderOpen: { a: false, b: false, c: true } }]);
  prefs.setFolderOpen("b", undefined);
  expect(got.at(-1)).toEqual({ folderOpen: { a: false, c: true } });
  // 最多记 300 个，最早定的先去掉
  for (let i = 0; i < 300; i++) prefs.setFolderOpen(`f${i}`, true);
  expect([prefs.folderOpen("c"), prefs.folderOpen("f0"), prefs.folderOpen("f299")]).toEqual([undefined, true, true]);
  // 别的设备各记各的
  got.length = 0;
  prefs.sync({ folderOpen: { a: true } }, (p) => got.push(p), true);
  expect(prefs.folderOpen("a")).toBeUndefined();
  prefs.setFolderOpen("a", false);
  expect(got).toEqual([]);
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

test("WebKit is told apart from Chrome and Edge, whose user agents name AppleWebKit too", () => {
  expect(isWebKit("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15")).toBe(true);
  expect(isWebKit("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)")).toBe(true);
  expect(isWebKit("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36")).toBe(false);
  expect(isWebKit("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0")).toBe(false);
  expect(isWebKit("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/143.0.0.0 Mobile/15E148 Safari/605.1.15")).toBe(true);
  expect(isWebKit("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0")).toBe(false);
});
