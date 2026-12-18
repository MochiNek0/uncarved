// 工具结果里的图片在卡片里的缩略图（docs/design/desktop.md 4.3 的 image 块）：最长边 THUMB_SIDE 像素的 data URL，
// 原图经 item/details 取。PNG 缩成 PNG（留着透明），JPEG 缩成 JPEG；别的格式（GIF、WebP）解不了，小的原样当缩略图。

import { createRequire } from "node:module";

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
    if (mediaType === "image/png") img = PNG.sync.read(buf);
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

/** 按面积平均缩小 */
function shrink(src: Bitmap, w: number, h: number): Bitmap {
  const out = new Uint8Array(w * h * 4);
  const sum = new Float64Array(w * 4);
  const count = new Float64Array(w);
  for (let ty = 0; ty < h; ty++) {
    const y0 = Math.floor((ty * src.height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * src.height) / h));
    sum.fill(0);
    count.fill(0);
    for (let y = y0; y < y1; y++) {
      for (let tx = 0; tx < w; tx++) {
        const x0 = Math.floor((tx * src.width) / w);
        const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * src.width) / w));
        for (let x = x0; x < x1; x++) {
          const i = (y * src.width + x) * 4;
          for (let c = 0; c < 4; c++) sum[tx * 4 + c]! += src.data[i + c]!;
          count[tx]!++;
        }
      }
    }
    for (let tx = 0; tx < w; tx++) for (let c = 0; c < 4; c++) out[(ty * w + tx) * 4 + c] = Math.round(sum[tx * 4 + c]! / count[tx]!);
  }
  return { width: w, height: h, data: out };
}
