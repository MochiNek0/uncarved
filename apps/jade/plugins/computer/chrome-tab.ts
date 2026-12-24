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

/** 用的个人资料断开以后等它自己连回来（扩展重新加载约 0.3 s），再久就报错 */
const BACK_MS = 5000;
/** 没认出是哪个个人资料的连接，隔这么久才再认一次（要读文件） */
const IDENTIFY_MS = 1000;

/** 认个人资料、用户指定了哪个（index.ts） */
export interface Profiles {
  /** 指定的个人资料（user-browser.ts 的 profileKey）；undefined：用户最近在用的那个 */
  wanted(): string | undefined;
  /** 扩展报的编号是哪个个人资料的（profileKey） */
  of(id: string): Promise<string | undefined>;
}

/** 一个个人资料：扩展报的编号；旧扩展没有编号，只认那一条连接 */
export type ProfileId = string | Conn;
const idOf = (c: Conn): ProfileId => c.hello?.profile ?? c;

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
  private profiles?: Profiles;
  /** 已经让它重新加载过（或者重新加载以后连回来）的连接：不再试 */
  private tried = new WeakSet<Conn>();
  /** 编号 → 个人资料（profileKey）；没认出来的记下试过的时刻 */
  private known = new Map<string, { key?: string; at: number }>();
  /** 现在用的个人资料（select、pin）：断开了也不换到别的，免得换了账户 */
  private pinned?: ProfileId;

  constructor(bridge: () => Bridge | undefined, shipped?: string, profiles?: Profiles) {
    super();
    this.bridge = bridge;
    this.shipped = shipped;
    this.profiles = profiles;
  }

  /** 接上了、够新的扩展 */
  private usable(): Conn[] {
    // cdp 是 false：0.3 的文件换上了，扩展却还没重新加载，没有 debugger 权限
    return (this.bridge()?.conns() ?? []).filter((c) => canDrive(c.hello?.version) && c.hello?.cdp !== false);
  }

  /** 新挑一个：指定了就只要那个个人资料，没指定时要用户最近在用的（都没报时先连上的） */
  private candidate(): Conn | undefined {
    const all = this.usable();
    const want = this.profiles?.wanted();
    if (want !== undefined) return all.find((c) => this.keyOf(c) === want);
    return all.reduce<Conn | undefined>((best, c) => (!best || (c.hello?.focused ?? 0) > (best.hello?.focused ?? 0) ? c : best), undefined);
  }

  /** 这条连接是哪个个人资料（profileKey）；refresh 认出来以后才有 */
  keyOf(c: Conn): string | undefined {
    return c.hello?.profile === undefined ? undefined : this.known.get(c.hello.profile)?.key;
  }

  /** 认一认连着的都是哪个个人资料 */
  async refresh(): Promise<void> {
    if (!this.profiles) return;
    for (const c of this.usable()) {
      const id = c.hello?.profile;
      if (id === undefined) continue;
      const k = this.known.get(id);
      if (k && (k.key !== undefined || Date.now() - k.at < IDENTIFY_MS)) continue;
      const key = await this.profiles.of(id).catch(() => undefined);
      this.known.set(id, { ...(key !== undefined ? { key } : {}), at: Date.now() });
    }
  }

  /** 现在能新挑到一个（扩展连着、够新、是指定的个人资料） */
  get available(): boolean {
    return !!this.candidate();
  }

  /** 挑一个个人资料用着，直到下一次 select 或 pin */
  select(): ProfileId | undefined {
    const c = this.candidate();
    return (this.pinned = c && idOf(c));
  }

  /** 接着用这个个人资料 */
  pin(id: ProfileId): void {
    this.pinned = id;
  }

  /** 用着的是哪个：Chrome/Profile 3，没认出来时 undefined */
  get where(): string | undefined {
    return typeof this.pinned === "string" ? this.known.get(this.pinned)?.key : undefined;
  }

  get isOpen(): boolean {
    return !!this.conn && this.tab !== undefined && this.bridge()?.conns().includes(this.conn) === true;
  }

  /** 放进了 jade 标签组的标签页（扩展的 cdp.mark） */
  private marked?: number;

  /** 正在收尾（rest）：等它断开完再接，不然刚接上又被断开 */
  private leaving?: Promise<void>;

  async ready(signal: AbortSignal): Promise<void> {
    await this.leaving;
    await this.attach(signal);
    this.restTitle = undefined;
    if (this.marked === this.tab) return;
    this.marked = this.tab;
    // 标签栏上标出来：只是给人看的，不等它；0.9 以前的扩展没有这个命令
    void this.conn?.request("cdp.mark", { on: true }, AbortSignal.timeout(3000), 3000).catch(() => undefined);
  }

  /**
   * 一次 use_computer 做完：去掉页面里的指示，解散标签组，断开 debugger（浏览器顶上"正在调试"的提示条跟着消失）。标签页留着，ready 再接上。
   * 对话框开着时不断开：重新接上以后 DevTools 不再报它，就没法回答了
   */
  rest(): Promise<void> {
    return (this.leaving ??= this.leave().finally(() => (this.leaving = undefined)));
  }

  private async leave(): Promise<void> {
    const conn = this.conn;
    if (!conn || this.dialog || this.restTitle !== undefined) return;
    if (this.tab !== undefined) {
      // 页面卡着时没有回音：不等
      const clean = this.overlay({ clear: true }).then(() => this.evaluate<string>("document.title"));
      this.restTitle = (await Promise.race([clean.catch(() => ""), new Promise<string>((r) => setTimeout(() => r(""), 1000))])) ?? "";
      if (this.dialog) return void (this.restTitle = undefined);
    }
    this.marked = undefined;
    await conn.request("cdp.close", {}, AbortSignal.timeout(3000), 3000).catch(() => undefined);
  }

  private async attach(signal: AbortSignal): Promise<void> {
    const conn = await this.current(signal);
    if (conn !== this.conn) {
      this.offEvents?.();
      this.conn = conn;
      this.tab = this.follow = this.dialog = this.marked = this.restTitle = undefined;
      this.offEvents = conn.onEvent((e) => {
        const tab = e.data.tab;
        if (e.name === "cdp" && tab === this.tab) {
          this.event(String(e.data.method), (e.data.params ?? {}) as Record<string, unknown>);
          for (const l of this.listeners) l(String(e.data.method), (e.data.params ?? {}) as Record<string, unknown>);
        } else if (e.name === "opened" && this.restTitle === undefined && e.data.opener === this.tab && typeof tab === "number") {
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
    if (this.tab !== undefined && this.restTitle === undefined) return this.awake();
    const r = await conn.request<{ tab: number; fresh: boolean }>("cdp.open", {}, signal, OPEN_MS);
    this.tab = r.tab;
    // 扩展被重新加载过、标签页还在、debugger 还接着时 fresh 是 false：照样设一遍，便宜
    await this.prepare(this.send(conn, r.tab));
  }

  /** 用着的个人资料的连接。断开了等它一会儿，还不回来就报错：不换到别的个人资料，那里登录的是别的账户 */
  private async current(signal: AbortSignal): Promise<Conn> {
    if (this.pinned === undefined && this.select() === undefined) throw new Error("the browser extension (0.3 or newer) is not connected");
    const end = Date.now() + BACK_MS;
    for (;;) {
      const conn = this.usable().find((c) => idOf(c) === this.pinned);
      if (conn) return conn;
      if (Date.now() >= end) break;
      await new Promise((r) => setTimeout(r, 50));
      signal.throwIfAborted();
    }
    throw new Error(
      `the browser profile this task works in${this.where ? ` (${this.where})` : ""} is no longer connected. jade does not go on in another profile, which may be signed in to other accounts: ` +
        "stop and tell the user to open that profile again (its extension reconnects within 30 s)",
    );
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
   * 但 Chrome 一直跑缓存着的旧脚本（重开浏览器也是，那时 manifest 倒是新的：所以看脚本自己报的 code），要用户去 chrome://extensions 点。
   * 几个个人资料都连着时一起换：旧的不报编号，认不出是不是指定的那个。连回来还是旧的不再试，照旧用旧的
   */
  async update(signal: AbortSignal): Promise<void> {
    const shipped = this.shipped;
    if (!shipped) return;
    const old = this.usable().filter((c) => !this.tried.has(c) && older(c.hello?.code, shipped));
    if (!old.length) return;
    const before = new Set(this.bridge()?.conns());
    for (const c of old) this.tried.add(c);
    const reloaded = (await Promise.all(old.map((c) => this.reload(c, signal)))).filter(Boolean).length;
    const end = Date.now() + UPDATE_MS;
    const back = () => (this.bridge()?.conns() ?? []).filter((c) => !before.has(c) && c.hello);
    while (Date.now() < end && back().length < reloaded) {
      await new Promise((r) => setTimeout(r, 50));
      signal.throwIfAborted();
    }
    for (const c of back()) this.tried.add(c);
  }

  /** 0.6 以前没有 reload 命令：在 jade 自己的标签页里打开扩展自己的文件，那里能调 chrome.runtime.reload */
  private async reload(conn: Conn, signal: AbortSignal): Promise<boolean> {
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
      return true;
    } catch {
      signal.throwIfAborted();
      return false;
    }
  }

  /** 断开 debugger（提示条消失）；标签页留着，下一次用时接上 */
  close(): void {
    const conn = this.conn;
    this.offEvents?.();
    this.offEvents = undefined;
    this.conn = undefined;
    this.tab = this.follow = this.dialog = this.marked = this.restTitle = undefined;
    if (conn) void conn.request("cdp.close", {}, AbortSignal.timeout(3000), 3000).catch(() => undefined);
  }
}
