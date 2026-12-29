// 请求里的图片：发出前缩小，并限制一次请求里图片、PDF 的总量。所有请求（主对话、子 Agent、压缩的总结、审查）
// 都经 jade/models 交给 provider，所有来源的图片（read_file、web_fetch、@ 附件、MCP、截图）都在这里处理一次。
//
// - 缩小：最长边超过 MAX_SIDE 的 PNG、JPEG 缩到 MAX_SIDE，编码成 JPEG。服务端本来也会把大图缩到这么大再看，
//   原图只是多传字节：一张 1636×960 的 PNG 帧近 3 MB，缩完约 200 KB。不用缩的大图（超过 SMALL）转成 JPEG 能省下
//   四分之一以上时也转。GIF、WebP 解不了，原样发。日志里存的仍是原图
// - 切开：很长的竖图（整页截图、聊天长图）按最长边缩小后窄得看不清字（1080×8000 只剩 212 宽），从上到下切成几张发
// - 总量：缩完后从最新的往前算，base64 加起来超过 MAX_MEDIA_CHARS 或图片超过 MAX_IMAGES 张时，更早的换成一行说明。
//   服务端对请求体有字节上限（Claude 是 32 MB，有的转发服务更小），超过就是 HTTP 413，历史不变的话之后每次都失败

import { createHash } from "node:crypto";
import type { Block, Message, ModelRequest } from "uncarved";

/** 缩小后的最长边（像素）：Claude 看图时把更大的缩到这么大 */
export const MAX_SIDE = 1568;
/** 一次请求里图片、PDF 的 base64 字符数上限 */
export const MAX_MEDIA_CHARS = 20_000_000;
/** 一次请求里最多几张图片（Claude 是 100） */
export const MAX_IMAGES = 100;
/** 不超过这么多个 base64 字符、尺寸也不用缩的图片不重新编码 */
const SMALL = 200_000;
/** 超过这么多像素的图片不解：免得卡住事件循环、占满内存 */
const MAX_DECODE_PIXELS = 40_000_000;
const JPEG_QUALITY = 85;
/** 高是宽的这么多倍以上、又高过 MAX_SIDE 的图切开发。手机截图（约 2.2 倍）不切 */
const TALL = 2.5;
/** 一张图最多切成几张：每张约 1.6k token，再长的就连宽一起缩小 */
export const MAX_PIECES = 6;
/** 相邻两张重叠的像素：切在一行字中间时，这行在另一张里是完整的 */
const OVERLAP = 48;

interface Bitmap {
  width: number;
  height: number;
  /** RGBA，每个像素 4 个字节 */
  data: Uint8Array;
}

/** 解码、编码图片的库（jpeg-js、pngjs），由调用方从 vendor.ts 传进来 */
export interface Codec {
  jpeg: {
    decode(buf: Uint8Array, opts: { useTArray: true; formatAsRGBA: true; maxResolutionInMP: number }): Bitmap;
    encode(img: { width: number; height: number; data: Uint8Array }, quality: number): { data: Uint8Array };
  };
  PNG: { sync: { read(buf: Buffer): Bitmap } };
}

interface Base64Source {
  type: "base64";
  media_type: string;
  data: string;
}

const isBase64 = (s: unknown): s is Base64Source =>
  typeof s === "object" && s !== null && (s as Base64Source).type === "base64" && typeof (s as Base64Source).data === "string" && typeof (s as Base64Source).media_type === "string";

/** 缩小过的结果：按 source 对象（投影多半沿用同一个对象），对象不同时按内容的哈希 */
const bySource = new WeakMap<object, Base64Source[]>();
const byHash = new Map<string, Base64Source[]>();
const MAX_CACHED = 256;

/** 一张图片发出去的样子：不用改时是原来的 source，很长的竖图是从上到下的几张。没缓存时先让出事件循环：解一张大图要一两百毫秒，连着解十几张界面会卡住 */
export async function fitImage(source: Base64Source, codec: Codec): Promise<Base64Source[]> {
  const known = bySource.get(source);
  if (known) return known;
  const key = createHash("sha1").update(source.data).digest("hex");
  let out = byHash.get(key);
  if (!out) {
    await new Promise((resolve) => setImmediate(resolve));
    out = await shrink(source, codec);
    byHash.set(key, out);
    while (byHash.size > MAX_CACHED) byHash.delete(byHash.keys().next().value!);
  }
  bySource.set(source, out);
  return out;
}

async function shrink(source: Base64Source, codec: Codec): Promise<Base64Source[]> {
  const type = source.media_type;
  if (type !== "image/png" && type !== "image/jpeg") return [source];
  try {
    const buf = Buffer.from(source.data, "base64");
    const size = type === "image/png" ? pngSize(buf) : undefined;
    if (size && size.width * size.height > MAX_DECODE_PIXELS) return [source];
    const img = type === "image/png" ? codec.PNG.sync.read(buf) : codec.jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: MAX_DECODE_PIXELS / 1e6 });
    const orientation = type === "image/jpeg" ? jpegOrientation(buf) : 1;
    const encode = (b: Bitmap): Base64Source => ({
      ...source,
      media_type: "image/jpeg",
      data: Buffer.from(codec.jpeg.encode({ ...b, data: onWhite(b.data) }, JPEG_QUALITY).data).toString("base64"),
    });
    // 转正以后的宽高（5 到 8 是横竖对调的）
    const [w, h] = orientation >= 5 ? [img.height, img.width] : [img.width, img.height];
    if (h > MAX_SIDE && h >= w * TALL) {
      const pieces: Base64Source[] = [];
      for (const piece of slices(orient(img, orientation))) {
        // 每张编码要一两百毫秒：中间让出事件循环，界面不卡
        await new Promise((resolve) => setImmediate(resolve));
        pieces.push(encode(piece));
      }
      return pieces;
    }
    const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
    if (scale === 1 && source.data.length <= SMALL) return [source];
    const sized = scale === 1 ? img : resample(img, Math.max(1, Math.round(img.width * scale)), Math.max(1, Math.round(img.height * scale)));
    // jpeg-js 不管 EXIF 的方向，重新编码的 JPEG 也不带 EXIF：先把像素转正，不然竖拍的照片发出去是横的
    const out = encode(orient(sized, orientation));
    // 尺寸没变时，省得不多就不换：换了格式，缓存的前缀也跟着变
    if (scale === 1 && out.data.length > source.data.length * 0.75) return [source];
    return [out];
  } catch {
    return [source];
  }
}

/** 把一张很长的竖图从上到下切成最多 MAX_PIECES 张，每张不超过 MAX_SIDE 高，相邻的重叠 OVERLAP */
function slices(img: Bitmap): Bitmap[] {
  const longest = MAX_PIECES * (MAX_SIDE - OVERLAP) + OVERLAP;
  const scale = Math.min(1, MAX_SIDE / img.width, longest / img.height);
  const whole = scale === 1 ? img : resample(img, Math.max(1, Math.round(img.width * scale)), Math.min(longest, Math.round(img.height * scale)));
  const n = Math.ceil((whole.height - OVERLAP) / (MAX_SIDE - OVERLAP));
  const step = Math.ceil((whole.height - OVERLAP) / n);
  const row = whole.width * 4;
  return Array.from({ length: n }, (_, i) => {
    const top = i * step;
    const bottom = Math.min(whole.height, top + step + OVERLAP);
    return { width: whole.width, height: bottom - top, data: whole.data.subarray(top * row, bottom * row) };
  });
}

/** JPEG 里 EXIF 的 Orientation（1 到 8，1 是正的）；没有、读不懂时是 1 */
export function jpegOrientation(buf: Uint8Array): number {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.length < 4 || view.getUint16(0) !== 0xffd8) return 1;
  let at = 2;
  while (at + 4 <= buf.length && buf[at] === 0xff) {
    const marker = buf[at + 1]!;
    // 图像数据开始了：后面没有 EXIF
    if (marker === 0xda || marker === 0xd9) return 1;
    const len = view.getUint16(at + 2);
    if (len < 2) return 1;
    const body = at + 4;
    if (marker === 0xe1 && body + 14 <= buf.length && String.fromCharCode(...buf.subarray(body, body + 6)) === "Exif\0\0") {
      const tiff = body + 6;
      const le = view.getUint16(tiff) === 0x4949;
      const u16 = (o: number) => (o + 2 <= buf.length ? view.getUint16(o, le) : 0);
      const u32 = (o: number) => (o + 4 <= buf.length ? view.getUint32(o, le) : 0);
      const ifd = tiff + u32(tiff + 4);
      const n = u16(ifd);
      for (let i = 0; i < n; i++) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > buf.length) break;
        if (u16(entry) === 0x0112) {
          const o = u16(entry + 8);
          return o >= 1 && o <= 8 ? o : 1;
        }
      }
      return 1;
    }
    at = body + len - 2;
  }
  return 1;
}

/** 按 EXIF 的 Orientation 把像素转成正着看的样子（2 到 8：镜像、旋转、转置） */
export function orient(src: Bitmap, o: number): Bitmap {
  if (o < 2 || o > 8) return src;
  const { width: w, height: h } = src;
  const swap = o >= 5;
  const W = swap ? h : w;
  const H = swap ? w : h;
  const out = new Uint8Array(src.data.length);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      // 目标 (x, y) 取原图的哪个像素
      const [sx, sy] =
        o === 2 ? [w - 1 - x, y]
        : o === 3 ? [w - 1 - x, h - 1 - y]
        : o === 4 ? [x, h - 1 - y]
        : o === 5 ? [y, x]
        : o === 6 ? [y, h - 1 - x]
        : o === 7 ? [w - 1 - y, h - 1 - x]
        : [w - 1 - y, x];
      const i = (sy * w + sx) * 4;
      const j = (y * W + x) * 4;
      out[j] = src.data[i]!;
      out[j + 1] = src.data[i + 1]!;
      out[j + 2] = src.data[i + 2]!;
      out[j + 3] = src.data[i + 3]!;
    }
  }
  return { width: W, height: H, data: out };
}

/** PNG 的宽高（IHDR），解码前看一眼，太大的不解 */
function pngSize(buf: Buffer): { width: number; height: number } | undefined {
  if (buf.length < 24 || buf.toString("ascii", 12, 16) !== "IHDR") return undefined;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** 半透明的像素铺在白底上：JPEG 没有透明，直接丢掉 alpha 的话透明处多半是黑的 */
function onWhite(data: Uint8Array): Uint8Array {
  let opaque = true;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      opaque = false;
      break;
    }
  }
  if (opaque) return data;
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3]! / 255;
    for (let c = 0; c < 3; c++) out[i + c] = Math.round(data[i + c]! * a + 255 * (1 - a));
    out[i + 3] = 255;
  }
  return out;
}

/** 按面积平均缩小 */
function resample(src: Bitmap, w: number, h: number): Bitmap {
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

const isMedia = (b: Block): b is Extract<Block, { kind: "image" | "document" | "video" }> => b.kind === "image" || b.kind === "document" || b.kind === "video";
const hasMedia = (blocks: Block[]): boolean => blocks.some((b) => isMedia(b) || (b.kind === "tool_result" && hasMedia(b.content)));

/** 请求里有没有图片、PDF、视频：没有时不用加载解码的库 */
export const hasMediaIn = (request: ModelRequest): boolean => request.messages.some((m) => hasMedia(m.content));

export interface FitOptions {
  maxChars?: number;
  maxImages?: number;
  /** 发给的模型能不能看视频（JADE_VIDEO）；不能时（默认）视频换成一行说明 */
  video?: boolean;
}

/** 模型不能看视频时视频块换成的说明：换了模型、或者是能看视频的模型那时读的 */
const NO_VIDEO =
  "[video omitted: the model in use cannot watch videos; read the file again with read_file, which then returns frames taken from it]";

/**
 * 发出前的请求：图片缩小，较早的图片、PDF、视频超出总量时换成一行说明；模型不能看视频时视频都换成说明。没有这些时原样返回同一个对象。
 * 只换工具结果和用户消息里的块（图片、PDF 不会出现在模型的输出里，I-6）
 */
export async function fitRequest(request: ModelRequest, codec: Codec, opts: FitOptions = {}): Promise<ModelRequest> {
  if (!hasMediaIn(request)) return request;
  const maxChars = opts.maxChars ?? MAX_MEDIA_CHARS;
  const maxImages = opts.maxImages ?? MAX_IMAGES;
  const fitted: Message[] = [];
  /** 切开的长图：前面那句说明 → 切成的几张 */
  const cut = new Map<Block, Block[]>();
  for (const m of request.messages) fitted.push(hasMedia(m.content) ? { ...m, content: await fitBlocks(m.content, codec, opts.video ?? false, cut) } : m);
  // 从最新的往前数，超出的标记下来
  const dropped = new Set<Block>();
  let chars = 0;
  let images = 0;
  const visit = (blocks: Block[]) => {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i]!;
      if (b.kind === "tool_result") visit(b.content);
      if (!isMedia(b)) continue;
      const size = isBase64(b.source) ? b.source.data.length : 0;
      const over = chars + size > maxChars || (b.kind === "image" && images + 1 > maxImages);
      if (over) dropped.add(b);
      else {
        chars += size;
        if (b.kind === "image") images++;
      }
    }
  };
  for (let i = fitted.length - 1; i >= 0; i--) visit(fitted[i]!.content);
  // 切开的长图放不下其中一张时整张都不发，说明换成一句：只剩几张的话，前面那句说的张数就不对了
  const gone = new Set<Block>();
  for (const [note, pieces] of cut) {
    if (!pieces.some((p) => dropped.has(p))) continue;
    for (const p of pieces) gone.add(p);
    dropped.add(note);
  }
  const omitIn = (blocks: Block[]): Block[] => blocks.filter((b) => !gone.has(b)).map((b) => omit(b, dropped, maxChars, maxImages, omitIn));
  const messages: Message[] = dropped.size === 0 ? fitted : fitted.map((m) => (hasMedia(m.content) ? { ...m, content: omitIn(m.content) } : m));
  return { ...request, messages };
}

async function fitBlocks(blocks: Block[], codec: Codec, video: boolean, cut: Map<Block, Block[]>): Promise<Block[]> {
  const out: Block[] = [];
  for (const b of blocks) {
    if (b.kind === "image" && isBase64(b.source)) {
      const sources = await fitImage(b.source, codec);
      const images = sources.map((source): Block => (source === b.source ? b : { ...b, source }));
      if (sources.length > 1) {
        const text = `[the next ${sources.length} images are one tall image cut into pieces, from top to bottom; each piece repeats a little of the one before]`;
        const note: Block = { kind: "text", text, origin: { by: "runtime" }, trust: "trusted" };
        out.push(note);
        cut.set(note, images);
      }
      out.push(...images);
    } else if (b.kind === "video" && !video) out.push({ kind: "text", text: NO_VIDEO, origin: { by: "runtime" }, trust: "trusted" });
    else if (b.kind === "tool_result" && hasMedia(b.content)) out.push({ ...b, content: await fitBlocks(b.content, codec, video, cut) });
    else out.push(b);
  }
  return out;
}

function omit(b: Block, dropped: Set<Block>, maxChars: number, maxImages: number, omitIn: (blocks: Block[]) => Block[]): Block {
  if (dropped.has(b)) {
    // text：切开的长图前面的说明，代表整张图
    const what = b.kind === "image" || b.kind === "text" ? "image" : b.kind === "video" ? "video" : "document";
    const limit = `${Math.round(maxChars / 1e6)} MB${what === "image" ? ` or ${maxImages} images` : ""}`;
    return {
      kind: "text",
      text: `[${what} omitted from this request: together with the newer ones it would go over ${limit}; read it again if it is still needed]`,
      origin: { by: "runtime" },
      trust: "trusted",
    };
  }
  if (b.kind === "tool_result" && hasMedia(b.content)) return { ...b, content: omitIn(b.content) };
  return b;
}
