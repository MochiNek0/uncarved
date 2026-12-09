// 画 Windows 安装包里的位图（src-tauri/installer/，不进仓库，tauri.conf.json 的 beforeBuildCommand 每次打包前画一遍）。
//
// NSIS 只认未压缩的 24 位 BMP，不认 PNG。要两种：
// - brand-<缩放>.bmp：安装包自己的页面（src-tauri/installer-ui.nsh）正中的标志。静态控件按位图自己的像素大小显示，
//   Windows 不会替它缩放，LoadImage 缩出来的有锯齿，所以按常见的显示缩放各画一张，页面按窗口的 DPI 挑最近的
// - installer-header.bmp：卸载程序各页顶上的 150x57（MUI2 定死的大小）
//
// 标志就是 apps/jade/assets/logo.svg 的像素格子，按整数倍放大，边缘不糊。

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "src-tauri", "installer");
mkdirSync(out, { recursive: true });

type Rgb = [number, number, number];

/** logo.svg 里的格子：每个 <rect> 是一格 */
const cells = [...readFileSync(join(root, "..", "jade", "assets", "logo.svg"), "utf8").matchAll(/<rect x="(\d+)" y="(\d+)" width="1" height="1" fill="#([0-9a-f]{6})"\/>/g)].map(
  ([, x, y, hex]) => ({ x: Number(x), y: Number(y), rgb: [0, 2, 4].map((i) => parseInt(hex!.slice(i, i + 2), 16)) as Rgb }),
);
if (cells.length < 20) throw new Error(`logo.svg: found only ${cells.length} pixels`);
const gridW = Math.max(...cells.map((c) => c.x)) + 1;
const gridH = Math.max(...cells.map((c) => c.y)) + 1;

/** 白底的画布 */
function canvas(width: number, height: number) {
  const px = new Uint8Array(width * height * 3).fill(0xff);
  return {
    width,
    height,
    /** 按 alpha 叠在已有的颜色上 */
    set(x: number, y: number, [r, g, b]: Rgb, alpha = 1) {
      if (x < 0 || y < 0 || x >= width || y >= height || alpha <= 0) return;
      const at = (y * width + x) * 3;
      px[at] = Math.round(px[at]! * (1 - alpha) + r * alpha);
      px[at + 1] = Math.round(px[at + 1]! * (1 - alpha) + g * alpha);
      px[at + 2] = Math.round(px[at + 2]! * (1 - alpha) + b * alpha);
    },
    get(x: number, y: number): Rgb {
      const at = (y * width + x) * 3;
      return [px[at]!, px[at + 1]!, px[at + 2]!];
    },
  };
}
type Canvas = ReturnType<typeof canvas>;

/** 标志画在 (left, top)，每格 cell 像素 */
function mark(image: Canvas, left: number, top: number, cell: number) {
  for (const c of cells) for (let y = 0; y < cell; y++) for (let x = 0; x < cell; x++) image.set(left + c.x * cell + x, top + c.y * cell + y, c.rgb);
}

/** 24 位 BMP：行从下往上、每行补齐到 4 字节、BGR */
function bmp(image: Canvas): Buffer {
  const stride = Math.ceil((image.width * 3) / 4) * 4;
  const body = stride * image.height;
  const buf = Buffer.alloc(54 + body);
  buf.write("BM", 0);
  buf.writeUInt32LE(54 + body, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(image.width, 18);
  buf.writeInt32LE(image.height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(body, 34);
  buf.writeInt32LE(2835, 38);
  buf.writeInt32LE(2835, 42);
  for (let y = 0; y < image.height; y++) {
    const row = 54 + (image.height - 1 - y) * stride;
    for (let x = 0; x < image.width; x++) {
      const [r, g, b] = image.get(x, y);
      buf[row + x * 3] = b;
      buf[row + x * 3 + 1] = g;
      buf[row + x * 3 + 2] = r;
    }
  }
  return buf;
}

const save = (name: string, image: Canvas) => {
  writeFileSync(join(out, name), bmp(image));
  return `${name} ${image.width}x${image.height}`;
};

/** 标志底下淡淡的一圈绿（和标志同色系），边缘平滑过渡 */
function glow(image: Canvas, cx: number, cy: number, radius: number, strength: number) {
  for (let y = 0; y < image.height; y++)
    for (let x = 0; x < image.width; x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / radius;
      if (d < 1) image.set(x, y, [0x2a, 0xca, 0x88], (1 - d * d * (3 - 2 * d)) * strength);
    }
}

// 页面正中的标志：120 逻辑像素见方，一个浅浅的圆盘托着标志，盘下一点阴影
const BRAND = 120;
const brands = [100, 125, 150, 175, 200].map((percent) => {
  const s = percent / 100;
  const size = Math.round(BRAND * s);
  const image = canvas(size, size);
  const c = size / 2;
  const r = 50 * s;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const shadow = Math.hypot(x + 0.5 - c, y + 0.5 - c - 3 * s) - r;
      if (shadow > -2 * s && shadow < 14 * s) {
        const t = Math.max(0, shadow) / (14 * s);
        image.set(x, y, [0x18, 0x18, 0x1b], 0.08 * (1 - t) * (1 - t));
      }
      const coverage = Math.min(1, Math.max(0, r - Math.hypot(x + 0.5 - c, y + 0.5 - c) + 0.5));
      if (coverage > 0) {
        const shade = Math.round(0xff - ((y - (c - r)) / (2 * r)) * 0x0b);
        image.set(x, y, [shade - 2, shade, shade - 1], coverage);
      }
    }
  glow(image, c, c, r * 0.9, 0.1);
  const cell = Math.floor(7 * s);
  // logo.svg 的格子在视图里本来就偏上半格：按格子本身居中
  mark(image, Math.round(c - (gridW * cell) / 2), Math.round(c - (gridH * cell) / 2), cell);
  return save(`brand-${percent}.bmp`, image);
});

// 卸载程序的页头：MUI2 把它放在左边、标题在它右边，所以标志靠右画
const head = canvas(150, 57);
glow(head, 118, 28, 40, 0.12);
mark(head, 118 - (gridW * 4) / 2, Math.round(28 - (gridH * 4) / 2), 4);
const header = save("installer-header.bmp", head);

console.log(`installer art: ${[...brands, header].join(", ")}`);
