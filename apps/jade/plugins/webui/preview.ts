// 右栏预览 HTML 文件（webui/src/ui/Files.tsx）：iframe 从 127.0.0.1 上的一个只读静态文件服务取文件（web.md 4.7）。
// 这是原来桌面壳里 preview.rs 的 Node 版，搬到 jade --web 的进程里，浏览器和桌面版都能用：
// - 另开一个随机端口，只听 127.0.0.1；网址是 http://127.0.0.1:<端口>/<令牌>/<工作区 id>/<工作区里的相对路径>，
//   页面里相对路径的 css、js、图片、fetch、ES module 照常加载；
// - 只认 Host 是 127.0.0.1:<端口> 的请求（DNS rebinding）；令牌 128 位，每次启动换一个；
// - 工作区 id 随机（每次启动、每个文件夹各一个），运行脚本的页面猜不到别的工作区的网址；
// - 只给登记过的工作区里的文件（解开链接后也要在里面，同 files.ts 的 inside），.git 下的不给；只读，只认 GET、HEAD；单个文件最大 50 MB；
// - 两种模式看 ?mode=run：static（默认）CSP 只许这个服务上的样式、图片、字体，脚本不跑；
//   run 时页面带运行脚本的 iframe（sandbox="allow-scripts"，没有 allow-same-origin），网上（https）的资源照常加载，
//   能 fetch 同一个工作区里的文件（同本地起个静态服务器看）。两种都不许连 Tauri 的 ipc、不许嵌窗口自己、不许提交表单。

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { open, realpath, stat } from "node:fs/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { inside } from "./files.ts";

/** 一个文件最大 50 MB */
const MAX_BYTES = 50 * 1024 * 1024;

const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  cjs: "text/javascript; charset=utf-8",
  json: "application/json",
  map: "application/json",
  txt: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
  csv: "text/plain; charset=utf-8",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  webm: "video/webm",
};

const mimeOf = (file: string): string => MIME[path.extname(file).slice(1).toLowerCase()] ?? "application/octet-stream";

/**
 * 路径里有没有 .git 这一段。Windows 上文件名不分大小写、末尾的点和空格会被去掉、"名字:流" 是同一个文件的数据流，
 * 所以 .GIT、".git."、".git "、".git::$INDEX_ALLOCATION" 都是 .git；macOS 默认也不分大小写
 */
export function hasGitSegment(p: string): boolean {
  return p.split(/[\\/]/).some((seg) => seg.toLowerCase().replace(/:.*$/, "").replace(/[. ]+$/, "") === ".git");
}

/** 页面的 CSP：不许连 Tauri 的 ipc（connect-src 里没有它）、不许嵌窗口自己（frame-src）、不许提交表单 */
export function previewCsp(port: number, run: boolean): string {
  const me = `http://127.0.0.1:${port}`;
  // run 时网上的资源只认 https（不写 *：不然 <img>、<script> 能打到本机别的端口上的服务）
  return run
    ? `default-src https: data: blob: ${me} 'unsafe-inline' 'unsafe-eval'; connect-src https: wss: data: blob: ${me}; frame-src https: ${me}; form-action 'none'`
    : `default-src 'none'; style-src ${me} 'unsafe-inline'; img-src ${me} data: blob:; font-src ${me} data:; media-src ${me}; form-action 'none'`;
}

interface Reply {
  status: number;
  mime: string;
  /** HEAD 时不读文件，只有 size */
  body?: Buffer;
  size: number;
}

const text = (status: number, body: string): Reply => {
  const buf = Buffer.from(body);
  return { status, mime: "text/plain; charset=utf-8", body: buf, size: buf.length };
};
const notFound = (why: string): Reply => text(404, why);
const errMsg = (e: unknown): string => (e instanceof Error ? e.message.replace(/^[A-Z]+: /, "") : String(e));

/** 网址的路径（"/<令牌>/<id>/<相对路径>"，百分号编码）→ 文件的内容 */
async function serve(token: string, roots: Map<string, string>, pathname: string, head: boolean): Promise<Reply> {
  const rest = pathname.replace(/^\/+/, "");
  const given = Buffer.from(rest.slice(0, token.length));
  if (rest[token.length] !== "/" || given.length !== token.length || !timingSafeEqual(given, Buffer.from(token))) return notFound("not found");
  const afterToken = rest.slice(token.length + 1);
  const slash = afterToken.indexOf("/");
  const id = slash < 0 ? afterToken : afterToken.slice(0, slash);
  const encodedRel = slash < 0 ? "" : afterToken.slice(slash + 1);
  const cwd = roots.get(id);
  if (!cwd) return notFound(`unknown folder ${id}`);
  let rel: string;
  try {
    rel = decodeURIComponent(encodedRel);
  } catch {
    return notFound("bad path");
  }
  if (hasGitSegment(rel)) return notFound(`${rel} is not served`);

  let full: string;
  try {
    full = await inside(cwd, rel);
  } catch (e) {
    return notFound(errMsg(e));
  }
  let info = await stat(full).catch((e: unknown) => e as Error);
  if (info instanceof Error) return notFound(`cannot read ${rel}: ${errMsg(info)}`);
  if (info.isDirectory()) {
    try {
      full = await inside(cwd, rel ? `${rel.replaceAll("\\", "/")}/index.html` : "index.html");
    } catch (e) {
      return notFound(errMsg(e));
    }
    info = await stat(full).catch((e: unknown) => e as Error);
    if (info instanceof Error) return notFound(`cannot read ${rel}: ${errMsg(info)}`);
  }
  if (!info.isFile()) return notFound(`cannot read ${rel}: not a regular file`);
  // 链接解开后的真实路径里也不能有 .git（工作区里的 docs/g -> ../.git/config，Windows 的短名 GIT~1 也解成 .git）
  const root = await realpath(cwd).catch(() => undefined);
  if (!root || hasGitSegment(path.relative(root, full))) return notFound(`${rel} is not served`);
  if (info.size > MAX_BYTES) return notFound(`${rel} is larger than ${MAX_BYTES / 1024 / 1024} MB`);
  if (head) return { status: 200, mime: mimeOf(full), size: info.size };
  try {
    // 读打开的那个文件，大小也以它为准（stat 之后换成别的文件、变大了都不多读）
    const fh = await open(full, "r");
    try {
      const st = await fh.stat();
      if (!st.isFile()) return notFound(`cannot read ${rel}: not a regular file`);
      if (st.size > MAX_BYTES) return notFound(`${rel} is larger than ${MAX_BYTES / 1024 / 1024} MB`);
      const body = Buffer.alloc(st.size);
      let got = 0;
      while (got < body.length) {
        const { bytesRead } = await fh.read(body, got, body.length - got, got);
        if (bytesRead === 0) break;
        got += bytesRead;
      }
      return { status: 200, mime: mimeOf(full), body: body.subarray(0, got), size: got };
    } finally {
      await fh.close().catch(() => {});
    }
  } catch (e) {
    return notFound(`cannot read ${rel}: ${errMsg(e)}`);
  }
}

async function answer(req: IncomingMessage, res: ServerResponse, port: number, token: string, roots: Map<string, string>): Promise<void> {
  const method = req.method ?? "GET";
  const target = req.url ?? "/";
  const host = (req.headers.host ?? "").toLowerCase();
  const q = target.indexOf("?");
  const pathname = q < 0 ? target : target.slice(0, q);
  const query = q < 0 ? "" : target.slice(q + 1);
  const reply =
    host !== `127.0.0.1:${port}`
      ? text(403, "forbidden")
      : method !== "GET" && method !== "HEAD"
        ? text(405, "read only")
        : await serve(token, roots, pathname, method === "HEAD");
  const run = query.split("&").some((kv) => kv === "mode=run");
  const reason = reply.status === 200 ? "OK" : reply.status === 403 ? "Forbidden" : reply.status === 405 ? "Method Not Allowed" : "Not Found";
  res.writeHead(reply.status, reason, {
    "Content-Type": reply.mime,
    "Content-Length": String(reply.size),
    "Content-Security-Policy": previewCsp(port, run),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    // 网址里有令牌：点出去的链接不带 Referer
    "Referrer-Policy": "no-referrer",
    // 预览的页面不是 jade 自己的：用不着麦克风、摄像头、位置
    "Permissions-Policy": "microphone=(), camera=(), geolocation=()",
    // 预览的 iframe 没有 allow-same-origin，页面的 origin 是 "null"：它的 module 脚本、fetch、字体是跨源的，只对它放行，不对任意网站放行
    ...(req.headers.origin === "null" ? { "Access-Control-Allow-Origin": "null" } : {}),
    Vary: "Origin",
    Connection: "close",
  });
  res.end(method === "HEAD" ? undefined : reply.body);
}

export interface PreviewServer {
  port: number;
  /** 这个工作区里一个文件的预览网址：同一个文件夹在本次启动里总是同一个 id */
  urlFor(cwd: string, relPath: string): string;
  close(): Promise<void>;
}

/** 起预览服务（第一次需要时）：随机端口、随机令牌，只听 127.0.0.1 */
export async function startPreviewServer(): Promise<PreviewServer> {
  const token = randomBytes(16).toString("hex");
  const roots = new Map<string, string>();
  const ids = new Map<string, string>();
  let port = 0;
  const server = createServer((req, res) => {
    void answer(req, res, port, token, roots).catch(() => {
      // 头已经发了：再写一段文字会混进正文，直接断开
      if (res.headersSent) return void res.destroy();
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
      res.end("internal error");
    });
  });
  server.on("clientError", (_e, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  port = (server.address() as AddressInfo).port;
  let closePromise: Promise<void> | undefined;
  return {
    port,
    urlFor(cwd, relPath) {
      // 同一个文件夹的不同写法（相对路径、末尾的 /、..）是同一个 id，不在 ids、roots 里攒多份
      cwd = path.resolve(cwd);
      const key = process.platform === "win32" ? cwd.toLowerCase() : cwd;
      let id = ids.get(key);
      if (!id) {
        id = randomBytes(16).toString("hex");
        ids.set(key, id);
      }
      roots.set(id, cwd);
      return `http://127.0.0.1:${port}/${token}/${id}/${relPath.split("/").map(encodeURIComponent).join("/")}`;
    },
    close() {
      if (closePromise) return closePromise;
      closePromise = new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      });
      return closePromise;
    },
  };
}
