// 用户的 Chrome 里 jade 的窗口（设计文档 5.9）：经浏览器扩展（0.3 起）的 chrome.debugger 操作，不另开浏览器。
// 扩展在用户开着的窗口里开一个后台的标签页（0.6 起；以前是单独的窗口），jade 的 CDP 命令经已有的 WebSocket（browser.ts 的 Bridge）发给它转给那个标签页，
// 标签页上的事件（加载完、拖放数据）、新开的标签页、被断开（用户关掉了"正在调试"的提示条或窗口）推回来。
// 用的是用户自己的个人资料：登录状态都在。扩展没连上、版本太旧时不用它，退回 jade 自己的浏览器（jade-browser.ts）。

import { EXTENSION_ID, type Bridge, type Conn } from "./browser.ts";
import { CdpTab, type Wire } from "./jade-browser.ts";
import { older } from "./version.ts";

/** 一条 CDP 命令最多等这么久 */
const COMMAND_MS = 20_000;
/** 开窗口、接 debugger 最多等这么久 */
const OPEN_MS = 15_000;

/** 扩展的版本够不够新（0.3 起才有 cdp 命令） */
export function canDrive(version: string | undefined): boolean {
  const [major = 0, minor = 0] = (version ?? "").split(".").map(Number);
  return major > 0 || minor >= 3;
}

/** 扩展重新加载以后最多等这么久连回来 */
const UPDATE_MS = 10_000;

type Listener = (method: string, params: Record<string, unknown>) => void;

export class ChromeTab extends CdpTab {
  readonly kind = "chrome" as const;
  // 用户的 Chrome：不固定视口，页面跟着窗口大小、页面缩放走
  protected readonly emulate = false;
  private conn?: Conn;
  private tab?: number;
  /** jade 的标签页开出来的新标签页：下一次用时换过去 */
  private follow?: number;
  private offEvents?: () => void;
  private listeners = new Set<Listener>();
  private bridge: () => Bridge | undefined;

  /** jade 带的扩展的版本 */
  private shipped?: string;
  private updated = false;

  constructor(bridge: () => Bridge | undefined, shipped?: string) {
    super();
    this.bridge = bridge;
    this.shipped = shipped;
  }

  /** 接上了够新的扩展 */
  private pick(): Conn | undefined {
    // cdp 是 false：0.3 的文件换上了，扩展却还没重新加载，没有 debugger 权限
    return this.bridge()?.conns().find((c) => canDrive(c.hello?.version) && c.hello?.cdp !== false);
  }

  /** 现在能用（扩展连着、够新） */
  get available(): boolean {
    return !!this.pick();
  }

  get isOpen(): boolean {
    return !!this.conn && this.tab !== undefined && this.bridge()?.conns().includes(this.conn) === true;
  }

  async ready(signal: AbortSignal): Promise<void> {
    const conn = this.pick();
    if (!conn) throw new Error("the browser extension (0.3 or newer) is not connected");
    if (conn !== this.conn) {
      this.offEvents?.();
      this.conn = conn;
      this.tab = this.follow = this.dialog = undefined;
      this.offEvents = conn.onEvent((e) => {
        const tab = e.data.tab;
        if (e.name === "cdp" && tab === this.tab) {
          this.event(String(e.data.method), (e.data.params ?? {}) as Record<string, unknown>);
          for (const l of this.listeners) l(String(e.data.method), (e.data.params ?? {}) as Record<string, unknown>);
        } else if (e.name === "opened" && e.data.opener === this.tab && typeof tab === "number") {
          this.follow = tab;
        } else if (e.name === "detached" && tab === this.tab) {
          this.tab = this.dialog = undefined;
        }
      });
    }
    if (this.follow !== undefined) {
      const to = this.follow;
      this.follow = undefined;
      // 原来的标签页不再是 jade 在用的：先去掉那里的标识（页面卡着时不等）
      if (this.tab !== undefined) await Promise.race([this.overlay({ clear: true }), new Promise((r) => setTimeout(r, 500))]);
      try {
        const r = await conn.request<{ tab: number; fresh: boolean }>("cdp.follow", { tab: to }, signal, OPEN_MS);
        this.tab = r.tab;
        this.dialog = undefined;
        if (r.fresh) await this.prepare(this.send(conn, r.tab));
        return;
      } catch {
        // 新标签页已经关了：留在原来的
      }
    }
    if (this.tab !== undefined) return this.awake();
    const r = await conn.request<{ tab: number; fresh: boolean }>("cdp.open", {}, signal, OPEN_MS);
    this.tab = r.tab;
    // 扩展被重新加载过、标签页还在、debugger 还接着时 fresh 是 false：照样设一遍，便宜
    await this.prepare(this.send(conn, r.tab));
  }

  private send(conn: Conn, tab: number): Wire["send"] {
    return <T>(method: string, params?: object) => conn.request<T>("cdp", { tab, method, params: params ?? {} }, AbortSignal.timeout(COMMAND_MS), COMMAND_MS);
  }

  protected wire(): Wire | undefined {
    const conn = this.conn;
    const tab = this.tab;
    if (!conn || tab === undefined) return undefined;
    return {
      send: this.send(conn, tab),
      on: (fn) => {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
      },
    };
  }

  /**
   * 连着的扩展比 jade 带的旧：让它重新加载自己，等它带着新版本连回来（实测约 0.3 s）。jade 已经把新文件写进扩展的文件夹，
   * 但 Chrome 一直跑缓存着的旧脚本（重开浏览器也是，那时 manifest 倒是新的：所以看脚本自己报的 code），要用户去 chrome://extensions 点。每个 jade 进程只试一次；没成照旧用旧的。
   * 0.6 以前没有 reload 命令：在 jade 自己的标签页里打开扩展自己的文件，那里能调 chrome.runtime.reload
   */
  async update(signal: AbortSignal): Promise<void> {
    const conn = this.pick();
    if (!conn || !this.shipped || this.updated || !older(conn.hello?.code, this.shipped)) return;
    this.updated = true;
    try {
      try {
        await conn.request("reload", {}, signal, 3000);
      } catch {
        signal.throwIfAborted();
        const { tab } = await conn.request<{ tab: number }>("cdp.open", {}, signal, OPEN_MS);
        const cdp = (method: string, params: object) => conn.request("cdp", { tab, method, params }, signal, 5000);
        await cdp("Page.navigate", { url: `chrome-extension://${EXTENSION_ID}/manifest.json` });
        for (let i = 0; i < 20; i++) {
          const r = (await cdp("Runtime.evaluate", { expression: "typeof chrome?.runtime?.reload === 'function' && (setTimeout(() => chrome.runtime.reload(), 100), true)", returnByValue: true })) as { result?: { value?: unknown } };
          if (r.result?.value === true) break;
          await new Promise((done) => setTimeout(done, 100));
        }
      }
    } catch {
      signal.throwIfAborted();
      return;
    }
    const end = Date.now() + UPDATE_MS;
    while (Date.now() < end && !this.bridge()?.conns().some((c) => c !== conn && c.hello)) {
      await new Promise((r) => setTimeout(r, 50));
      signal.throwIfAborted();
    }
  }

  /** 断开 debugger（提示条消失）；标签页留着，下一次用时接上 */
  close(): void {
    const conn = this.conn;
    this.offEvents?.();
    this.offEvents = undefined;
    this.conn = undefined;
    this.tab = this.follow = this.dialog = undefined;
    if (conn) void conn.request("cdp.close", {}, AbortSignal.timeout(3000), 3000).catch(() => undefined);
  }
}
