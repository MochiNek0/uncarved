// 开着的窗口发现自己是旧界面（webui/src/fresh.ts）。

import { expect, test } from "bun:test";
import { entryOf, watchStale } from "../webui/src/fresh.ts";

test("entryOf finds the page's entry script, not theme.js or a dev server's", () => {
  expect(entryOf('<script src="/theme.js?v=1"></script><script type="module" crossorigin src="/assets/web-Ab_1.js"></script>')).toBe("/assets/web-Ab_1.js");
  expect(entryOf('<script type="module" src="/src/web.tsx"></script>')).toBeUndefined();
});

test("watchStale looks when the window comes back, not too often, survives errors, and tells once", async () => {
  const target = new EventTarget();
  let at = 0;
  let visible = true;
  const answers: (boolean | Error)[] = [new Error("offline"), false, true, true];
  let checks = 0;
  let found = 0;
  const focus = async (t: number) => {
    at = t;
    target.dispatchEvent(new Event("focus"));
    await Bun.sleep(1);
  };
  const stop = watchStale(
    async () => {
      const a = answers[checks++]!;
      if (a instanceof Error) throw a;
      return a;
    },
    () => found++,
    { now: () => at, target, visible: () => visible },
  );
  try {
    await focus(1000);
    expect(checks).toBe(0);
    await focus(31_000);
    await focus(32_000);
    expect(checks).toBe(1);
    visible = false;
    await focus(100_000);
    expect(checks).toBe(1);
    visible = true;
    await focus(140_000);
    expect([checks, found]).toEqual([2, 0]);
    // 手机上切回来只有 visibilitychange
    at = 180_000;
    target.dispatchEvent(new Event("visibilitychange"));
    await Bun.sleep(1);
    await focus(220_000);
    expect([checks, found]).toEqual([3, 1]);
  } finally {
    stop();
  }
});
