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
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { loadMore, mediaOnScreen, toScreen, type DomMedia, type Snapshot } from "./browser.ts";
import type { ProfileId } from "./chrome-tab.ts";
import { StoppedError, type Driver, type Element, type Playback, type Sound, type Page, type Revealed, type Screen, type Settled, type WindowInfo } from "./driver.ts";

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

/** Mac 上的编辑快捷键 -> 浏览器的编辑命令 */
const MAC_EDITS: Record<string, string> = { a: "selectAll", c: "copy", x: "cut", v: "paste", z: "undo", "shift+z": "redo", y: "redo" };

/**
 * Mac 上的编辑快捷键：全选、复制这些在 Mac 上是 cmd 加键，由系统翻译成编辑命令；CDP 发的按键不经过系统，要自己把命令带上（command）。
 * 模型常照别的系统按 ctrl+a，在 Mac 上不是全选，接着打的字会接在旧的后面：也当成 cmd。别的组合原样返回。导出给测试
 */
export function macEdit(keys: readonly string[]): { keys: readonly string[]; command?: string } {
  const main = keys.filter((k) => !MODIFIERS[k]);
  const mods = keys.filter((k) => MODIFIERS[k]);
  const shift = mods.includes("shift");
  if (main.length !== 1 || mods.length !== (shift ? 2 : 1) || !(mods.includes("ctrl") || mods.includes("meta"))) return { keys };
  const command = MAC_EDITS[`${shift ? "shift+" : ""}${main[0]}`];
  return command ? { keys: ["meta", ...(shift ? ["shift"] : []), main[0]!], command } : { keys };
}

const BUTTONS = { left: 1, right: 2, middle: 4 } as const;

/** 一个标签页上的 CDP：命令和这个标签页的事件（jade 自己的浏览器经 WebSocket，用户的 Chrome 经扩展的 chrome.debugger） */
export interface Wire {
  send<T = unknown>(method: string, params?: object): Promise<T>;
  on(fn: (method: string, params: Record<string, unknown>) => void): () => void;
}

/** 页面弹出的对话框：alert、confirm、prompt，离开页面前的确认（beforeunload） */
export interface Dialog {
  type: string;
  message: string;
  /** prompt 输入框里的字 */
  text: string;
}

/** 说是什么对话框 */
const aboutDialog = (x: Dialog) =>
  x.type === "beforeunload" ? "The page asks whether to leave it: changes may not be saved" : `The page shows ${x.type === "alert" ? "an" : "a"} ${x.type} dialog: ${JSON.stringify(x.message.slice(0, 1000))}`;

/** 对话框开着时页面不回话：要先回答它 */
export class DialogOpen extends Error {
  constructor(x: Dialog) {
    super(`${aboutDialog(x)}. The page does nothing until it is answered: look again and click one of its buttons in the element list`);
  }
}

/** jade 在页面里画的指示层（OVERLAY）的 id：dom.js 读控件、文字时跳过它，MUTATIONS 不把它的变化算进去 */
export const OVERLAY_ID = "__jade_overlay";

/**
 * 用户的 Chrome 里 jade 的窗口上的指示（2026-12-23，用户说完全看不出扩展在干什么）：视口一圈边框和光晕表示 jade 在操作、一个移到要点的地方的圈、
 * 底下中间一行字说在做什么（字是 ::after 的 content，不在 DOM 文字里，innerText、dom.js 都读不到）。pointer-events: none，不挡点击。
 * 标签栏上看哪个标签页是 jade 在用的：扩展把它放进 jade 标签组（background.js 的 mark），做完解散；页面自己的图标、标题不动。
 * 颜色是吉祥物的玉色（plugins/tui/mascot.ts）：主色 #00a86b，白字的底用深一级的 #00744c，小字才看得清。
 * 截图前藏起来（veil），模型看到的是页面本身。__jadeOverlay({ text, x, y }) 更新，{ veil: true / false } 藏 / 显，{ clear: true } 去掉
 */
let overlayCache: string | undefined;
const overlaySource = () => (overlayCache ??= `(() => {
  if (globalThis.__jadeOverlay) return;
  const ID = "${OVERLAY_ID}";
  // 那行字的 ::after：用构造的样式表，内容策略管不到（<style> 在 GitHub 这类网站上被拦，字出不来）。页面可能整个换掉列表：每一步补上
  let sheet;
  const styled = () => {
    if (!sheet) { sheet = new CSSStyleSheet(); sheet.replaceSync("#" + ID + " .t::after{content:attr(data-text)}"); }
    if (!document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  };
  const make = () => {
    let o = document.getElementById(ID);
    if (o) return o;
    o = document.createElement("div");
    o.id = ID;
    o.setAttribute("aria-hidden", "true");
    o.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;border:4px solid #00a86b;box-sizing:border-box;margin:0;padding:0;";
    // 光晕不做一明一暗的动画：一直在动的动画会让后台标签页的截图偶尔卡满 20 s，截图时暂停它也一样（2026-12-24）
    const g = document.createElement("div");
    g.className = "g";
    g.style.cssText = "position:absolute;inset:0;box-shadow:inset 0 0 36px 10px rgba(0,168,107,.8);opacity:.9;";
    const p = document.createElement("div");
    p.className = "p";
    p.style.cssText = "position:fixed;left:0;top:0;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50%;border:3px solid #00a86b;background:rgba(0,168,107,.22);box-shadow:0 0 0 4px rgba(255,255,255,.75);transition:transform .25s ease;display:none;box-sizing:border-box;";
    const t = document.createElement("div");
    t.className = "t";
    t.style.cssText = "position:fixed;left:50%;bottom:20px;transform:translateX(-50%);max-width:70%;padding:7px 16px;border-radius:999px;background:#00744c;color:#fff;font:600 13px/20px system-ui,sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:0 2px 12px rgba(0,0,0,.35);";
    o.append(g, p, t);
    (document.documentElement || document).appendChild(o);
    return o;
  };
  globalThis.__jadeOverlay = (a) => {
    if (a.clear) { const o = document.getElementById(ID); if (o) o.remove(); return true; }
    const o = make();
    styled();
    if (a.veil !== undefined) {
      o.style.visibility = a.veil ? "hidden" : "visible";
      // 藏起来以后等画面重画（两帧；后台的窗口不跑 requestAnimationFrame，最多等 100 ms）再截图
      return a.veil ? new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done(true))); setTimeout(() => done(true), 100); }) : true;
    }
    if (typeof a.text === "string") o.querySelector(".t").setAttribute("data-text", "jade · " + a.text.slice(0, 160));
    if (typeof a.x === "number" && typeof a.y === "number") {
      const p = o.querySelector(".p");
      p.style.display = "block";
      p.style.transform = "translate(" + a.x + "px," + a.y + "px)";
    }
    return true;
  };
})()`);

/** 页面里录到的声音（16 kHz 单声道 16 位的 PCM，base64）存成 wav */
async function saveSound(pcm: string, wav: string): Promise<Sound> {
  const raw = Buffer.from(pcm, "base64");
  const n = raw.length >> 1;
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(raw.readInt16LE(i * 2)) / 32768);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "ascii");
  head.writeUInt32LE(36 + n * 2, 4);
  head.write("WAVEfmt ", 8, "ascii");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); // PCM
  head.writeUInt16LE(1, 22); // 单声道
  head.writeUInt32LE(16_000, 24);
  head.writeUInt32LE(32_000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36, "ascii");
  head.writeUInt32LE(n * 2, 40);
  await writeFile(wav, Buffer.concat([head, raw.subarray(0, n * 2)]));
  return { seconds: n / 16_000, peak, video: true };
}

/**
 * 记页面的变化：DOM 改了（增删节点、属性、文字）、滚动、尺寸变了、在加载就算一次，记下次数和时刻。jade 据此等界面停下（CdpTab.changes），
 * 不用截图比较。画在 canvas 上的动画看不出来
 */
const MUTATIONS = `(() => {
  if (globalThis.__jadeMut) return;
  const m = (globalThis.__jadeMut = { n: 0, t: performance.now() });
  const bump = () => { m.n++; m.t = performance.now(); };
  // jade 自己的指示层（OVERLAY）的变化不算：不然每动一下指针都像页面变了
  // 页面自己换标签页的图标、标题（未读数）也不算
  const own = (n) => !!n && ((n.localName === "link" && /icon/.test(n.rel)) || n.localName === "title" || (n.parentElement && n.parentElement.localName === "title") || n.id === "${OVERLAY_ID}" || !!(n.closest && n.closest("#${OVERLAY_ID}")) || !!(n.parentElement && n.parentElement.closest("#${OVERLAY_ID}")));
  const seen = (list) => { for (const r of list) if (!own(r.target) && ![...r.addedNodes, ...r.removedNodes].every(own)) return bump(); if (list.some((r) => r.type !== "childList" && !own(r.target))) bump(); };
  const watch = () => new MutationObserver(seen).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  if (document.documentElement) watch(); else document.addEventListener("DOMContentLoaded", watch, { once: true });
  addEventListener("scroll", bump, true);
  addEventListener("resize", bump);
  addEventListener("load", bump);
})()`;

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
  /** 截屏流开着（awake） */
  private casting = false;
  /** 做完一次、断开了（ChromeTab.rest）时那一页的标题：标签页还在，窗口列表里照样写。接着时 undefined */
  restTitle?: string;
  /** 开着的对话框。Page.enable 以后对话框归 DevTools 管，不回答页面就一直停着，发给页面的命令都没有回音 */
  dialog?: Dialog;
  private onDialog = new Set<() => void>();
  /** 拖动时浏览器截下的拖放数据（Input.dragIntercepted） */
  private dragData?: unknown;
  private dragOff?: () => void;

  /**
   * 固定视口（Emulation.setDeviceMetricsOverride）：只给 jade 自己的无头浏览器（没有窗口，截图、坐标按它）。
   * 用户的 Chrome 里不固定：固定了页面就不跟着窗口大小、页面缩放走（用户试的时候放大缩小都不变，2026-12-23）
   */
  protected abstract readonly emulate: boolean;

  /**
   * 刚接上一个标签页时做一次：（无头时）固定视口、注入 dom.js 和记页面变化的脚本（MUTATIONS）、焦点模拟（窗口在后面时 Chrome 会节流定时器，
   * 2026-12-23 实测被挡住的窗口里 setInterval 有时停住，开了以后正常）
   */
  protected async prepare(send: Wire["send"]): Promise<void> {
    if (this.emulate) await send("Emulation.setDeviceMetricsOverride", { width: VIEW_W, height: VIEW_H, deviceScaleFactor: 1, mobile: false });
    // 以前的版本在用户的 Chrome 里也固定过：debugger 一直接着时它还在，清掉
    else await send("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
    await send("Page.enable");
    for (const source of [domSource(), MUTATIONS, ...(this.emulate ? [] : [overlaySource()])]) {
      await send("Page.addScriptToEvaluateOnNewDocument", { source });
      await send("Runtime.evaluate", { expression: source }).catch(() => undefined);
    }
    await send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
    this.casting = false;
    await this.awake(send);
  }

  /**
   * 让后台的标签页照常画：开一路很小的截屏流（画面不要）。jade 的标签页在用户窗口的后台，光有焦点模拟时截图 120–190 ms，
   * 开着它约 70 ms，和前台一样（2026-12-23 实测）。rest 关掉，下一次用时再开。0.5 以前的扩展不放行，照旧慢一点
   */
  protected async awake(send: Wire["send"] = (m, p) => this.page(m, p)): Promise<void> {
    if (this.emulate || this.casting) return;
    this.casting = true;
    await send("Page.startScreencast", { format: "jpeg", quality: 10, maxWidth: 160, maxHeight: 160 }).catch(() => undefined);
  }

  /** 一次 use_computer 做完：后台的标签页不再一直画 */
  async rest(): Promise<void> {
    if (!this.casting) return;
    this.casting = false;
    await this.page("Page.stopScreencast").catch(() => undefined);
  }

  /** 当前标签页的每个事件都经过这里（子类转来）：记下对话框开了、关了（用户自己在窗口里点掉的也算） */
  protected event(method: string, params: Record<string, unknown>): void {
    if (method === "Page.javascriptDialogOpening") {
      this.dialog = { type: String(params.type), message: String(params.message ?? ""), text: String(params.defaultPrompt ?? "") };
      for (const fn of [...this.onDialog]) fn();
    } else if (method === "Page.javascriptDialogClosed") {
      this.dialog = undefined;
    }
  }

  /** 回答开着的对话框：确定（prompt 带上 text）或取消 */
  async answer(accept: boolean): Promise<void> {
    const x = this.dialog;
    if (!x) return;
    await this.page("Page.handleJavaScriptDialog", { accept, ...(x.type === "prompt" && accept ? { promptText: x.text } : {}) });
    if (this.dialog === x) this.dialog = undefined;
  }

  /** 更新页面里的指示（OVERLAY）；只有用户看得见的窗口（不固定视口的）画。出错（页面正在换）不管 */
  async overlay(a: { text?: string; x?: number; y?: number; veil?: boolean; clear?: boolean }): Promise<void> {
    if (this.emulate) return;
    await this.evaluate(`globalThis.__jadeOverlay ? __jadeOverlay(${JSON.stringify(a)}) : false`).catch(() => undefined);
  }

  /** 视口：CSS 像素的宽高和 devicePixelRatio（无头时固定的；用户的 Chrome 里是窗口现在的） */
  async viewport(): Promise<{ w: number; h: number; dpr: number }> {
    if (this.emulate) return { w: VIEW_W, h: VIEW_H, dpr: 1 };
    const [w, h, dpr] = await this.evaluate<[number, number, number]>("[innerWidth, innerHeight, devicePixelRatio]");
    return { w, h, dpr: dpr || 1 };
  }

  /**
   * 页面变了几次、最近一次变化离现在多少毫秒（MUTATIONS 记的；换了页面时从 0 重新数，url 跟着变）。
   * 等界面停下用它，不截图：在有窗口的浏览器里每 100 ms 截一张缩小的图，Chrome 每次都要按缩小的尺寸重新画，页面一直在闪（2026-12-23）
   */
  async changes(): Promise<{ key: string; quietMs: number }> {
    const r = await this.evaluate<[number, number, string] | null>("globalThis.__jadeMut ? [__jadeMut.n, performance.now() - __jadeMut.t, location.href] : null");
    if (!r) return { key: "", quietMs: 0 };
    return { key: `${r[2]}#${r[0]}`, quietMs: r[1] };
  }

  /**
   * 当前标签页里的一条命令。对话框开着（或者等回音时弹出来）就不等了：点击、按键已经送到，当作做完；别的报 DialogOpen
   */
  async page<T = unknown>(method: string, params?: object): Promise<T> {
    const w = this.wire();
    if (!w) throw new Error(this.kind === "jade" ? "jade's browser is not open" : "jade's tab in the user's browser is not open");
    if (method === "Page.handleJavaScriptDialog") return w.send<T>(method, params);
    return new Promise<T>((resolve, reject) => {
      const stop = () => {
        this.onDialog.delete(stop);
        if (method.startsWith("Input.")) resolve(undefined as T);
        else reject(new DialogOpen(this.dialog!));
      };
      if (this.dialog) return stop();
      this.onDialog.add(stop);
      w.send<T>(method, params).then(resolve, reject).finally(() => this.onDialog.delete(stop));
    });
  }

  /** 关掉当前标签页：下一次用时回到打开它的那个（没有就开新的）。页面可能先问要不要离开（对话框） */
  async closePage(): Promise<void> {
    void this.page("Page.close").catch(() => undefined);
    const end = Date.now() + 3000;
    while (this.isOpen && !this.dialog && Date.now() < end) await sleep(50);
  }

  /** gesture：当作用户的操作（开始放视频要） */
  async evaluate<T>(expression: string, gesture = false): Promise<T> {
    const r = await this.page<{ result: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      ...(gesture ? { userGesture: true } : {}),
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split("\n")[0] ?? r.exceptionDetails.text ?? "the page threw an error");
    return r.result.value as T;
  }

  /** 调页面里 dom.js 的一个函数；页面换了、脚本还没注入时先注入 */
  async dom<T>(fn: string, args: object, gesture = false): Promise<T> {
    const call = `globalThis.__jade ? globalThis.__jade.${fn}(${JSON.stringify(args)}) : "__no_jade__"`;
    let r = await this.evaluate<T | "__no_jade__">(call, gesture);
    if (r === "__no_jade__") {
      await this.evaluate(domSource());
      r = await this.evaluate<T | "__no_jade__">(call, gesture);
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
      const { errorText, loaderId } = await this.page<{ errorText?: string; loaderId?: string }>("Page.navigate", { url });
      if (errorText) return { loaded: false, error: errorText };
      // 还是同一页，只是 # 后面变了：没有新的加载，load 不会再来
      if (!loaderId && !this.dialog) return { loaded: true };
      const t0 = Date.now();
      while (!loaded && !this.dialog && Date.now() - t0 < LOAD_MS) await sleep(100, signal);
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
  // 无头时固定视口；开成窗口（登录用）时也固定，截图和坐标一致
  protected readonly emulate = true;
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
    const before = this.proc;
    this.starting ??= this.start()
      .catch((e: unknown) => {
        // 这次起的没连上，不留着：没有窗口的浏览器用户看不到，也关不掉
        if (this.proc !== before) this.close();
        throw e;
      })
      .finally(() => (this.starting = undefined));
    let stop!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason);
      if (signal.aborted) stop();
      signal.addEventListener("abort", stop, { once: true });
    });
    try {
      await Promise.race([this.starting, aborted]);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  private async start(): Promise<void> {
    this.cdp?.close();
    this.cdp = undefined;
    this.dialog = undefined;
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
      const proc = this.proc;
      // 退得晚的旧进程不能把新起的那个抹掉
      const gone = () => {
        if (this.proc === proc) this.proc = undefined;
      };
      proc.on("exit", gone);
      // 起不来（程序没了、不能执行）时只有 error：没人接会让 jade 退掉
      let failed: Error | undefined;
      proc.on("error", (e) => {
        failed = e;
        gone();
      });
      url = await this.waitPort().catch((e: unknown) => {
        throw failed ? new Error(`could not start jade's browser: ${failed.message}`) : e;
      });
    }
    const cdp = await connect(url);
    this.cdp = cdp;
    cdp.on((method, params, sid) => {
      if (sid !== undefined && sid === this.session) this.event(method, params);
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
          this.dialog = undefined;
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
    this.dialog = undefined;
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

  /** 让浏览器自己关（登录要开成窗口时先关掉无头的）；等它退出，最多 5 s；还不退就强制结束，再等它真的没了（最多 5 s）：同一个个人资料要等它放开才能再用 */
  async shutdown(): Promise<void> {
    const cdp = this.cdp;
    const proc = this.proc;
    // 先听着：Browser.close 还没回话它就可能退出了
    const exited = proc && new Promise((r) => proc.once("exit", r));
    if (cdp && !cdp.closed) await cdp.send("Browser.close").catch(() => undefined);
    if (exited) await Promise.race([exited, sleep(5000)]);
    this.close();
    if (exited) await Promise.race([exited, sleep(5000)]);
  }

  /** 换成看得见的窗口（或回到无头）：下一次用时按新的样子起 */
  async reopen(headless: boolean): Promise<void> {
    await this.shutdown();
    this.opts = { ...this.opts, headless };
  }
}

/** 主会话的一轮（index.ts）：里面的 use_computer 都用同一个浏览器、同一个个人资料。第一次用网页时记下挑了哪个 */
export interface WebTask {
  choice?: { tab: CdpTab; profile?: ProfileId };
}

/** 用户的浏览器里的标签页（chrome-tab.ts 的 ChromeTab） */
type UserTab = CdpTab & {
  readonly available: boolean;
  /** 连着的扩展旧了就让它换成 jade 带的版本 */
  update?(signal: AbortSignal): Promise<void>;
  refresh?(): Promise<void>;
  select?(): ProfileId | undefined;
  pin?(id: ProfileId): void;
  readonly where?: string;
};

/**
 * 桌面驱动外面再包一层：active 是 "browser" 时驱动的方法都转给 jade 的浏览器。
 * 浏览器那边用不上的（OCR、编号画在图上、后台模式的 UIA 接口、watch）给出空的结果或者报错，tool.ts 照常退回别的办法
 */
export function jadeBrowserDriver(
  base: Driver,
  tabs: {
    jade: JadeBrowser;
    chrome?: UserTab;
    /** 扩展没连着时：把装了扩展的浏览器开起来、等它连上（index.ts 的 openUserChrome）；没有这样的浏览器时什么都不做 */
    launch?(signal: AbortSignal): Promise<void>;
    /** 现在是哪一轮；不给时每次 open 都重新挑 */
    task?(): WebTask | undefined;
    /** 用户指定的个人资料：连不上时报错，不换成没登录的浏览器 */
    wanted?(): string | undefined;
    /** 扩展用不了的原因 */
    why?(): string | undefined;
    /** 按 Mac 的规矩处理快捷键（macEdit）；默认看现在的系统，测试里指定 */
    mac?: boolean;
  },
): Driver & { open(url: string, signal: AbortSignal): Promise<string> } {
  let active: "desktop" | "browser" = "desktop";
  /** 这次用的标签页：换到 jade 的浏览器、open 时挑（choose）——扩展连着就在用户的 Chrome 里开标签页，不然用 jade 自己的浏览器 */
  let cur: CdpTab | undefined;
  const pick = () => (cur = tabs.chrome?.available ? tabs.chrome : tabs.jade);
  const t = () => cur ?? pick();
  /** 扩展没连着时先试着把用户装了扩展的浏览器开起来，再挑。新开的浏览器窗口会到前面来：把原来的窗口换回去，用户可能正在打字 */
  const choose = async (signal: AbortSignal, opening = false) => {
    const task = tabs.task?.();
    // 挑的是 jade 自己的浏览器（没有用户的登录状态）、用户的浏览器后来连上了：打开下一个网址时换过去
    if (opening && task?.choice?.tab === tabs.jade) {
      await tabs.chrome?.refresh?.();
      if (tabs.chrome?.available) task.choice = undefined;
    }
    if (task?.choice) {
      // 这一轮里挑过了：不换。那个个人资料断开了由 ready 报错，不换到别的账户
      if (task.choice.profile !== undefined) tabs.chrome?.pin?.(task.choice.profile);
      return (cur = task.choice.tab);
    }
    await tabs.chrome?.update?.(signal);
    await tabs.chrome?.refresh?.();
    if (tabs.launch && tabs.chrome && !tabs.chrome.available) {
      const front = await base.foreground(signal).catch(() => undefined);
      await tabs.launch(signal);
      if (front !== undefined && base.activate && (await base.foreground(signal).catch(() => front)) !== front) await base.activate(front, signal).catch(() => undefined);
    }
    if (tabs.chrome?.available) await tabs.chrome.update?.(signal);
    await tabs.chrome?.refresh?.();
    const wanted = tabs.wanted?.();
    if (wanted !== undefined && tabs.chrome && !tabs.chrome.available) {
      const why = tabs.why?.();
      throw new Error(
        `the browser profile the user chose for web tasks, ${wanted}, is not connected${why ? ` (${why})` : ""}. The page was not opened. Stop here and report this to the user: ` +
          "do not go on in their browser windows with the mouse and keyboard instead. They can open that profile and check that the Jade extension is on there (it connects within 30 s), " +
          "or choose another with /computer profile",
      );
    }
    const tab = pick();
    const profile = tab === tabs.chrome ? tabs.chrome.select?.() : undefined;
    if (task) task.choice = { tab, ...(profile !== undefined ? { profile } : {}) };
    return tab;
  };
  let recent: { at: number; texts?: string[] } | undefined;
  let baseline: string | undefined;
  /** 最近一张截图和视口：对话框开着时页面截不了图、问不到大小，用它们 */
  let shot: Screen | undefined;
  let view = { w: VIEW_W, h: VIEW_H, dpr: 1 };
  /** 按着的键（keyDown 以后还没 keyUp）：修饰键的位 */
  let held = 0;
  const mac = tabs.mac ?? process.platform === "darwin";
  const on = () => active === "browser";
  /** 这一步在做什么（tool.ts 每一步之前给的 status）：指示层的那行字 */
  let doing = "";
  /** 动网页之前查一次急停（桌面驱动的 check：双击 Esc、鼠标在左上角），在用户看得见的窗口里把指示移到要动的地方 */
  const guard = async (signal: AbortSignal, at?: { x: number; y: number }) => {
    // 要动网页了：上一次读到的文字作废
    recent = undefined;
    await t().ready(signal);
    if (base.check) await base.check(signal);
    if (t().dialog) throw new DialogOpen(t().dialog!);
    await t().overlay({ ...(doing ? { text: doing } : {}), ...(at ? { x: at.x, y: at.y } : {}) });
  };
  /** 截图时藏起指示层：模型看到的是页面本身 */
  const veiled = async <T>(fn: () => Promise<T>): Promise<T> => {
    await t().overlay({ veil: true });
    try {
      return await fn();
    } finally {
      await t().overlay({ veil: false });
    }
  };
  /** 页面变化的记数（CdpTab.changes）；页面正在换（导航中，执行上下文没了）时当作刚变过 */
  let navs = 0;
  const changes = async () => {
    try {
      return await t().changes();
    } catch {
      return { key: `navigating ${++navs}`, quietMs: 0 };
    }
  };
  const title = async () => (t().dialog ? "a dialog is open" : ((await t().evaluate<string>("document.title")) ?? ""));
  const viewport = async () => {
    try {
      return (view = await t().viewport());
    } catch (e) {
      if (e instanceof DialogOpen) return view;
      throw e;
    }
  };
  /** 对话框当作视口顶上的几个控件：说明、输入框（prompt）、按钮。按编号点，审批看到的也是"点 OK" */
  const dialogElements = (x: Dialog): (Element & { accept?: boolean })[] => {
    const left = Math.max(0, Math.round(view.w / 2) - 200);
    const leave = x.type === "beforeunload";
    return [
      { role: "text", name: aboutDialog(x), x: left, y: 10, width: 400, height: 40 },
      ...(x.type === "prompt" ? [{ role: "edit", name: "dialog answer", value: x.text, x: left, y: 55, width: 400, height: 30 }] : []),
      { role: "button", name: leave ? "Leave" : "OK", x: left, y: 90, width: 190, height: 30, accept: true },
      ...(x.type === "alert" ? [] : [{ role: "button", name: leave ? "Stay" : "Cancel", x: left + 210, y: 90, width: 190, height: 30, accept: false }]),
    ];
  };
  /** 要动对话框：先查急停 */
  const answering = async (signal: AbortSignal): Promise<Dialog | undefined> => {
    await t().ready(signal);
    const x = t().dialog;
    if (x && base.check) await base.check(signal);
    return x;
  };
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
      await choose(signal, true);
      await t().ready(signal);
      if (base.check) await base.check(signal);
      active = "browser";
      base.rest?.(true);
      // 上一页的对话框还开着：取消它，不然哪儿也去不了
      await t().answer(false);
      let r: { loaded: boolean; error?: string } = { loaded: false };
      try {
        r = await t().open(url, signal);
      } catch (e) {
        if (!(e instanceof DialogOpen)) throw e;
      }
      const x = t().dialog;
      if (x) return `${x.type === "beforeunload" ? `not opened yet: ${url}` : `opened ${url}`}. ${aboutDialog(x)}; answer it with its buttons in the element list`;
      if (r.error) throw new Error(`could not open ${url}: ${r.error}`);
      const where = t().kind === "chrome" ? `jade's tab in the user's browser${tabs.chrome?.where ? ` (${tabs.chrome.where})` : ""}` : "jade's browser (a separate one, without the user's sign-ins)";
      return r.loaded ? `opened ${url} in ${where}` : `opened ${url} in ${where} (it had not finished loading after ${LOAD_MS / 1000} s)`;
    },
    async screenshot(maxSide, signal, quality, mark) {
      if (!on()) return base.screenshot(maxSide, signal, quality, mark);
      await t().ready(signal);
      const v = await viewport();
      const at = { width: v.w, height: v.h, left: 0, top: 0, via: "cdp" };
      // 截图的像素：视口的 devicePixelRatio 倍，长边超过 maxSide 就要缩（高分屏、大窗口：图贵，服务端自己缩了坐标还会偏）
      const pw = Math.round(v.w * v.dpr);
      const ph = Math.round(v.h * v.dpr);
      const s = Math.min(1, maxSide / Math.max(pw, ph));
      try {
        // 用户的 Chrome 里先截原样的、交给桌面驱动的 board 缩：带缩放的截图要 Chrome 按小尺寸重画一遍，有窗口时看得见在闪
        if (s < 1 && t().kind === "chrome" && base.board) {
          const full = await veiled(() => t().capture(90));
          const r = await base.board([full], { x: 0, y: 0, width: pw, height: ph }, [-1], maxSide, quality ?? 90, signal);
          return (shot = { ...at, data: r.data, mediaType: "image/jpeg", shotWidth: r.width, shotHeight: r.height });
        }
        const data = await veiled(() => t().capture(quality, s));
        return (shot = { ...at, data, mediaType: quality ? "image/jpeg" : "image/png", shotWidth: Math.round(pw * s), shotHeight: Math.round(ph * s) });
      } catch (e) {
        if (!(e instanceof DialogOpen)) throw e;
        // 对话框开着截不了图：给它弹出来之前的那张，没有就给一张灰的
        return shot ?? { ...at, data: greyPng(v.w, v.h), mediaType: "image/png", shotWidth: v.w, shotHeight: v.h };
      }
    },
    async settle(minMs, maxMs, change, signal, avoid) {
      if (!on()) return base.settle(minMs, maxMs, change, signal, avoid);
      await t().ready(signal);
      // 不截图：问页面最近一次变化离现在多久（CdpTab.changes）。不等变化时 150 ms 没变就算停下；等变化、"seen" 时要约 0.5 s 不变
      const t0 = Date.now();
      const start = (await changes()).key;
      let changed = false;
      const quietMs = change === false ? 150 : 500;
      for (;;) {
        await sleep(100, signal);
        // 弹出了对话框：页面停住了，不用再等
        if (t().dialog) return { ms: Date.now() - t0, stable: true, changed: true, ...(baseline !== undefined ? { sinceBaseline: true } : {}) };
        const c = await changes();
        const now = Date.now();
        if (c.key !== start) changed = true;
        const out = (stable: boolean): Settled => ({ ms: now - t0, stable, changed: changed || change === "seen", ...(baseline !== undefined ? { sinceBaseline: c.key !== baseline } : {}) });
        if (now - t0 >= maxMs) return out(false);
        if (now - t0 < minMs) continue;
        if (change === true && !changed) continue;
        if (c.quietMs >= quietMs) return out(true);
      }
    },
    async baseline(signal, off) {
      if (!on()) return base.baseline?.(signal, off);
      baseline = off ? undefined : (await changes()).key;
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
      await t().ready(signal);
      const v = await viewport();
      return { x: 0, y: 0, width: v.w, height: v.h };
    },
    async elements(max, signal, web) {
      if (!on()) return base.elements(max, signal, web);
      await t().ready(signal);
      if (t().dialog) return dialogElements(t().dialog!).map(({ accept: _, ...e }) => e);
      const snap = await snapshot();
      recent = { at: Date.now(), ...(snap?.texts ? { texts: snap.texts } : {}) };
      // 网页 document 本身：网址、标题、滚到了哪里（同 UI Automation 里的网页 document）
      const info = await t().evaluate<{ title: string; url: string; percent: number; view: number }>(
        "(() => { const s = document.scrollingElement || document.documentElement; const range = s.scrollHeight - s.clientHeight; " +
          "return { title: document.title, url: location.href, percent: range > 0 ? (s.scrollTop / range) * 100 : 0, view: Math.min(100, (s.clientHeight / Math.max(1, s.scrollHeight)) * 100) }; })()",
      );
      const v = await t().viewport();
      const doc: Element = { role: "document", name: info.title, value: info.url, x: 0, y: 0, width: v.w, height: v.h, scroll: { percent: info.percent, view: info.view } };
      const els = (snap?.elements ?? []).map((e) => {
        const { fresh: _, ...rest } = toScreen(e, { x: 0, y: 0, scale: 1 }) as Element & { fresh?: true };
        return rest;
      });
      return [doc, ...els].slice(0, max);
    },
    async texts(maxChars, signal) {
      if (!on()) return base.texts ? base.texts(maxChars, signal) : [];
      if (t().dialog) return [];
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
      if (t().dialog) throw new DialogOpen(t().dialog!);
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
      await guard(signal, { x, y });
      const r = await t().dom<{ handled: boolean; name?: string; error?: string }>("choose", { x, y, option });
      if (!r?.handled) return { handled: false };
      return { handled: true, ...(r.name !== undefined ? { name: r.name } : {}), ...(r.error !== undefined ? { error: r.error } : {}) };
    },
    async scrollTo(x, y, to, signal) {
      if (!on()) return base.scrollTo(x, y, to, signal);
      await guard(signal, { x, y });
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
      const x0 = await answering(signal);
      if (x0) {
        const hit = dialogElements(x0).find((e) => x >= e.x && x < e.x + e.width && y >= e.y && y < e.y + e.height);
        if (hit?.accept !== undefined) await t().answer(hit.accept);
        else if (hit?.role !== "edit") throw new DialogOpen(x0);
        return;
      }
      await guard(signal, { x, y });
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
      await guard(signal, { x, y });
      await t().mouse("mouseMoved", x, y, { modifiers: held });
    },
    async drag(x1, y1, x2, y2, button, signal) {
      if (!on()) return base.drag(x1, y1, x2, y2, button, signal);
      await guard(signal, { x: x1, y: y1 });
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
      await guard(signal, { x, y });
      await t().mouse("mouseWheel", x, y, { deltaX: 0, deltaY: notches * WHEEL_PX });
    },
    async type(text, signal) {
      if (!on()) return base.type(text, signal);
      const x0 = await answering(signal);
      if (x0?.type === "prompt") {
        // 换行是确定，后面的字不要了：对话框已经关了，打下去会进页面
        const [line, ...more] = text.replace(/\r/g, "").split("\n");
        x0.text += line;
        if (more.length) await t().answer(true);
        return;
      }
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
      const x0 = await answering(signal);
      if (x0) {
        if (keys.length === 1 && (keys[0] === "enter" || keys[0] === "esc")) return t().answer(keys[0] === "enter");
        // 全选输入框里的字，接着打字换掉
        if (x0.type === "prompt" && keys.length === 2 && keys[1] === "a") return void (x0.text = "");
        throw new DialogOpen(x0);
      }
      await guard(signal);
      if (await browserKey(keys)) return;
      const { keys: sent, command } = mac ? macEdit(keys) : { keys };
      const mods = sent.filter((k) => MODIFIERS[k]);
      const main = sent.filter((k) => !MODIFIERS[k]);
      let bits = held;
      for (const m of mods) {
        bits |= MODIFIERS[m]!.bit;
        await keyEvent("rawKeyDown", MODIFIERS[m]!.def, bits);
      }
      for (const k of main) await press(k, bits, signal, command);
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
      if (!on()) return base.frames!(region, count, intervalMs, maxSide, quality, signal, wav);
      // jade 的窗口里看视频：每隔 intervalMs 经 DevTools 截一张视口，交给桌面驱动的 board 裁出 region、拼成故事板（同 frames）。
      // 窗口在别的窗口后面也截得到。声音在页面里录（dom.js 的 listen）：按进程录的话，用户别的标签页的声音会混进来
      if (!base.board) throw new Error("watch is not available in jade's browser here");
      await t().ready(signal);
      if (t().dialog) throw new DialogOpen(t().dialog!);
      const v = await t().viewport();
      const k = t().kind === "chrome" ? v.dpr : 1;
      const images: Buffer[] = [];
      const times: number[] = [];
      const n = Math.max(1, Math.round(count));
      await t().overlay({ veil: true });
      const deaf = wav ? await t().dom<string>("listen", {}, true).catch((e: unknown) => (e instanceof Error ? e.message : String(e))) : undefined;
      let sound: Sound | undefined = deaf ? { error: deaf } : undefined;
      const t0 = Date.now();
      try {
        for (let i = 0; i < n; i++) {
          const wait = i * intervalMs - (Date.now() - t0);
          if (wait > 0) await sleep(wait, signal);
          times.push(Date.now() - t0);
          images.push(await t().capture(quality));
        }
        if (wav && !sound) {
          // 最后一张也有一格那么久
          const rest = n * intervalMs - (Date.now() - t0);
          if (rest > 0) await sleep(rest, signal);
          sound = await t()
            .dom<{ pcm?: string; error?: string }>("heard", {})
            .then((r) => (r.pcm === undefined ? { error: r.error ?? "nothing came back" } : saveSound(r.pcm, wav)))
            .catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
        }
      } finally {
        // 取消、出错时不再录
        if (wav && !sound) void t().dom("hush", {}).catch(() => undefined);
        await t().overlay({ veil: false });
      }
      const crop = { x: Math.round(region.x * k), y: Math.round(region.y * k), width: Math.round(region.width * k), height: Math.round(region.height * k) };
      const r = await base.board(images, crop, times, maxSide, quality, signal);
      return {
        ...r,
        mediaType: "image/jpeg" as const,
        times,
        ...(sound ? { sound } : {}),
      };
    },
    async media(signal, again) {
      if (!on()) return base.media?.(signal, again);
      // 视频在页面里的位置、播到哪里、字幕和弹幕（dom.js 的 media），换成"屏幕"（视口的 CSS 像素）坐标
      try {
        const m = await t().dom<DomMedia>("media", {});
        return m ? mediaOnScreen(m, { x: 0, y: 0, scale: 1 }) : undefined;
      } catch {
        return undefined;
      }
    },
    web: () => ({ active: on(), open: !!cur?.isOpen, id: JADE_BROWSER_ID }),
    rereads: () => on() || !!base.rereads?.(),
    async playback(a, signal) {
      if (!on()) return undefined;
      // 暂停总是做：急停时更该停
      if (a.play) await guard(signal);
      return (await t().dom<Playback | null>("playback", a, true)) ?? undefined;
    },
    status(text, web) {
      // tool.ts 每一步之前给：指示层的那行字。只是给用户看的，出错不管
      doing = text;
      if (!on()) {
        // 在桌面上做：桌面驱动自己显示；要去开网页的那一步不在桌面上闪一下
        if (!web) base.status?.(text);
        return;
      }
      void t().overlay({ text }).catch(() => undefined);
    },
    rest(quiet) {
      // use_computer 做完了：去掉指示
      doing = "";
      base.rest?.(quiet);
      if (!cur) return;
      const open = cur.isOpen;
      void cur.rest().catch(() => undefined);
      // 用户的浏览器里 rest 自己先去掉指示再断开
      if (open && cur.kind === "jade") void cur.overlay({ clear: true }).catch(() => undefined);
    },
    async windows(signal) {
      const list = base.windows ? await base.windows(signal) : [];
      const t = cur?.isOpen ? (cur.restTitle ?? (await title().catch(() => ""))) : "";
      // 用户的 Chrome 里的那个窗口也叫 jade browser，标题后面说在哪里（模型据此知道登录状态是用户的）
      const name = (cur ?? (tabs.chrome?.available ? tabs.chrome : tabs.jade)).kind === "chrome" ? `${JADE_BROWSER_APP} (a tab in the user's browser)` : JADE_BROWSER_APP;
      const own: WindowInfo = { id: JADE_BROWSER_ID, title: t ? `${t} - ${name}` : name, app: JADE_BROWSER_APP, minimized: false, active: on() };
      return [...(on() ? [own] : []), ...list.map((w) => (on() ? { ...w, active: false } : w)), ...(on() ? [] : [own])];
    },
    async activate(id, signal) {
      if (id === JADE_BROWSER_ID) {
        await choose(signal);
        await t().ready(signal);
        active = "browser";
        base.rest?.(true);
        return;
      }
      if (on() && doing) base.status?.(doing);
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
  for (const k of ["labels", "ocr", "press", "fill", "pick", "at", "zoom", "frames"] as const) {
    if (!(k in base)) delete (d as Partial<Driver>)[k];
  }

  /**
   * 浏览器自己的快捷键：发给网页的按键到不了浏览器的界面，按了没反应（模型误点广告后 alt+left、ctrl+w 都没用，绕了好几步）。
   * 后退、前进、刷新、关标签页在这里做；返回 false 的照常发给网页
   */
  async function browserKey(keys: readonly string[]): Promise<boolean> {
    // Mac 上这些是 cmd 加键
    const combo = keys.map((k) => (mac && k === "meta" ? "ctrl" : k)).sort().join("+");
    if (combo === "alt+left" || combo === "alt+right") {
      const back = combo === "alt+left";
      const went = await t().evaluate<boolean>(back ? "navigation.canGoBack && (setTimeout(() => history.back()), true)" : "navigation.canGoForward && (setTimeout(() => history.forward()), true)");
      if (!went) throw new Error(back ? "there is no earlier page in this tab: if it was opened by another page, ctrl+w closes it and goes back to that page" : "there is no later page in this tab");
      return true;
    }
    if (combo === "f5" || combo === "ctrl+r") {
      await t().evaluate("void setTimeout(() => location.reload())");
      return true;
    }
    if (combo === "ctrl+w") {
      await t().closePage();
      return true;
    }
    if (["ctrl+t", "ctrl+l", "alt+d", "ctrl+n"].includes(combo)) throw new Error("there is no address bar here: use action open with url to go to a page");
    return false;
  }

  async function keyEvent(type: string, def: KeyDef, modifiers: number, command?: string): Promise<void> {
    await t().page("Input.dispatchKeyEvent", {
      type,
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      modifiers,
      ...(type === "keyDown" && def.text ? { text: def.text, unmodifiedText: def.text } : {}),
      ...(command ? { commands: [command] } : {}),
    });
  }
  /** 按一下一个键（不是修饰键）；有 ctrl、alt、meta 时不打出字（快捷键） */
  async function press(name: string, bits: number, signal: AbortSignal, command?: string): Promise<void> {
    signal.throwIfAborted();
    const def = keyDef(name, (bits & 8) !== 0);
    await keyEvent(def.text && !(bits & 7) ? "keyDown" : "rawKeyDown", def, bits, command);
    await keyEvent("keyUp", def, bits);
  }
  return d;
}

/** 一张全灰的 PNG：还没截过图、页面一打开就弹了对话框时用 */
export function greyPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  // 每像素 8 位、灰度；每行前面一个字节的过滤方式 0
  head[8] = 8;
  const rows = Buffer.alloc((width + 1) * height, 0xdd);
  for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** $JADE_HOME 下 jade 的浏览器的用户目录 */
export const browserProfile = (home: string) => path.join(home, "computer-browser");

/** 用户目录里有没有开着的浏览器（评测台、测试用） */
export const profileInUse = (profile: string) => existsSync(path.join(profile, "DevToolsActivePort"));
