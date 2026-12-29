import { describe, expect, test } from "bun:test";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import type { Block, Message, ModelRequest } from "uncarved";
import { type Codec, fitRequest, jpegOrientation, MAX_PIECES, MAX_SIDE, orient } from "../plugins/models/images.ts";

const codec = { jpeg, PNG } as unknown as Codec;

/** 一张 PNG：noisy 时每个像素随机（压不小，像截图里的照片），否则是一种颜色 */
function png(width: number, height: number, { noisy = false, alpha = 255 } = {}): string {
  const img = new PNG({ width, height });
  let seed = 1;
  for (let i = 0; i < img.data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      img.data[i + c] = noisy ? seed & 0xff : 0;
    }
    img.data[i + 3] = alpha;
  }
  return PNG.sync.write(img).toString("base64");
}

const image = (data: string, media_type = "image/png"): Block => ({ kind: "image", source: { type: "base64", media_type, data }, origin: { by: "tool", name: "read_file" }, trust: "untrusted" });
const result = (id: string, ...content: Block[]): Message => ({ role: "user", content: [{ kind: "tool_result", toolUseId: id, content, isError: false, origin: { by: "runtime" }, trust: "untrusted" }] });
const text = (role: Message["role"], t: string): Message => ({ role, content: [{ kind: "text", text: t, origin: { by: role === "user" ? "user" : "model" }, trust: "trusted" } as Block] });
const req = (...messages: Message[]): ModelRequest => ({ system: [], tools: [], messages });

const inner = (m: Message): Block[] => (m.content[0] as Extract<Block, { kind: "tool_result" }>).content;
const sourceOf = (b: Block) => (b as Extract<Block, { kind: "image" }>).source as { media_type: string; data: string };

describe("images in requests", () => {
  test("a request without images is the same object", async () => {
    const r = req(text("user", "hi"), text("assistant", "hello"));
    expect(await fitRequest(r, codec)).toBe(r);
  });

  test("a large image is shrunk to MAX_SIDE and sent as JPEG", async () => {
    const data = png(2000, 1000, { noisy: true });
    const out = await fitRequest(req(text("user", "look"), result("t1", image(data))), codec);
    const s = sourceOf(inner(out.messages[1]!)[0]!);
    expect(s.media_type).toBe("image/jpeg");
    const decoded = jpeg.decode(Buffer.from(s.data, "base64"));
    expect([decoded.width, decoded.height]).toEqual([MAX_SIDE, 784]);
    expect(s.data.length).toBeLessThan(data.length);
  });

  test("a tall image is cut into pieces that stay readable, top to bottom; the note says so", async () => {
    // 上半黑、下半白
    const img = new PNG({ width: 300, height: 8000 });
    img.data.fill(255);
    for (let i = 0; i < img.data.length / 2; i++) if (i % 4 !== 3) img.data[i] = 0;
    const r = req(result("t1", image(PNG.sync.write(img).toString("base64"))));
    const blocks = inner((await fitRequest(r, codec)).messages[0]!);
    expect((blocks[0] as { text: string }).text).toContain("the next 6 images are one tall image");
    const pieces = blocks.slice(1).map((b) => jpeg.decode(Buffer.from(sourceOf(b).data, "base64")));
    expect(pieces).toHaveLength(MAX_PIECES);
    for (const p of pieces) {
      expect(p.width).toBe(300);
      expect(p.height).toBeLessThanOrEqual(MAX_SIDE);
    }
    // 合起来盖住整张，只多出重叠的部分
    expect(pieces.reduce((n, p) => n + p.height, 0)).toBe(8000 + 5 * 48);
    expect(pieces[0]!.data[0]).toBeLessThan(10);
    expect(pieces.at(-1)!.data[0]).toBeGreaterThan(245);
    // 再长的连宽一起缩小，张数不超
    const longer = inner((await fitRequest(req(result("t1", image(png(300, 12000)))), codec)).messages[0]!);
    expect(longer).toHaveLength(MAX_PIECES + 1);
    // 手机截图不切
    expect(inner((await fitRequest(req(result("t1", image(png(1080, 2400)))), codec)).messages[0]!)).toHaveLength(1);
  });

  test("a tall image that does not fit whole is left out whole, with one note instead of a wrong count", async () => {
    const tall = image(png(300, 8000));
    const newer = image(png(10, 10));
    // 6 张里放得下 5 张
    const out = await fitRequest(req(result("t1", tall), text("assistant", "x"), result("t2", newer)), codec, { maxImages: 6 });
    expect(inner(out.messages[0]!)).toMatchObject([{ kind: "text", text: expect.stringContaining("[image omitted from this request") }]);
    expect(inner(out.messages[2]!)).toEqual([newer]);
    const fits = await fitRequest(req(result("t1", tall), text("assistant", "x"), result("t2", newer)), codec, { maxImages: 7 });
    expect(inner(fits.messages[0]!)).toHaveLength(MAX_PIECES + 1);
  });

  test("a small image is sent as it is", async () => {
    const block = image(png(200, 100));
    const out = await fitRequest(req(result("t1", block)), codec);
    expect(inner(out.messages[0]!)[0]).toBe(block);
  });

  test("transparent pixels become white, not black, in the JPEG", async () => {
    const out = await fitRequest(req(result("t1", image(png(2000, 400, { alpha: 0 })))), codec);
    const decoded = jpeg.decode(Buffer.from(sourceOf(inner(out.messages[0]!)[0]!).data, "base64"));
    expect(decoded.data[0]).toBeGreaterThan(250);
  });

  test("over the budget, the oldest images are replaced by a note and the newest are kept", async () => {
    const a = png(300, 300, { noisy: true });
    const b = png(301, 300, { noisy: true });
    const c = png(302, 300, { noisy: true });
    const r = req(result("t1", image(a)), text("assistant", "x"), result("t2", image(b)), text("assistant", "y"), result("t3", image(c)));
    // 留得下两张，放不下三张
    const out = await fitRequest(r, codec, { maxChars: a.length + b.length + c.length - 10 });
    const first = inner(out.messages[0]!)[0]!;
    expect(first.kind).toBe("text");
    expect((first as { text: string }).text).toContain("image omitted");
    expect(inner(out.messages[2]!)[0]!.kind).toBe("image");
    expect(inner(out.messages[4]!)[0]!.kind).toBe("image");
    // 原来的请求没被改
    expect(inner(r.messages[0]!)[0]!.kind).toBe("image");
  });

  test("a JPEG is turned upright by its EXIF orientation before it is shrunk", async () => {
    // 2000×1000，左半红、右半蓝；Orientation=6 是要顺时针转 90° 才正：转正后是竖的，红在上、蓝在下
    const w = 2000;
    const h = 1000;
    const pixels = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const left = i % w < w / 2;
      pixels.set(left ? [255, 0, 0, 255] : [0, 0, 255, 255], i * 4);
    }
    const raw = Buffer.from(jpeg.encode({ width: w, height: h, data: pixels }, 90).data);
    const exif = (o: number) => {
      const tiff = Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0, 0, 0]);
      const body = Buffer.concat([Buffer.from("Exif\0\0", "binary"), tiff]);
      const len = Buffer.alloc(2);
      len.writeUInt16BE(body.length + 2);
      return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), len, body, raw.subarray(2)]);
    };
    expect(jpegOrientation(exif(6))).toBe(6);
    expect(jpegOrientation(raw)).toBe(1);

    const out = await fitRequest(req(result("t1", image(exif(6).toString("base64"), "image/jpeg"))), codec);
    const d = jpeg.decode(Buffer.from(sourceOf(inner(out.messages[0]!)[0]!).data, "base64"));
    expect([d.width, d.height]).toEqual([784, MAX_SIDE]);
    const at = (x: number, y: number) => [...d.data.subarray((y * d.width + x) * 4, (y * d.width + x) * 4 + 3)];
    expect(at(392, 200)[0]).toBeGreaterThan(200); // 上面红
    expect(at(392, 1368)[2]).toBeGreaterThan(200); // 下面蓝

    // 其余几种方向：宽高对不对，一个角上的像素从哪来
    const tiny = { width: 3, height: 2, data: new Uint8Array(24).map((_, i) => (i % 4 === 0 ? i / 4 : 255)) };
    // 原图按行排是 0 1 2 / 3 4 5
    const firsts = (o: number) => {
      const r = orient(tiny, o);
      return [r.width, r.height, ...Array.from({ length: r.width * r.height }, (_, k) => r.data[k * 4])];
    };
    expect(firsts(1)).toEqual([3, 2, 0, 1, 2, 3, 4, 5]);
    expect(firsts(2)).toEqual([3, 2, 2, 1, 0, 5, 4, 3]);
    expect(firsts(3)).toEqual([3, 2, 5, 4, 3, 2, 1, 0]);
    expect(firsts(4)).toEqual([3, 2, 3, 4, 5, 0, 1, 2]);
    expect(firsts(5)).toEqual([2, 3, 0, 3, 1, 4, 2, 5]);
    expect(firsts(6)).toEqual([2, 3, 3, 0, 4, 1, 5, 2]);
    expect(firsts(7)).toEqual([2, 3, 5, 2, 4, 1, 3, 0]);
    expect(firsts(8)).toEqual([2, 3, 2, 5, 1, 4, 0, 3]);
  });

  test("a video goes only to a model that can watch videos; otherwise it becomes a note saying to read the file again", async () => {
    const video: Block = { kind: "video", source: { type: "base64", media_type: "video/mp4", data: "AAAA" }, origin: { by: "tool", name: "read_file" }, trust: "untrusted" };
    const r = req(result("a", video));
    const kept = await fitRequest(r, codec, { video: true });
    expect(inner(kept.messages[0]!)).toEqual([video]);
    const noted = await fitRequest(r, codec);
    expect(inner(noted.messages[0]!)).toMatchObject([{ kind: "text", text: expect.stringContaining("read the file again with read_file") }]);
    // 视频也算进总量
    const long = (): Block => ({ ...video, source: { type: "base64", media_type: "video/mp4", data: "A".repeat(80) } }) as Block;
    const newest = long();
    const over = await fitRequest(req(result("a", long()), result("b", newest)), codec, { video: true, maxChars: 100 });
    expect(inner(over.messages[0]!)).toMatchObject([{ kind: "text", text: expect.stringContaining("[video omitted from this request") }]);
    expect(inner(over.messages[1]!)).toEqual([newest]);
  });

  test("past the image count, the oldest are replaced", async () => {
    const blocks = [0, 1, 2].map((i) => image(png(10 + i, 10)));
    const out = await fitRequest(req(result("t1", ...blocks)), codec, { maxImages: 2 });
    expect(inner(out.messages[0]!).map((b) => b.kind)).toEqual(["text", "image", "image"]);
  });
});
