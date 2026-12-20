// jade --web 的 HTTP 服务（docs/design/web.md 第 4 节）：
// - 静态文件：界面（SolidJS 的构建产物，ui/）；
// - /api/<方法>：原来由桌面版 Rust 提供的宿主能力（文件、图片、打开文件、加过的文件夹……），POST + JSON；
// - /ws?cwd=<工作区>：一条 WebSocket 是一根管道，接到在那个工作区里起的 jade --desktop（协议见 desktop.md），逐行转发；
// - /ws/term?cwd=<工作区>&shell=<id>&cols=<列>&rows=<行>：一条 WebSocket 是一个终端（node-pty 起的伪终端，见 terminal.ts、web.md 4.6）。
//
// 鉴权：只听 127.0.0.1；只认 Host 是本服务的请求（DNS rebinding）。令牌不放 Cookie：Cookie 只按主机隔离、不按端口，
// 会被浏览器发给本机任何端口上的服务（例如克隆来的仓库起的 dev server）。页面从 ?token= 取出令牌存进 localStorage
// （按 origin 隔离，含端口），之后 /api 带 Authorization: Bearer，/ws 用 WebSocket 子协议 "jade" 加 "bearer.<令牌>"
// （浏览器的 WebSocket 设不了请求头）。/ws、/api 还要 Origin 是本服务；/api 只收 application/json。
// 静态文件（界面、插件的 client.js）不要令牌，里面没有用户的数据；Cross-Origin-Resource-Policy 不许别的网站把它们当脚本、图片加载

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { gzip as gzipCb } from "node:zlib";
import type { ClientPageManifest } from "@uncarved/jade-api";
import type { WebSocket } from "ws";
import { isUnsafeHostPath, listDir, openFile, readImage, readText } from "./files.ts";
import { openTerminal, type TerminalHandle } from "./terminal.ts";
import { WebSocketServer } from "./vendor.ts";

const gzip = promisify(gzipCb);

/** /api 的请求体最大这么大 */
const MAX_BODY = 1024 * 1024;
/** 子进程的 stderr 留最后这么多行，退出时交给界面 */
const STDERR_TAIL = 20;
/** stderr 单行最大留存长度，防止无换行巨行撑爆内存 */
const MAX_ERR_LINE = 8192;
/** 关子进程：先关 stdin，这么久还没退出就发 SIGTERM，再等一会儿仍未退出就 SIGKILL（严格小于桌面壳的 STOP_GRACE） */
const STOP_MS = 3500;
const KILL_MS = 1500;
/** 单个 webui 进程最多同时挂起的 jade --desktop 子进程数 */
const MAX_CHILDREN = 32;
/** 单个 webui 进程最多同时开着的终端数 */
const MAX_TERMINALS = 32;
/** 终端断连后（如刷新页面）服务端保留 PTY 等待重连的宽限时间 */
const DEFAULT_TERM_DETACH_MS = 60_000;
/** 每个终端保留用于重连恢复的最近输出字符数（约 256 KB） */
const TERM_HISTORY_CHARS = 256 * 1024;
const TERM_ID_RE = /^[a-f0-9]{16,32}$/i;
/** ws 发送缓冲区高水位：超过时暂停读子进程 stdout */
const WS_HIGH_WATER = 4 * 1024 * 1024;
/** 预热的首个工作区子进程在浏览器一直没连上时，这么久后自动释放 */
const DEFAULT_PREWARM_IDLE_MS = 15_000;
/** 预热子进程在挂上 WebSocket 之前最多缓存这么多行 stdout */
const MAX_PREWARM_LINES = 64;
/** 静态资源 / 插件 client 超过这么大才做 gzip 压缩 */
const MIN_GZIP_BYTES = 1024;
/** 静态资源内存缓存上限（按真实路径） */
const MAX_ASSET_CACHE = 128;
/** 插件 id 的形状：同 src/manifest.ts 的 ID（插件不 import src，这里抄一份）。每段以字母数字开头，所以不会有 . / .. 段 */
const PLUGIN_ID_RE = /^[a-z0-9][\w.-]*(\/[a-z0-9][\w.-]*)*$/i;
/** 子进程 stdout 单行最大长度（字符）：超过的整行丢掉，免得无换行的巨行撑爆内存 */
const MAX_LINE = 64 * 1024 * 1024;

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
  /** 终端 WebSocket 断开后保留 PTY 等待重连的时长（毫秒，默认 60s） */
  termDetachMs?: number;
  /**
   * 记着的主题（web.json 里 prefs 的 theme）：给页面时写在 <html data-saved-theme> 上，theme.js 和 prefs.ts 先照它，
   * 不照这个 origin 的 localStorage（换了端口就是空的，别的窗口改过就是旧的），启动画面的底色不会先错再变
   */
  pageTheme?: () => Promise<unknown>;
  /** 测试用：替换终端启动实现 */
  openTerminal?: typeof openTerminal;
  port: number;
}

export interface WebServer {
  /** 带令牌的网址：第一次打开它 */
  url: string;
  port: number;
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

function securityHeaders(res: ServerResponse, port: number, shell: boolean, previewPort?: number): void {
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
      `connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port}${shell ? " ipc: http://ipc.localhost https://api.github.com" : ""}`,
      // 右栏的 HTML 预览：127.0.0.1 上另一个端口的只读服务（preview.ts），iframe 带 sandbox
      previewPort ? `frame-src http://127.0.0.1:${previewPort}` : "frame-src 'none'",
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

class PayloadTooLargeError extends Error {
  constructor() {
    super("request too large");
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_BODY) throw new PayloadTooLargeError();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > MAX_BODY) throw new PayloadTooLargeError();
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

interface ManagedChild {
  readonly child: ChildProcessWithoutNullStreams;
  attach(ws: WebSocket): void;
}

/** 启动一个工作区的 jade --desktop；可立即挂上 WebSocket，或先预热等待首个匹配的 /ws 认领 */
function spawnWorkspace(
  cwd: string,
  jade: WebServerOptions["jade"],
  children: Set<ChildProcessWithoutNullStreams>,
  onEarlyExit?: () => void,
): ManagedChild | { error: string } {
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(jade.command, [...jade.args, "--desktop"], { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  children.add(child);
  let ws: WebSocket | undefined;
  const pendingLines: string[] = [];
  const tail: string[] = [];
  let errRest = "";
  const pushErr = (line: string) => {
    tail.push(line.length > MAX_ERR_LINE ? `${line.slice(0, MAX_ERR_LINE)}…` : line);
    if (tail.length > STDERR_TAIL) tail.shift();
  };
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d: string) => {
    const lines = (errRest + d).split("\n");
    errRest = lines.pop()!;
    if (errRest.length > MAX_ERR_LINE) errRest = errRest.slice(0, MAX_ERR_LINE);
    for (const l of lines) pushErr(l.replace(/\r$/, ""));
  });
  // 按 LF 切分（不用 readline：它会在 U+2028/2029 处切开）。没收完的一行分块存着，收到换行时才拼起来
  // （一条大消息分成很多小块到达时不反复复制前面的部分，同 jade-api 的 rpc.ts）；超过 MAX_LINE 的整行丢掉
  let parts: string[] = [];
  let partsLen = 0;
  let dropping = false;
  const takeRest = (): string => {
    const line = parts.length === 1 ? parts[0]! : parts.join("");
    parts = [];
    partsLen = 0;
    return line;
  };
  let resumeTimer: ReturnType<typeof setInterval> | undefined;
  const checkResume = () => {
    if (!ws || ws.readyState !== ws.OPEN || ws.bufferedAmount < WS_HIGH_WATER / 2) {
      if (resumeTimer) {
        clearInterval(resumeTimer);
        resumeTimer = undefined;
      }
      child.stdout.resume();
    }
  };
  child.stdout.setEncoding("utf8");
  const forward = (l: string) => {
    const line = l.replace(/\r$/, "");
    if (!line) return;
    if (ws) {
      if (ws.readyState === ws.OPEN) ws.send(line);
    } else if (pendingLines.length < MAX_PREWARM_LINES) {
      pendingLines.push(line);
    }
  };
  child.stdout.on("data", (d: string) => {
    // 只在新来的这块里找换行：之前的块里一定没有
    let start = 0;
    for (let i = d.indexOf("\n"); i !== -1; i = d.indexOf("\n", start)) {
      const piece = d.slice(start, i);
      start = i + 1;
      if (dropping) {
        dropping = false;
        continue;
      }
      if (parts.length > 0) {
        parts.push(piece);
        forward(takeRest());
      } else forward(piece);
    }
    if (start < d.length && !dropping) {
      const piece = start === 0 ? d : d.slice(start);
      parts.push(piece);
      partsLen += piece.length;
      if (partsLen > MAX_LINE) {
        parts = [];
        partsLen = 0;
        dropping = true;
        pushErr(`dropped a line of jade's output longer than ${MAX_LINE} characters`);
      }
    }
    if (ws && ws.readyState === ws.OPEN && ws.bufferedAmount > WS_HIGH_WATER && !resumeTimer) {
      child.stdout.pause();
      resumeTimer = setInterval(checkResume, 50);
      resumeTimer.unref?.();
    }
  });
  let exited = false;
  let exitPayload: { code: number | null; stderr: string } | undefined;
  const report = (code: number | null, extra?: string) => {
    if (exited) return;
    exited = true;
    if (resumeTimer) {
      clearInterval(resumeTimer);
      resumeTimer = undefined;
    }
    children.delete(child);
    if (parts.length > 0 && !dropping) forward(takeRest());
    if (errRest) {
      pushErr(errRest.replace(/\r$/, ""));
      errRest = "";
    }
    if (extra) pushErr(extra);
    exitPayload = { code, stderr: tail.join("\n") };
    if (ws) {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ $exit: exitPayload.code, stderr: exitPayload.stderr }));
        ws.close();
      }
    } else {
      onEarlyExit?.();
    }
  };
  child.on("error", (e) => report(null, `cannot start jade: ${e.message}`));
  child.on("close", (code) => report(code));
  child.stdin.on("error", () => {});

  return {
    child,
    attach(socket: WebSocket) {
      ws = socket;
      for (const line of pendingLines.splice(0)) {
        if (ws.readyState === ws.OPEN) ws.send(line);
      }
      if (exited && exitPayload) {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ $exit: exitPayload.code, stderr: exitPayload.stderr }));
          ws.close();
        }
        return;
      }
      ws.on("error", () => {
        ws!.terminate();
        void stop(child);
      });
      ws.on("message", (data, binary) => {
        if (binary || exited) return;
        const text = data.toString();
        // 界面要换一个 jade（重启工作区）：照常关 stdin 让它退出，退出后照常发 $exit 再关连接，界面等到 $exit 才起新的
        if (text.startsWith('{"$close"')) {
          void stop(child);
          return;
        }
        child.stdin.write(text.endsWith("\n") ? text : `${text}\n`);
      });
      // 界面没了（关了、重新加载）：让 jade 退出（关 stdin = 外壳没了，desktop.md 2.1）
      ws.on("close", () => void stop(child));
    },
  };
}

/** 一根管道：一个工作区里的 jade --desktop，接在一条 WebSocket 上 */
function pipe(ws: WebSocket, cwd: string, jade: WebServerOptions["jade"], children: Set<ChildProcessWithoutNullStreams>): void {
  const started = spawnWorkspace(cwd, jade, children);
  if ("error" in started) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ $exit: null, stderr: started.error }));
    ws.close();
    return;
  }
  started.attach(ws);
}

interface TerminalSession {
  readonly id: string;
  readonly cwdKey: string;
  handle: TerminalHandle;
  /** 最近的输出，分块存（满了从头整块丢），重连时拼起来重放：不在每次输出时复制整段历史 */
  ring: string[];
  ringLen: number;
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
  session.ring.push(data);
  session.ringLen += data.length;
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

/** 将一条 WebSocket 绑定到某个终端会话（新建或重连）：支持输出环形缓冲重放与刷新重连 */
function attachTermSocket(session: TerminalSession, ws: WebSocket, reattached: boolean, detachMs: number): void {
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
  const send = (message: object) => {
    if (!session.destroyed && session.ws === ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  };
  send({ type: "ready", id: session.id, reattached });
  // 重连：重放最近的输出。新开的终端在挂上之前（openTerminal 里同步）就有的输出照常当 data 发
  if (session.ringLen > 0) send(reattached ? { type: "replay", data: ringText(session) } : { type: "data", data: ringText(session) });
  if (session.exited) {
    send({ type: "exit", code: session.exitCode });
    session.destroy();
    ws.close();
    return;
  }

  const detach = () => {
    if (session.ws !== ws) return;
    session.ws = undefined;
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
    if (binary || session.destroyed || session.ws !== ws) return;
    let msg: { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown };
    try {
      msg = JSON.parse(raw.toString()) as typeof msg;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "data" && typeof msg.data === "string") session.handle.write(msg.data);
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
): void {
  const cwdKey = normCwd(o.cwd);
  if (o.id) {
    const existing = terms.get(o.id);
    if (existing && !existing.destroyed && existing.cwdKey === cwdKey) {
      existing.handle.resize(o.cols, o.rows);
      attachTermSocket(existing, ws, true, detachMs);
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
        cur.send(JSON.stringify({ type: "data", data }));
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
  attachTermSocket(session, ws, false, detachMs);
}

function stop(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return Promise.resolve();
  return new Promise((done) => {
    let finished = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let giveUpTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      if (giveUpTimer) clearTimeout(giveUpTimer);
      done();
    };
    const termTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        giveUpTimer = setTimeout(finish, 500);
      }, KILL_MS);
    }, STOP_MS);
    child.once("close", finish);
    child.once("error", finish);
    try {
      child.stdin.end();
    } catch {}
  });
}

export async function startWebServer(o: WebServerOptions): Promise<WebServer> {
  const token = randomBytes(16).toString("hex");
  const children = new Set<ChildProcessWithoutNullStreams>();
  const terms = new Map<string, TerminalSession>();
  const termDetachMs = Math.max(0, o.termDetachMs ?? DEFAULT_TERM_DETACH_MS);
  const openTermImpl = o.openTerminal ?? openTerminal;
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
  const api: Api = {
    plugins: () => pluginEntries.map(({ id, layer, url, pages, replaces }) => ({ id, layer, url, ...(pages ? { pages } : {}), ...(replaces ? { replaces } : {}) })),
    ...o.api,
  };


  const assetCache = new Map<string, { mtimeMs: number; size: number; etag: string; raw: Buffer; gz?: Buffer }>();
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
      const etag = `"${createHash("sha256").update(raw).digest("base64url").slice(0, 16)}"`;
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
    const acceptGzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] ?? ""));
    const body = acceptGzip && cached.gz ? cached.gz : cached.raw;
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

  async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    let decoded: string;
    try {
      decoded = pathname === "/" ? "web.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
    } catch {
      return send(res, 400, "bad request");
    }
    const full = path.resolve(uiRoot, decoded);
    if (!isWithin(uiRoot, full)) return send(res, 404, "not found");
    const realFull = await realpath(full).catch(() => undefined);
    if (!realFull || !isWithin(realUiRoot, realFull)) return send(res, 404, "not found");
    const ext = path.extname(realFull).toLowerCase();
    const normRel = path.relative(realUiRoot, realFull).replaceAll("\\", "/");
    if (normRel === "web.html" && o.pageTheme) {
      const theme = await o.pageTheme().catch(() => undefined);
      if (typeof theme === "string" && SAVED_THEME_RE.test(theme)) {
        const html = await readFile(realFull, "utf8").catch(() => undefined);
        if (html === undefined) return send(res, 404, "not found");
        return send(res, 200, html.replace(/<html\b/i, `<html data-saved-theme="${theme}"`), "text/html; charset=utf-8");
      }
    }
    return sendAsset(
      req,
      res,
      realFull,
      MIME[ext] ?? "application/octet-stream",
      // 带哈希的资源可以缓存；页面本身不缓存，jade 更新后马上用新的界面
      normRel.startsWith("assets/") ? "private, max-age=31536000, immutable" : "no-store",
    );
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    securityHeaders(res, port, shell, previewPort);
    if (!hosts.has((req.headers.host ?? "").toLowerCase())) return send(res, 403, "wrong host");
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    } catch {
      return send(res, 400, "bad request");
    }
    // 带错令牌打开时直接说（页面自己从网址取令牌；对的就照常给页面）
    const given = url.searchParams.get("token");
    if (req.method === "GET" && url.pathname === "/" && given !== null && !same(given, token)) {
      return send(res, 403, "wrong token: open the address that jade --web printed");
    }

    if (url.pathname.startsWith("/api/")) {
      if (!same(bearerOf(req), token)) return send(res, 401, "open the address that jade --web printed");
      if (req.method !== "POST") return send(res, 405, "POST only");
      const origin = req.headers.origin;
      if (origin !== undefined && !allowedOrigins.has(origin.toLowerCase())) return send(res, 403, "wrong origin");
      const mediaType = (req.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
      if (mediaType !== "application/json") return send(res, 415, "application/json only");
      const name = url.pathname.slice(5);
      const fn = Object.hasOwn(api, name) ? api[name] : undefined;
      if (!fn) return send(res, 404, `no method ${name}`);
      let result: unknown;
      try {
        const params = JSON.parse((await readBody(req)) || "{}") as unknown;
        if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("params must be an object");
        result = await fn(params as Record<string, unknown>);
      } catch (e) {
        if (e instanceof PayloadTooLargeError) return send(res, 413, "request too large", "text/plain; charset=utf-8", { Connection: "close" });
        return send(res, 200, JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), "application/json; charset=utf-8");
      }
      // 二进制（图片）原样给，避免对 Buffer 再做整块拷贝
      const asBuf = (b: Uint8Array) => (Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength));
      // 字节可能是网上来的（/api/remoteImage 的 SVG）：万一被直接当文档打开，也不执行、不加载任何东西
      const inert = { "Content-Security-Policy": "default-src 'none'; sandbox" };
      if (result instanceof Uint8Array) return send(res, 200, asBuf(result), "application/octet-stream", inert);
      if (result && typeof result === "object" && "bytes" in result && (result as { bytes: unknown }).bytes instanceof Uint8Array) {
        const r = result as { bytes: Uint8Array; mediaType?: string };
        return send(res, 200, asBuf(r.bytes), r.mediaType ?? "application/octet-stream", inert);
      }
      return send(res, 200, JSON.stringify({ result: result ?? null }), "application/json; charset=utf-8");
    }
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "GET only");
    if (url.pathname.startsWith("/plugins/")) return servePluginClient(req, res, url.pathname);
    return serveStatic(req, res, url.pathname);
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (!res.headersSent) send(res, 500, e instanceof Error ? e.message : String(e));
      else res.destroy();
    });
  });

  // 全部连接，包括升级成 WebSocket 的：关服务时一起断掉（closeAllConnections 不管升级了的）
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  let closing = false;
  let prewarmWanted = o.prewarm && path.isAbsolute(o.prewarm) && !isUnsafeHostPath(o.prewarm) ? normCwd(o.prewarm) : undefined;
  let prewarmed: { key: string; managed: ManagedChild; timer: ReturnType<typeof setTimeout> } | undefined;
  const dropPrewarmed = (stopChild: boolean) => {
    const p = prewarmed;
    if (!p) return;
    prewarmed = undefined;
    clearTimeout(p.timer);
    if (stopChild) void stop(p.managed.child);
  };
  const claimPrewarmed = (cwd: string): ManagedChild | undefined => {
    const key = normCwd(cwd);
    if (prewarmWanted === key) prewarmWanted = undefined;
    if (!prewarmed || prewarmed.key !== key) return undefined;
    const { managed, timer } = prewarmed;
    prewarmed = undefined;
    clearTimeout(timer);
    return managed;
  };
  // 子协议回 "jade"：页面给了子协议，服务一个不选的话浏览器会断开（令牌那一项不回，免得回显进响应头）
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024, handleProtocols: (protocols: Set<string>) => (protocols.has("jade") ? "jade" : false) });
  wss.on("error", () => {});
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    const reject = (status: string) => {
      if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    };
    try {
      if (closing) return reject("503 Service Unavailable");
      if (!hosts.has((req.headers.host ?? "").toLowerCase())) return reject("403 Forbidden");
      const origin = req.headers.origin;
      if (!origin || !allowedOrigins.has(origin.toLowerCase())) return reject("403 Forbidden");
      if (!same(wsTokenOf(req), token)) return reject("401 Unauthorized");
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      const isTerm = url.pathname === "/ws/term";
      if (!isTerm && url.pathname !== "/ws") return reject("400 Bad Request");
      const cwd = url.searchParams.get("cwd");
      if (!cwd || !path.isAbsolute(cwd) || isUnsafeHostPath(cwd)) return reject("400 Bad Request");
      let term: { shell: string; cols: number; rows: number; id?: string } | undefined;
      const canClaimPrewarm = !isTerm && prewarmed?.key === normCwd(cwd);
      if (isTerm) {
        const shellId = url.searchParams.get("shell") ?? "";
        const cols = Number(url.searchParams.get("cols"));
        const rows = Number(url.searchParams.get("rows"));
        const rawId = url.searchParams.get("id") ?? undefined;
        const id = rawId && TERM_ID_RE.test(rawId) ? rawId : undefined;
        if (!shellId || shellId.length > 64 || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) return reject("400 Bad Request");
        const canReattach = Boolean(id && terms.get(id)?.cwdKey === normCwd(cwd));
        if (!canReattach && terms.size >= MAX_TERMINALS) return reject("503 Service Unavailable");
        term = { shell: shellId, cols, rows, ...(id ? { id } : {}) };
      } else if (!canClaimPrewarm && children.size >= MAX_CHILDREN) return reject("503 Service Unavailable");
      void stat(cwd).then(
        (s) => {
          if (closing || socket.destroyed) return reject("503 Service Unavailable");
          const readyPrewarm = !term && prewarmed?.key === normCwd(cwd);
          const readyReattach = Boolean(term?.id && terms.get(term.id)?.cwdKey === normCwd(cwd));
          if (term ? !readyReattach && terms.size >= MAX_TERMINALS : !readyPrewarm && children.size >= MAX_CHILDREN) return reject("503 Service Unavailable");
          if (!s.isDirectory()) return reject("404 Not Found");
          wss.handleUpgrade(req, socket, head, (ws) => {
            if (closing) {
              ws.close(1001, "server closing");
              return;
            }
            if (term) pipeTerm(ws, { cwd, ...term }, terms, termDetachMs, openTermImpl);
            else {
              const claimed = claimPrewarmed(cwd);
              if (claimed) claimed.attach(ws);
              else pipe(ws, cwd, o.jade, children);
            }
          });
        },
        () => reject("404 Not Found"),
      );
    } catch {
      reject("400 Bad Request");
    }
  });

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
    await listen(0);
  }

  // 监听就绪后立即在后台预热首个工作区的 jade --desktop，不阻塞返回 URL
  if (o.prewarm && prewarmWanted) {
    const targetCwd = o.prewarm;
    const targetKey = prewarmWanted;
    const idleMs = Math.max(0, o.prewarmIdleMs ?? DEFAULT_PREWARM_IDLE_MS);
    void stat(targetCwd).then(
      (s) => {
        if (closing || prewarmWanted !== targetKey || !s.isDirectory() || children.size >= MAX_CHILDREN) return;
        const started = spawnWorkspace(targetCwd, o.jade, children, () => {
          // 认领前就意外退出：丢弃预热槽位，等真正连上 /ws 时正常重起并展示真实错误
          if (prewarmed?.key === targetKey) dropPrewarmed(false);
        });
        if ("error" in started) return;
        const timer = setTimeout(() => {
          if (prewarmed?.managed === started) dropPrewarmed(true);
        }, idleMs);
        timer.unref?.();
        prewarmed = { key: targetKey, managed: started, timer };
      },
      () => {},
    );
  }

  let closePromise: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${port}/?token=${token}`,
    port,
    close() {
      if (closePromise) return closePromise;
      closing = true;
      prewarmWanted = undefined;
      dropPrewarmed(false);
      closePromise = (async () => {
        for (const t of [...terms.values()]) t.destroy();
        await Promise.all([...children].map(stop));
        for (const c of wss.clients) c.terminate();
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
