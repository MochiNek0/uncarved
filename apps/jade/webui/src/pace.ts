// 流式输出的文字匀速放出来：服务一阵一阵地给（有的几百毫秒才来一大段），来多少画多少就是一顿一顿的。
// 每来一段，就按平常隔多久来一段，把还没放的匀到下一段来之前放完；来得勤时只落后一百毫秒左右。

/** 一段最快、最慢在这么久里放完：再慢就明显落后于模型了 */
const MIN_WINDOW = 120;
const MAX_WINDOW = 600;
/** 隔这么久才来的是停顿（模型在想、网断了一下），不算进平常的间隔 */
const PAUSE = 2000;
/** 比平常的间隔多留一点：下一段晚来一会儿也不会先放完、停住 */
const SLACK = 1.25;
/** 已经完整的回复，剩下的这么久放完 */
const FINISH_MS = 250;
/** 一上来就有这么多字：是打开一个写到一半的会话，直接显示，不从头放 */
export const SEEN_CHARS = 400;

export class Pacer {
  #text = "";
  /** 放到第几个字符（有小数） */
  #at = 0;
  /** 每毫秒放几个字符 */
  #speed = 0;
  #gap = MIN_WINDOW;
  #arrived: number | undefined;
  #stepped = 0;

  /** 到现在为止的全文。last：不会再来了，剩下的很快放完 */
  feed(text: string, now: number, last = false): void {
    const first = this.#arrived === undefined;
    // 不是接着上次的（换了一段）：从头来
    // （完整的回复去掉了末尾的空白，仍然算接着的）
    if (!first && !text.startsWith(last ? this.#text.trimEnd() : this.#text)) {
      // 完整的回复对不上流式输出的：以它为准，不再从头放一遍
      this.#at = last ? text.length : 0;
      this.#arrived = undefined;
      this.#gap = MIN_WINDOW;
    }
    if (this.#arrived === undefined && this.#at === 0 && text.length > SEEN_CHARS) this.#at = text.length;
    // 之前的先按原来的速度放到现在
    if (this.pending) this.step(now);
    else this.#stepped = now;
    if (this.#arrived !== undefined && now - this.#arrived < PAUSE) this.#gap += (now - this.#arrived - this.#gap) * 0.3;
    this.#arrived = now;
    this.#text = text;
    this.#at = Math.min(this.#at, text.length);
    const window = last ? FINISH_MS : Math.min(MAX_WINDOW, Math.max(MIN_WINDOW, this.#gap * SLACK));
    this.#speed = (text.length - this.#at) / window;
  }

  /** 还有没放完的 */
  get pending(): boolean {
    return this.#at < this.#text.length;
  }

  /** 时间走到 now：现在该显示的文字 */
  step(now: number): string {
    this.#at = Math.min(this.#text.length, this.#at + Math.max(0, now - this.#stepped) * this.#speed);
    // 加出来的小数差一点点到头也算放完
    if (this.#text.length - this.#at < 1e-6) this.#at = this.#text.length;
    this.#stepped = now;
    return this.shown;
  }

  /** 全放出来（系统要求少动时） */
  flush(): string {
    this.#at = this.#text.length;
    return this.#text;
  }

  get shown(): string {
    let n = Math.floor(this.#at);
    // 不把一个表情（代理对）切成两半
    const c = this.#text.charCodeAt(n - 1);
    if (n < this.#text.length && c >= 0xd800 && c <= 0xdbff) n--;
    return this.#text.slice(0, n);
  }
}
