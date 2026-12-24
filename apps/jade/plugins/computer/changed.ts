// 点击之前看要点的地方和模型看到的截图是不是还一样（docs/design/my-skydive.md 第 2 步）。
// 模型想一步要几秒，这期间弹出的窗口、自己刷新的列表会让它点到别的东西上。
//
// 只比要点的那一小块：别处在放动画、时钟在走都不管。
// 用时（2026-12-24 在开发机上实测）：截一张约 100 ms，解码两张约 60 ms，一次点击多约 160 ms；模型想一步是几秒。

import type { Rect } from "./driver.ts";

/** 一个像素的某个颜色差得比这多才算变了：JPEG 的噪点、淡淡的悬停效果不算 */
const PIXEL = 32;
/** 变了的像素占这么多才算这一块变了：闪烁的光标占不到，按钮换了字会超过 */
const SHARE = 0.08;

type Image = { width: number; height: number; data: Uint8Array };

/** 两张同样大小的 RGBA 图，box（图的像素）里变了的像素占多少；box 在图外时是 0 */
export function changedShare(a: Image, b: Image, box: Rect): number {
  const x1 = Math.max(0, Math.floor(box.x)), y1 = Math.max(0, Math.floor(box.y));
  const x2 = Math.min(a.width, Math.ceil(box.x + box.width)), y2 = Math.min(a.height, Math.ceil(box.y + box.height));
  if (x2 <= x1 || y2 <= y1) return 0;
  let n = 0;
  for (let y = y1; y < y2; y++) {
    for (let x = x1; x < x2; x++) {
      const i = (y * a.width + x) * 4;
      if (Math.abs(a.data[i]! - b.data[i]!) > PIXEL || Math.abs(a.data[i + 1]! - b.data[i + 1]!) > PIXEL || Math.abs(a.data[i + 2]! - b.data[i + 2]!) > PIXEL) n++;
    }
  }
  return n / ((x2 - x1) * (y2 - y1));
}

/** 两张截图（JPEG）的 box 里变了没有；大小不一样（换了显示器）算变了 */
export async function changed(before: Buffer, after: Buffer, box: Rect): Promise<boolean> {
  if (before.equals(after)) return false;
  const { jpeg } = await import("./vendor.ts");
  const [a, b] = [before, after].map((d) => jpeg.decode(d, { useTArray: true }));
  if (a!.width !== b!.width || a!.height !== b!.height) return true;
  return changedShare(a!, b!, box) >= SHARE;
}
