// jade --web 的 HTTP 服务（docs/design/web.md 第 4 节）：
// - 静态文件：界面（SolidJS 的构建产物，ui/）；
// - /api/<方法>：原来由桌面版 Rust 提供的宿主能力（文件、图片、打开文件、加过的文件夹……），POST + JSON；
// - /ws?cwd=<工作区>：一条 WebSocket 是一根管道，接到在那个工作区里起的 jade --desktop（协议见 desktop.md），逐行转发。
//
// 鉴权照 preview.rs：只听 127.0.0.1；只认 Host 是本服务的请求（DNS rebinding）；带 ?token= 打开时换成 Cookie，
// 之后凭 Cookie；/ws 还要 Origin 是本服务；/api 只收 application/json（跨站表单发不了）。
// Cookie 是 SameSite=Lax 不是 Strict：桌面版从自己的启动页（另一个 origin）打开带令牌的网址，这算跨站发起的导航，
// 重定向回 / 时 Strict 的 Cookie 不带。Lax 只多放行跨站的顶层 GET 导航，那只是打开这一页，读不到它（frame-ancestors none）

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import type { WebSocket } from "ws";
import { listDir, openFile, readImage, readText } from "./files.ts";
import { WebSocketServer } from "./vendor.ts";

const COOKIE = "jade_web";
/** /api 的请求体最大这么大 */
const MAX_BODY = 1024 * 1024;
/** 子进程的 stderr 留最后这么多行，退出时交给界面 */
const STDERR_TAIL = 20;
/** 关子进程：先关 stdin，这么久还没退出就结束它 */
const STOP_MS = 5000;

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

function cookieOf(req: IncomingMessage): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return v.join("=");
  }
  return undefined;
}

const same = (a: string | undefined, b: string) => a !== undefined && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function securityHeaders(res: ServerResponse, port: number): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self'",
      // Solid 写 style 属性，启动画面有内联的 <style>
      "style-src 'self' 'unsafe-inline'",
      // 对话、Markdown 预览里网上的图片浏览器直接加载
      "img-src 'self' data: blob: https: http:",
      "font-src 'self' data:",
      // 在桌面版的窗口里：Tauri 的 IPC（ipc:、http://ipc.localhost），桌面版自己的更新检查（GitHub 的 API）
      `connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port} ipc: http://ipc.localhost https://api.github.com`,
      // 桌面版右栏的 HTML 预览：127.0.0.1 上另一个端口的服务（preview.rs），iframe 带 sandbox
      "frame-src http://127.0.0.1:*",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
  );
}

function send(res: ServerResponse, status: number, body: string | Buffer, type = "text/plain; charset=utf-8"): void {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > MAX_BODY) throw new Error("request too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** 一根管道：一个工作区里的 jade --desktop，接在一条 WebSocket 上 */
function pipe(ws: WebSocket, cwd: string, jade: WebServerOptions["jade"], children: Set<ChildProcessWithoutNullStreams>): void {
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(jade.command, [...jade.args, "--desktop"], { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  } catch (e) {
    ws.send(JSON.stringify({ $exit: null, stderr: e instanceof Error ? e.message : String(e) }));
    ws.close();
    return;
  }
  children.add(child);
  const tail: string[] = [];
  let errRest = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d: string) => {
    const lines = (errRest + d).split("\n");
    errRest = lines.pop()!;
    for (const l of lines) {
      tail.push(l.replace(/\r$/, ""));
      if (tail.length > STDERR_TAIL) tail.shift();
    }
  });
  // 按 LF 切分（不用 readline：它会在 U+2028/2029 处切开）
  let rest = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d: string) => {
    const lines = (rest + d).split("\n");
    rest = lines.pop()!;
    for (const l of lines) {
      const line = l.replace(/\r$/, "");
      if (line && ws.readyState === ws.OPEN) ws.send(line);
    }
  });
  let exited = false;
  const report = (code: number | null, extra?: string) => {
    if (exited) return;
    exited = true;
    children.delete(child);
    if (errRest) tail.push(errRest);
    if (extra) tail.push(extra);
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ $exit: code, stderr: tail.join("\n") }));
      ws.close();
    }
  };
  child.on("error", (e) => report(null, `cannot start jade: ${e.message}`));
  child.on("close", (code) => report(code));
  child.stdin.on("error", () => {});
  ws.on("message", (data, binary) => {
    if (binary || exited) return;
    const text = data.toString();
    child.stdin.write(text.endsWith("\n") ? text : `${text}\n`);
  });
  // 界面没了（关了、重新加载）：让 jade 退出（关 stdin = 外壳没了，desktop.md 2.1）
  ws.on("close", () => stop(child));
}

function stop(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((done) => {
    const timer = setTimeout(() => child.kill(), STOP_MS);
    child.once("close", () => {
      clearTimeout(timer);
      done();
    });
    child.stdin.end();
  });
}

export async function startWebServer(o: WebServerOptions): Promise<WebServer> {
  const token = randomBytes(16).toString("hex");
  const children = new Set<ChildProcessWithoutNullStreams>();
  let port = 0;
  const hosts = () => new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const uiRoot = path.resolve(o.ui);
  // 只放行 bundled 和 user 的插件，且 client 路径不能出插件目录（web.md 6.1、W7）
  const pluginEntries: { id: string; layer: "bundled" | "user"; dir: string; file: string; url: string; replaces?: readonly string[] }[] = [];
  const pluginByUrl = new Map<string, (typeof pluginEntries)[number]>();
  for (const p of o.plugins ?? []) {
    if (p.layer !== "bundled" && p.layer !== "user") continue;
    const dir = path.resolve(p.dir);
    const file = path.resolve(dir, p.client);
    const rel = path.relative(dir, file);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    const url = `/plugins/${p.id}/client.js`;
    const entry = { id: p.id, layer: p.layer, dir, file, url, ...(p.replaces?.length ? { replaces: [...p.replaces] } : {}) };
    pluginEntries.push(entry);
    pluginByUrl.set(url, entry);
  }
  const api: Api = {
    plugins: () => pluginEntries.map(({ id, layer, url, replaces }) => ({ id, layer, url, ...(replaces ? { replaces } : {}) })),
    ...o.api,
  };

  const authed = (req: IncomingMessage) => same(cookieOf(req), token);

  async function servePluginClient(res: ServerResponse, pathname: string): Promise<void> {
    const entry = pluginByUrl.get(pathname);
    if (!entry) return send(res, 404, "not found");
    // 解开符号链接后再检查是否仍在插件目录内
    const [realDir, realFile] = await Promise.all([realpath(entry.dir).catch(() => undefined), realpath(entry.file).catch(() => undefined)]);
    if (!realDir || !realFile) return send(res, 404, "not found");
    const rel = path.relative(realDir, realFile);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return send(res, 404, "not found");
    const ok = await stat(realFile).then((s) => s.isFile(), () => false);
    if (!ok) return send(res, 404, "not found");
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
    res.end(await readFile(realFile));
  }

  async function serveStatic(res: ServerResponse, pathname: string): Promise<void> {
    const rel = pathname === "/" ? "web.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
    const full = path.resolve(uiRoot, rel);
    if (full !== uiRoot && !full.startsWith(uiRoot + path.sep)) return send(res, 404, "not found");
    const ok = await stat(full).then((s) => s.isFile(), () => false);
    if (!ok) return send(res, 404, "not found");
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME[ext] ?? "application/octet-stream",
      // 带哈希的资源可以缓存；页面本身不缓存，jade 更新后马上用新的界面
      "Cache-Control": rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-store",
    });
    res.end(await readFile(full));
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    securityHeaders(res, port);
    if (!hosts().has(req.headers.host ?? "")) return send(res, 403, "wrong host");
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const given = url.searchParams.get("token");
    if (req.method === "GET" && url.pathname === "/" && given !== null) {
      if (!same(given, token)) return send(res, 403, "wrong token: open the address that jade --web printed");
      res.writeHead(302, { "Set-Cookie": `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/`, Location: "/", "Cache-Control": "no-store" });
      res.end();
      return;
    }
    if (!authed(req)) return send(res, 401, "open the address that jade --web printed");

    if (url.pathname.startsWith("/api/")) {
      if (req.method !== "POST") return send(res, 405, "POST only");
      if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return send(res, 415, "application/json only");
      const name = url.pathname.slice(5);
      const fn = Object.hasOwn(api, name) ? api[name] : undefined;
      if (!fn) return send(res, 404, `no method ${name}`);
      let result: unknown;
      try {
        const params = JSON.parse((await readBody(req)) || "{}") as unknown;
        if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("params must be an object");
        result = await fn(params as Record<string, unknown>);
      } catch (e) {
        return send(res, 200, JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), "application/json; charset=utf-8");
      }
      // 二进制（图片）原样给
      if (result instanceof Uint8Array) return send(res, 200, Buffer.from(result), "application/octet-stream");
      if (result && typeof result === "object" && "bytes" in result && (result as { bytes: unknown }).bytes instanceof Uint8Array) {
        const r = result as { bytes: Uint8Array; mediaType?: string };
        return send(res, 200, Buffer.from(r.bytes), r.mediaType ?? "application/octet-stream");
      }
      return send(res, 200, JSON.stringify({ result: result ?? null }), "application/json; charset=utf-8");
    }
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "GET only");
    if (url.pathname.startsWith("/plugins/")) return servePluginClient(res, url.pathname);
    return serveStatic(res, url.pathname);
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

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    const reject = (status: string) => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    };
    if (!hosts().has(req.headers.host ?? "")) return reject("403 Forbidden");
    const origin = req.headers.origin;
    if (!origin || !hosts().has(origin.replace(/^http:\/\//, ""))) return reject("403 Forbidden");
    if (!authed(req)) return reject("401 Unauthorized");
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const cwd = url.searchParams.get("cwd");
    if (url.pathname !== "/ws" || !cwd || !path.isAbsolute(cwd)) return reject("400 Bad Request");
    void stat(cwd).then(
      (s) => {
        if (!s.isDirectory()) return reject("404 Not Found");
        wss.handleUpgrade(req, socket, head, (ws) => pipe(ws, cwd, o.jade, children));
      },
      () => reject("404 Not Found"),
    );
  });

  const listen = (p: number) =>
    new Promise<void>((done, fail) => {
      const onError = (e: Error) => {
        server.off("listening", onListening);
        fail(e);
      };
      const onListening = () => {
        server.off("error", onError);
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
  port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}/?token=${token}`,
    port,
    async close() {
      await Promise.all([...children].map(stop));
      for (const c of wss.clients) c.terminate();
      wss.close();
      // Bun 下升级过的连接断了之后 close 的回调也不来（Node 下会来）：最多等一秒
      await new Promise<void>((done) => {
        setTimeout(done, 1000);
        server.close(() => done());
        server.closeAllConnections();
        for (const s of sockets) s.destroy();
      });
    },
  };
}
