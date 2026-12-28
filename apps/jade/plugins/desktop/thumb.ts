// 工具结果里的图片在卡片里的缩略图（docs/design/desktop.md 4.3 的 image 块）：最长边 THUMB_SIDE 像素的 data URL，
// 原图经 item/details 取。PNG 缩成 PNG（留着透明），JPEG 缩成 JPEG；别的格式（GIF、WebP）解不了，小的原样当缩略图。

//
// 解码是纯 JavaScript，一张 4K 截图几百毫秒：一页对话里的图在 worker 里解（thumbnailLater），不卡住别的会话的流式输出。
// 起不了 worker 时在主线程解，每张之间让出事件循环。

import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

type Codecs = typeof import("./vendor.ts");

let codecs: Codecs | undefined;
/** 解码图片的库第一次真的缩图时才加载：启动时导入 vendor.js（约 110 KB）要十毫秒左右 */
function imageCodecs(): Codecs {
  if (!codecs) {
    const require = createRequire(import.meta.url);
    // 源码（Bun 的测试）导入 vendor.ts；构建后的 plugins-dist 导入打包好的 vendor.js（Node 22.18+ 可同步 require ESM）
    codecs = require(import.meta.url.endsWith(".ts") ? "./vendor.ts" : "./vendor.js") as Codecs;
  }
  return codecs;
}

/** 缩略图的最长边（像素） */
export const THUMB_SIDE = 256;
/** 解不了的图片不超过这么多个 base64 字符时原样当缩略图 */
const SMALL = 48 * 1024;
/** 解码前的上限：太大的图片不解，免得卡住事件循环、占满内存 */
const MAX_PIXELS = 40_000_000;

export interface Thumbnail {
  ref: string;
  width?: number;
  height?: number;
}

interface Bitmap {
  width: number;
  height: number;
  /** RGBA，每个像素 4 个字节 */
  data: Uint8Array;
}

export const dataUrl = (mediaType: string, base64: string) => `data:${mediaType};base64,${base64}`;

/** 一张 base64 的图片的缩略图；解不了又太大时 undefined */
export function thumbnail(mediaType: string, base64: string): Thumbnail | undefined {
  const small = base64.length <= SMALL ? { ref: dataUrl(mediaType, base64) } : undefined;
  try {
    if (mediaType !== "image/png" && mediaType !== "image/jpeg") return small;
    const buf = Buffer.from(base64, "base64");
    const { jpeg, PNG } = imageCodecs();
    let img: Bitmap;
    if (mediaType === "image/png") {
      // pngjs 没有上限：先看 IHDR 里的宽高
      if (!(pngPixels(buf) <= MAX_PIXELS)) return small;
      img = PNG.sync.read(buf);
    }
    else img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: MAX_PIXELS / 1e6 });
    const { width, height } = img;
    const scale = Math.min(1, THUMB_SIDE / Math.max(width, height));
    if (scale === 1 && small) return { ...small, width, height };
    const shrunk = shrink(img, Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
    if (mediaType === "image/png") {
      const out = new PNG({ width: shrunk.width, height: shrunk.height });
      out.data = Buffer.from(shrunk.data);
      return { ref: dataUrl("image/png", PNG.sync.write(out).toString("base64")), width, height };
    }
    const out = jpeg.encode({ width: shrunk.width, height: shrunk.height, data: shrunk.data }, 75);
    return { ref: dataUrl("image/jpeg", Buffer.from(out.data).toString("base64")), width, height };
  } catch {
    return small;
  }
}

/** PNG 有多少像素：签名 8 字节、IHDR 的长度和类型 8 字节，接着是宽和高；不是 PNG 时 NaN */
function pngPixels(buf: Buffer): number {
  if (buf.length < 24 || buf.toString("latin1", 12, 16) !== "IHDR") return Number.NaN;
  return buf.readUInt32BE(16) * buf.readUInt32BE(20);
}

/** 按面积平均缩小。每个源像素都要经过这里：横向的边界先算好，四个通道展开写 */
function shrink(src: Bitmap, w: number, h: number): Bitmap {
  const out = new Uint8Array(w * h * 4);
  const sum = new Float64Array(w * 4);
  const { data } = src;
  const from = new Uint32Array(w);
  const to = new Uint32Array(w);
  for (let tx = 0; tx < w; tx++) {
    from[tx] = Math.floor((tx * src.width) / w);
    to[tx] = Math.max(from[tx]! + 1, Math.floor(((tx + 1) * src.width) / w));
  }
  for (let ty = 0; ty < h; ty++) {
    const y0 = Math.floor((ty * src.height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * src.height) / h));
    sum.fill(0);
    for (let y = y0; y < y1; y++) {
      for (let tx = 0; tx < w; tx++) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        const end = (y * src.width + to[tx]!) * 4;
        for (let i = (y * src.width + from[tx]!) * 4; i < end; i += 4) {
          r += data[i]!;
          g += data[i + 1]!;
          b += data[i + 2]!;
          a += data[i + 3]!;
        }
        const o = tx * 4;
        sum[o]! += r;
        sum[o + 1]! += g;
        sum[o + 2]! += b;
        sum[o + 3]! += a;
      }
    }
    for (let tx = 0; tx < w; tx++) {
      const count = (y1 - y0) * (to[tx]! - from[tx]!);
      for (let c = 0; c < 4; c++) out[(ty * w + tx) * 4 + c] = Math.round(sum[tx * 4 + c]! / count);
    }
  }
  return { width: w, height: h, data: out };
}

// ---------- worker ----------

/** worker 里导入这个模块本身：源码（Bun）是 thumb.ts，构建后是 plugins-dist 的 thumb.js，不用另外打包一个入口。
 * 先听消息再等导入：Bun 里没人听时到的消息就丢了 */
const WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const loaded = import(workerData);
loaded.catch(() => process.exit(1));
parentPort.on("message", async ({ id, mediaType, base64 }) => {
  const { thumbnail } = await loaded;
  parentPort.postMessage({ id, thumb: thumbnail(mediaType, base64) });
});`;
/** 没有图要解这么久以后结束 worker，不一直占着内存 */
const WORKER_IDLE_MS = 10_000;
/** 一张图这么久没解出来：不要它的缩略图了 */
const WORKER_MS = 30_000;

interface Job {
  mediaType: string;
  base64: string;
  done: (t: Thumbnail | undefined) => void;
}

let worker: Worker | undefined;
/** 起不来过：之后都在主线程解 */
let broken = false;
let nextJob = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
/** 交给 worker 还没回来的 */
const jobs = new Map<number, Job>();
/** 主线程解的排成一队 */
let here: Promise<void> = Promise.resolve();

/** 在主线程解：每张之前让出一次事件循环 */
function decodeHere({ mediaType, base64, done }: Job): void {
  here = here.then(() => new Promise((r) => setImmediate(r))).then(() => done(thumbnail(mediaType, base64)));
}

/** 有活时看着它别卡死，没活时到时间结束它 */
function watchWorker(): void {
  clearTimeout(timer);
  timer = setTimeout(
    () => {
      // 正在解的是最早的那张：换到主线程解也一样慢，算解不了
      const stuck = jobs.entries().next().value;
      if (!stuck) return retire();
      jobs.delete(stuck[0]);
      stuck[1].done(undefined);
      lose(worker, false);
    },
    jobs.size ? WORKER_MS : WORKER_IDLE_MS,
  );
  timer.unref?.();
}

function retire(): void {
  const w = worker;
  worker = undefined;
  if (w) void w.terminate();
}

/** worker 没了：没解完的在主线程解 */
function lose(w: Worker | undefined, bad: boolean): void {
  if (!w || worker !== w) return;
  broken ||= bad;
  clearTimeout(timer);
  retire();
  const left = [...jobs.values()];
  jobs.clear();
  for (const j of left) decodeHere(j);
}

function startWorker(): Worker {
  const w = new Worker(WORKER, { eval: true, workerData: import.meta.url });
  // 不拦着 jade 退出
  w.unref();
  w.on("message", ({ id, thumb }: { id: number; thumb?: Thumbnail }) => {
    if (worker !== w) return;
    const j = jobs.get(id);
    jobs.delete(id);
    watchWorker();
    j?.done(thumb);
  });
  w.on("error", () => lose(w, true));
  w.on("exit", () => lose(w, true));
  return w;
}

/** 同 thumbnail，在 worker 里解 */
export function thumbnailLater(mediaType: string, base64: string): Promise<Thumbnail | undefined> {
  return new Promise((done) => {
    const job: Job = { mediaType, base64, done };
    if (broken) return decodeHere(job);
    try {
      worker ??= startWorker();
      const id = nextJob++;
      jobs.set(id, job);
      // 已经在等着解的那张不重新计时：一直有新的来时，卡死的也要看得出来
      if (jobs.size === 1) watchWorker();
      worker.postMessage({ id, mediaType, base64 });
    } catch {
      broken = true;
      if (worker) lose(worker, true);
      else decodeHere(job);
    }
  });
}
