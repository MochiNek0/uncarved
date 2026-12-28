// 和 jade 的浏览器扩展（extension/）的连接（设计文档 5.4 第 10 项、5.9）：jade 在 127.0.0.1 上开一个 WebSocket 服务，扩展去连。
// 扩展（0.3 起）在用户的 Chrome 里开 jade 自己的窗口，jade 经这条连接发 DevTools 命令、收那个标签页的事件（chrome-tab.ts）。
// 2026-12-23 以前扩展还在用户前台的标签页里读页面（browserDriver：控件列表里网页的部分、文字、read 改从 DOM 读），点击、打字仍是真键鼠；
// 网页收成一条路以后去掉了：网页都在 jade 的窗口里做。
//
// WebSocket 在 node:net 上手写（握手和帧），Node 和 Bun 走同一套，不加依赖。只听 127.0.0.1，只接受 Origin 是本扩展的连接：
// 网页连不上来。同时开着几个 jade 时（桌面版每个文件夹一个）先占到端口的那个接扩展，别的连到它，由它转发（joinBridge）；
// 它退出以后剩下的再抢端口，扩展很快连回来。
//
// Origin 挡得住网页，挡不住本机别的程序（它可以随便写这个头，也可以在 jade 没开时先占住端口等扩展连过来）。
// 所以两边还要证明自己知道同一个密钥（$JADE_HOME/browser-extension/key.txt，jade 写下、扩展从自己的文件夹里读）：
// 连上后 jade 先发 challenge，扩展回 HMAC(key, "extension " + challenge) 和自己的 nonce，jade 核对后才把这条连接当作扩展，
// 再回 HMAC(key, "jade " + nonce)，扩展核对后才执行命令。对不上就断开。

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { connect, createServer, type Server, type Socket } from "node:net";
import type { Element, Media, Page } from "./driver.ts";

export const BRIDGE_PORT = 47615;
/** extension/manifest.json 的 key 算出来的 ID（测试核对） */
export const EXTENSION_ID = "accgbadbebdfbflipjoempnokjalponp";
/** 扩展的一条命令最多等这么久 */
const REQUEST_MS = 8000;
/** 每隔这么久给扩展发一次 ping：service worker 收到消息就不会被停掉（Chrome 116 起） */
const PING_MS = 20_000;
/** 一条消息最大的字节数（整页文字 2 万字约 60 KB） */
const MAX_MESSAGE = 16 * 1024 * 1024;
/** 读完整页以后滚回原处最多等这么久：取消以后照样要滚回去，页面不回也不一直等 */
const RESTORE_MS = 2000;
/** read 时滚到底以后最多等这么久看页面有没有变长（加载更多），每这么久看一次高度 */
const PROBE_MS = 2000;
const PROBE_POLL_MS = 250;
/** 高度变了以后要稳住这么久才算加载完 */
const PROBE_STABLE_MS = 500;
/** 连上以后这么久内没证明自己知道密钥就断开 */
const HANDSHAKE_MS = 5000;
/** 占着端口的 jade 正在退出时：端口还占着、却连不上它，隔这么久再抢，试这么多次 */
const TAKE_OVER_MS = 200;
const TAKE_OVER_TRIES = 10;
/** 同时最多这么多条还没证明自己的连接 */
const MAX_PENDING = 8;

/** 一条连接（一个装了扩展的浏览器个人资料） */
export interface Conn {
  /**
   * profile（0.8 起）：这个个人资料的编号，重连、重新加载以后不变。focused（0.8 起）：用户最近一次用它的窗口的时刻，之后的 focus 事件接着更新。
   * 扩展连上时报的：manifest 的版本、脚本自己的版本（0.7.1 起；没有就是旧脚本，哪怕 version 是新的）、浏览器的 userAgent
   */
  hello?: { version?: string; code?: string; agent?: string; cdp?: boolean; profile?: string; focused?: number };
  request<T>(cmd: string, args: object, signal: AbortSignal, ms?: number): Promise<T>;
  /** 扩展推过来的事件（0.3 起：jade 的标签页上的 CDP 事件，chrome-tab.ts）；返回取消函数 */
  onEvent(fn: (e: { name: string; data: Record<string, unknown> }) => void): () => void;
}

export interface Bridge {
  conns(): Conn[];
  /** 用不了扩展的原因：没能开服务，也没能连上占着端口的那个 jade。ready 以后才准 */
  error(): string | undefined;
  /** 开没开成（占到端口、连上占着它的 jade，或者都不行）有了结果；不会失败 */
  ready(): Promise<void>;
  /** 接扩展的服务是什么时候开起来的（可能在另一个 jade 里）：扩展最多 30 s 试一次，刚开时要等它 */
  since(): number;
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
export function proof(key: string, who: "extension" | "jade" | "peer" | "owner", nonce: string): string {
  return createHmac("sha256", key).update(`${who} ${nonce}`).digest("hex");
}

function sameProof(a: unknown, b: string): boolean {
  if (typeof a !== "string") return false;
  // 比字节数，不比字符数：对方给的可能不是 ASCII，两边字节数不一样时 timingSafeEqual 会抛错
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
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

/** 发出去、在等回复的请求：对扩展、对别的 jade 都用它。gone：断开以后报的错 */
function requests(gone: string, send: (id: number, cmd: string, args: object, ms: number) => void) {
  let next = 0;
  let ended = false;
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  return {
    request<T>(cmd: string, args: object, signal: AbortSignal, ms = REQUEST_MS): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        if (ended) return reject(new Error(gone));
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
        waiting.set(id, { resolve: (v) => (done(), resolve(v as T)), reject: (e) => (done(), reject(e)) });
        send(id, cmd, args, ms);
      });
    },
    answer(m: { id?: number; ok?: boolean; result?: unknown; error?: string }) {
      const w = m.id === undefined ? undefined : waiting.get(m.id);
      if (!w) return;
      if (m.ok) w.resolve(m.result);
      else w.reject(new Error(m.error ?? "the browser extension failed"));
    },
    end() {
      ended = true;
      for (const w of [...waiting.values()]) w.reject(new Error(gone));
    },
  };
}

/** 两个 jade 之间：一行一条 JSON */
function jsonLines(sock: Socket, message: (m: any) => void): (m: object) => void {
  let parts: Buffer[] = [];
  let size = 0;
  sock.on("data", (chunk: Buffer) => {
    let from = 0;
    for (let nl = chunk.indexOf(10); nl >= 0 && !sock.destroyed; nl = chunk.indexOf(10, from)) {
      const text = Buffer.concat([...parts, chunk.subarray(from, nl)]).toString("utf8");
      parts = [];
      size = 0;
      from = nl + 1;
      let m: unknown;
      try {
        m = JSON.parse(text);
      } catch {}
      if (typeof m !== "object" || m === null) return void sock.destroy();
      message(m);
    }
    if (from < chunk.length) {
      parts.push(chunk.subarray(from));
      size += chunk.length - from;
      if (size > MAX_MESSAGE) sock.destroy();
    }
  });
  return (m) => {
    if (!sock.destroyed) sock.write(JSON.stringify(m) + "\n");
  };
}

/** node:net 上手写握手和帧；peer：连过来的是另一个 jade */
function listenNode(
  port: number,
  allow: (origin: string | undefined) => boolean,
  opened: (w: Wire) => Opened,
  peer: (sock: Socket) => void,
  up: () => void,
  fail: (why: string) => void,
): Listener {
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
      // 另一个 jade：不带 Origin（网页发的都带，也写不了 Upgrade），接着用密钥互相证明
      if (/^GET \/peer /.test(lines[0] ?? "") && headers.get("upgrade") === "jade" && !headers.has("origin")) {
        sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: jade\r\nConnection: Upgrade\r\n\r\n");
        const rest = head.subarray(end + 4);
        peer(sock);
        if (rest.length) sock.emit("data", rest);
        return;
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
  server.listen(port, "127.0.0.1", up);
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

/** 用扩展的是本进程（Live.user） */
const LOCAL = {};

/** 占着端口的 jade 手里的一条扩展连接 */
interface Live extends Conn {
  wire: Wire;
  /** 给别的 jade 用的编号 */
  id: number;
  /** jade 的标签页现在归谁用：LOCAL 或那个 jade 的 socket */
  user?: object;
  ask<T>(by: object, cmd: string, args: object, signal: AbortSignal, ms?: number): Promise<T>;
}

/** 开服务、等扩展连。端口已经被别的 jade 占了时 error() 有值；要接着用它的，用 joinBridge */
export function startBridge(opts: BridgeOptions): Bridge {
  const allow = opts.allow ?? ((o) => o === `chrome-extension://${EXTENSION_ID}`);
  const port = opts.port ?? BRIDGE_PORT;
  const key = opts.key;
  const live = new Set<Live>();
  const since = Date.now();
  /** 证明过自己的别的 jade */
  const peers = new Map<Socket, (m: object) => void>();
  let nextConn = 0;
  const list = () => ({ conns: [...live].map((c) => ({ c: c.id, hello: c.hello })) });
  const tellPeers = () => {
    for (const send of peers.values()) send(list());
  };
  let failed: string | undefined;
  let rejected: string | undefined;
  let pending = 0;

  /** 一条连接上来：记下等回复的请求，收到的回复按 id 交回 */
  const opened = (wire: Wire): Opened => {
    const calls = requests("the browser extension disconnected", (id, cmd, args) => wire.send(JSON.stringify({ id, cmd, args })));
    const listeners = new Set<(e: { name: string; data: Record<string, unknown> }) => void>();
    const conn: Live = {
      wire,
      id: ++nextConn,
      onEvent(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      request: (cmd, args, signal, ms) => conn.ask(LOCAL, cmd, args, signal, ms),
      async ask<T>(by: object, cmd: string, args: object, signal: AbortSignal, ms?: number): Promise<T> {
        // 标签页归最近打开它的那个 jade：别的 jade 晚到的收尾（做完、退出时的 cdp.close）不能把它断开
        if (conn.user !== undefined && conn.user !== by && (cmd === "cdp.close" || (cmd === "cdp.mark" && (args as { on?: unknown }).on !== true))) return true as T;
        if (cmd === "cdp.open" || cmd === "cdp.follow") conn.user = by;
        else if (cmd === "cdp.close") conn.user = undefined;
        return calls.request<T>(cmd, args, signal, ms);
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
          tellPeers();
          return;
        }
        if (m.event && typeof m.event.name === "string") {
          const e = { name: m.event.name, data: (m.event.data ?? {}) as Record<string, unknown> };
          if (e.name === "focus" && typeof e.data.at === "number") conn.hello = { ...conn.hello, focused: e.data.at };
          // 页面上的事件只给正在用标签页的那个：几个 jade 用的是同一个标签页，别人的对话框不能算成自己的
          if (e.name !== "cdp" || conn.user === LOCAL) for (const l of listeners) l(e);
          for (const [sock, send] of peers) if (e.name !== "cdp" || conn.user === sock) send({ c: conn.id, event: e });
          return;
        }
        calls.answer(m);
      },
      closed() {
        settle();
        calls.end();
        if (live.delete(conn)) tellPeers();
      },
    };
  };

  /** 另一个 jade 连上来：互相证明知道密钥，之后把它的命令转给扩展 */
  const peer = (sock: Socket) => {
    const challenge = randomBytes(16).toString("hex");
    let authed = false;
    const timer = setTimeout(() => !authed && sock.destroy(), HANDSHAKE_MS);
    timer.unref?.();
    const send = jsonLines(sock, (m: { nonce?: unknown; proof?: unknown; c?: unknown; id?: unknown; cmd?: unknown; args?: unknown; ms?: unknown }) => {
      if (!authed) {
        if (!sameProof(m.proof, proof(key, "peer", challenge)) || typeof m.nonce !== "string" || !/^[0-9a-f]{32}$/.test(m.nonce)) return void sock.destroy();
        authed = true;
        clearTimeout(timer);
        peers.set(sock, send);
        send({ welcome: proof(key, "owner", m.nonce), age: Date.now() - since, ...list() });
        return;
      }
      if (typeof m.id !== "number" || typeof m.cmd !== "string") return;
      const { id, cmd } = m;
      const conn = [...live].find((c) => c.id === m.c);
      if (!conn) return send({ id, ok: false, error: "the browser extension disconnected" });
      const ms = typeof m.ms === "number" && m.ms > 0 ? Math.min(m.ms, 60_000) : REQUEST_MS;
      conn.ask(sock, cmd, (m.args ?? {}) as object, AbortSignal.timeout(ms), ms).then(
        (result) => send({ id, ok: true, result }),
        (e: unknown) => send({ id, ok: false, error: e instanceof Error ? e.message : String(e) }),
      );
    });
    sock.on("close", () => {
      clearTimeout(timer);
      if (!peers.delete(sock)) return;
      // 它没收尾就没了（被强行关掉）：替它去掉标签页上的标识、断开 debugger。0.9.2 以前的扩展没有 cdp.leave
      for (const c of live) {
        if (c.user !== sock) continue;
        const ask = (cmd: string) => c.ask(sock, cmd, {}, AbortSignal.timeout(3000), 3000);
        void ask("cdp.leave").then(() => void (c.user === sock && (c.user = undefined)), () => ask("cdp.close").catch(() => undefined));
      }
    });
    send({ challenge });
  };

  let settled = () => {};
  const ready = new Promise<void>((r) => (settled = r));
  const listener = listenNode(port, allow, opened, peer, () => settled(), (why) => {
    failed = why;
    settled();
  });

  const ping = setInterval(() => {
    for (const c of live) c.wire.send(JSON.stringify({ cmd: "ping" }));
  }, PING_MS);
  ping.unref();

  return {
    conns: () => [...live],
    error: () => failed,
    rejected: () => rejected,
    ready: () => ready,
    since: () => since,
    close() {
      settled();
      clearInterval(ping);
      for (const c of [...live]) c.wire.close();
      live.clear();
      listener.close();
    },
  };
}

/** 连到占着端口的那个 jade，经它用扩展。lost：连上以后又断了（它退出了） */
function connectPeer(opts: BridgeOptions, lost: () => void): Bridge & { refused(): boolean } {
  const port = opts.port ?? BRIDGE_PORT;
  let conns: (Conn & { c: number; end(): void; event(e: { name: string; data: Record<string, unknown> }): void })[] = [];
  let failed: string | undefined;
  let since = Date.now();
  let joined = false;
  let closing = false;
  let refused = false;
  let late = false;
  let settled = () => {};
  const ready = new Promise<void>((r) => (settled = r));
  const nonce = randomBytes(16).toString("hex");
  /** 每条扩展连接的请求编号各自从 1 数：发出去时换成整条线上不重复的 */
  let next = 0;
  const pending = new Map<number, (m: { ok?: boolean; result?: unknown; error?: string }) => void>();

  const sock = connect(port, "127.0.0.1");
  const timer = setTimeout(() => {
    late = true;
    if (!joined) sock.destroy();
  }, HANDSHAKE_MS);
  let send: (m: object) => void = () => {};

  const make = (c: number, hello: Conn["hello"]) => {
    const listeners = new Set<(e: { name: string; data: Record<string, unknown> }) => void>();
    const mine = new Set<number>();
    const calls = requests("the browser extension disconnected", (id, cmd, args, ms) => {
      const wireId = ++next;
      mine.add(wireId);
      pending.set(wireId, (m) => {
        mine.delete(wireId);
        calls.answer({ ...m, id });
      });
      send({ c, id: wireId, cmd, args, ms });
    });
    const conn = {
      c,
      hello,
      request: calls.request,
      onEvent(fn: (e: { name: string; data: Record<string, unknown> }) => void) {
        listeners.add(fn);
        return () => void listeners.delete(fn);
      },
      event(e: { name: string; data: Record<string, unknown> }) {
        if (e.name === "focus" && typeof e.data.at === "number") conn.hello = { ...conn.hello, focused: e.data.at };
        for (const l of listeners) l(e);
      },
      end() {
        for (const id of mine) pending.delete(id);
        calls.end();
      },
    };
    return conn;
  };
  /** 同一条连接一直是同一个对象：ChromeTab 按它认 */
  const update = (list: { c: number; hello?: Conn["hello"] }[]) => {
    const old = conns;
    conns = list.map((x) => old.find((o) => o.c === x.c) ?? make(x.c, x.hello));
    for (const o of old) if (!conns.includes(o)) o.end();
  };

  // 头和后面的 JSON 可能在同一块里到
  let head: Buffer = Buffer.alloc(0);
  const onHead = (chunk: Buffer) => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return head.length > 16384 ? void sock.destroy() : undefined;
    sock.off("data", onHead);
    // 旧版的 jade 不转发：回 403
    if (!head.subarray(0, end).toString("latin1").startsWith("HTTP/1.1 101")) return void sock.destroy();
    send = jsonLines(sock, message);
    const rest = head.subarray(end + 4);
    if (rest.length) sock.emit("data", rest);
  };
  const message = (m: any) => {
    if (typeof m.challenge === "string" && !joined) return send({ nonce, proof: proof(opts.key, "peer", m.challenge) });
    if (!joined) {
      if (!sameProof(m.welcome, proof(opts.key, "owner", nonce))) return void sock.destroy();
      joined = true;
      clearTimeout(timer);
      if (typeof m.age === "number") since = Date.now() - m.age;
      update(m.conns ?? []);
      return settled();
    }
    if (Array.isArray(m.conns)) return update(m.conns);
    if (m.event) return conns.find((c) => c.c === m.c)?.event(m.event);
    const answer = pending.get(m.id);
    pending.delete(m.id);
    answer?.(m);
  };
  sock.on("connect", () => sock.write("GET /peer HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: jade\r\nConnection: Upgrade\r\n\r\n"));
  sock.on("data", onHead);
  sock.on("error", (e: NodeJS.ErrnoException) => {
    // 端口刚空出来、那个 jade 正在退出：值得再抢一次
    if (e.code === "ECONNREFUSED" || e.code === "ECONNRESET") refused = true;
  });
  sock.on("close", () => {
    clearTimeout(timer);
    // 一个字节都没回就关了：同样是正在退出
    if (!late && !head.length) refused = true;
    update([]);
    if (joined) {
      if (!closing) lost();
    } else failed = `port ${port} is in use by another jade that does not share the browser extension (an older version, or one with another home), or by another program`;
    settled();
  });
  sock.unref();
  return {
    conns: () => conns,
    error: () => failed,
    rejected: () => undefined,
    ready: () => ready,
    since: () => since,
    refused: () => refused,
    close() {
      closing = true;
      sock.destroy();
    },
  };
}

/** 用扩展：占到端口就自己开服务，被另一个 jade 占着就连到它。那个 jade 退出以后重新来过（这时 conns 先是空的，扩展很快连回来） */
export function joinBridge(opts: BridgeOptions): Bridge {
  let now: Bridge | undefined;
  let closed = false;
  let failed: string | undefined;
  let started = Date.now();
  /** 正在占端口、连过去的那一次还没有结果：这时的失败不算数，还会再试 */
  let trying = 0;
  const start = async () => {
    trying++;
    try {
      await take();
    } finally {
      trying--;
    }
  };
  const take = async () => {
    now = undefined;
    started = Date.now();
    for (let i = 0; i < TAKE_OVER_TRIES && !closed; i++) {
      if (i) await new Promise((r) => setTimeout(r, TAKE_OVER_MS));
      // 等的时候关掉了：再开就没人关了
      if (closed) return;
      const own = startBridge(opts);
      now = own;
      await own.ready();
      if (closed || !own.error()) return;
      own.close();
      failed = own.error();
      if (!own.error()!.includes("in use")) return;
      const peer = connectPeer(opts, () => void (ready = start()));
      now = peer;
      await peer.ready();
      if (closed || !peer.error()) return;
      failed = peer.error();
      if (!peer.refused()) return;
    }
  };
  let ready = start();
  return {
    conns: () => now?.conns() ?? [],
    error: () => (trying ? undefined : now?.error() && failed),
    rejected: () => now?.rejected(),
    ready: () => ready,
    since: () => now?.since() ?? started,
    close() {
      closed = true;
      now?.close();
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

/** media 读到的视频换到屏幕坐标（jade 的窗口里就是视口的 CSS 像素），裁到视口里露出来的部分；导出给测试 */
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
    await run("probe", { restore: start.top }, AbortSignal.timeout(RESTORE_MS));
  }
}
