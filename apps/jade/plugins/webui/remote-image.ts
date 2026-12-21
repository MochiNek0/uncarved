// 右栏 Markdown 预览里网上的图片（README 的 logo、徽章）：
// 窗口的 CSP 只许显示本地/blob 图片（对话里模型给的网址图片不加载），预览时由这里代为下载，交给前端做成 blob: 网址。
// 原先放在桌面壳的 src-tauri/src/remote_image.rs，迁入 jade --web 后浏览器和桌面版共用同一份实现与缓存：
// - 只认 http、https；15 秒超时；最大 MAX_BYTES（5 MB），超过的不要；
// - 只连公网地址（SSRF）：README 是别人写的，不能借它去连 127.0.0.1、局域网、云主机的元数据服务。网址里直接写的 IP、
//   DNS 解出来的每个地址都要是公网的，连接就连校验过的那个地址（node:http 的 lookup，DNS rebinding 换不了）；
//   重定向自己跟（最多 MAX_REDIRECTS 跳），每一跳重新校验；
// - 只收 PNG、JPEG、GIF、WebP、SVG（看内容，不信 Content-Type：出错时网站常给一张 HTML 页面）；
//   SVG 要以 <svg 为根元素，带脚本、事件属性、foreignObject 等的不要（前端只用 <img> 显示，这是第二层）；
// - 同一张同时只下一次，同时最多下 MAX_CONCURRENT 张；
// - 下载的放进缓存（$JADE_HOME/cache/remote-images，文件名是网址的哈希），TTL（7 天）之内再用不再下；
//   过期的在用到时、以及每次启动时（后台）删掉

import { createHash } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import path from "node:path";
import { pipeline, type Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

/** 一张图片最大 5 MB */
export const MAX_REMOTE_IMAGE_BYTES = 5 * 1024 * 1024;
/** 缓存 7 天 */
export const REMOTE_IMAGE_TTL_MS = 7 * 24 * 3600 * 1000;
const TIMEOUT_MS = 15_000;
/** 最多跟几次重定向 */
export const MAX_REDIRECTS = 5;
/** 同时最多下载几张 */
const MAX_CONCURRENT = 6;

/** 网址的稳定缓存文件名（SHA-256 前 32 位十六进制） */
export function remoteImageKey(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 32);
}

/** SVG：去掉开头的 BOM、空白、<?xml ...?>、注释、<!DOCTYPE svg ...>（不许带内部子集 [...]）之后，根元素要是 <svg */
function isSvg(bytes: Uint8Array): boolean {
  let s = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 4096))).toString("utf8").replace(/^\uFEFF/, "");
  for (;;) {
    s = s.trimStart();
    const lower = s.slice(0, 16).toLowerCase();
    if (lower.startsWith("<?xml")) {
      const end = s.indexOf("?>");
      if (end < 0) return false;
      s = s.slice(end + 2);
    } else if (lower.startsWith("<!--")) {
      const end = s.indexOf("-->", 4);
      if (end < 0) return false;
      s = s.slice(end + 3);
    } else if (lower.startsWith("<!doctype")) {
      const m = /^<!doctype\s+svg\b[^>[]*>/i.exec(s);
      if (!m) return false;
      s = s.slice(m[0].length);
    } else {
      return /^<svg[\s>/]/i.test(s);
    }
  }
}

/** 按内容识别图片类型：PNG、JPEG、GIF、WebP 看文件头，SVG 看根元素是不是 <svg（前面可以有 <?xml、注释、<!DOCTYPE svg） */
export function imageMediaType(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (isSvg(bytes)) return "image/svg+xml";
  return undefined;
}

/**
 * SVG 里有没有能执行、能嵌别的文档或者去连别处的东西：<script>、on* 事件属性、<foreignObject>（能放 HTML）、
 * <iframe>/<embed>/<object>/<handler>/<listener>、javascript: 网址、改 href 的动画（<set>/<animate> 的 attributeName="href"）、
 * 实体声明，以及 href 里 http(s)、data:image/、页内 #id、相对路径以外的网址（data:text/html 之类）。数字字符引用先解开再看。
 * （徽章的 logo 是 <image href="data:image/svg+xml;...">、带链接的徽章有 <a href="https://...">，这些要留着）
 * 有就整张不要，不去修（徽章、logo 都用不着这些）
 */
export function svgIsActive(bytes: Uint8Array): boolean {
  const s = Buffer.from(bytes)
    .toString("utf8")
    .replace(/&#(x[0-9a-f]+|\d+);?/gi, (_, n: string) => {
      const code = n[0] === "x" || n[0] === "X" ? parseInt(n.slice(1), 16) : Number(n);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .toLowerCase();
  if (/<(?:[\w-]+:)?(?:script|foreignobject|iframe|embed|object|handler|listener)\b/.test(s)) return true;
  if (/[\s"'/]on[a-z]+\s*=/.test(s) || /javascript\s*:/.test(s) || /<!entity/.test(s) || /attributename\s*=\s*["']?\s*(?:xlink:)?href/.test(s)) return true;
  for (const m of s.matchAll(/(?:xlink:)?href\s*=\s*(["'])([^]*?)\1/g)) {
    const v = m[2]!.replace(/[\t\n\r]/g, "").trim();
    const scheme = /^([a-z][a-z0-9+.-]*):/.exec(v)?.[1];
    if (scheme && scheme !== "http" && scheme !== "https" && !(scheme === "data" && v.startsWith("data:image/"))) return true;
  }
  return false;
}

/** 收不收这些字节：认得的图片，SVG 还要不带脚本等（svgIsActive） */
function acceptedType(bytes: Uint8Array): string | undefined {
  const t = imageMediaType(bytes);
  return t === "image/svg+xml" && svgIsActive(bytes) ? undefined : t;
}

const v4Public = (a: number, b: number, c: number): boolean =>
  !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && (b & 0xc0) === 64) ||
    (a === 169 && b === 254) ||
    (a === 172 && (b & 0xf0) === 16) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b & 0xfe) === 18) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );

function parseV4(s: string): number[] | undefined {
  const parts = s.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return undefined;
  return parts.map(Number);
}

/** IPv6 → 8 个 16 位数；可以带 %zone、末尾写成点分 IPv4 */
function parseV6(s: string): number[] | undefined {
  s = s.replace(/%.*$/, "");
  const lastColon = s.lastIndexOf(":");
  if (lastColon < 0) return undefined;
  if (s.includes(".", lastColon)) {
    const v4 = parseV4(s.slice(lastColon + 1));
    if (!v4) return undefined;
    s = `${s.slice(0, lastColon + 1)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const nums = (h: string) => (h === "" ? [] : h.split(":").map((x) => (/^[0-9a-f]{1,4}$/i.test(x) ? parseInt(x, 16) : NaN)));
  const head = nums(halves[0]!);
  const rest = halves.length === 2 ? nums(halves[1]!) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return undefined;
  const out = [...head, ...Array<number>(fill).fill(0), ...rest];
  return out.every((n) => Number.isInteger(n)) ? out : undefined;
}

/**
 * 是不是公网地址。不是的：IPv4 的 0/8、10/8、100.64/10、127/8、169.254/16、172.16/12、192.0.0/24、192.0.2/24、192.168/16、
 * 198.18/15、198.51.100/24、203.0.113/24、224/4 以上；IPv6 只认 2000::/3（全球单播），其中文档用的 2001:db8::/32、Teredo 2001::/32 不算，
 * 6to4（2002::/16）、NAT64（64:ff9b::/96）、IPv4-mapped（::ffff:0:0/96）看里面的 IPv4。认不出的不算
 */
export function isPublicAddress(ip: string): boolean {
  const v4 = parseV4(ip);
  if (v4) return v4Public(v4[0]!, v4[1]!, v4[2]!);
  const h = parseV6(ip);
  if (!h) return false;
  const embedded = (hi: number, lo: number) => v4Public(hi >> 8, hi & 0xff, lo >> 8);
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) return embedded(h[6]!, h[7]!);
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return embedded(h[6]!, h[7]!);
  if ((h[0]! & 0xe000) !== 0x2000) return false;
  if (h[0] === 0x2001 && (h[1] === 0x0db8 || h[1] === 0)) return false;
  if (h[0] === 0x2002) return embedded(h[1]!, h[2]!);
  return true;
}

/** 给 node:http 的 lookup：DNS 解出来的地址都要是公网的，连接就用这些地址（不再另外解析一次） */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { family: options.family, hints: options.hints, all: true }, (err, addresses: LookupAddress[]) => {
    if (err) return callback(err, "");
    const bad = addresses.find((a) => !isPublicAddress(a.address));
    if (bad || addresses.length === 0) {
      return callback(Object.assign(new Error(`${hostname} is not a public address${bad ? ` (${bad.address})` : ""}`), { code: "ENOTPUBLIC" }), "");
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

/** 一次 GET 的回应（不跟重定向） */
interface Hop {
  status: number;
  header(name: string): string | undefined;
  body: AsyncIterable<Uint8Array>;
  /** 不读了：断开连接 */
  cancel(): void;
}

const HEADERS = { "user-agent": "jade-desktop" };

function nodeGet(url: URL, signal: AbortSignal): Promise<Hop> {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http).request(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: HEADERS,
        lookup: publicLookup,
        agent: false,
        signal,
      },
      (res) => {
        const enc = String(res.headers["content-encoding"] ?? "").trim().toLowerCase();
        const decoder = enc === "gzip" || enc === "x-gzip" ? createGunzip() : enc === "deflate" ? createInflate() : enc === "br" ? createBrotliDecompress() : undefined;
        const body: Readable = decoder ? pipeline(res, decoder, () => {}) : res;
        resolve({
          status: res.statusCode ?? 0,
          header: (name) => {
            const v = res.headers[name.toLowerCase()];
            return Array.isArray(v) ? v[0] : v;
          },
          body,
          cancel: () => {
            res.destroy();
            req.destroy();
          },
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function* readerOf(stream: ReadableStream<Uint8Array> | null): AsyncIterable<Uint8Array> {
  if (!stream) return;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** 测试换成假的 fetch 时：同样不跟重定向，交给下面一跳一跳地校验（不过 DNS 解析不在这里校验） */
const fetchGet =
  (f: typeof fetch) =>
  async (url: URL, signal: AbortSignal): Promise<Hop> => {
    const res = await f(url.href, { headers: HEADERS, signal, redirect: "manual" });
    return {
      status: res.status,
      header: (name) => res.headers.get(name) ?? undefined,
      body: readerOf(res.body),
      cancel: () => void res.body?.cancel().catch(() => {}),
    };
  };

const httpUrl = (u: string, base?: URL): URL | undefined => {
  try {
    const parsed = new URL(u, base);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/** 网址里直接写的 IP 不经过 lookup，这里先看 */
function checkHost(url: URL): void {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicAddress(host)) throw new Error(`${host} is not a public address`);
}

/** 跟着重定向下载到 2xx 的那一跳 */
async function follow(url: URL, get: (url: URL, signal: AbortSignal) => Promise<Hop>, signal: AbortSignal): Promise<Hop> {
  let current = url;
  for (let hops = 0; ; hops++) {
    checkHost(current);
    const r = await get(current, signal);
    if (r.status >= 300 && r.status < 400 && r.status !== 304) {
      r.cancel();
      const next = httpUrl(r.header("location") ?? "", current);
      if (!next) throw new Error(`${r.status} redirect without an http or https location`);
      if (hops >= MAX_REDIRECTS) throw new Error("too many redirects");
      current = next;
      continue;
    }
    if (r.status < 200 || r.status >= 300) {
      r.cancel();
      throw new Error(String(r.status));
    }
    return r;
  }
}

async function isExpired(file: string, now: number, ttlMs: number): Promise<boolean> {
  try {
    const s = await stat(file);
    return now - s.mtimeMs > ttlMs;
  } catch {
    return true;
  }
}

/** 删掉缓存目录里过期的文件 */
export async function purgeRemoteImages(dir: string, ttlMs = REMOTE_IMAGE_TTL_MS, now = Date.now()): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  await Promise.all(
    entries.map(async (name) => {
      const full = path.join(dir, name);
      if (await isExpired(full, now, ttlMs)) {
        await unlink(full).catch(() => {});
      }
    }),
  );
}

export interface FetchRemoteImageOptions {
  cacheDir?: string;
  ttlMs?: number;
  maxBytes?: number;
  now?: () => number;
  /** 测试用：换掉下载（不给就用 node:http(s)，连接前校验 DNS 解出的地址） */
  fetch?: typeof fetch;
}

/** 缓存里没过期、不超过 maxBytes、内容还认得的那一份；不能用的删掉 */
async function readCached(file: string, now: number, ttlMs: number, maxBytes: number): Promise<{ bytes: Buffer; mediaType: string } | undefined> {
  try {
    const s = await stat(file);
    if (s.isFile() && now - s.mtimeMs <= ttlMs && s.size <= maxBytes) {
      const cached = await readFile(file);
      const cachedType = acceptedType(cached);
      if (cachedType) return { bytes: cached, mediaType: cachedType };
    }
  } catch {}
  await unlink(file).catch(() => {});
  return undefined;
}

/** 正在下的：同一张同时只下一次 */
const inflight = new Map<string, Promise<{ bytes: Buffer; mediaType: string }>>();
let active = 0;
const waiting: (() => void)[] = [];

/** 同时最多 MAX_CONCURRENT 个下载；放出的名额直接交给排着队的 */
async function limited<T>(run: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT) await new Promise<void>((r) => waiting.push(r));
  else active++;
  try {
    return await run();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

/** 取一张网上的图片：缓存里有、没过期就用缓存的，不然下载、校验内容并存进缓存 */
export async function fetchRemoteImage(url: string, opts: FetchRemoteImageOptions = {}): Promise<{ bytes: Buffer; mediaType: string }> {
  const parsed = httpUrl(url);
  if (!parsed) throw new Error(`${url} is not an http or https address`);
  const maxBytes = opts.maxBytes ?? MAX_REMOTE_IMAGE_BYTES;
  const key = `${opts.cacheDir ?? ""}\n${maxBytes}\n${url}`;
  const running = inflight.get(key);
  if (running) return running;
  const p = download(url, parsed, maxBytes, opts).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function download(url: string, parsed: URL, maxBytes: number, opts: FetchRemoteImageOptions): Promise<{ bytes: Buffer; mediaType: string }> {
  const ttlMs = opts.ttlMs ?? REMOTE_IMAGE_TTL_MS;
  const now = opts.now ?? Date.now;
  const file = opts.cacheDir ? path.join(opts.cacheDir, remoteImageKey(url)) : undefined;

  if (file) {
    const cached = await readCached(file, now(), ttlMs, maxBytes);
    if (cached) return cached;
  }

  const tooLarge = () => new Error(`${url} is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
  const bytes = await limited(async () => {
    const get = opts.fetch ? fetchGet(opts.fetch) : nodeGet;
    let res: Hop;
    try {
      res = await follow(parsed, get, AbortSignal.timeout(TIMEOUT_MS));
    } catch (e) {
      throw new Error(`cannot download ${url}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const declared = Number(res.header("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      res.cancel();
      throw tooLarge();
    }
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const value of res.body) {
        total += value.byteLength;
        if (total > maxBytes) {
          res.cancel();
          throw tooLarge();
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } catch (e) {
      res.cancel();
      if (e instanceof Error && e.message.includes("larger than")) throw e;
      throw new Error(`cannot download ${url}: ${e instanceof Error ? e.message : String(e)}`);
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
  });

  const mediaType = acceptedType(bytes);
  if (!mediaType) {
    throw new Error(imageMediaType(bytes) ? `${url} is an SVG with scripts or external content; not shown` : `${url} is not a PNG, JPEG, GIF, WebP or SVG image`);
  }

  // 存不下也照常显示；先写到临时文件再改名，同时取同一张时不会读到写了一半的
  if (file) {
    try {
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      await writeFile(tmp, bytes);
      try {
        await rename(tmp, file);
      } catch {
        await unlink(tmp).catch(() => {});
      }
    } catch {}
  }

  return { bytes, mediaType };
}
