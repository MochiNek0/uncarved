// jade 自己的浏览器（设计文档 5.9）：用 jade 自己的用户目录（$JADE_HOME/computer-browser）开一个 Chrome / Edge，默认无头，
// 截图、读网页、点击、打字、按键、滚动、拖动全部经 DevTools 协议（CDP）发给网页，不经过系统的鼠标键盘，也不用换前台窗口：
// 用户同时用着电脑也不受影响。登录状态存在这个用户目录里，登录一次以后就记住（/computer browser 把它开成看得见的窗口去登录）。
//
// jadeBrowserDriver 包在桌面的驱动外面：窗口列表里多一个 "jade browser"，换到它（window 步骤，或者 open 一个网址）以后
// 驱动的方法都转给浏览器；换到别的窗口就回到桌面。急停照旧：每次动网页之前问一次桌面驱动的 check（双击 Esc、左上角）。
//
// 网页里的控件、文字、整页读、滚到某段文字、<select> 用扩展的 dom.js（注入到页面里，globalThis.__jade），坐标是视口的 CSS 像素；
// 这个模式下"屏幕"就是视口（左上角 0, 0），截图也按 CSS 像素算（deviceScaleFactor 1）。只读主 frame。

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadMore, toScreen, type Snapshot } from "./browser.ts";
import { StoppedError, type Driver, type Element, type Page, type Revealed, type Screen, type Settled, type WindowInfo } from "./driver.ts";

/** 窗口列表里 jade 的浏览器的编号：真窗口的句柄都是正数 */
export const JADE_BROWSER_ID = -7;
/** 窗口列表里它的程序名 */
export const JADE_BROWSER_APP = "jade browser";
/** 视口（CSS 像素）。1280 宽正好是截图的长边，不用缩 */
export const VIEW_W = 1280;
export const VIEW_H = 800;
/** 浏览器起来到能连上的最长时间 */
const READY_MS = 30_000;
/** 一条 CDP 命令最多等这么久 */
const COMMAND_MS = 20_000;
/** 打开网址后等 load 的最长时间；到了就按当时的样子往下走 */
const LOAD_MS = 15_000;
/** 一次 elements() 读到的文字给紧接着的 texts() 用 */
const TEXTS_FRESH_MS = 3000;
/** 拖动分这么多步移过去 */
const DRAG_STEPS = 10;
/** 滚一格（mouseWheel 的 deltaY） */
const WHEEL_PX = 100;
/** settle 用的小截图：缩到这个比例比较 */
const SETTLE_SCALE = 0.08;

export interface JadeBrowserOptions {
  /** Chrome / Edge 的可执行文件 */
  exe: string;
  /** 用户目录：登录状态、cookie 存在这里 */
  profile: string;
  /** 无头（默认）：没有窗口，完全不打扰用户；false 时开成普通窗口（登录用） */
  headless: boolean;
}

interface Cdp {
  send<T = unknown>(method: string, params?: object, sessionId?: string): Promise<T>;
  /** 收所有事件；返回取消函数 */
  on(fn: (method: string, params: Record<string, unknown>, sessionId?: string) => void): () => void;
  readonly closed: boolean;
  close(): void;
}

function connect(url: string): Promise<Cdp> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let next = 0;
    let closed = false;
    const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
    const listeners = new Set<(method: string, params: Record<string, unknown>, sessionId?: string) => void>();
    ws.onerror = () => {
      if (!closed) reject(new Error("could not connect to jade's browser"));
    };
    ws.onclose = () => {
      closed = true;
      for (const w of waiting.values()) {
        clearTimeout(w.timer);
        w.reject(new Error("jade's browser closed"));
      }
      waiting.clear();
    };
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data)) as { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { message: string } };
      if (m.id !== undefined) {
        const w = waiting.get(m.id);
        if (!w) return;
        waiting.delete(m.id);
        clearTimeout(w.timer);
        if (m.error) w.reject(new Error(m.error.message));
        else w.resolve(m.result);
      } else if (m.method) {
        for (const l of listeners) l(m.method, m.params ?? {}, m.sessionId);
      }
    };
    ws.onopen = () =>
      resolve({
        send: (method, params = {}, sessionId) =>
          new Promise((res, rej) => {
            if (closed) return rej(new Error("jade's browser closed"));
            const id = ++next;
            const timer = setTimeout(() => {
              waiting.delete(id);
              rej(new Error(`jade's browser did not answer ${method} within ${COMMAND_MS / 1000} s`));
            }, COMMAND_MS);
            waiting.set(id, { resolve: res as (v: unknown) => void, reject: rej, timer });
            ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
          }),
        on: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        get closed() {
          return closed;
        },
        close: () => ws.close(),
      });
  });
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(t);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", stop, { once: true });
  });

/** 按键名（同 windows.ts 的 VK）-> CDP 的 key、code、keyCode，可打印的带 text */
interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}
const KEYS: Record<string, KeyDef> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  insert: { key: "Insert", code: "Insert", keyCode: 45 },
  plus: { key: "=", code: "Equal", keyCode: 187, text: "=" },
  minus: { key: "-", code: "Minus", keyCode: 189, text: "-" },
  comma: { key: ",", code: "Comma", keyCode: 188, text: "," },
  period: { key: ".", code: "Period", keyCode: 190, text: "." },
  slash: { key: "/", code: "Slash", keyCode: 191, text: "/" },
  multiply: { key: "*", code: "NumpadMultiply", keyCode: 106, text: "*" },
};
const MODIFIERS: Record<string, { bit: number; def: KeyDef }> = {
  alt: { bit: 1, def: { key: "Alt", code: "AltLeft", keyCode: 18 } },
  ctrl: { bit: 2, def: { key: "Control", code: "ControlLeft", keyCode: 17 } },
  meta: { bit: 4, def: { key: "Meta", code: "MetaLeft", keyCode: 91 } },
  shift: { bit: 8, def: { key: "Shift", code: "ShiftLeft", keyCode: 16 } },
};

/** 一个键名的 CDP 定义；shift 按着时字母是大写。导出给测试 */
export function keyDef(name: string, shift = false): KeyDef {
  const k = KEYS[name] ?? MODIFIERS[name]?.def;
  if (k) return k;
  if (/^[a-z]$/.test(name)) {
    const ch = shift ? name.toUpperCase() : name;
    return { key: ch, code: `Key${name.toUpperCase()}`, keyCode: name.toUpperCase().charCodeAt(0), text: ch };
  }
  if (/^[0-9]$/.test(name)) return { key: name, code: `Digit${name}`, keyCode: name.charCodeAt(0), text: name };
  const f = /^f([1-9]|1[0-9]|2[0-4])$/.exec(name);
  if (f) return { key: name.toUpperCase(), code: name.toUpperCase(), keyCode: 111 + Number(f[1]) };
  throw new Error(`unknown key: ${name}`);
}

const BUTTONS = { left: 1, right: 2, middle: 4 } as const;

/** 一个标签页上的 CDP：命令和这个标签页的事件（jade 自己的浏览器经 WebSocket，用户的 Chrome 经扩展的 chrome.debugger） */
export interface Wire {
  send<T = unknown>(method: string, params?: object): Promise<T>;
  on(fn: (method: string, params: Record<string, unknown>) => void): () => void;
}

/** dom.js 的源码：注入到页面里 */
let domCache: string | undefined;
const domSource = () => (domCache ??= readFileSync(fileURLToPath(new URL("./extension/dom.js", import.meta.url)), "utf8"));

/**
 * jade 能操作的一个标签页：命令怎么送到浏览器由子类定（wire），这里是对网页做的事：执行脚本、调 dom.js、打开网址、截图、鼠标、拖放
 */
export abstract class CdpTab {
  /** jade：jade 自己的浏览器；chrome：用户的 Chrome 里 jade 的窗口（经扩展） */
  abstract readonly kind: "jade" | "chrome";
  /** 连上、接上标签页（必要时先起浏览器、开窗口） */
  abstract ready(signal: AbortSignal): Promise<void>;
  /** 接着标签页时的命令通道；没接上时 undefined */
  protected abstract wire(): Wire | undefined;
  abstract get isOpen(): boolean;
  abstract close(): void;
  /** 拖动时浏览器截下的拖放数据（Input.dragIntercepted） */
  private dragData?: unknown;
  private dragOff?: () => void;

  /**
   * 刚接上一个标签页时做一次：视口固定（截图、坐标都按它）、注入 dom.js、焦点模拟（窗口在后面时 Chrome 会节流定时器，
   * 2026-12-23 实测被挡住的窗口里 setInterval 有时停住，开了以后正常）
   */
  protected async prepare(send: Wire["send"]): Promise<void> {
    await send("Emulation.setDeviceMetricsOverride", { width: VIEW_W, height: VIEW_H, deviceScaleFactor: 1, mobile: false });
    await send("Page.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", { source: domSource() });
    await send("Runtime.evaluate", { expression: domSource() }).catch(() => undefined);
    await send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
  }

  /** 当前标签页里的一条命令 */
  async page<T = unknown>(method: string, params?: object): Promise<T> {
    const w = this.wire();
    if (!w) throw new Error(this.kind === "jade" ? "jade's browser is not open" : "jade's window in Chrome is not open");
    return w.send<T>(method, params);
  }

  async evaluate<T>(expression: string): Promise<T> {
    const r = await this.page<{ result: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split("\n")[0] ?? r.exceptionDetails.text ?? "the page threw an error");
    return r.result.value as T;
  }

  /** 调页面里 dom.js 的一个函数；页面换了、脚本还没注入时先注入 */
  async dom<T>(fn: string, args: object): Promise<T> {
    const call = `globalThis.__jade ? globalThis.__jade.${fn}(${JSON.stringify(args)}) : "__no_jade__"`;
    let r = await this.evaluate<T | "__no_jade__">(call);
    if (r === "__no_jade__") {
      await this.evaluate(domSource());
      r = await this.evaluate<T | "__no_jade__">(call);
    }
    return r as T;
  }

  /** 打开一个网址，等 load（最多 LOAD_MS） */
  async open(url: string, signal: AbortSignal): Promise<{ loaded: boolean; error?: string }> {
    await this.ready(signal);
    let loaded = false;
    const off = this.wire()!.on((method) => {
      if (method === "Page.loadEventFired") loaded = true;
    });
    try {
      const { errorText } = await this.page<{ errorText?: string }>("Page.navigate", { url });
      if (errorText) return { loaded: false, error: errorText };
      const t0 = Date.now();
      while (!loaded && Date.now() - t0 < LOAD_MS) await sleep(100, signal);
      return { loaded };
    } finally {
      off();
    }
  }

  /** 视口的截图；scale < 1 时缩小（按当前滚动位置裁，CDP 的 clip 是按整页算的） */
  async capture(quality: number | undefined, scale = 1): Promise<Buffer> {
    const fmt = quality ? { format: "jpeg", quality } : { format: "png" };
    if (scale >= 1) return Buffer.from((await this.page<{ data: string }>("Page.captureScreenshot", fmt)).data, "base64");
    const m = await this.page<{ cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number } }>("Page.getLayoutMetrics");
    const v = m.cssVisualViewport;
    const { data } = await this.page<{ data: string }>("Page.captureScreenshot", { ...fmt, clip: { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight, scale } });
    return Buffer.from(data, "base64");
  }

  async mouse(type: string, x: number, y: number, extra: Record<string, unknown> = {}): Promise<void> {
    await this.page("Input.dispatchMouseEvent", { type, x, y, ...extra });
  }

  async dragStart(): Promise<void> {
    this.dragData = undefined;
    this.dragOff?.();
    this.dragOff = this.wire()?.on((method, params) => {
      if (method === "Input.dragIntercepted") this.dragData = params.data;
    });
    await this.page("Input.setInterceptDrags", { enabled: true });
  }

  async dragEnd(): Promise<unknown> {
    await this.page("Input.setInterceptDrags", { enabled: false }).catch(() => undefined);
    this.dragOff?.();
    this.dragOff = undefined;
    const d = this.dragData;
    this.dragData = undefined;
    return d;
  }
}

/** jade 的浏览器：起、连、跟着新开的标签页走，在当前标签页里执行 */
export class JadeBrowser extends CdpTab {
  readonly kind = "jade" as const;
  private cdp?: Cdp;
  private proc?: ChildProcess;
  private starting?: Promise<void>;
  private session?: string;
  private target?: string;
  /** 页面类的 target，按出现的顺序 */
  private pages: string[] = [];
  /** 当前标签页打开的新标签页（target=_blank、window.open）：下一次用时换过去 */
  private follow?: string;

  private opts: JadeBrowserOptions;

  constructor(opts: JadeBrowserOptions) {
    super();
    this.opts = opts;
  }

  protected wire(): Wire | undefined {
    const cdp = this.cdp;
    const session = this.session;
    if (!cdp || cdp.closed || !session) return undefined;
    return {
      send: (m, p) => cdp.send(m, p, session),
      on: (fn) => cdp.on((m, p, sid) => void (sid === session && fn(m, p))),
    };
  }

  get headless(): boolean {
    return this.opts.headless;
  }

  /** 连上（必要时先起浏览器）并接上当前标签页 */
  async ready(signal: AbortSignal): Promise<void> {
    if (this.cdp && !this.cdp.closed && this.session && !this.follow) return;
    if (this.cdp && !this.cdp.closed && this.follow) {
      const t = this.follow;
      this.follow = undefined;
      await this.attach(t).catch(() => undefined);
      if (this.session) return;
    }
    this.starting ??= this.start().finally(() => (this.starting = undefined));
    await Promise.race([
      this.starting,
      new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    ]);
  }

  private async start(): Promise<void> {
    this.cdp?.close();
    this.cdp = undefined;
    this.session = this.target = undefined;
    this.pages = [];
    mkdirSync(this.opts.profile, { recursive: true });
    // 已经开着（上一次的 jade 留下的、评测台先起的）：接上它，不再起一个（同一个用户目录只能有一个浏览器）
    let url = await this.running();
    if (!url) {
      rmSync(path.join(this.opts.profile, "DevToolsActivePort"), { force: true });
      this.proc = spawn(
        this.opts.exe,
        [
          ...(this.opts.headless ? ["--headless=new"] : []),
          "--remote-debugging-port=0",
          `--user-data-dir=${this.opts.profile}`,
          "--no-first-run",
          "--no-default-browser-check",
          // 在别的窗口后面、最小化时照样画、照样跑定时器：jade 操作它的时候它多半不在前台
          "--disable-backgrounding-occluded-windows",
          "--disable-renderer-backgrounding",
          "--disable-background-timer-throttling",
          `--window-size=${VIEW_W},${VIEW_H + (this.opts.headless ? 0 : 140)}`,
          "about:blank",
        ],
        { stdio: "ignore", windowsHide: this.opts.headless },
      );
      this.proc.on("exit", () => (this.proc = undefined));
      url = await this.waitPort();
    }
    const cdp = await connect(url);
    this.cdp = cdp;
    cdp.on((method, params) => {
      if (method === "Target.targetCreated" || method === "Target.targetInfoChanged") {
        const info = params.targetInfo as { targetId: string; type: string; url: string; openerId?: string };
        if (info.type !== "page" || info.url.startsWith("devtools://")) return;
        if (!this.pages.includes(info.targetId)) {
          this.pages.push(info.targetId);
          if (info.openerId && info.openerId === this.target) this.follow = info.targetId;
        }
      } else if (method === "Target.targetDestroyed") {
        const id = params.targetId as string;
        this.pages = this.pages.filter((p) => p !== id);
        if (id === this.target) {
          this.session = this.target = undefined;
          this.follow = this.pages.at(-1);
        }
      }
    });
    await cdp.send("Target.setDiscoverTargets", { discover: true });
    const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>("Target.getTargets");
    for (const t of targetInfos) if (t.type === "page" && !t.url.startsWith("devtools://") && !this.pages.includes(t.targetId)) this.pages.push(t.targetId);
    this.follow = undefined;
    const last = this.pages.at(-1) ?? (await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })).targetId;
    await this.attach(last);
  }

  /** 用户目录里的 DevToolsActivePort 指的浏览器还活着：返回它的地址 */
  private async running(): Promise<string | undefined> {
    try {
      const [port, wsPath] = readFileSync(path.join(this.opts.profile, "DevToolsActivePort"), "utf8").trim().split("\n");
      if (!port || !wsPath) return undefined;
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
      return r.ok ? `ws://127.0.0.1:${port}${wsPath}` : undefined;
    } catch {
      return undefined;
    }
  }

  private async waitPort(): Promise<string> {
    const deadline = Date.now() + READY_MS;
    for (;;) {
      try {
        const [port, wsPath] = readFileSync(path.join(this.opts.profile, "DevToolsActivePort"), "utf8").trim().split("\n");
        if (port && wsPath) return `ws://127.0.0.1:${port}${wsPath}`;
      } catch {}
      if (!this.proc) throw new Error("jade's browser exited before it was ready (is another browser using the same profile?)");
      if (Date.now() > deadline) throw new Error(`jade's browser was not ready within ${READY_MS / 1000} s`);
      await sleep(50);
    }
  }

  private async attach(targetId: string): Promise<void> {
    const cdp = this.cdp!;
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    await this.prepare((m, p) => cdp.send(m, p, sessionId));
    await cdp.send("Target.activateTarget", { targetId }).catch(() => undefined);
    this.session = sessionId;
    this.target = targetId;
  }

  /** 浏览器还开着、接着标签页 */
  get isOpen(): boolean {
    return !!this.cdp && !this.cdp.closed && !!this.session;
  }

  /** 关掉（自己起的才结束进程） */
  close(): void {
    this.cdp?.close();
    this.cdp = undefined;
    this.session = this.target = undefined;
    this.proc?.kill();
    this.proc = undefined;
  }

  /** 让浏览器自己关（登录要开成窗口时先关掉无头的）；等它退出，最多 5 s */
  async shutdown(): Promise<void> {
    const cdp = this.cdp;
    const proc = this.proc;
    if (cdp && !cdp.closed) await cdp.send("Browser.close").catch(() => undefined);
    if (proc) await Promise.race([new Promise((r) => proc.once("exit", r)), sleep(5000)]);
    this.close();
  }

  /** 换成看得见的窗口（或回到无头）：下一次用时按新的样子起 */
  async reopen(headless: boolean): Promise<void> {
    await this.shutdown();
    this.opts = { ...this.opts, headless };
  }
}

/**
 * 桌面驱动外面再包一层：active 是 "browser" 时驱动的方法都转给 jade 的浏览器。
 * 浏览器那边用不上的（OCR、编号画在图上、后台模式的 UIA 接口、watch）给出空的结果或者报错，tool.ts 照常退回别的办法
 */
export function jadeBrowserDriver(base: Driver, tabs: { jade: JadeBrowser; chrome?: { readonly available: boolean } & CdpTab }): Driver & { open(url: string, signal: AbortSignal): Promise<string> } {
  let active: "desktop" | "browser" = "desktop";
  /** 这次用的标签页：换到 jade 的浏览器、open 时挑——扩展连着就在用户的 Chrome 里开 jade 的窗口，不然用 jade 自己的浏览器 */
  let cur: CdpTab | undefined;
  const pick = () => (cur = tabs.chrome?.available ? tabs.chrome : tabs.jade);
  const t = () => cur ?? pick();
  let recent: { at: number; texts?: string[] } | undefined;
  let baseline: string | undefined;
  /** 按着的键（keyDown 以后还没 keyUp）：修饰键的位 */
  let held = 0;
  const on = () => active === "browser";
  /** 动网页之前查一次急停（桌面驱动的 check：双击 Esc、鼠标在左上角） */
  const guard = async (signal: AbortSignal) => {
    // 要动网页了：上一次读到的文字作废
    recent = undefined;
    await t().ready(signal);
    if (base.check) await base.check(signal);
  };
  const tiny = async () => (await t().capture(30, SETTLE_SCALE)).toString("base64");
  const title = async () => (await t().evaluate<string>("document.title")) ?? "";
  const snapshot = async (): Promise<Snapshot | undefined> => {
    try {
      return await t().dom<Snapshot>("snapshot", { texts: 6000 });
    } catch {
      return undefined;
    }
  };

  const d: Driver & { open(url: string, signal: AbortSignal): Promise<string> } = {
    ...base,
    async open(url, signal) {
      pick();
      await t().ready(signal);
      if (base.check) await base.check(signal);
      active = "browser";
      const r = await t().open(url, signal);
      if (r.error) throw new Error(`could not open ${url}: ${r.error}`);
      const where = t().kind === "chrome" ? "jade's window in the user's Chrome" : "jade's browser";
      return r.loaded ? `opened ${url} in ${where}` : `opened ${url} in ${where} (it had not finished loading after ${LOAD_MS / 1000} s)`;
    },
    async screenshot(maxSide, signal, quality, mark) {
      if (!on()) return base.screenshot(maxSide, signal, quality, mark);
      await t().ready(signal);
      const s = Math.min(1, maxSide / Math.max(VIEW_W, VIEW_H));
      const data = await t().capture(quality, s);
      const out: Screen = {
        data,
        mediaType: quality ? "image/jpeg" : "image/png",
        width: VIEW_W,
        height: VIEW_H,
        left: 0,
        top: 0,
        shotWidth: Math.round(VIEW_W * s),
        shotHeight: Math.round(VIEW_H * s),
        via: "cdp",
      };
      return out;
    },
    async settle(minMs, maxMs, change, signal, avoid) {
      if (!on()) return base.settle(minMs, maxMs, change, signal, avoid);
      await t().ready(signal);
      const t0 = Date.now();
      let prev = await tiny();
      let lastDiff = t0;
      let changed = false;
      // 不等变化时连着两次一样就算停下（同桌面的 100 ms 一次）；等变化、"seen" 时要约 0.5 s 不变
      const quietMs = change === false ? 100 : 500;
      for (;;) {
        await sleep(100, signal);
        const cur = await tiny();
        const now = Date.now();
        if (cur !== prev) {
          changed = true;
          lastDiff = now;
          prev = cur;
        }
        const out = (stable: boolean): Settled => ({ ms: now - t0, stable, changed: changed || change === "seen", ...(baseline !== undefined ? { sinceBaseline: cur !== baseline } : {}) });
        if (now - t0 >= maxMs) return out(false);
        if (now - t0 < minMs) continue;
        if (change === true && !changed) continue;
        if (now - lastDiff >= quietMs) return out(true);
      }
    },
    async baseline(signal, off) {
      if (!on()) return base.baseline?.(signal, off);
      baseline = off ? undefined : await tiny();
    },
    async foreground(signal) {
      return on() ? JADE_BROWSER_ID : base.foreground(signal);
    },
    async title(signal) {
      if (!on()) return base.title(signal);
      await t().ready(signal);
      return `${await title()} - ${JADE_BROWSER_APP}`;
    },
    async window(signal) {
      if (!on()) return base.window?.(signal);
      return { x: 0, y: 0, width: VIEW_W, height: VIEW_H };
    },
    async elements(max, signal, web) {
      if (!on()) return base.elements(max, signal, web);
      await t().ready(signal);
      const snap = await snapshot();
      recent = { at: Date.now(), ...(snap?.texts ? { texts: snap.texts } : {}) };
      // 网页 document 本身：网址、标题、滚到了哪里（同 UI Automation 里的网页 document）
      const info = await t().evaluate<{ title: string; url: string; percent: number; view: number }>(
        "(() => { const s = document.scrollingElement || document.documentElement; const range = s.scrollHeight - s.clientHeight; " +
          "return { title: document.title, url: location.href, percent: range > 0 ? (s.scrollTop / range) * 100 : 0, view: Math.min(100, (s.clientHeight / Math.max(1, s.scrollHeight)) * 100) }; })()",
      );
      const doc: Element = { role: "document", name: info.title, value: info.url, x: 0, y: 0, width: VIEW_W, height: VIEW_H, scroll: { percent: info.percent, view: info.view } };
      const els = (snap?.elements ?? []).map((e) => {
        const { fresh: _, ...rest } = toScreen(e, { x: 0, y: 0, scale: 1 }) as Element & { fresh?: true };
        return rest;
      });
      return [doc, ...els].slice(0, max);
    },
    async texts(maxChars, signal) {
      if (!on()) return base.texts ? base.texts(maxChars, signal) : [];
      let texts = recent && Date.now() - recent.at < TEXTS_FRESH_MS ? recent.texts : undefined;
      if (!texts) {
        await t().ready(signal);
        texts = (await snapshot())?.texts ?? [];
      }
      const out: string[] = [];
      let n = 0;
      for (const t of texts) {
        if (n + t.length > maxChars) break;
        out.push(t);
        n += t.length;
      }
      return out;
    },
    async page(maxChars, signal) {
      if (!on()) return base.page ? base.page(maxChars, signal) : undefined;
      await t().ready(signal);
      const run = async <T>(fn: string, args: Record<string, unknown>) => {
        try {
          return await t().dom<T>(fn, args);
        } catch {
          return undefined;
        }
      };
      const p = await run<Page>("page", { maxChars });
      if (!p) return undefined;
      return p.below && !p.truncated ? loadMore(run, p, maxChars, signal) : p;
    },
    async reveal(text, after, signal) {
      if (!on()) {
        if (!base.reveal) throw new Error("scrolling to a text is not available here");
        return base.reveal(text, after, signal);
      }
      await guard(signal);
      return t().dom<Revealed>("reveal", { text, after });
    },
    async choose(x, y, option, signal) {
      if (!on()) return base.choose ? base.choose(x, y, option, signal) : { handled: false };
      await guard(signal);
      const r = await t().dom<{ handled: boolean; name?: string; error?: string }>("choose", { x, y, option });
      if (!r?.handled) return { handled: false };
      return { handled: true, ...(r.name !== undefined ? { name: r.name } : {}), ...(r.error !== undefined ? { error: r.error } : {}) };
    },
    async scrollTo(x, y, to, signal) {
      if (!on()) return base.scrollTo(x, y, to, signal);
      await guard(signal);
      return t().evaluate<number>(
        `(() => { const can = (e) => { const s = getComputedStyle(e); return /(auto|scroll)/.test(s.overflowY) && e.scrollHeight > e.clientHeight + 1; };
          let el = document.elementFromPoint(${x}, ${y});
          while (el && el !== document.body && el !== document.documentElement && !can(el)) el = el.parentElement;
          const sc = !el || el === document.body || el === document.documentElement ? (document.scrollingElement || document.documentElement) : el;
          sc.scrollTop = ${to === "top" ? "0" : "sc.scrollHeight"};
          const range = sc.scrollHeight - sc.clientHeight;
          return range > 0 ? (sc.scrollTop / range) * 100 : 100; })()`,
      );
    },
    async click(x, y, button, count, signal, holdMs) {
      if (!on()) return base.click(x, y, button, count, signal, holdMs);
      await guard(signal);
      const b = { button, buttons: BUTTONS[button], modifiers: held };
      await t().mouse("mouseMoved", x, y, { modifiers: held });
      if (holdMs) {
        await t().mouse("mousePressed", x, y, { ...b, clickCount: 1 });
        await sleep(holdMs, signal).finally(() => t().mouse("mouseReleased", x, y, { ...b, buttons: 0, clickCount: 1 }));
        return;
      }
      for (let k = 1; k <= count; k++) {
        await t().mouse("mousePressed", x, y, { ...b, clickCount: k });
        await t().mouse("mouseReleased", x, y, { ...b, buttons: 0, clickCount: k });
      }
    },
    async move(x, y, signal) {
      if (!on()) return base.move(x, y, signal);
      await guard(signal);
      await t().mouse("mouseMoved", x, y, { modifiers: held });
    },
    async drag(x1, y1, x2, y2, button, signal) {
      if (!on()) return base.drag(x1, y1, x2, y2, button, signal);
      await guard(signal);
      // 网页的 HTML5 拖放：浏览器把拖起来的数据交给 CDP（setInterceptDrags），再在终点按 dragEnter、dragOver、drop 放下；
      // 没有拖放数据时（拖滑块、画线）就是按住、移动、松开
      await t().dragStart();
      let data: unknown;
      try {
        await t().mouse("mouseMoved", x1, y1);
        await t().mouse("mousePressed", x1, y1, { button, buttons: BUTTONS[button], clickCount: 1 });
        for (let i = 1; i <= DRAG_STEPS; i++) {
          await t().mouse("mouseMoved", x1 + ((x2 - x1) * i) / DRAG_STEPS, y1 + ((y2 - y1) * i) / DRAG_STEPS, { button, buttons: BUTTONS[button] });
          await sleep(15, signal);
        }
      } finally {
        data = await t().dragEnd();
      }
      if (data) {
        for (const type of ["dragEnter", "dragOver", "drop"]) await t().page("Input.dispatchDragEvent", { type, x: x2, y: y2, data });
      }
      await t().mouse("mouseReleased", x2, y2, { button, buttons: 0, clickCount: 1 });
    },
    async scroll(x, y, notches, signal) {
      if (!on()) return base.scroll(x, y, notches, signal);
      await guard(signal);
      await t().mouse("mouseWheel", x, y, { deltaX: 0, deltaY: notches * WHEEL_PX });
    },
    async type(text, signal) {
      if (!on()) return base.type(text, signal);
      await guard(signal);
      // 换行按回车、制表符按 tab，其余一段一段插进去（中文、表情都行，不经过输入法）
      const parts = text.replace(/\r/g, "").split(/(\n|\t)/);
      for (const p of parts) {
        if (p === "\n" || p === "\t") await press(p === "\n" ? "enter" : "tab", 0, signal);
        else if (p) await t().page("Input.insertText", { text: p });
      }
    },
    async key(keys, signal) {
      if (!on()) return base.key(keys, signal);
      await guard(signal);
      const mods = keys.filter((k) => MODIFIERS[k]);
      const main = keys.filter((k) => !MODIFIERS[k]);
      let bits = held;
      for (const m of mods) {
        bits |= MODIFIERS[m]!.bit;
        await keyEvent("rawKeyDown", MODIFIERS[m]!.def, bits);
      }
      for (const k of main) await press(k, bits, signal);
      for (const m of [...mods].reverse()) {
        bits &= ~MODIFIERS[m]!.bit;
        await keyEvent("keyUp", MODIFIERS[m]!.def, bits);
      }
    },
    async keyDown(keys, signal) {
      if (!on()) {
        if (!base.keyDown) throw new Error("holding keys down is not available here");
        return base.keyDown(keys, signal);
      }
      await guard(signal);
      for (const k of keys) {
        if (MODIFIERS[k]) held |= MODIFIERS[k]!.bit;
        const def = keyDef(k, (held & 8) !== 0);
        await keyEvent(def.text && !(held & 7) ? "keyDown" : "rawKeyDown", def, held);
      }
    },
    async keyUp(keys, signal) {
      if (!on()) {
        if (!base.keyUp) throw new Error("holding keys down is not available here");
        return base.keyUp(keys, signal);
      }
      // 松开不查急停：急停时更要松开
      for (const k of [...keys].reverse()) {
        if (MODIFIERS[k]) held &= ~MODIFIERS[k]!.bit;
        await keyEvent("keyUp", keyDef(k), held).catch(() => undefined);
      }
    },
    // 浏览器那边用不上的：桌面的这些会读、动别的窗口
    async labels(boxes, quality, signal) {
      return on() ? Buffer.alloc(0) : base.labels!(boxes, quality, signal);
    },
    async ocr(maxChars, signal) {
      return on() ? [] : base.ocr!(maxChars, signal);
    },
    async press(e, signal) {
      return on() ? undefined : base.press?.(e, signal);
    },
    async fill(text, signal) {
      return on() ? false : (base.fill?.(text, signal) ?? false);
    },
    async pick(e, option, signal) {
      return on() ? undefined : base.pick?.(e, option, signal);
    },
    async at(x, y, signal) {
      if (on()) throw new Error("not available in jade's browser");
      return base.at!(x, y, signal);
    },
    async zoom(region, maxSide, quality, map, boxes, signal) {
      if (on()) throw new Error("zoom is not available in jade's browser yet; the element list and the page text are exact there");
      return base.zoom!(region, maxSide, quality, map, boxes, signal);
    },
    async frames(region, count, intervalMs, maxSide, quality, signal, wav) {
      if (on()) throw new Error("watch is not available in jade's browser yet");
      return base.frames!(region, count, intervalMs, maxSide, quality, signal, wav);
    },
    async media(signal, again) {
      return on() ? undefined : base.media?.(signal, again);
    },
    async windows(signal) {
      const list = base.windows ? await base.windows(signal) : [];
      const t = !!cur?.isOpen ? await title().catch(() => "") : "";
      // 用户的 Chrome 里的那个窗口也叫 jade browser，标题后面说在哪里（模型据此知道登录状态是用户的）
      const name = (cur ?? (tabs.chrome?.available ? tabs.chrome : tabs.jade)).kind === "chrome" ? `${JADE_BROWSER_APP} (a window in the user's Chrome)` : JADE_BROWSER_APP;
      const own: WindowInfo = { id: JADE_BROWSER_ID, title: t ? `${t} - ${name}` : name, app: JADE_BROWSER_APP, minimized: false, active: on() };
      return [...(on() ? [own] : []), ...list.map((w) => (on() ? { ...w, active: false } : w)), ...(on() ? [] : [own])];
    },
    async activate(id, signal) {
      if (id === JADE_BROWSER_ID) {
        pick();
        await t().ready(signal);
        active = "browser";
        return;
      }
      active = "desktop";
      if (!base.activate) throw new Error("switching windows is not available here");
      return base.activate(id, signal);
    },
    async resume(signal) {
      // 交新任务：先回到桌面（第一眼看的是用户的屏幕），jade 的浏览器在窗口列表里；用哪个浏览器到时候再挑
      active = "desktop";
      if (!cur?.isOpen) cur = undefined;
      return base.resume?.(signal);
    },
    close() {
      tabs.chrome?.close();
      tabs.jade.close();
      base.close();
    },
  };
  // 只有桌面那边才有的可选方法：桌面驱动没有时不要凭空出现（tool.ts 按有没有这个方法决定走哪条路）。
  // 浏览器自己做得了的（baseline、keyDown、读整页、下拉框……）留着，桌面没有时在桌面模式下报错或给空的结果
  for (const k of ["labels", "ocr", "press", "fill", "pick", "at", "zoom", "frames", "media"] as const) {
    if (!(k in base)) delete (d as Partial<Driver>)[k];
  }

  async function keyEvent(type: string, def: KeyDef, modifiers: number): Promise<void> {
    await t().page("Input.dispatchKeyEvent", {
      type,
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      modifiers,
      ...(type === "keyDown" && def.text ? { text: def.text, unmodifiedText: def.text } : {}),
    });
  }
  /** 按一下一个键（不是修饰键）；有 ctrl、alt、meta 时不打出字（快捷键） */
  async function press(name: string, bits: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const def = keyDef(name, (bits & 8) !== 0);
    await keyEvent(def.text && !(bits & 7) ? "keyDown" : "rawKeyDown", def, bits);
    await keyEvent("keyUp", def, bits);
  }
  return d;
}

/** $JADE_HOME 下 jade 的浏览器的用户目录 */
export const browserProfile = (home: string) => path.join(home, "computer-browser");

/** 用户目录里有没有开着的浏览器（评测台、测试用） */
export const profileInUse = (profile: string) => existsSync(path.join(profile, "DevToolsActivePort"));
