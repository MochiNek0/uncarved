// 把鼠标还给用户：一次 use_computer 里 jade 要用鼠标就一直用，整件事做完才放回用户原来放的地方（index.ts）。
// 原来（2026-12-23）每次 computer 调用做完都放回去：鼠标在程序窗口里进进出出，悬停的高亮、只在悬停时出现的按钮（微信公众号文章的标题栏）
// 一亮一灭，看着一直在闪（用户 2026-12-24 说的）；下一步又要挪回来，也没有让用户多用上鼠标。

import type { Driver } from "./driver.ts";

type Point = { x: number; y: number };
const same = (a: Point, b: Point) => a.x === b.x && a.y === b.y;

export class MouseKeeper {
  /** 用户放鼠标的地方；用户在 jade 动手的时候碰过键鼠就没有了：他在用电脑，鼠标该在他放的地方 */
  #home: Point | undefined;
  /** 上一次动键鼠的调用做完时鼠标在哪：之后不在这里了，就是用户挪的 */
  #left: Point | undefined;
  readonly #driver: () => Driver;

  constructor(driver: () => Driver) {
    this.#driver = driver;
  }

  /**
   * 做 fn（一次会动键鼠的调用），记下做之前用户把鼠标放在哪。读不到位置、出错都只是不还。
   * 不在计时里：cursor、idle 各约 0.2 ms
   */
  async around<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    let d: Driver;
    try {
      d = this.#driver();
    } catch {
      return fn();
    }
    if (!d.cursor || !d.warp || !d.idle) return fn();
    try {
      const now = await d.cursor(signal);
      // 第一次用，或者两次调用之间用户挪过：以他现在放的地方为准
      if (!this.#left || !same(now, this.#left)) this.#home = now;
    } catch {
      this.forget();
      return fn();
    }
    const started = Date.now();
    try {
      return await fn();
    } finally {
      if (signal.aborted) this.forget();
      else {
        try {
          this.#left = await d.cursor(signal);
          const { ms } = await d.idle(signal);
          if (ms < 0 || ms <= Date.now() - started) this.#home = undefined;
        } catch {
          this.forget();
        }
      }
    }
  }

  /** 整件事做完：鼠标还在 jade 放的地方就放回去。急停时驱动不放（左上角急停，挪开就解除了） */
  async giveBack(signal: AbortSignal): Promise<void> {
    const home = this.#home, left = this.#left;
    this.forget();
    if (!home || !left || same(home, left)) return;
    try {
      const d = this.#driver();
      if (same(await d.cursor!(signal), left)) await d.warp!(home.x, home.y, signal);
    } catch {}
  }

  forget(): void {
    this.#home = this.#left = undefined;
  }
}
