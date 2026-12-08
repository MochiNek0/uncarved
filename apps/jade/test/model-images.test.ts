import { describe, expect, test } from "bun:test";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import type { Block, Message, ModelRequest } from "uncarved";
import { type Codec, fitRequest, MAX_SIDE } from "../plugins/models/images.ts";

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

  test("past the image count, the oldest are replaced", async () => {
    const blocks = [0, 1, 2].map((i) => image(png(10 + i, 10)));
    const out = await fitRequest(req(result("t1", ...blocks)), codec, { maxImages: 2 });
    expect(inner(out.messages[0]!).map((b) => b.kind)).toEqual(["text", "image", "image"]);
  });
});
