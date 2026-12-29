// jade --web 的 HTTP 服务（docs/design/web.md 第 4 节）：
// - 静态文件：界面（SolidJS 的构建产物，ui/）；
// - /api/<方法>：原来由桌面版 Rust 提供的宿主能力（文件、图片、打开文件、加过的文件夹……），POST + JSON；
// - /ws?cwd=<工作区>：接到那个工作区的 jade --desktop（协议见 desktop.md），没起就起。几条连接共用一个，断了也不马上结束（hub.ts）；
// - /ws/term?cwd=<工作区>&shell=<id>&cols=<列>&rows=<行>：一条 WebSocket 是一个终端（node-pty 起的伪终端，见 terminal.ts、web.md 4.6）。
//
// 鉴权：默认只听 127.0.0.1；只认 Host 是本服务的请求（DNS rebinding）。令牌不放 Cookie：Cookie 只按主机隔离、不按端口，
// 会被浏览器发给本机任何端口上的服务（例如克隆来的仓库起的 dev server）。页面从 ?token= 取出令牌存进 localStorage
// （按 origin 隔离，含端口），之后 /api 带 Authorization: Bearer，/ws 用 WebSocket 子协议 "jade" 加 "bearer.<令牌>"
// （浏览器的 WebSocket 设不了请求头）。/ws、/api 还要 Origin 是本服务；/api 只收 application/json。
// 配了 remoteOrigin 时另外认那一个 https 来源（反向代理转进来的，docs/design/remote.md 第 4 节）：按 Host 分本机和远程，
// 本机令牌只在本机来源上有效，设备令牌（devices.ts）只在远程来源上有效，远程时少给几项能力。
// 局域网直连（lan.ts，remote.md 4.5）另外听一个局域网地址：从那里来的都算远程，只认那个地址的 Host。
// 静态文件（界面、插件的 client.js）不要令牌，里面没有用户的数据；Cross-Origin-Resource-Policy 不许别的网站把它们当脚本、图片加载

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import { gzip as gzipCb } from "node:zlib";
import type { ClientPageManifest } from "@uncarved/jade-api";
import type { WebSocket } from "ws";
import type { Devices } from "./devices.ts";
import { browse, isUnsafeHostPath, listDir, openFile, readImage, readText } from "./files.ts";
import { Hub } from "./hub.ts";
import { type LanChoice, type LanSetting, lanChoices, netOf } from "./lan.ts";
import { openTerminal, type TerminalHandle } from "./terminal.ts";
import { WebSocketServer } from "./vendor.ts";
import { MAX_UPLOAD, saveUpload, UploadTooLarge } from "./uploads.ts";

const gzip = promisify(gzipCb);

/** /api 的请求体最大这么大 */
const MAX_BODY = 1024 * 1024;
/** 收完一个请求最多等多久：Node 默认 5 分钟，用慢的网传大文件会断在一半 */
const REQUEST_MS = 60 * 60_000;
/** 除了传文件，请求体要在这么久以内收完：不然没配对的也能慢慢发，把局域网的连接数占满 */
const BODY_MS = 60_000;
/** 隔这么久看一次连着的设备还在不在 devices.json 里 */
const DEVICE_CHECK_MS = 5_000;
/** 还没配对的设备能发的请求体最大这么大 */
const MAX_PAIR_BODY = 4 * 1024;
/** 只有本机能用的：在电脑上打开程序、另一个端口上的预览、管理设备 */
const LOCAL_ONLY = new Set(["openFile", "previewUrl", "remote", "remoteCode", "remoteCancelCode", "remoteDecide", "remoteRevoke", "remoteLan"]);
/** 隔这么久看一次局域网的地址变了没有 */
const LAN_CHECK_MS = 10_000;
/** 局域网那边最多同时这么多连接 */
const LAN_CONNECTIONS = 200;
/** 单个 webui 进程最多同时挂起的 jade --desktop 子进程数 */
const MAX_CHILDREN = 32;
/** 单个 webui 进程最多同时开着的终端数 */
const MAX_TERMINALS = 32;
/** 终端断连后（如刷新页面）服务端保留 PTY 等待重连的宽限时间 */
const DEFAULT_TERM_DETACH_MS = 60_000;
/** 远程的终端断开后留更久：手机锁屏、切到别的应用时连接就断了 */
const REMOTE_TERM_DETACH_MS = 10 * 60_000;
/** 每个终端保留用于重连恢复的最近输出字符数（约 256 KB） */
const TERM_HISTORY_CHARS = 256 * 1024;
const TERM_ID_RE = /^[a-f0-9]{16,32}$/i;
/** 终端的 ws 发送缓冲区高水位：超过时暂停 PTY */
const WS_HIGH_WATER = 4 * 1024 * 1024;
/** 预热的首个工作区子进程在浏览器一直没连上时，这么久后自动释放 */
const DEFAULT_PREWARM_IDLE_MS = 15_000;
/** 终端的输出攒这么久、这么多个字符发一次；停了一会儿之后来的第一块马上发，打字的回显不晚 */
const TERM_FLUSH_MS = 10;
const TERM_FLUSH_CHARS = 32 * 1024;
/** 输出历史里小块并成这么大一块 */
const RING_CHUNK = 4 * 1024;
/** 隔这么久 ping 一次终端的页面，连着这么多次没有回应就当断了（同 hub.ts）：手机没了网络时 TCP 自己很久才发现，那时输出一直压着、shell 停住 */
const TERM_PING_MS = 30_000;
const TERM_MAX_MISSED = 2;
/** 静态资源 / 插件 client / 给别的设备的 /api 结果超过这么大才做 gzip 压缩 */
const MIN_GZIP_BYTES = 1024;
/** 静态资源内存缓存上限（按真实路径） */
const MAX_ASSET_CACHE = 128;
/** 留着最近这么多版界面的文件（一版约 1 MB，见 keepAssets） */
const MAX_KEPT_UI = 4;
/** 插件 id 的形状：同 src/manifest.ts 的 ID（插件不 import src，这里抄一份）。每段以字母数字开头，所以不会有 . / .. 段 */
const PLUGIN_ID_RE = /^[a-z0-9][\w.-]*(\/[a-z0-9][\w.-]*)*$/i;

const normCwd = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
const isCompressible = (type: string) => type.startsWith("text/") || type.startsWith("application/json") || type.startsWith("image/svg+xml");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
};

export interface Api {
  [method: string]: (params: Record<string, unknown>) => Promise<unknown> | unknown;
}

/** 带浏览器一半（plugin.json 的 "client"）的已激活插件（不含项目层，web.md 6.1） */
export interface ClientPlugin {
  id: string;
  layer: "bundled" | "user";
  dir: string;
  client: string;
  pages?: readonly ClientPageManifest[];
  replaces?: readonly string[];
}

export interface WebServerOptions {
  /** 界面的构建产物所在的目录（有 web.html） */
  ui: string;
  /** 宿主能力，/api/<方法> */
  api: Api;
  /** 起一个 jade --desktop 的命令（node 和参数） */
  jade: { command: string; args: string[] };
  /** 要提供给页面的插件浏览器模块（/plugins/<id>/client.js） */
  plugins?: readonly ClientPlugin[];
  /** 由桌面版壳启动时为 true：CSP 的 connect-src 放行 Tauri 的 IPC 和桌面版自己的更新检查（GitHub 的 API） */
  shell?: boolean;
  /** HTML 预览服务（preview.ts）的端口：CSP 的 frame-src 只放行它 */
  previewPort?: number;
  /** 启动时已知的第一个工作区：提前预热它的 jade --desktop，和浏览器加载首屏并行（docs/performance-optimization.md 8.3） */
  prewarm?: string;
  /** 预热子进程无人认领时的存活时长（毫秒，默认 15s） */
  prewarmIdleMs?: number;
  /** 页面都断了、jade 也没有事在做时，留它多久（毫秒，默认 60s，hub.ts） */
  idleMs?: number;
  /** 终端 WebSocket 断开后保留 PTY 等待重连的时长（毫秒，默认 60s） */
  termDetachMs?: number;
  /** 测试用：请求体最多收多久（传文件的不算） */
  bodyMs?: number;
  /** 测试用：隔多久看一次连着的设备有没有被别的 jade --web 撤销 */
  deviceCheckMs?: number;
  /** 测试用：隔多久 ping 一次终端的页面 */
  termPingMs?: number;
  /**
   * 记着的主题（web.json 里 prefs 的 theme）：给页面时写在 <html data-saved-theme> 上，theme.js 和 prefs.ts 先照它，
   * 不照这个 origin 的 localStorage（换了端口就是空的，别的窗口改过就是旧的），启动画面的底色不会先错再变
   */
  pageTheme?: () => Promise<unknown>;
  /** 从别的设备用：配对过的设备，经反向代理的那一个来源（origin），局域网直连（lan） */
  remote?: {
    devices: Devices;
    origin?: string;
    /** 远程能不能开终端 */
    terminal?: boolean;
    lan?: { load(): Promise<LanSetting>; save(v: LanSetting): Promise<void>; /** 测试用 */ choices?: () => Promise<LanChoice[]>; /** 测试用 */ checkMs?: number };
  };
  /** 页面传上来的文件存在哪（uploads.ts）；没有时不收 */
  uploads?: string;
  /** 配了远程但配置不对：给设置页看的原因 */
  remoteProblem?: string;
  /** 测试用：替换终端启动实现 */
  openTerminal?: typeof openTerminal;
  port: number;
}

export interface WebServer {
  /** 带令牌的网址：第一次打开它 */
  url: string;
  port: number;
  /** 远程开起来了没有：端口被占、换了别的端口时没有（代理转到的不是它） */
  remote: boolean;
  close(): Promise<void>;
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string") throw new Error(`${name} must be a string`);
  return v;
};

/** 界面的宿主能力里和文件有关的几项（其余的由 index.ts 加上） */
export const fileApi: Api = {
  listDir: (p) => listDir(str(p.cwd, "cwd"), str(p.path, "path"), p.checkIgnored === true),
  readText: (p) => readText(str(p.cwd, "cwd"), str(p.path, "path")),
  browse: (p) => browse(typeof p.path === "string" ? p.path : undefined),
  openFile: (p) => openFile(str(p.cwd, "cwd"), str(p.path, "path")),
};

/** Authorization: Bearer <令牌> */
function bearerOf(req: IncomingMessage): string | undefined {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
  return m?.[1];
}

/** WebSocket 子协议里的 bearer.<令牌>（页面同时给 "jade"，服务回 "jade"） */
function wsTokenOf(req: IncomingMessage): string | undefined {
  for (const p of (req.headers["sec-websocket-protocol"] ?? "").split(",")) {
    const t = p.trim();
    if (t.startsWith("bearer.")) return t.slice("bearer.".length);
  }
  return undefined;
}

function same(a: string | undefined, b: string): boolean {
  if (a === undefined) return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

const isWithin = (root: string, full: string): boolean => {
  const rel = path.relative(root, full);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** remote：远程来源的 WebSocket 地址，这时没有预览，也没有 Tauri */
function securityHeaders(res: ServerResponse, port: number, shell: boolean, previewPort?: number, remote?: string): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self'",
      // Solid 写 style 属性，启动画面有内联的 <style>
      "style-src 'self' 'unsafe-inline'",
      // 不直接加载外网图片：对话里的远程图片改成了链接，右栏 Markdown 预览的经 /api/remoteImage 读成 blob:
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      // 在桌面版的窗口里还有：Tauri 的 IPC（ipc:、http://ipc.localhost），桌面版自己的更新检查（GitHub 的 API）
      remote ? `connect-src 'self' ${remote}` : `connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port}${shell ? " ipc: http://ipc.localhost https://api.github.com" : ""}`,
      // 右栏的 HTML 预览：127.0.0.1 上另一个端口的只读服务（preview.ts），iframe 带 sandbox
      previewPort && !remote ? `frame-src http://127.0.0.1:${previewPort}` : "frame-src 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
  );
}

/** 写进 data-saved-theme 的主题名：system、light、dark 或插件的主题 id，不会带引号、尖括号 */
const SAVED_THEME_RE = /^[\w./-]{1,64}$/;

function send(res: ServerResponse, status: number, body: string | Buffer, type = "text/plain; charset=utf-8", extra?: Record<string, string>): void {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", ...extra });
  res.end(body);
}

const takesGzip = (req: IncomingMessage) => /\bgzip\b/i.test(String(req.headers["accept-encoding"] ?? ""));
/** 内容的摘要：ETag、网址里的版本 */
const hashOf = (b: Buffer) => createHash("sha256").update(b).digest("base64url").slice(0, 16);

class PayloadTooLargeError extends Error {
  constructor() {
    super("request too large");
  }
}

async function readBody(req: IncomingMessage, max = MAX_BODY): Promise<string> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max) throw new PayloadTooLargeError();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > max) throw new PayloadTooLargeError();
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

interface TerminalSession {
  readonly id: string;
  readonly cwdKey: string;
  /** 最后接着它的远程设备：撤销时一起结束 */
  device?: string | undefined;
  handle: TerminalHandle;
  /** 最近的输出，分块存（满了从头整块丢），重连时拼起来重放：不在每次输出时复制整段历史 */
  ring: string[];
  ringLen: number;
  /** 从开始到现在一共输出了多少个字符：页面断开后带着它收到了哪，只补后面的 */
  total: number;
  /** 接着的页面怎么收：binary 是输出用二进制帧（页面说了它认识）；held 是攒着还没发的，lastSent 是上次发的时间 */
  out?: { binary: boolean; held: string; lastSent: number; timer?: ReturnType<typeof setTimeout> };
  ws?: WebSocket;
  pauseTimer?: ReturnType<typeof setInterval>;
  detachTimer?: ReturnType<typeof setTimeout>;
  exited: boolean;
  exitCode: number | null;
  destroyed: boolean;
  destroy(): void;
}

/** 记下终端的一段输出：超过 TERM_HISTORY_CHARS 时从头整块丢（最后一块总留着） */
function pushRing(session: TerminalSession, data: string): void {
  // 小块接在上一块后面：一次几个字符的输出多了，从头丢的时候不用一块一块地挪
  const last = session.ring.length - 1;
  if (last >= 0 && session.ring[last]!.length + data.length <= RING_CHUNK) session.ring[last] += data;
  else session.ring.push(data);
  session.ringLen += data.length;
  session.total += data.length;
  while (session.ring.length > 1 && session.ringLen - session.ring[0]!.length >= TERM_HISTORY_CHARS) session.ringLen -= session.ring.shift()!.length;
}

/** 重放用的最近输出：最多 TERM_HISTORY_CHARS 个字符，不从一个代理对中间切开 */
function ringText(session: TerminalSession): string {
  let text = session.ring.join("");
  if (text.length > TERM_HISTORY_CHARS) {
    let from = text.length - TERM_HISTORY_CHARS;
    const c = text.charCodeAt(from);
    if (c >= 0xdc00 && c <= 0xdfff) from++;
    text = text.slice(from);
  }
  return text;
}

/** 页面收到了第 after 个字符：之后的输出。不在历史里了（或者对不上）时 undefined，要整个重放 */
function ringAfter(session: TerminalSession, after: number | undefined): string | undefined {
  if (after === undefined || after > session.total || session.total - after > Math.min(session.ringLen, TERM_HISTORY_CHARS)) return undefined;
  return after === session.total ? "" : session.ring.join("").slice(after - session.total);
}

/** 发终端的输出：攒一会儿的合成一条（flush 是马上全发出去） */
function sendTerm(session: TerminalSession, data: string, flush = false): void {
  const { ws, out } = session;
  if (!ws || !out || ws.readyState !== ws.OPEN) return;
  out.held += data;
  if (!flush && out.held.length < TERM_FLUSH_CHARS && Date.now() - out.lastSent < TERM_FLUSH_MS) {
    out.timer ??= setTimeout(() => sendTerm(session, "", true), TERM_FLUSH_MS);
    return;
  }
  clearTimeout(out.timer);
  out.timer = undefined;
  let text = out.held;
  out.held = "";
  // 一个字（代理对）只到了前一半：留着和后一半一起发，单独的一半编不成 UTF-8
  const c = text.charCodeAt(text.length - 1);
  if (!session.exited && c >= 0xd800 && c <= 0xdbff) {
    out.held = text.slice(-1);
    text = text.slice(0, -1);
  }
  if (!text) return;
  out.lastSent = Date.now();
  // 二进制帧整个是输出的 UTF-8：写成 JSON 时每个 ESC 是六个字节
  if (out.binary) ws.send(Buffer.from(text, "utf8"));
  else ws.send(JSON.stringify({ type: "data", data: text }));
}

/** 页面怎么接终端：after 是它的屏幕上已经有到第几个字符的输出（从网址来） */
interface TermClient {
  device?: string;
  binary: boolean;
  after?: number;
  pingMs: number;
}

/** 将一条 WebSocket 绑定到某个终端会话（新建或重连）：支持输出环形缓冲重放与刷新重连 */
function attachTermSocket(session: TerminalSession, ws: WebSocket, reattached: boolean, detachMs: number, client: TermClient): void {
  if (session.detachTimer) {
    clearTimeout(session.detachTimer);
    session.detachTimer = undefined;
  }
  const prevWs = session.ws;
  if (prevWs && prevWs !== ws) {
    session.ws = undefined;
    try {
      prevWs.close(1000, "reattached elsewhere");
    } catch {}
  }
  if (session.pauseTimer) {
    clearInterval(session.pauseTimer);
    session.pauseTimer = undefined;
    session.handle.resume();
  }
  session.ws = ws;
  session.device = client.device;
  clearTimeout(session.out?.timer);
  session.out = { binary: client.binary, held: "", lastSent: 0 };
  const send = (message: object) => {
    if (!session.destroyed && session.ws === ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  };
  // 重连：页面的屏幕还在、错过的都还记着时只补后面的，否则重放最近的输出。
  // 新开的终端在挂上之前（openTerminal 里同步）就有的输出照常当 data 发
  const missed = reattached ? ringAfter(session, client.after) : ringText(session);
  // at：接下来的第一个字符是第几个，页面从它数起（只给认识它的页面）
  send({ type: "ready", id: session.id, reattached, ...(client.binary ? { at: session.total - (missed ?? ringText(session)).length } : {}) });
  if (missed === undefined) send({ type: "replay", data: ringText(session) });
  else if (missed) sendTerm(session, missed, true);
  if (session.exited) {
    send({ type: "exit", code: session.exitCode });
    session.destroy();
    ws.close();
    return;
  }

  let unanswered = 0;
  const pinger = setInterval(() => {
    if (unanswered++ >= TERM_MAX_MISSED) return ws.terminate();
    try {
      ws.ping();
    } catch {}
  }, client.pingMs);
  pinger.unref?.();
  ws.on("pong", () => {
    unanswered = 0;
  });

  const detach = () => {
    clearInterval(pinger);
    if (session.ws !== ws) return;
    session.ws = undefined;
    clearTimeout(session.out?.timer);
    session.out = undefined;
    if (session.pauseTimer) {
      clearInterval(session.pauseTimer);
      session.pauseTimer = undefined;
      session.handle.resume();
    }
    if (session.destroyed) return;
    if (session.exited || detachMs <= 0) {
      session.destroy();
      return;
    }
    session.detachTimer = setTimeout(() => {
      if (!session.ws) session.destroy();
    }, detachMs);
    session.detachTimer.unref?.();
  };

  ws.on("message", (raw, binary) => {
    unanswered = 0;
    if (binary || session.destroyed || session.ws !== ws) return;
    let msg: { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown };
    try {
      msg = JSON.parse(raw.toString()) as typeof msg;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ping") send({ type: "pong" });
    else if (msg.type === "data" && typeof msg.data === "string") session.handle.write(msg.data);
    else if (msg.type === "resize" && typeof msg.cols === "number" && typeof msg.rows === "number" && Number.isFinite(msg.cols) && Number.isFinite(msg.rows)) {
      session.handle.resize(Math.round(msg.cols), Math.round(msg.rows));
    } else if (msg.type === "close") {
      // 用户主动关掉终端 tab：立即结束 PTY，不等重连宽限期
      session.destroy();
      ws.close();
    }
  });
  ws.on("error", () => {
    ws.terminate();
    detach();
  });
  ws.on("close", detach);
}

/** 一个终端接在一条 WebSocket 上：有可匹配的 id 时重连并重放屏幕，否则新起 shell */
function pipeTerm(
  ws: WebSocket,
  o: { cwd: string; shell: string; cols: number; rows: number; id?: string },
  terms: Map<string, TerminalSession>,
  detachMs: number,
  openTermImpl: typeof openTerminal,
  client: TermClient,
): void {
  const cwdKey = normCwd(o.cwd);
  if (o.id) {
    const existing = terms.get(o.id);
    if (existing && !existing.destroyed && existing.cwdKey === cwdKey) {
      existing.handle.resize(o.cols, o.rows);
      attachTermSocket(existing, ws, true, detachMs, client);
      return;
    }
  }
  const id = randomBytes(16).toString("hex");
  // 先建好会话再起终端：openTermImpl 里同步来的输出、退出也记得住（handle 起好后再填）
  const session: TerminalSession = {
    id,
    cwdKey,
    handle: undefined as unknown as TerminalHandle,
    ring: [],
    ringLen: 0,
    total: 0,
    exited: false,
    exitCode: null,
    destroyed: false,
    destroy() {
      if (session.destroyed) return;
      session.destroyed = true;
      if (session.pauseTimer) {
        clearInterval(session.pauseTimer);
        session.pauseTimer = undefined;
      }
      if (session.detachTimer) {
        clearTimeout(session.detachTimer);
        session.detachTimer = undefined;
      }
      clearTimeout(session.out?.timer);
      terms.delete(id);
      session.handle?.close();
    },
  };
  const opened = openTermImpl(o, {
    data: (data) => {
      if (session.destroyed) return;
      pushRing(session, data);
      const cur = session.ws;
      if (cur && cur.readyState === cur.OPEN) {
        sendTerm(session, data);
        if (!session.pauseTimer && cur.bufferedAmount > WS_HIGH_WATER) {
          session.handle.pause();
          session.pauseTimer = setInterval(() => {
            if (!session.ws || session.ws.readyState !== session.ws.OPEN || session.ws.bufferedAmount < WS_HIGH_WATER / 2) {
              if (session.pauseTimer) {
                clearInterval(session.pauseTimer);
                session.pauseTimer = undefined;
              }
              session.handle.resume();
            }
          }, 50);
          session.pauseTimer.unref?.();
        }
      }
    },
    exit: (code) => {
      if (session.destroyed) return;
      session.exited = true;
      session.exitCode = code;
      const cur = session.ws;
      if (cur && cur.readyState === cur.OPEN) {
        // 攒着的先发完
        sendTerm(session, "", true);
        cur.send(JSON.stringify({ type: "exit", code }));
        session.destroy();
        cur.close();
      }
    },
  });
  if (!opened.ok) {
    session.destroyed = true;
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "error", message: opened.error }));
    ws.close();
    return;
  }
  session.handle = opened.term;
  terms.set(id, session);
  attachTermSocket(session, ws, false, detachMs, client);
}

export async function startWebServer(o: WebServerOptions): Promise<WebServer> {
  const token = randomBytes(16).toString("hex");
  /** 工作区（normCwd）→ 它的 jade */
  const hubs = new Map<string, Hub>();
  const terms = new Map<string, TerminalSession>();
  const termDetachMs = Math.max(0, o.termDetachMs ?? DEFAULT_TERM_DETACH_MS);
  const openTermImpl = o.openTerminal ?? openTerminal;
  /** 关掉终端 tab 时它的连接断着，发不了 {"type":"close"}：按 id 结束。已经没有了也算成功 */
  const closeTerm = (p: Record<string, unknown>): null => {
    const session = typeof p.id === "string" ? terms.get(p.id) : undefined;
    const ws = session?.ws;
    session?.destroy();
    ws?.close(1000, "closed");
    return null;
  };
  const shell = o.shell === true;
  const previewPort = o.previewPort;
  let port = 0;
  let hosts = new Set<string>();
  let allowedOrigins = new Set<string>();
  const initPort = (p: number) => {
    port = p;
    hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, ...(port === 80 ? ["127.0.0.1", "localhost"] : [])]);
    allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, ...(port === 80 ? ["http://127.0.0.1", "http://localhost"] : [])]);
  };
  const uiRoot = path.resolve(o.ui);
  const realUiRoot = await realpath(uiRoot).catch(() => uiRoot);
  // 只放行 bundled 和 user 的插件，且 client 路径不能出插件目录（web.md 6.1、W7）
  const pluginEntries: { id: string; layer: "bundled" | "user"; dir: string; file: string; url: string; pages?: readonly ClientPageManifest[]; replaces?: readonly string[] }[] = [];
  const pluginByUrl = new Map<string, (typeof pluginEntries)[number]>();
  for (const p of o.plugins ?? []) {
    if (p.layer !== "bundled" && p.layer !== "user") continue;
    if (!PLUGIN_ID_RE.test(p.id)) continue;
    const dir = path.resolve(p.dir);
    const file = path.resolve(dir, p.client);
    const rel = path.relative(dir, file);
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    const url = `/plugins/${p.id}/client.js`;
    const entry = {
      id: p.id,
      layer: p.layer,
      dir,
      file,
      url,
      ...(p.pages?.length ? { pages: p.pages } : {}),
      ...(p.replaces?.length ? { replaces: [...p.replaces] } : {}),
    };
    const existingIdx = pluginEntries.findIndex((e) => e.url === url);
    if (existingIdx !== -1) pluginEntries[existingIdx] = entry;
    else pluginEntries.push(entry);
    pluginByUrl.set(url, entry);
  }
  const remoteOrigin = o.remote?.origin;
  const remoteHost = remoteOrigin === undefined ? undefined : new URL(remoteOrigin).host;
  /** 听着配置的端口：被占了换了别的时，代理、别的设备记着的网址都连不到这里，两种远程都不开 */
  let portOk = true;
  const proxyUp = () => o.remote !== undefined && remoteOrigin !== undefined && portOk;
  /** 设备 → 它开着的连接：撤销时马上断开 */
  const deviceSockets = new Map<string, Set<WebSocket>>();
  /** 正在传的文件 → 哪个设备传的（本机的是 "local"） */
  const uploading = new Map<IncomingMessage, string>();

  /** 断开一个撤销了的设备：它的终端不留着等重连，没传完的文件不收了 */
  const cutOff = (id: string) => {
    for (const ws of deviceSockets.get(id) ?? []) ws.terminate();
    for (const t of [...terms.values()]) if (t.device === id) t.destroy();
    for (const [req, who] of uploading) if (who === id) req.destroy();
  };

  let closing = false;
  /** 局域网那边听着的；host 是 "地址:端口" */
  let lan: { server: Server; host: string; iface: string; address: string; sockets: Set<Socket> } | undefined;
  let lanSetting: LanSetting = { on: false };
  let lanProblem: string | undefined;

  /** 从哪边来的、是谁：Host 不认识是 undefined；who 是 undefined 时令牌不对。viaLan 看从哪个地址接进来的，不看它自己说的 */
  type Caller = { remote: boolean; lan: boolean; origin?: string; who?: string };
  const callerOf = (req: IncomingMessage, given: string | undefined, viaLan: boolean): Caller | undefined => {
    const host = (req.headers.host ?? "").toLowerCase();
    if (!viaLan && hosts.has(host)) return { remote: false, lan: false, ...(same(given, token) ? { who: "local" } : {}) };
    const origin = viaLan ? (lan && host === lan.host ? `http://${host}` : undefined) : proxyUp() && host === remoteHost ? remoteOrigin : undefined;
    if (origin === undefined) return undefined;
    const device = o.remote!.devices.check(given, viaLan);
    return { remote: true, lan: viaLan, origin, ...(device ? { who: device.id } : {}) };
  };
  const originOk = (origin: string | undefined, c: Caller) => origin !== undefined && (c.remote ? origin.toLowerCase() === c.origin : allowedOrigins.has(origin.toLowerCase()));

  const devices = (): Devices => {
    if (!o.remote || (!proxyUp() && !lan)) throw new Error("remote access is not on");
    return o.remote.devices;
  };
  const choices = async () => (await (o.remote?.lan?.choices ?? lanChoices)().catch(() => [])) as LanChoice[];
  const closeLan = () => {
    const cur = lan;
    lan = undefined;
    cur?.server.close();
    cur?.server.closeAllConnections();
    for (const s of cur?.sockets ?? []) s.destroy();
  };
  /** 照开关和现在的网络开、关、换地址；一个一个来 */
  let lanWork: Promise<void> = Promise.resolve();
  const syncLan = () =>
    (lanWork = lanWork.then(async () => {
      lanProblem = undefined;
      if (closing || !lanSetting.on) return closeLan();
      if (!portOk) {
        lanProblem = "port";
        return closeLan();
      }
      const list = await choices();
      const at = list.find((c) => c.iface === lanSetting.iface);
      // 换了网络（带到别处的 Wi-Fi）：不加密，不自动对那里的人开放，要用户再开一次
      if (!at || netOf(at.address) !== lanSetting.net) {
        lanProblem = at || list.length ? "network" : "none";
        return closeLan();
      }
      if (lan?.address === at.address) return;
      closeLan();
      const side = createServer({ requestTimeout: REQUEST_MS }, (req, res) => respond(req, res, true));
      const open = new Set<Socket>();
      side.maxConnections = LAN_CONNECTIONS;
      side.on("connection", (socket: Socket) => {
        open.add(socket);
        socket.once("close", () => open.delete(socket));
      });
      side.on("upgrade", (req, socket, head) => upgrade(req, socket, head, true));
      try {
        await new Promise<void>((done, fail) => {
          side.once("error", fail);
          side.listen(port, at.address, () => {
            side.off("error", fail);
            done();
          });
        });
        side.on("error", () => {});
        if (closing) return void side.close();
        lan = { server: side, host: port === 80 ? at.address : `${at.address}:${port}`, iface: at.iface, address: at.address, sockets: open };
      } catch (e) {
        lanProblem = e instanceof Error ? e.message : String(e);
      }
    }));

  const status = async () => {
    const up = proxyUp() || lan !== undefined;
    const codeExpires = o.remote?.devices.codeExpires();
    return {
      port,
      portOk,
      up: proxyUp(),
      ...(remoteOrigin !== undefined ? { origin: remoteOrigin } : {}),
      ...(o.remoteProblem !== undefined ? { problem: o.remoteProblem } : {}),
      ...(o.remote?.lan
        ? { lan: { on: lanSetting.on, ...(lan ? { origin: `http://${lan.host}`, iface: lan.iface } : {}), ...(lanProblem !== undefined ? { problem: lanProblem } : {}), choices: await choices() } }
        : {}),
      ...(codeExpires !== undefined ? { codeExpires } : {}),
      // 都没开时也列：丢了的设备要能马上移除，不然以后再打开它又能用
      devices: o.remote ? o.remote.devices.list().map((d) => ({ ...d, online: Boolean(deviceSockets.get(d.id)?.size) })) : [],
      requests: up ? devices().requests() : [],
    };
  };
  /** 开关一个一个来：后点的"关"不能被先点的"开"（在等网卡列表）盖掉 */
  let lanSwitch: Promise<unknown> = Promise.resolve();
  const setLan = async (store: { save(v: LanSetting): Promise<void> }, p: Record<string, unknown>) => {
    let next: LanSetting = { ...lanSetting, on: false };
    if (p.on === true) {
      const list = await choices();
      const at = typeof p.iface === "string" ? list.find((c) => c.iface === p.iface) : list[0];
      if (!at) throw new Error("this computer is not in a local network");
      next = { on: true, iface: at.iface, net: netOf(at.address) };
    }
    await store.save(next);
    lanSetting = next;
    await syncLan();
  };
  const remoteApi: Api = {
    /** 设置页要的全部：两种办法各自开没开、没开的原因、设备、等着批准的申请 */
    remote: status,
    remoteLan: async (p) => {
      const store = o.remote?.lan;
      if (!store) throw new Error("remote access is not available");
      const mine = lanSwitch.then(() => setLan(store, p));
      lanSwitch = mine.catch(() => {});
      await mine;
      return status();
    },
    remoteCode: (p) => {
      const origin = p.lan === true ? lan && `http://${lan.host}` : proxyUp() ? remoteOrigin : undefined;
      if (origin === undefined) throw new Error("remote access is not on");
      const { code, expiresAt } = devices().newCode(p.lan === true);
      // 码在 # 后面：浏览器不把它发给代理，不会进日志
      return { url: `${origin}/#pair=${code}`, expiresAt };
    },
    remoteCancelCode: () => devices().cancelCode(),
    remoteDecide: (p) => devices().decide(str(p.id, "id"), p.approve === true),
    remoteRevoke: (p) => {
      const id = str(p.id, "id");
      if (!o.remote) throw new Error("remote access is not available");
      try {
        return o.remote.devices.revoke(id);
      } finally {
        // 没写成时报错、它还在列表里，但是开着的连接照样断开
        cutOff(id);
      }
    },
  };
  /** 还没配对的设备能调的，只在远程来源上 */
  const pairApi: Record<string, (p: Record<string, unknown>, viaLan: boolean) => unknown> = {
    "pair/claim": (p, viaLan) => ({ token: devices().claim(p.code, p.name, viaLan) ?? null }),
    "pair/request": (p, viaLan) => devices().request(p.token, p.name, viaLan) ?? null,
    "pair/outcome": (p, viaLan) => devices().outcome(p.token, viaLan),
  };

  const api: Api = {
    plugins: () => pluginEntries.map(({ id, layer, url, pages, replaces }) => ({ id, layer, url, ...(pages ? { pages } : {}), ...(replaces ? { replaces } : {}) })),
    ...o.api,
    ...remoteApi,
  };


  const assetCache = new Map<string, { mtimeMs: number; size: number; etag: string; raw: Buffer; gz?: Buffer }>();
  /**
   * 给出去的每一版页面的 assets/（文件名 → 内容），新的在前。右栏、设置、终端用到时才加载，而后台升级、重新构建会把
   * 磁盘上的旧文件换掉：不留着的话，开着的页面第一次点开右栏时拿到 404，要重开窗口才好
   */
  const keptUi: Map<string, Buffer>[] = [];
  async function keepAssets(): Promise<void> {
    const dir = path.join(realUiRoot, "assets");
    const files = new Map<string, Buffer>();
    const names = await readdir(dir).catch(() => [] as string[]);
    await Promise.all(names.map(async (n) => void (await readFile(path.join(dir, n)).then((b) => files.set(n, b), () => {}))));
    // 正在升级、重新构建，新文件还没写好：别把旧的挤掉，下次给页面时再看
    if (!files.size) return void (keptFor = "");
    keptUi.unshift(files);
    keptUi.length = Math.min(keptUi.length, MAX_KEPT_UI);
  }
  /** 写好主题、压缩过的页面（只留最近的一份）：文件和主题没变时不用再做一遍 */
  let pageCache: { key: string; raw: Buffer; gz: Buffer } | undefined;
  /** assets/ 留到了哪一版 web.html */
  let keptFor = "";
  /**
   * 给页面：写上记着的主题；theme.js 挡着第一帧，网址带上它的摘要，就能像 assets/ 一样一直缓存，刷新时不用再等一个来回
   */
  async function sendPage(req: IncomingMessage, res: ServerResponse, file: string): Promise<void> {
    const wanted = await o.pageTheme?.().catch(() => undefined);
    const theme = typeof wanted === "string" && SAVED_THEME_RE.test(wanted) ? wanted : "";
    const script = path.join(realUiRoot, "theme.js");
    const [info, js] = await Promise.all([stat(file).catch(() => undefined), stat(script).catch(() => undefined)]);
    if (!info?.isFile()) return send(res, 404, "not found");
    const version = `${info.mtimeMs}:${info.size}`;
    if (keptFor !== version) {
      keptFor = version;
      await keepAssets();
    }
    const key = [theme, info.mtimeMs, info.size, js?.mtimeMs, js?.size].join(":");
    if (pageCache?.key !== key) {
      let html = await readFile(file, "utf8");
      if (theme) html = html.replace(/<html\b/i, `<html data-saved-theme="${theme}"`);
      const code = js ? await readFile(script).catch(() => undefined) : undefined;
      if (code) html = html.replace('src="/theme.js"', `src="/theme.js?v=${hashOf(code)}"`);
      const raw = Buffer.from(html, "utf8");
      pageCache = { key, raw, gz: await gzip(raw, { level: 6 }) };
    }
    // 页面本身不缓存，jade 更新后马上用新的界面
    const headers: Record<string, string> = { "Cache-Control": "no-store", Vary: "Accept-Encoding" };
    const zip = pageCache.raw.length >= MIN_GZIP_BYTES && takesGzip(req);
    if (zip) headers["Content-Encoding"] = "gzip";
    const body = zip ? pageCache.gz : pageCache.raw;
    headers["Content-Length"] = String(body.length);
    res.writeHead(200, { "Content-Type": MIME[".html"]!, ...headers });
    res.end(req.method === "HEAD" ? undefined : body);
  }
  const matchesEtag = (header: string | undefined, etag: string): boolean => {
    if (!header) return false;
    return header
      .split(",")
      .map((s) => s.trim())
      .some((t) => t === "*" || t === etag || t === `W/${etag}`);
  };
  async function sendAsset(req: IncomingMessage, res: ServerResponse, realFile: string, contentType: string, cacheControl: string): Promise<void> {
    const info = await stat(realFile).catch(() => undefined);
    if (!info || !info.isFile()) return send(res, 404, "not found");
    let cached = assetCache.get(realFile);
    if (!cached || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
      const raw = await readFile(realFile);
      const etag = `"${hashOf(raw)}"`;
      let gz: Buffer | undefined;
      if (isCompressible(contentType) && raw.length >= MIN_GZIP_BYTES) {
        const compressed = await gzip(raw, { level: 6 });
        if (compressed.length < raw.length) gz = compressed;
      }
      cached = { mtimeMs: info.mtimeMs, size: info.size, etag, raw, ...(gz ? { gz } : {}) };
      if (assetCache.size >= MAX_ASSET_CACHE) assetCache.delete(assetCache.keys().next().value!);
      assetCache.set(realFile, cached);
    }
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
      Vary: "Accept-Encoding",
    };
    if (cacheControl !== "no-store") {
      headers.ETag = cached.etag;
      if (matchesEtag(req.headers["if-none-match"], cached.etag)) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
    }
    const body = takesGzip(req) && cached.gz ? cached.gz : cached.raw;
    if (body === cached.gz) headers["Content-Encoding"] = "gzip";
    headers["Content-Length"] = String(body.length);
    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : body);
  }

  async function servePluginClient(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const entry = pluginByUrl.get(pathname);
    if (!entry) return send(res, 404, "not found");
    // 解开符号链接后再检查是否仍在插件目录内
    const [realDir, realFile] = await Promise.all([realpath(entry.dir).catch(() => undefined), realpath(entry.file).catch(() => undefined)]);
    if (!realDir || !realFile) return send(res, 404, "not found");
    const rel = path.relative(realDir, realFile);
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return send(res, 404, "not found");
    // no-cache + ETag：浏览器缓存客户端模块并按 ETag 校验，未变时 304，升级后立即生效
    return sendAsset(req, res, realFile, "text/javascript; charset=utf-8", "private, no-cache");
  }

  async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string, version: string | null): Promise<void> {
    let decoded: string;
    try {
      decoded = pathname === "/" ? "web.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
    } catch {
      return send(res, 400, "bad request");
    }
    const full = path.resolve(uiRoot, decoded);
    if (!isWithin(uiRoot, full)) return send(res, 404, "not found");
    const realFull = await realpath(full).catch(() => undefined);
    // 磁盘上没有了的，看是不是以前给出去的页面的
    const name = /^assets\/([^/]+)$/.exec(decoded)?.[1];
    const kept = !realFull && name ? keptUi.find((u) => u.has(name))?.get(name) : undefined;
    if (kept) {
      res.writeHead(200, { "Content-Type": MIME[path.extname(name!).toLowerCase()] ?? "application/octet-stream", "Cache-Control": "private, max-age=31536000, immutable", "Content-Length": String(kept.length) });
      return void res.end(req.method === "HEAD" ? undefined : kept);
    }
    if (!realFull || !isWithin(realUiRoot, realFull)) return send(res, 404, "not found");
    const ext = path.extname(realFull).toLowerCase();
    const normRel = path.relative(realUiRoot, realFull).replaceAll("\\", "/");
    if (normRel === "web.html") return sendPage(req, res, realFull);
    // 带着摘要来的 theme.js（sendPage 写的网址）：内容对得上才让浏览器一直留着
    const versioned = normRel === "theme.js" && version !== null && version === (await readFile(realFull).then(hashOf, () => undefined));
    return sendAsset(
      req,
      res,
      realFull,
      MIME[ext] ?? "application/octet-stream",
      // 带哈希的资源可以缓存
      versioned || normRel.startsWith("assets/") ? "private, max-age=31536000, immutable" : "no-store",
    );
  }

  async function handle(req: IncomingMessage, res: ServerResponse, viaLan: boolean): Promise<void> {
    const caller = callerOf(req, bearerOf(req), viaLan);
    securityHeaders(res, port, shell, previewPort, caller?.origin?.replace(/^http/, "ws"));
    if (!caller) return send(res, 403, "wrong host");
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    } catch {
      return send(res, 400, "bad request");
    }
    // 带错令牌打开时直接说（页面自己从网址取令牌；对的就照常给页面）
    const given = url.searchParams.get("token");
    if (req.method === "GET" && url.pathname === "/" && given !== null && (caller.remote || !same(given, token))) {
      return send(res, 403, "wrong token: open the address that jade --web printed");
    }

    if (url.pathname.startsWith("/api/")) {
      const name = url.pathname.slice(5);
      const pairing = caller.remote && Object.hasOwn(pairApi, name);
      if (!caller.who && !pairing) return send(res, 401, caller.remote ? "this device is not paired" : "open the address that jade --web printed");
      if (req.method !== "POST") return send(res, 405, "POST only");
      const origin = req.headers.origin;
      // 远程的一定要带：浏览器的 POST 都带
      if ((origin !== undefined || caller.remote) && !originOk(origin, caller)) return send(res, 403, "wrong origin");
      const mediaType = (req.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
      if (name === "upload" && caller.who && o.uploads) {
        // 请求体就是文件本身，边收边写
        if (mediaType !== "application/octet-stream") return send(res, 415, "application/octet-stream only");
        const reply = (v: object) => send(res, 200, JSON.stringify(v), "application/json; charset=utf-8");
        uploading.set(req, caller.who);
        try {
          if (Number(req.headers["content-length"]) > MAX_UPLOAD) throw new UploadTooLarge(MAX_UPLOAD);
          return reply({ result: await saveUpload(o.uploads, url.searchParams.get("name") ?? "", req) });
        } catch (e) {
          if (e instanceof UploadTooLarge) return send(res, 413, e.message, "text/plain; charset=utf-8", { Connection: "close" });
          return res.destroyed ? undefined : reply({ error: e instanceof Error ? e.message : String(e) });
        } finally {
          uploading.delete(req);
        }
      }
      if (mediaType !== "application/json") return send(res, 415, "application/json only");
      if (caller.remote && LOCAL_ONLY.has(name)) return send(res, 403, "only on the computer that runs jade");
      // 远程不给终端：当作没有 shell，界面就没有它的入口
      const fn = pairing ? (p: Record<string, unknown>) => pairApi[name]!(p, caller.lan) : name === "closeTerm" && (!caller.remote || o.remote?.terminal) ? closeTerm : caller.remote && name === "shells" && !o.remote?.terminal ? () => [] : Object.hasOwn(api, name) ? api[name] : undefined;
      if (!fn) return send(res, 404, `no method ${name}`);
      let result: unknown;
      try {
        const params = JSON.parse((await readBody(req, pairing ? MAX_PAIR_BODY : MAX_BODY)) || "{}") as unknown;
        if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("params must be an object");
        result = await fn(params as Record<string, unknown>);
      } catch (e) {
        if (e instanceof PayloadTooLargeError) return send(res, 413, "request too large", "text/plain; charset=utf-8", { Connection: "close" });
        return send(res, 200, JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), "application/json; charset=utf-8");
      }
      // 给别的设备的压缩一下（同 WebSocket：本机的没有必要花这个时间）。配对的回复里是令牌，不压
      const reply = async (body: string | Buffer, type: string, extra?: Record<string, string>) => {
        if (!caller.remote || pairing || !isCompressible(type) || Buffer.byteLength(body) < MIN_GZIP_BYTES || !takesGzip(req)) return send(res, 200, body, type, extra);
        const small = await gzip(body);
        send(res, 200, small, type, { ...extra, "Content-Encoding": "gzip", Vary: "Accept-Encoding" });
      };
      // 二进制（图片）原样给，避免对 Buffer 再做整块拷贝
      const asBuf = (b: Uint8Array) => (Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength));
      // 字节可能是网上来的（/api/remoteImage 的 SVG）：万一被直接当文档打开，也不执行、不加载任何东西
      const inert = { "Content-Security-Policy": "default-src 'none'; sandbox" };
      if (result instanceof Uint8Array) return send(res, 200, asBuf(result), "application/octet-stream", inert);
      if (result && typeof result === "object" && "bytes" in result && (result as { bytes: unknown }).bytes instanceof Uint8Array) {
        const r = result as { bytes: Uint8Array; mediaType?: string };
        return reply(asBuf(r.bytes), r.mediaType ?? "application/octet-stream", inert);
      }
      return reply(JSON.stringify({ result: result ?? null }), "application/json; charset=utf-8");
    }
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "GET only");
    if (url.pathname.startsWith("/plugins/")) return servePluginClient(req, res, url.pathname);
    return serveStatic(req, res, url.pathname, url.searchParams.get("v"));
  }

  function respond(req: IncomingMessage, res: ServerResponse, viaLan: boolean): void {
    // 拒绝了的、不读请求体的也算：回复完了，没发完的请求体还占着连接
    const slow = setTimeout(() => {
      if (!req.complete && !uploading.has(req)) req.socket.destroy();
    }, o.bodyMs ?? BODY_MS);
    slow.unref?.();
    req.once("close", () => clearTimeout(slow));
    handle(req, res, viaLan).catch((e: unknown) => {
      if (!res.headersSent) send(res, 500, e instanceof Error ? e.message : String(e));
      else res.destroy();
    });
  }
  const server: Server = createServer({ requestTimeout: REQUEST_MS }, (req, res) => respond(req, res, false));

  // 全部连接，包括升级成 WebSocket 的：关服务时一起断掉（closeAllConnections 不管升级了的）
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  /** 哪些会话开着、在做什么，不管是哪个页面、在哪个工作区开的：变了就告诉全部页面，侧栏在每台设备上标得一样 */
  let openLine = "";
  const openNow = () => JSON.stringify({ jsonrpc: "2.0", method: "sessions/open", params: { sessions: [...hubs.values()].flatMap((h) => h.openSessions()) } });
  const tellOpen = () => {
    const line = openNow();
    if (line === openLine) return;
    openLine = line;
    for (const h of hubs.values()) h.announce(line);
  };

  /** 起一个工作区的 jade；起不来时抛错 */
  const startHub = (cwd: string, firstMs?: number): Hub => {
    const key = normCwd(cwd);
    const hub: Hub = new Hub({
      cwd,
      jade: o.jade,
      ...(o.idleMs !== undefined ? { idleMs: o.idleMs } : {}),
      ...(firstMs !== undefined ? { firstMs } : {}),
      onExit: () => {
        if (hubs.get(key) === hub) hubs.delete(key);
        tellOpen();
      },
      onOpen: tellOpen,
      onIndex: (line) => {
        for (const h of hubs.values()) if (h !== hub) h.announce(line);
      },
      onDelete: (sessions) => Promise.all([...hubs.values()].filter((h) => h !== hub).map((h) => h.release(sessions))),
    });
    hubs.set(key, hub);
    return hub;
  };
  /** 一条 /ws 接到工作区的 jade。它正在结束时等它退出再起新的：两个不能抢同一个会话；这期间页面发来的先收着 */
  const join = async (ws: WebSocket, cwd: string, received: () => number): Promise<void> => {
    const key = normCwd(cwd);
    let hub = hubs.get(key);
    const early: string[] = [];
    if (hub?.stopping) {
      const hold = (data: { toString(): string }, binary: boolean) => {
        if (!binary) early.push(data.toString());
      };
      const ignore = () => {};
      ws.on("message", hold);
      ws.on("error", ignore);
      while ((hub = hubs.get(key))?.stopping) {
        await hub.stop();
        // 强行结束也没等到它退出：不再等它
        if (hubs.get(key) === hub) hubs.delete(key);
      }
      ws.off("message", hold);
      ws.off("error", ignore);
      if (closing || ws.readyState !== ws.OPEN) return ws.close();
    }
    try {
      hub ??= startHub(cwd);
    } catch (e) {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ $exit: null, stderr: e instanceof Error ? e.message : String(e) }));
      ws.close();
      return;
    }
    hub.attach(ws, early, received);
    if (ws.readyState === ws.OPEN) ws.send(openNow());
  };
  // 子协议回 "jade"：页面给了子协议，服务一个不选的话浏览器会断开（令牌那一项不回，免得回显进响应头）
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024, perMessageDeflate: { threshold: 1024 }, handleProtocols: (protocols: Set<string>) => (protocols.has("jade") ? "jade" : false) });
  wss.on("error", () => {});
  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, viaLan: boolean): void {
    socket.on("error", () => {});
    const reject = (status: string) => {
      if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    };
    try {
      if (closing) return reject("503 Service Unavailable");
      const caller = callerOf(req, wsTokenOf(req), viaLan);
      if (!caller) return reject("403 Forbidden");
      if (!originOk(req.headers.origin, caller)) return reject("403 Forbidden");
      if (!caller.who) return reject("401 Unauthorized");
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      const isTerm = url.pathname === "/ws/term";
      if (!isTerm && url.pathname !== "/ws") return reject("400 Bad Request");
      if (isTerm && caller.remote && !o.remote?.terminal) return reject("403 Forbidden");
      const cwd = url.searchParams.get("cwd");
      if (!cwd || !path.isAbsolute(cwd) || isUnsafeHostPath(cwd)) return reject("400 Bad Request");
      let term: { shell: string; cols: number; rows: number; id?: string; client: TermClient } | undefined;
      if (isTerm) {
        const shellId = url.searchParams.get("shell") ?? "";
        const cols = Number(url.searchParams.get("cols"));
        const rows = Number(url.searchParams.get("rows"));
        const rawId = url.searchParams.get("id") ?? undefined;
        const id = rawId && TERM_ID_RE.test(rawId) ? rawId : undefined;
        if (!shellId || shellId.length > 64 || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) return reject("400 Bad Request");
        const after = Number(url.searchParams.get("after") ?? Number.NaN);
        const canReattach = Boolean(id && terms.get(id)?.cwdKey === normCwd(cwd));
        if (!canReattach && terms.size >= MAX_TERMINALS) return reject("503 Service Unavailable");
        term = { shell: shellId, cols, rows, ...(id ? { id } : {}), client: { ...(caller.remote ? { device: caller.who } : {}), binary: url.searchParams.get("bin") === "1", ...(Number.isSafeInteger(after) && after >= 0 ? { after } : {}), pingMs: o.termPingMs ?? TERM_PING_MS } };
      } else if (!hubs.has(normCwd(cwd)) && hubs.size >= MAX_CHILDREN) return reject("503 Service Unavailable");
      void stat(cwd).then(
        (s) => {
          if (closing || socket.destroyed) return reject("503 Service Unavailable");
          const readyReattach = Boolean(term?.id && terms.get(term.id)?.cwdKey === normCwd(cwd));
          if (term ? !readyReattach && terms.size >= MAX_TERMINALS : !hubs.has(normCwd(cwd)) && hubs.size >= MAX_CHILDREN) return reject("503 Service Unavailable");
          if (!s.isDirectory()) return reject("404 Not Found");
          // 这期间可能撤销了
          if (caller.remote && !callerOf(req, wsTokenOf(req), viaLan)?.who) return reject("401 Unauthorized");
          // 压缩只给远程的：本机的没有必要花这个时间
          if (!caller.remote) delete req.headers["sec-websocket-extensions"];
          wss.handleUpgrade(req, socket, head, (ws) => {
            if (caller.remote) {
              const id = caller.who!;
              const set = deviceSockets.get(id) ?? new Set();
              deviceSockets.set(id, set.add(ws));
              ws.once("close", () => {
                set.delete(ws);
                if (!set.size && deviceSockets.get(id) === set) deviceSockets.delete(id);
              });
            }
            if (closing) {
              ws.close(1001, "server closing");
              return;
            }
            if (term) pipeTerm(ws, { cwd, ...term }, terms, caller.remote ? (o.termDetachMs ?? REMOTE_TERM_DETACH_MS) : termDetachMs, openTermImpl, term.client);
            else void join(ws, cwd, () => (socket as Socket).bytesRead ?? 0);
          });
        },
        () => reject("404 Not Found"),
      );
    } catch {
      reject("400 Bad Request");
    }
  }
  server.on("upgrade", (req, socket, head) => upgrade(req, socket, head, false));

  const listen = (p: number) =>
    new Promise<void>((done, fail) => {
      const onError = (e: Error) => {
        server.off("listening", onListening);
        fail(e);
      };
      const onListening = () => {
        server.off("error", onError);
        initPort((server.address() as AddressInfo).port);
        done();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(p, "127.0.0.1");
    });
  try {
    await listen(o.port);
  } catch (e) {
    // 端口被占了：换一个随机端口（同一个端口能留住浏览器里按 origin 存的设置，所以先试配置的）
    if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE" || o.port === 0) throw e;
    // 代理、别的设备记着的是配置的那个端口：现在在别人手里，远程不开
    portOk = false;
    await listen(0);
  }

  let lanTimer: ReturnType<typeof setInterval> | undefined;
  if (o.remote?.lan) {
    lanSetting = await o.remote.lan.load().catch(() => ({ on: false }));
    // 不等它：本机的页面不该因为网卡慢而晚打开
    void syncLan();
    // 地址变了（换了 Wi-Fi、路由器重新分配）就跟着换
    lanTimer = setInterval(() => lanSetting.on && void syncLan(), o.remote.lan.checkMs ?? LAN_CHECK_MS);
    lanTimer.unref?.();
  }

  // 几个 jade --web 共用 devices.json：在别的那个里撤销的，这边开着的连接也要断
  const { devices: known } = o.remote ?? {};
  const deviceTimer = known
    ? setInterval(() => {
        const ids = new Set([...deviceSockets.keys(), ...[...terms.values()].flatMap((t) => t.device ?? []), ...uploading.values()]);
        ids.delete("local");
        for (const id of ids) if (known.gone(id)) cutOff(id);
      }, o.deviceCheckMs ?? DEVICE_CHECK_MS)
    : undefined;
  deviceTimer?.unref?.();

  // 监听就绪后立即在后台预热首个工作区的 jade --desktop，不阻塞返回 URL
  if (o.prewarm && path.isAbsolute(o.prewarm) && !isUnsafeHostPath(o.prewarm)) {
    const cwd = o.prewarm;
    void stat(cwd).then(
      (s) => {
        if (closing || !s.isDirectory() || hubs.has(normCwd(cwd)) || hubs.size >= MAX_CHILDREN) return;
        try {
          startHub(cwd, Math.max(0, o.prewarmIdleMs ?? DEFAULT_PREWARM_IDLE_MS));
        } catch {
          // 真正连上 /ws 时再起，那时告诉页面原因
        }
      },
      () => {},
    );
  }

  let closePromise: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${port}/?token=${token}`,
    port,
    remote: proxyUp(),
    close() {
      if (closePromise) return closePromise;
      closing = true;
      clearInterval(lanTimer);
      clearInterval(deviceTimer);
      closePromise = (async () => {
        for (const t of [...terms.values()]) t.destroy();
        await Promise.all([...hubs.values()].map((h) => h.stop()));
        for (const c of wss.clients) c.terminate();
        await lanWork;
        closeLan();
        wss.close();
        // Bun 下升级过的连接断了之后 close 的回调也不来（Node 下会来）：最多等一秒
        await new Promise<void>((done) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            done();
          };
          const timer = setTimeout(finish, 1000);
          server.close(finish);
          server.closeAllConnections();
          for (const s of sockets) s.destroy();
        });
      })();
      return closePromise;
    },
  };
}
