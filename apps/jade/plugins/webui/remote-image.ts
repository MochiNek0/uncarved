// 右栏 Markdown 预览里网上的图片（README 的 logo、徽章）：
// 窗口的 CSP 只许显示本地/blob 图片（对话里模型给的网址图片不加载），预览时由这里代为下载，交给前端做成 blob: 网址。
// 原先放在桌面壳的 src-tauri/src/remote_image.rs，迁入 jade --web 后浏览器和桌面版共用同一份实现与缓存：
// - 只认 http、https；15 秒超时；最大 MAX_BYTES（5 MB），超过的不要；
// - 只收 PNG、JPEG、GIF、WebP、SVG（看内容，不信 Content-Type：出错时网站常给一张 HTML 页面）；
// - 下载的放进缓存（$JADE_HOME/cache/remote-images，文件名是网址的哈希），TTL（7 天）之内再用不再下；
//   过期的在用到时、以及每次启动时（后台）删掉

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

/** 一张图片最大 5 MB */
export const MAX_REMOTE_IMAGE_BYTES = 5 * 1024 * 1024;
/** 缓存 7 天 */
export const REMOTE_IMAGE_TTL_MS = 7 * 24 * 3600 * 1000;
const TIMEOUT_MS = 15_000;

/** 网址的稳定缓存文件名（SHA-256 前 32 位十六进制） */
export function remoteImageKey(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 32);
}

/** 按内容识别图片类型：PNG、JPEG、GIF、WebP 看文件头，SVG 看开头有没有 <svg（前面可以有 <?xml、注释） */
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
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 1024))).toString("utf8").toLowerCase();
  if (head.trimStart().startsWith("<") && head.includes("<svg")) return "image/svg+xml";
  return undefined;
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
  fetch?: typeof fetch;
}

/** 取一张网上的图片：缓存里有、没过期就用缓存的，不然下载、校验内容并存进缓存 */
export async function fetchRemoteImage(url: string, opts: FetchRemoteImageOptions = {}): Promise<{ bytes: Buffer; mediaType: string }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${url} is not an http or https address`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${url} is not an http or https address`);
  }

  const maxBytes = opts.maxBytes ?? MAX_REMOTE_IMAGE_BYTES;
  const ttlMs = opts.ttlMs ?? REMOTE_IMAGE_TTL_MS;
  const now = opts.now ?? Date.now;
  const file = opts.cacheDir ? path.join(opts.cacheDir, remoteImageKey(url)) : undefined;

  if (file) {
    if (!(await isExpired(file, now(), ttlMs))) {
      try {
        const cached = await readFile(file);
        const cachedType = imageMediaType(cached);
        if (cachedType) return { bytes: cached, mediaType: cachedType };
      } catch {}
    }
    await unlink(file).catch(() => {});
  }

  const fetchImpl = opts.fetch ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      headers: { "user-agent": "jade-desktop" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "follow",
    });
  } catch (e) {
    throw new Error(`cannot download ${url}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) throw new Error(`cannot download ${url}: ${res.status}`);

  const tooLarge = () => new Error(`${url} is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();

  const chunks: Buffer[] = [];
  let total = 0;
  if (res.body) {
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw tooLarge();
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } catch (e) {
      if (e instanceof Error && e.message.includes("larger than")) throw e;
      throw new Error(`cannot download ${url}: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw tooLarge();
    chunks.push(buf);
  }

  const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
  const mediaType = imageMediaType(bytes);
  if (!mediaType) throw new Error(`${url} is not a PNG, JPEG, GIF, WebP or SVG image`);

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
