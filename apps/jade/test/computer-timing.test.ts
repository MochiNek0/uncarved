// timing.ts：一次 computer 调用里各段花的时间。

import { describe, expect, test } from "bun:test";
import type { Driver } from "../plugins/computer/driver.ts";
import { Clock, timedDriver } from "../plugins/computer/timing.ts";

/** 假的时钟：时间只在 sleep 里走，断言可以写准确的毫秒数，和机器快慢无关 */
function fakeTime() {
  let at = 0;
  const pending: { at: number; done: () => void }[] = [];
  return {
    now: () => at,
    sleep: (ms: number) => new Promise<void>((done) => void pending.push({ at: at + ms, done })),
    /** 往前走 ms，到点的按先后叫醒 */
    async advance(ms: number) {
      const end = at + ms;
      for (;;) {
        await new Promise((r) => setImmediate(r));
        const next = pending.filter((p) => p.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        pending.splice(pending.indexOf(next), 1);
        at = next.at;
        next.done();
      }
      at = end;
    },
  };
}

describe("timing", () => {
  test("calls of one bucket running at the same time count once (the union), different buckets separately", async () => {
    const { now, sleep, advance } = fakeTime();
    const c = new Clock(now);
    const all = [c.span("ocr", () => sleep(40)), c.span("read", () => sleep(40))];
    await advance(10);
    all.push(c.span("ocr", () => sleep(40)));
    await advance(100);
    await Promise.all(all);
    expect(c.done()).toMatchObject({ ocr: 50, read: 40, act: 0, ms: 110 });
  });

  test("a span still running is counted up to now", async () => {
    const { now, sleep, advance } = fakeTime();
    const c = new Clock(now);
    const p = c.span("act", () => sleep(60));
    await advance(20);
    expect(c.done().act).toBe(20);
    await advance(60);
    await p;
    expect(c.done().act).toBe(60);
  });

  test("the timed driver counts commands into the clock of the moment, and leaves the rest of the driver alone", async () => {
    let at = 0;
    const calls: string[] = [];
    const close = () => {};
    const d = {
      marks: true,
      async click() {
        calls.push("click");
        at += 20;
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
    let clock = new Clock(() => at);
    const t = timedDriver(d, () => clock);
    expect(t.marks).toBe(true);
    expect(t.close).toBe(close);
    expect(t.ocr).toBeUndefined();
    expect(typeof t.idle).toBe("function");
    await t.click(1, 2, "left", 1, new AbortController().signal);
    await t.screenshot(1280, new AbortController().signal);
    const first = clock.done();
    expect(first.commands).toBe(2);
    expect(first.act).toBe(20);
    clock = new Clock();
    await t.idle!(new AbortController().signal);
    expect(clock.done().commands).toBe(0);
    expect(calls).toEqual(["click", "shot"]);
  });
});

describe("settle kinds", () => {
  test("waiting after a step, a requested wait and the extra wait when nothing changed go to separate buckets", async () => {
    const seen: unknown[][] = [];
    let at = 0;
    const d = {
      async settle(...a: unknown[]) {
        seen.push(a);
        at += 15;
        return { ms: 15, stable: true, changed: false };
      },
      async baseline() {},
    } as unknown as Driver;
    const clock = new Clock(() => at);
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
    expect(r).toMatchObject({ settle: 15, wait: 45, unchanged: 15, commands: 6 });
  });
});
