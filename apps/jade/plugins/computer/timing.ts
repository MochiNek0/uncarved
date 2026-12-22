// 一次 computer 调用里时间花在哪（设计文档 5.7 第 1 项）：截图、读控件、OCR、模型读字、键鼠动作、等界面停下各多少毫秒。
// Skydive 快十几倍几乎全在模型上；先量清楚我们自己一次子会话里工具和模型各占多少，再决定往哪里使劲。
// 模型那边不用另记：model.requested、model.responded 的 at 就是一次请求的起止（评测台从日志算）。
//
// 驱动外面包一层（timedDriver），每条命令按名字归到一段（等界面再按参数分成三段，见 settleKind）。辅助进程一次做一条命令（driver.ts 的 run 排队），
// 同一段里同时发出的（读字时几批 crops）按区间的并集算，不重复计；不同段之间会重叠：模型读字（read）和后面几批拼图（ocr）同时在跑。
// 所以各段加起来可能大于或小于 ms（ms 是整次调用的墙上时间，没归到哪一段的是 tool.ts 自己的计算、sleep、pause 里的等待）。

import type { Driver } from "./driver.ts";

export const BUCKETS = ["capture", "ui", "ocr", "read", "act", "settle", "wait", "unchanged"] as const;
export type Bucket = (typeof BUCKETS)[number];

/**
 * settle 分三种（tool.ts 里的三处，按参数认）：每步之后等画面停下（change 为 false）是 settle；
 * 点击、按键、打字之后画面一点没变，再多等一会儿看有没有反应（avoid 是 0，NO_CHANGE_MS）是 unchanged；
 * 模型要的 wait（等新窗口出来，avoid 是这串步骤开始前的前台窗口或者没给；change 是 "seen" 时只等画面停下）是 wait
 */
function settleKind(args: unknown[]): Bucket {
  if (!args[2]) return "settle";
  return args[2] === true && args[4] === 0 ? "unchanged" : "wait";
}

/** 驱动的方法归到哪一段；不在这里的（close、idle、resume）不计时 */
const OF: Partial<Record<keyof Driver, Bucket | ((args: unknown[]) => Bucket)>> = {
  screenshot: "capture",
  labels: "capture",
  zoom: "capture",
  frames: "capture",
  elements: "ui",
  texts: "ui",
  page: "ui",
  title: "ui",
  window: "ui",
  windows: "ui",
  foreground: "ui",
  at: "ui",
  reveal: "ui",
  media: "ui",
  ocr: "ocr",
  crops: "ocr",
  click: "act",
  press: "act",
  fill: "act",
  pick: "act",
  move: "act",
  drag: "act",
  type: "act",
  key: "act",
  keyDown: "act",
  keyUp: "act",
  scroll: "act",
  scrollTo: "act",
  activate: "act",
  choose: "act",
  settle: settleKind,
  baseline: "unchanged",
  check: "settle",
};

/** 记进 jade/computer/timing 事件的：各段的毫秒数（整数），ms 是整次调用，commands 是发给驱动的命令数 */
export type Timing = Record<Bucket, number> & { ms: number; commands: number };

export class Clock {
  readonly #now: () => number;
  readonly #start: number;
  readonly #ms = Object.fromEntries(BUCKETS.map((b) => [b, 0])) as Record<Bucket, number>;
  /** 每段正在跑的个数、这一批从什么时候开始（并集：从 0 变 1 时开始算，回到 0 时加上） */
  readonly #open = Object.fromEntries(BUCKETS.map((b) => [b, { n: 0, since: 0 }])) as Record<Bucket, { n: number; since: number }>;
  #commands = 0;

  /** now：测试里换成假的时钟 */
  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
    this.#start = now();
  }

  async span<T>(bucket: Bucket, f: () => Promise<T>): Promise<T> {
    const o = this.#open[bucket];
    if (o.n++ === 0) o.since = this.#now();
    try {
      return await f();
    } finally {
      if (--o.n === 0) this.#ms[bucket] += this.#now() - o.since;
    }
  }

  command(): void {
    this.#commands++;
  }

  /** 到现在为止的；还没结束的段算到现在 */
  done(): Timing {
    const now = this.#now();
    const out = { ms: Math.round(now - this.#start), commands: this.#commands } as Timing;
    for (const b of BUCKETS) {
      const o = this.#open[b];
      out[b] = Math.round(this.#ms[b] + (o.n > 0 ? now - o.since : 0));
    }
    return out;
  }
}

/** 包一层计时：方法照旧，计到 clock() 此刻返回的那个 Clock 上（每次调用换一个） */
export function timedDriver(d: Driver, clock: () => Clock): Driver {
  return new Proxy(d, {
    get(target, key, receiver) {
      const v = Reflect.get(target, key, receiver);
      const of = typeof key === "string" ? OF[key as keyof Driver] : undefined;
      if (typeof v !== "function" || !of) return v;
      return (...args: unknown[]) => {
        const c = clock();
        c.command();
        return c.span(typeof of === "function" ? of(args) : of, () => (v as (...a: unknown[]) => Promise<unknown>).apply(target, args));
      };
    },
  });
}
