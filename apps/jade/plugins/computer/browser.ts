// 浏览器这一层（设计文档 5.4 第 10 项）：jade 的浏览器扩展（extension/）连到这里开的 WebSocket 服务，
// browserDriver 包在系统的驱动外面：前台窗口是接上了扩展的浏览器时，控件列表里网页的部分、窗口里的文字、read、scroll to、
// 网页 <select> 的选择改从网页本身（DOM）读和做；点击、打字照旧用系统的鼠标键盘。接不上时一切照旧（UI Automation）。
//
// WebSocket 在 node:net 上手写（握手和帧），Node 和 Bun 走同一套，不加依赖。只听 127.0.0.1，只接受 Origin 是本扩展的连接：
// 网页连不上来。同时开着几个 jade 时只有先占到端口的那个能用扩展。
//
// Origin 挡得住网页，挡不住本机别的程序（它可以随便写这个头，也可以在 jade 没开时先占住端口等扩展连过来）。
// 所以两边还要证明自己知道同一个密钥（$JADE_HOME/browser-extension/key.txt，jade 写下、扩展从自己的文件夹里读）：
// 连上后 jade 先发 challenge，扩展回 HMAC(key, "extension " + challenge) 和自己的 nonce，jade 核对后才把这条连接当作扩展，
// 再回 HMAC(key, "jade " + nonce)，扩展核对后才执行命令。对不上就断开。

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { StoppedError, type Driver, type Element, type Media, type Page, type Revealed } from "./driver.ts";

export const BRIDGE_PORT = 47615;
/** extension/manifest.json 的 key 算出来的 ID（测试核对） */
export const EXTENSION_ID = "accgbadbebdfbflipjoempnokjalponp";
/** 扩展的一条命令最多等这么久 */
const REQUEST_MS = 8000;
/** 每隔这么久给扩展发一次 ping：service worker 收到消息就不会被停掉（Chrome 116 起） */
const PING_MS = 20_000;
/** 一条消息最大的字节数（整页文字 2 万字约 60 KB） */
const MAX_MESSAGE = 16 * 1024 * 1024;
/** 包一层时 UI Automation 多读一些控件：网页里的会被换掉，剩下的（标签栏、Chrome 的气泡）不该被名额挤掉 */
const UIA_MAX = 400;
/** 一次 elements() 读到的文字给紧接着的 texts() 用，过了这么久就重读 */
const TEXTS_FRESH_MS = 3000;
/** 高亮框（mark、unmark）最多等扩展这么久：只是给用户看的，慢了就不画，不耽误操作 */
const MARK_MS = 1000;
/** read 时滚到底以后最多等这么久看页面有没有变长（加载更多），每这么久看一次高度 */
const PROBE_MS = 2000;
const PROBE_POLL_MS = 250;
/** 高度变了以后要稳住这么久才算加载完 */
const PROBE_STABLE_MS = 500;
/** 连上以后这么久内没证明自己知道密钥就断开 */
const HANDSHAKE_MS = 5000;
/** 同时最多这么多条还没证明自己的连接 */
const MAX_PENDING = 8;

/** 一条连接（一个装了扩展的浏览器个人资料） */
export interface Conn {
  /** 扩展连上时报的：版本、浏览器的 userAgent */
  hello?: { version?: string; agent?: string };
  request<T>(cmd: string, args: object, signal: AbortSignal, ms?: number): Promise<T>;
  /** 扩展推过来的事件（0.3 起：jade 的标签页上的 CDP 事件，chrome-tab.ts）；返回取消函数 */
  onEvent(fn: (e: { name: string; data: Record<string, unknown> }) => void): () => void;
}

export interface Bridge {
  conns(): Conn[];
  /** 没能开服务时的原因（端口被另一个 jade 占了） */
  error(): string | undefined;
  /** 最近一次连上来却没通过密钥核对的原因（例如从旧文件夹加载的扩展没有密钥） */
  rejected(): string | undefined;
  close(): void;
}

export interface BridgeOptions {
  /** 和扩展共有的密钥（extension 文件夹里的 key.txt） */
  key: string;
  port?: number;
  /** 接受哪些 Origin；默认只有本扩展 */
  allow?: (origin: string | undefined) => boolean;
}

/** 握手里的证明：HMAC-SHA256(key, who + " " + nonce) 的十六进制，扩展用 WebCrypto 算同一个 */
export function proof(key: string, who: "extension" | "jade", nonce: string): string {
  return createHmac("sha256", key).update(`${who} ${nonce}`).digest("hex");
}

function sameProof(a: unknown, b: string): boolean {
  if (typeof a !== "string" || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** 服务端发的一帧（不加掩码），导出给测试 */
export function frame(opcode: number, payload: Buffer): Buffer {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  if (n >= 126 && n < 65536) {
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(n, 2);
  } else if (n >= 65536) {
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([head, payload]);
}

/** 一条 WebSocket 连接的两头：发一条文字、关掉；收到的交给 Opened */
interface Wire {
  send(text: string): void;
  close(): void;
}
interface Opened {
  message(text: string): void;
  closed(): void;
}
interface Listener {
  close(): void;
}

/** node:net 上手写握手和帧 */
function listenNode(port: number, allow: (origin: string | undefined) => boolean, opened: (w: Wire) => Opened, fail: (why: string) => void): Listener {
  const sockets = new Set<Socket>();
  const server: Server = createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => sock.destroy());
    let head: Buffer = Buffer.alloc(0);
    const onHead = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > 16384) sock.destroy();
        return;
      }
      sock.off("data", onHead);
      const lines = head.subarray(0, end).toString("latin1").split("\r\n");
      const headers = new Map<string, string>();
      for (const l of lines.slice(1)) {
        const i = l.indexOf(":");
        if (i > 0) headers.set(l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim());
      }
      const key = headers.get("sec-websocket-key");
      if (!/^GET \/jade /.test(lines[0] ?? "") || headers.get("upgrade")?.toLowerCase() !== "websocket" || !key || !allow(headers.get("origin"))) {
        sock.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const accept = createHash("sha1").update(key + GUID).digest("base64");
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      open(sock, head.subarray(end + 4));
    };
    sock.on("data", onHead);
  });
  server.on("error", (err: NodeJS.ErrnoException) => {
    fail(err.code === "EADDRINUSE" ? `port ${port} is in use (another jade has the browser extension)` : err.message);
  });
  server.listen(port, "127.0.0.1");
  server.unref();

  function open(sock: Socket, rest: Buffer) {
    let buf: Buffer = Buffer.alloc(0);
    let parts: Buffer[] = [];
    let ended = false;
    const h = opened({
      send(t) {
        if (!sock.destroyed) sock.write(frame(1, Buffer.from(t, "utf8")));
      },
      close() {
        sock.destroy();
      },
    });
    const close = () => {
      if (ended) return;
      ended = true;
      h.closed();
      sock.destroy();
    };
    sock.on("close", close);
    const message = (text: string) => h.message(text);
    const onData = (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      for (;;) {
        if (buf.length < 2) return;
        const b0 = buf[0]!, b1 = buf[1]!;
        const op = b0 & 0x0f;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        // 浏览器发来的帧一定有掩码
        if (!(b1 & 0x80) || len > MAX_MESSAGE) return close();
        if (buf.length < off + 4 + len) return;
        const mask = buf.subarray(off, off + 4);
        const payload = Buffer.from(buf.subarray(off + 4, off + 4 + len));
        for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i & 3]!;
        buf = buf.subarray(off + 4 + len);
        const fin = (b0 & 0x80) !== 0;
        if (op === 8) {
          if (!sock.destroyed) sock.end(frame(8, Buffer.alloc(0)));
          return close();
        }
        if (op === 9) {
          if (!sock.destroyed) sock.write(frame(10, payload));
          continue;
        }
        if (op === 1 || op === 0) {
          if (op === 1) parts = [];
          parts.push(payload);
          if (parts.reduce((n, p) => n + p.length, 0) > MAX_MESSAGE) return close();
          if (fin) {
            const text = Buffer.concat(parts).toString("utf8");
            parts = [];
            message(text);
          }
        }
      }
    };
    sock.on("data", onData);
    if (rest.length) onData(rest);
  }

  return {
    close() {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}

export function startBridge(opts: BridgeOptions): Bridge {
  const allow = opts.allow ?? ((o) => o === `chrome-extension://${EXTENSION_ID}`);
  const port = opts.port ?? BRIDGE_PORT;
  const key = opts.key;
  const live = new Set<Conn & { wire: Wire }>();
  let failed: string | undefined;
  let rejected: string | undefined;
  let pending = 0;

  /** 一条连接上来：记下等回复的请求，收到的回复按 id 交回 */
  const opened = (wire: Wire): Opened => {
    let next = 0;
    let ended = false;
    const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const listeners = new Set<(e: { name: string; data: Record<string, unknown> }) => void>();
    const conn: Conn & { wire: Wire } = {
      wire,
      onEvent(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      request<T>(cmd: string, args: object, signal: AbortSignal, ms = REQUEST_MS): Promise<T> {
        return new Promise<T>((resolve, reject) => {
          if (ended) return reject(new Error("the browser extension disconnected"));
          // 已经停了：AbortSignal.any 返回的也已经停了，之后加的 abort 监听不会再触发，超时也就不管用，会一直等下去
          if (signal.aborted) return reject(signal.reason);
          const id = ++next;
          const stop = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
          // 等回复时让事件循环一直醒着：Bun（1.3.9，Windows）在没有别的定时器时不去读这条连接，回复到不了，超时也不触发，
          // 整个进程停在那里（2026-12-04，jade 之外单独连扩展时三次都这样；加一个空的定时器就好）
          const awake = setInterval(() => {}, 25);
          const done = () => {
            clearInterval(awake);
            waiting.delete(id);
            stop.removeEventListener("abort", onAbort);
          };
          const onAbort = () => {
            done();
            reject(signal.aborted ? signal.reason : new Error(`the browser extension did not answer within ${ms / 1000}s`));
          };
          stop.addEventListener("abort", onAbort, { once: true });
          waiting.set(id, {
            resolve: (v) => {
              done();
              resolve(v as T);
            },
            reject: (e) => {
              done();
              reject(e);
            },
          });
          wire.send(JSON.stringify({ id, cmd, args }));
        });
      },
    };
    // 先要它证明自己知道密钥，证明之前不发命令、不算连上
    let authed = false;
    const challenge = randomBytes(16).toString("hex");
    /** 这条连接算在 pending 里没有：settle 只减一次 */
    let counted = false;
    const settle = () => {
      if (counted) pending--;
      counted = false;
      clearTimeout(timer);
    };
    const timer = setTimeout(() => {
      if (authed) return;
      rejected = "the extension did not answer jade's key check";
      wire.close();
    }, HANDSHAKE_MS);
    timer.unref?.();
    if (pending >= MAX_PENDING) {
      clearTimeout(timer);
      wire.close();
    } else {
      pending++;
      counted = true;
      wire.send(JSON.stringify({ challenge }));
    }
    return {
      message(text) {
        let m: { id?: number; ok?: boolean; result?: unknown; error?: string; hello?: Conn["hello"]; nonce?: unknown; proof?: unknown; event?: { name?: unknown; data?: unknown } };
        try {
          m = JSON.parse(text);
        } catch {
          return;
        }
        if (!authed) {
          if (!sameProof(m.proof, proof(key, "extension", challenge)) || typeof m.nonce !== "string" || !/^[0-9a-f]{32,128}$/.test(m.nonce)) {
            rejected = m.proof === undefined ? "an extension without jade's key connected (an older copy, or loaded from another folder)" : "an extension with a different key connected";
            settle();
            wire.close();
            return;
          }
          authed = true;
          settle();
          if (m.hello) conn.hello = m.hello;
          live.add(conn);
          wire.send(JSON.stringify({ welcome: proof(key, "jade", m.nonce) }));
          return;
        }
        if (m.event && typeof m.event.name === "string") {
          const e = { name: m.event.name, data: (m.event.data ?? {}) as Record<string, unknown> };
          for (const l of listeners) l(e);
          return;
        }
        if (m.id === undefined) return;
        const w = waiting.get(m.id);
        if (!w) return;
        if (m.ok) w.resolve(m.result);
        else w.reject(new Error(m.error ?? "the browser extension failed"));
      },
      closed() {
        ended = true;
        settle();
        live.delete(conn);
        for (const w of [...waiting.values()]) w.reject(new Error("the browser extension disconnected"));
      },
    };
  };
  const fail = (why: string) => void (failed = why);
  const listener = listenNode(port, allow, opened, fail);

  const ping = setInterval(() => {
    for (const c of live) c.wire.send(JSON.stringify({ cmd: "ping" }));
  }, PING_MS);
  ping.unref();

  return {
    conns: () => [...live],
    error: () => failed,
    rejected: () => rejected,
    close() {
      clearInterval(ping);
      for (const c of [...live]) c.wire.close();
      live.clear();
      listener.close();
    },
  };
}

// —— 页面里读到的东西（extension/dom.js 的返回值） ——

/** dom.js 的 media：视口的 CSS 像素 */
export interface DomMedia {
  vw: number;
  vh: number;
  dpr: number;
  video: {
    x: number;
    y: number;
    w: number;
    h: number;
    time: number;
    duration: number | null;
    live: boolean;
    paused: boolean;
    ended: boolean;
    muted: boolean;
    rate: number;
    captions: string[];
    danmaku: string[];
    others: number;
  } | null;
}

/** media 读到的视频换到屏幕坐标，裁到视口里露出来的部分；导出给测试 */
export function mediaOnScreen(m: DomMedia, v: Viewport): Media | undefined {
  const d = m.video;
  if (!d) return undefined;
  const x1 = Math.max(0, d.x), y1 = Math.max(0, d.y), x2 = Math.min(m.vw, d.x + d.w), y2 = Math.min(m.vh, d.y + d.h);
  if (x2 - x1 < 2 || y2 - y1 < 2) return undefined;
  const { x, y, width, height } = toScreen({ role: "video", name: "", x: x1, y: y1, w: x2 - x1, h: y2 - y1 }, v);
  return {
    x,
    y,
    width,
    height,
    time: d.time,
    ...(d.duration !== null ? { duration: d.duration } : {}),
    ...(d.live ? { live: true as const } : {}),
    paused: d.paused,
    ended: d.ended,
    muted: d.muted,
    rate: d.rate,
    captions: d.captions,
    danmaku: d.danmaku,
    others: d.others,
  };
}

/** 网页里的一个元素：本 frame 视口的 CSS 像素 */
export interface DomElement {
  role: string;
  name: string;
  value?: string;
  checked?: boolean;
  selected?: boolean;
  disabled?: boolean;
  scroll?: { percent: number; view?: number };
  /** 上一次 snapshot 里没有（刚弹出、刚滚进视口） */
  fresh?: true;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 页面里的一个 iframe：内容区在本 frame 视口里的位置；index 是它前面有几个元素（拼的时候插在那里） */
export interface DomFrame {
  url: string;
  x: number;
  y: number;
  w: number;
  h: number;
  shown: boolean;
  index: number;
}

export interface Snapshot {
  vw: number;
  vh: number;
  dpr: number;
  elements: DomElement[];
  frames: DomFrame[];
  texts?: string[];
}

/** background.js 的 run 每个 frame 一条 */
export interface FrameResult<T> {
  frameId: number;
  parentFrameId: number;
  url: string;
  result: T | null;
  /** 页面里的函数抛出的错误 */
  error?: string;
}

/**
 * 把各个 frame 的元素拼成主 frame 视口里的一份（CSS 像素），子 frame 的插在父页面里那个 iframe 的位置，裁到 iframe 露出来的范围。
 * 子 frame 和父页面里的 <iframe> 按网址对上；对不上的剩下几个数目一样时按顺序配，不然丢掉（不知道它在哪）。
 * 被挡住的 iframe（弹窗后面）里的不要。导出给测试
 */
export function compose(frames: readonly FrameResult<Snapshot>[]): DomElement[] {
  const top = frames.find((f) => f.frameId === 0);
  if (!top?.result) return [];
  type Clip = { x1: number; y1: number; x2: number; y2: number };
  const build = (f: FrameResult<Snapshot>, dx: number, dy: number, clip: Clip): DomElement[] => {
    const snap = f.result!;
    const own = snap.elements.flatMap((e) => {
      const x1 = Math.max(clip.x1, e.x + dx), y1 = Math.max(clip.y1, e.y + dy);
      const x2 = Math.min(clip.x2, e.x + dx + e.w), y2 = Math.min(clip.y2, e.y + dy + e.h);
      return x2 - x1 >= 2 && y2 - y1 >= 2 ? [{ ...e, x: x1, y: y1, w: x2 - x1, h: y2 - y1 }] : [];
    });
    // 本页面的元素按原来的下标记下，子 frame 的插在 iframe 的 index 前
    const kids = frames.filter((c) => c.parentFrameId === f.frameId && c.frameId !== f.frameId && c.result).sort((a, b) => a.frameId - b.frameId);
    const pairs = new Map<DomFrame, FrameResult<Snapshot>>();
    const freeFrames = [...snap.frames];
    const freeKids: FrameResult<Snapshot>[] = [];
    for (const k of kids) {
      const i = freeFrames.findIndex((fr) => fr.url === k.url);
      if (i >= 0) pairs.set(freeFrames.splice(i, 1)[0]!, k);
      else freeKids.push(k);
    }
    if (freeKids.length && freeKids.length === freeFrames.length) freeFrames.forEach((fr, i) => pairs.set(fr, freeKids[i]!));
    // 原元素的下标 -> 是否保留（裁掉的不在 own 里，下标要按原来的算）
    const kept = snap.elements.map((e) => {
      const x1 = Math.max(clip.x1, e.x + dx), y1 = Math.max(clip.y1, e.y + dy);
      const x2 = Math.min(clip.x2, e.x + dx + e.w), y2 = Math.min(clip.y2, e.y + dy + e.h);
      return x2 - x1 >= 2 && y2 - y1 >= 2;
    });
    const inserts = [...pairs.entries()]
      .filter(([fr]) => fr.shown)
      .map(([fr, k]) => {
        const c = { x1: Math.max(clip.x1, fr.x + dx), y1: Math.max(clip.y1, fr.y + dy), x2: Math.min(clip.x2, fr.x + dx + fr.w), y2: Math.min(clip.y2, fr.y + dy + fr.h) };
        const at = kept.slice(0, fr.index).filter(Boolean).length;
        return { at, items: c.x2 - c.x1 >= 2 && c.y2 - c.y1 >= 2 ? build(k, fr.x + dx, fr.y + dy, c) : [] };
      })
      .sort((a, b) => b.at - a.at);
    const out = [...own];
    for (const ins of inserts) out.splice(ins.at, 0, ...ins.items);
    return out;
  };
  return build(top, 0, 0, { x1: 0, y1: 0, x2: top.result.vw, y2: top.result.vh });
}

/** 网址比较：解码后比前 150 个字符（UI Automation 给的截到 200） */
export function sameUrl(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const norm = (s: string) => {
    let t = s;
    try {
      t = decodeURI(s);
    } catch {}
    return t.replace(/\/$/, "").slice(0, 150);
  };
  return norm(a) === norm(b);
}

/** 屏幕上的网页：UI Automation 里那个网页 document（原点）和 CSS 像素到屏幕物理像素的比例 */
export interface Viewport {
  x: number;
  y: number;
  scale: number;
}

/** 网页里的元素换到屏幕坐标，导出给测试 */
export function toScreen(e: DomElement, v: Viewport): Element {
  const { x, y, w, h, ...rest } = e;
  return {
    ...rest,
    x: Math.round(v.x + x * v.scale),
    y: Math.round(v.y + y * v.scale),
    width: Math.max(1, Math.round(w * v.scale)),
    height: Math.max(1, Math.round(h * v.scale)),
  };
}

/**
 * 合起来的控件列表：UI Automation 里不在网页里的（标签栏、地址栏、Chrome 的气泡和菜单，网页 document 本身）在前，
 * 网页里的换成 DOM 读到的，接在后面。超出上限时网页里先留 fresh 的（刚点开的菜单常在 DOM 的最后，
 * 淘宝的"从低到高"曾被侧栏挤出前 80 个），再按页面顺序补满；留下的仍按页面顺序。导出给测试
 */
export function merge(uia: readonly Element[], dom: readonly (Element & { fresh?: true })[], max: number): Element[] {
  const browser = uia.filter((e) => !e.web).slice(0, max);
  let room = max - browser.length;
  const keep = new Set<number>();
  for (const pass of [true, false])
    dom.forEach((e, i) => {
      if (room > 0 && !!e.fresh === pass) {
        keep.add(i);
        room--;
      }
    });
  return [...browser, ...dom.flatMap(({ fresh: _, ...e }, i) => (keep.has(i) ? [e] : []))];
}

/** 窗口的标题以标签页的标题开头（"淘宝 - Google Chrome"）；标签页没有标题时只看网址 */
export function sameWindow(windowTitle: string, tabTitle: string): boolean {
  const t = tabTitle.trim();
  return !t || windowTitle.trim().startsWith(t);
}

interface Tab {
  id: number;
  url: string;
  title: string;
  /** 它的窗口此刻有系统的焦点（旧版扩展没有这一项） */
  focused?: boolean;
}

/** 接上了的浏览器窗口：哪条连接、哪个标签页、网页在屏幕上的位置 */
interface Attached {
  conn: Conn;
  tab: Tab;
  uia: Element[];
  view?: Viewport;
}

/**
 * read 时页面没滚到底：滚到底，看它会不会加载出更多（高度变了、稳住），会就再读一遍交回更长的，不会就说没有更多（below: false），
 * 最后滚回原来的位置。原来只说"没滚到底，要的话自己滚了再读"：linux.sb 一次全给出来，子会话照做两次，读回来一字不差（2026-12-04）
 */
export async function loadMore(
  run: <T>(fn: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<T | undefined>,
  p: Page,
  maxChars: number,
  signal: AbortSignal,
): Promise<Page> {
  const start = await run<{ top: number; height: number }>("probe", { to: "bottom" });
  if (!start) return p;
  try {
    let height = start.height;
    let grew = false;
    let since = Date.now();
    const t0 = Date.now();
    while (Date.now() - t0 < PROBE_MS) {
      await new Promise((r) => setTimeout(r, PROBE_POLL_MS));
      signal.throwIfAborted();
      const h = (await run<{ height: number }>("probe", {}))?.height ?? height;
      if (h !== height) {
        grew = true;
        height = h;
        since = Date.now();
      } else if (grew && Date.now() - since >= PROBE_STABLE_MS) break;
    }
    if (grew) {
      const again = await run<Page>("page", { maxChars });
      // 只是图片加载出来撑高了页面时文字不变：不算加载了更多
      if (again && again.text.length > p.text.length) return { ...again, below: false, loaded: true };
    }
    return { ...p, below: false };
  } finally {
    // 自己的时限：取消以后 signal 已经停了，照样要滚回去，也不能因为扩展不回就一直等
    await run("probe", { restore: start.top }, AbortSignal.timeout(MARK_MS * 2));
  }
}

export function browserDriver(base: Driver, bridge: Bridge): Driver {
  /** 最近一次 elements() 读到的文字和网页位置：texts()、choose() 用 */
  let recent: { at: number; texts?: string[]; conn: Conn; tab: Tab; view: Viewport; vw: number; vh: number } | undefined;
  /** 画着高亮框的标签页：截图前去掉 */
  let marked: { conn: Conn; tab: Tab } | undefined;
  /** 最近一次 media() 读的标签页和网页在屏幕上的原点：media(signal, true) 接着读它 */
  let watched: { conn: Conn; tab: Tab; origin: { x: number; y: number } } | undefined;

  /** 在要操作的地方（屏幕坐标；没有时是有焦点的输入框）画框、写上 label；不在接上的网页里时不画 */
  async function markAt(label: string, signal: AbortSignal, x?: number, y?: number): Promise<void> {
    const r = recent;
    if (!r) return;
    const args: Record<string, unknown> = { label };
    if (x !== undefined && y !== undefined) {
      const cx = (x - r.view.x) / r.view.scale, cy = (y - r.view.y) / r.view.scale;
      if (cx < 0 || cy < 0 || cx >= r.vw || cy >= r.vh) return;
      args.x = cx;
      args.y = cy;
    }
    const got = await quiet(r.conn.request<FrameResult<boolean>[]>("run", { tab: r.tab.id, fn: "mark", args }, signal, MARK_MS), signal);
    if (got?.[0]?.result) marked = { conn: r.conn, tab: r.tab };
  }
  async function unmark(signal: AbortSignal): Promise<void> {
    const m = marked;
    if (!m) return;
    marked = undefined;
    await quiet(m.conn.request("run", { tab: m.tab.id, fn: "unmark", args: {} }, signal, MARK_MS), signal);
  }

  /** 前台窗口是不是接上了扩展的浏览器（标题对得上、UI Automation 里有这个网址的网页）；是就给出连接、标签页和网页 document */
  async function attach(signal: AbortSignal, uia?: Element[]): Promise<(Attached & { doc?: Element }) | undefined> {
    const conns = bridge.conns();
    if (!conns.length) return undefined;
    const title = await base.title(signal);
    if (!title) return undefined;
    const tabs = await Promise.all(conns.map((c) => c.request<Tab>("tab", {}, signal).then((t) => ({ c, t }), () => undefined)));
    // 前台的得是扩展那边有焦点的窗口：标题一样（两个个人资料开着同一页）也不会把另一个窗口的网页当成前台的
    const hit = tabs.find((x) => x && x.t.focused !== false && sameWindow(title, x.t.title));
    if (!hit) return undefined;
    const list = uia ?? (await base.elements(UIA_MAX, signal, true));
    const docs = list.filter((e) => e.role === "document" && !e.web && /^(https?|file):/.test(e.value ?? ""));
    const doc = docs.find((d) => sameUrl(d.value, hit.t.url)) ?? (docs.length === 1 ? docs[0] : undefined);
    if (!doc) return undefined;
    return { conn: hit.c, tab: hit.t, uia: list, doc };
  }

  /** 扩展出错（chrome:// 页面、应用商店、PDF 不让注入）时当作没接上 */
  const quiet = async <T>(p: Promise<T>, signal: AbortSignal): Promise<T | undefined> => {
    try {
      return await p;
    } catch (err) {
      if (err instanceof StoppedError || signal.aborted) throw err;
      return undefined;
    }
  };

  const wrapped: Driver = {
    ...base,
    async elements(max, signal, web) {
      recent = undefined;
      if (!bridge.conns().length) return base.elements(max, signal, web);
      const uia = await base.elements(UIA_MAX, signal, true);
      const a = await quiet(attach(signal, uia), signal);
      if (!a?.doc) return uia.slice(0, max);
      const frames = await quiet(a.conn.request<FrameResult<Snapshot>[]>("run", { tab: a.tab.id, fn: "snapshot", allFrames: true, args: { texts: 6000 } }, signal), signal);
      const top = frames?.find((f) => f.frameId === 0)?.result;
      if (!frames || !top) return uia.slice(0, max);
      const view: Viewport = { x: a.doc.x, y: a.doc.y, scale: top.dpr || 1 };
      recent = { at: Date.now(), ...(top.texts ? { texts: top.texts } : {}), conn: a.conn, tab: a.tab, view, vw: top.vw, vh: top.vh };
      return merge(uia, compose(frames).map((e) => toScreen(e, view)), max);
    },
    async texts(maxChars, signal) {
      if (recent?.texts && Date.now() - recent.at < TEXTS_FRESH_MS) {
        // 缓存是按 6000 字读的：照调用方要的上限截
        const out: string[] = [];
        let n = 0;
        for (const t of recent.texts) {
          if (n + t.length > maxChars) break;
          out.push(t);
          n += t.length;
        }
        return out;
      }
      return base.texts ? base.texts(maxChars, signal) : [];
    },
    async page(maxChars, signal) {
      const a = await quiet(attach(signal), signal);
      if (a) {
        const run = async <T>(fn: string, args: Record<string, unknown>, s = signal) =>
          (await quiet(a.conn.request<FrameResult<T>[]>("run", { tab: a.tab.id, fn, args }, s), s))?.[0]?.result ?? undefined;
        const p = await run<Page>("page", { maxChars });
        if (p) return p.below && !p.truncated ? await loadMore(run, p, maxChars, signal) : p;
      }
      return base.page ? base.page(maxChars, signal) : undefined;
    },
    // 操作前在网页上画框（用户看得出 jade 在点哪里），截图前去掉
    async click(x, y, button, count, signal, holdMs) {
      await markAt(holdMs ? "hold" : count === 2 ? "double-click" : button === "right" ? "right-click" : "click", signal, x, y);
      return base.click(x, y, button, count, signal, holdMs);
    },
    async move(x, y, signal) {
      await markAt("hover", signal, x, y);
      return base.move(x, y, signal);
    },
    async drag(x1, y1, x2, y2, button, signal) {
      await markAt("drag", signal, x1, y1);
      return base.drag(x1, y1, x2, y2, button, signal);
    },
    async scroll(x, y, notches, signal) {
      await markAt("scroll", signal, x, y);
      return base.scroll(x, y, notches, signal);
    },
    async type(text, signal) {
      await markAt("typing", signal);
      return base.type(text, signal);
    },
    // 按键不画框：画框要等扩展两个来回（最多 MARK_MS），连着按的键（浏览器里的游戏）会被拖慢；按住、松开也不画

    async screenshot(maxSide, signal, quality, mark) {
      await unmark(signal);
      return base.screenshot(maxSide, signal, quality, mark);
    },
    async media(signal, again) {
      // again：接着上一次读（watch 截图时每隔一会儿读一次进度和字幕）：不再找窗口、不读 UI Automation，
      // 辅助进程这时正忙着截图，找窗口要排在它后面
      let a = again ? watched : undefined;
      if (!a) {
        const got = await quiet(attach(signal), signal);
        if (!got?.doc) return undefined;
        a = watched = { conn: got.conn, tab: got.tab, origin: { x: got.doc.x, y: got.doc.y } };
      }
      const r = await quiet(a.conn.request<FrameResult<DomMedia>[]>("run", { tab: a.tab.id, fn: "media", args: {} }, signal), signal);
      const m = r?.[0]?.result;
      return m ? mediaOnScreen(m, { ...a.origin, scale: m.dpr || 1 }) : undefined;
    },
    async reveal(text, after, signal) {
      const a = await quiet(attach(signal), signal);
      if (!a) {
        if (!base.reveal) throw new Error("scrolling to a text is not available here");
        return base.reveal(text, after, signal);
      }
      // 找不到时的错误照样交回（不退回 UI Automation：它读的是同一个网页）
      const r = await a.conn.request<FrameResult<Revealed>[]>("run", { tab: a.tab.id, fn: "reveal", args: { text, after } }, signal);
      if (r[0]?.error) throw new Error(r[0].error);
      const got = r[0]?.result;
      if (!got) throw new Error("the page did not answer");
      return got;
    },
    async choose(x, y, option, signal) {
      const r = recent;
      if (!r) return { handled: false };
      const cx = (x - r.view.x) / r.view.scale, cy = (y - r.view.y) / r.view.scale;
      if (cx < 0 || cy < 0 || cx >= r.vw || cy >= r.vh) return { handled: false };
      // recent 可能是切到别的程序之前读的：前台的还得是那个浏览器窗口的那个标签页，否则会改掉后台网页里的下拉框
      const now = await quiet(r.conn.request<Tab>("tab", {}, signal), signal);
      if (!now || now.id !== r.tab.id || now.focused === false) return { handled: false };
      const got = await quiet(r.conn.request<FrameResult<{ handled: boolean; name?: string; error?: string }>[]>("run", { tab: r.tab.id, fn: "choose", args: { x: cx, y: cy, option } }, signal), signal);
      const res = got?.[0]?.result;
      if (!res?.handled) return { handled: false };
      return { handled: true, ...(res.name !== undefined ? { name: res.name } : {}), ...(res.error !== undefined ? { error: res.error } : {}) };
    },
  };
  return wrapped;
}
