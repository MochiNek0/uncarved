// 桌面版的启动页带来的东西（carry.ts）：只在桌面版的窗口里收，只收认得的键

import { afterEach, expect, test } from "bun:test";

const KEYS = ["window", "location", "history", "localStorage"] as const;
const g = globalThis as Record<string, unknown>;
const saved = Object.fromEntries(KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
afterEach(() => {
  for (const k of KEYS) {
    delete g[k];
    if (saved[k]) Object.defineProperty(globalThis, k, saved[k]);
  }
});

let n = 0;
async function carry(got: Record<string, string>, shell: boolean) {
  const stored = new Map<string, string>();
  const urls: string[] = [];
  const fake = {
    window: shell ? { __TAURI_INTERNALS__: {} } : {},
    location: { hash: `#carry=${encodeURIComponent(JSON.stringify(got))}`, pathname: "/web.html", search: "" },
    history: { replaceState: (_s: unknown, _t: string, url: string) => urls.push(url) },
    localStorage: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v) },
  };
  for (const k of KEYS) Object.defineProperty(globalThis, k, { value: fake[k], configurable: true, writable: true });
  // 每次重新执行模块
  const { carriedFolders } = (await import(`../src/carry.ts?${n++}`)) as { carriedFolders: string[] };
  return { stored: Object.fromEntries(stored), folders: carriedFolders, urls };
}

const link = { "jade.prefs": "{}", "jade.token": "stolen", "x.other": "1", "jade.folders": '["/a"]' };

test("the desktop window takes what its start page sends, and no other key", async () => {
  expect(await carry(link, true)).toEqual({ stored: { "jade.prefs": "{}" }, folders: ["/a"], urls: ["/web.html"] });
});

test("in a browser a #carry= link changes nothing and is removed from the address", async () => {
  expect(await carry(link, false)).toEqual({ stored: {}, folders: [], urls: ["/web.html"] });
});
