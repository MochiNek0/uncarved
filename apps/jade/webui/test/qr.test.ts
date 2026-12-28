// 二维码：按标准把画出来的格子重新读一遍（不用 qr.ts 里的任何一步，除了 ecc 有标准里的例子对照）

import { expect, test } from "bun:test";
import { ecc, qr } from "../src/qr.ts";

test("the error correction words match the example in the standard's tutorials (HELLO WORLD, 1-M)", () => {
  expect(ecc([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], 10)).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});

/** 等级 M 八种掩码的格式信息（标准里的表） */
const FORMATS = ["101010000010010", "101000100100101", "101111001111100", "101101101001011", "100010111111001", "100000011001110", "100111110010111", "100101010100000"];
/** 版本 → 校正图形的位置、[块数, 每块数据码字][]（等级 M，标准里的表） */
const TABLE: Record<number, { align: number[]; blocks: [number, number][]; ec: number }> = {
  1: { align: [], blocks: [[1, 16]], ec: 10 },
  5: { align: [6, 30], blocks: [[2, 43]], ec: 24 },
  6: { align: [6, 34], blocks: [[4, 27]], ec: 16 },
  7: { align: [6, 22, 38], blocks: [[4, 31]], ec: 18 },
  8: { align: [6, 24, 42], blocks: [[2, 38], [2, 39]], ec: 22 },
  10: { align: [6, 28, 50], blocks: [[4, 43], [1, 44]], ec: 26 },
};

function read(grid: boolean[][]): { version: number; text: string } {
  const size = grid.length;
  const version = (size - 17) / 4;
  const { align, blocks, ec } = TABLE[version]!;
  const at = (x: number, y: number) => (grid[y]![x] ? 1 : 0);
  // 左上角一圈的格式信息，最高位在 (0,8)
  const spots: [number, number][] = [[0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8], [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0]];
  const mask = FORMATS.indexOf(spots.map(([x, y]) => at(x, y)).join(""));
  expect(mask).toBeGreaterThanOrEqual(0);
  // 另一份：左下往上 7 位，右上往右 8 位
  const second = [...Array.from({ length: 7 }, (_, i) => at(8, size - 1 - i)), ...Array.from({ length: 8 }, (_, i) => at(size - 8 + i, 8))].join("");
  expect(second).toBe(FORMATS[mask]!);
  const reserved = (x: number, y: number) =>
    (x < 9 && y < 9) || (x >= size - 8 && y < 9) || (x < 9 && y >= size - 8) || x === 6 || y === 6 ||
    (version >= 7 && ((x >= size - 11 && y < 6) || (y >= size - 11 && x < 6))) ||
    align.some((cx) => align.some((cy) => !((cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6)) && Math.abs(x - cx) <= 2 && Math.abs(y - cy) <= 2));
  const flip = [
    (i: number, j: number) => (i + j) % 2, (i: number) => i % 2, (_: number, j: number) => j % 3, (i: number, j: number) => (i + j) % 3,
    (i: number, j: number) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2, (i: number, j: number) => ((i * j) % 2) + ((i * j) % 3),
    (i: number, j: number) => (((i * j) % 2) + ((i * j) % 3)) % 2, (i: number, j: number) => (((i + j) % 2) + ((i * j) % 3)) % 2,
  ][mask]!;
  let bits = "";
  let up = true;
  for (let x = size - 1; x > 0; x -= 2) {
    if (x === 6) x--;
    for (let k = 0; k < size; k++) {
      const y = up ? size - 1 - k : k;
      for (const c of [x, x - 1]) if (!reserved(c, y)) bits += at(c, y) ^ (flip(y, c) === 0 ? 1 : 0);
    }
    up = !up;
  }
  const words = bits.match(/.{8}/g)!.map((b) => parseInt(b, 2));
  const sizes = blocks.flatMap(([n, len]) => Array<number>(n).fill(len));
  const out: number[][] = sizes.map(() => []);
  let p = 0;
  for (let i = 0; i < Math.max(...sizes); i++) sizes.forEach((len, b) => i < len && out[b]!.push(words[p++]!));
  const checks: number[][] = sizes.map(() => []);
  for (let i = 0; i < ec; i++) for (const c of checks) c.push(words[p++]!);
  out.forEach((b, i) => expect(ecc(b, ec)).toEqual(checks[i]!));
  const data = out.flat().map((w) => w.toString(2).padStart(8, "0")).join("");
  expect(data.slice(0, 4)).toBe("0100");
  const wide = version > 9 ? 16 : 8;
  const n = parseInt(data.slice(4, 4 + wide), 2);
  const body = Array.from({ length: n }, (_, i) => parseInt(data.slice(4 + wide + i * 8, 12 + wide + i * 8), 2));
  return { version, text: new TextDecoder().decode(new Uint8Array(body)) };
}

test("what is drawn reads back as the text, in small and large versions", () => {
  const url = `https://pc.tail1234.ts.net/#pair=${"0123456789abcdef".repeat(2)}`;
  for (const [text, version] of [["jade", 1], [url, 5], [url.padEnd(100, "x"), 6], [url.padEnd(120, "y"), 7], [url.padEnd(150, "z"), 8], [url.padEnd(210, "w"), 10]] as const) {
    expect(read(qr(text))).toEqual({ version, text });
  }
  expect(() => qr("x".repeat(214))).toThrow("too long");
});
