// timing.ts：一次 computer 调用里各段花的时间。

import { describe, expect, test } from "bun:test";
import type { Driver } from "../plugins/computer/driver.ts";
import { Clock, timedDriver } from "../plugins/computer/timing.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("timing", () => {
  test("calls of one bucket running at the same time count once (the union), different buckets separately", async () => {
    const c = new Clock();
    await Promise.all([c.span("ocr", () => sleep(40)), c.span("ocr", () => sleep(40)), c.span("read", () => sleep(40))]);
    const t = c.done();
    expect(t.ocr).toBeGreaterThanOrEqual(35);
    expect(t.ocr).toBeLessThan(70);
    expect(t.read).toBeGreaterThanOrEqual(35);
    expect(t.act).toBe(0);
    expect(t.ms).toBeGreaterThanOrEqual(t.ocr);
  });

  test("a span still running is counted up to now", async () => {
    const c = new Clock();
    const p = c.span("act", () => sleep(60));
    await sleep(20);
    expect(c.done().act).toBeGreaterThanOrEqual(15);
    await p;
  });

  test("the timed driver counts commands into the clock of the moment, and leaves the rest of the driver alone", async () => {
    const calls: string[] = [];
    const close = () => {};
    const d = {
      marks: true,
      async click() {
        calls.push("click");
        await sleep(20);
      },
      async screenshot() {
        calls.push("shot");
        return { data: Buffer.from(""), mediaType: "image/png", width: 1, height: 1, shotWidth: 1, shotHeight: 1 };
      },
      async idle() {
        return { ms: 0, hooked: 3, error: 0 };
      },
      close,
    } as unknown as Driver;
    let clock = new Clock();
    const t = timedDriver(d, () => clock);
    expect(t.marks).toBe(true);
    expect(t.close).toBe(close);
    expect(t.ocr).toBeUndefined();
    expect(typeof t.idle).toBe("function");
    await t.click(1, 2, "left", 1, new AbortController().signal);
    await t.screenshot(1280, new AbortController().signal);
    const first = clock.done();
    expect(first.commands).toBe(2);
    expect(first.act).toBeGreaterThanOrEqual(15);
    clock = new Clock();
    await t.idle!(new AbortController().signal);
    expect(clock.done().commands).toBe(0);
    expect(calls).toEqual(["click", "shot"]);
  });
});

describe("settle kinds", () => {
  test("waiting after a step, a requested wait and the extra wait when nothing changed go to separate buckets", async () => {
    const seen: unknown[][] = [];
    const d = {
      async settle(...a: unknown[]) {
        seen.push(a);
        await sleep(15);
        return { ms: 15, stable: true, changed: false };
      },
      async baseline() {},
    } as unknown as Driver;
    const clock = new Clock();
    const t = timedDriver(d, () => clock);
    const s = new AbortController().signal;
    await t.settle(300, 1500, false, s);
    await t.settle(0, 2000, true, s, 42);
    await t.settle(0, 2000, true, s, undefined);
    await t.settle(0, 1000, true, s, 0);
    // 已经变过的 wait（seen）没有开始前的前台窗口时也算 wait，不算 unchanged
    await t.settle(0, 2000, "seen", s, 0);
    await t.baseline!(s);
    const r = clock.done();
    expect(r.settle).toBeGreaterThanOrEqual(10);
    expect(r.wait).toBeGreaterThanOrEqual(40);
    expect(r.unchanged).toBeGreaterThanOrEqual(10);
    expect(r.unchanged).toBeLessThan(30);
    expect(r.commands).toBe(6);
  });
});
