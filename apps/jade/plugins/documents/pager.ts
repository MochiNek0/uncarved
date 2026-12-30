// 预览里哪几页要画、哪几页留着（client.ts）。不碰 DOM，单独测试。
//
// 同时只有一个请求：画页在 jade 里排一个队，和模型的 render_office 共用，滚过去的页不能把它占满。
// 每次做完再挑现在看得见的；离开了视野的页最多留 keep 张，长文档读完不会全占着内存。

export interface PagerOptions {
  /** 总页数 */
  pages: number;
  /** 一次要几页 */
  chunk: number;
  /** 最多留几页（看得见的都留） */
  keep: number;
  /** 手上有图的页；load 往里加，drop 从里面删 */
  loaded: { has(page: number): boolean; keys(): Iterable<number>; readonly size: number };
  /** 要第 first 到 last 页；出错自己处理，不 reject */
  load(first: number, last: number): Promise<void>;
  /** 不留这一页了 */
  drop(page: number): void;
}

export class Pager {
  private readonly o: PagerOptions;
  /** 看得见的页，最后进来的在最后 */
  private readonly visible = new Set<number>();
  /** 要过、没给的一组（文件的页数对不上）：不反复要 */
  private readonly empty = new Set<number>();
  private busy = false;
  private stopped = false;

  constructor(o: PagerOptions) {
    this.o = o;
  }

  /** 一页进了、出了视野 */
  see(page: number, on: boolean): void {
    this.visible.delete(page);
    if (on) this.visible.add(page);
  }

  /** see 完一批之后叫：该要的去要 */
  update(): void {
    void this.run();
  }

  stop(): void {
    this.stopped = true;
  }

  private first(page: number): number {
    return page - ((page - 1) % this.o.chunk);
  }

  private async run(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      while (!this.stopped) {
        const page = [...this.visible].reverse().find((n) => !this.o.loaded.has(n) && !this.empty.has(this.first(n)));
        if (page === undefined) return;
        const first = this.first(page);
        await this.o.load(first, Math.min(first + this.o.chunk - 1, this.o.pages));
        if (this.stopped) return;
        if (!this.o.loaded.has(page)) this.empty.add(first);
        this.trim();
      }
    } finally {
      this.busy = false;
    }
  }

  /** 离看得见的页最远的先不要 */
  private trim(): void {
    let over = this.o.loaded.size - this.o.keep;
    if (over <= 0) return;
    const seen = [...this.visible];
    const away = (n: number) => Math.min(...seen.map((v) => Math.abs(v - n)));
    const far = [...this.o.loaded.keys()].filter((n) => !this.visible.has(n)).sort((a, b) => away(b) - away(a));
    for (const n of far) {
      if (over-- <= 0) return;
      this.o.drop(n);
    }
  }
}
