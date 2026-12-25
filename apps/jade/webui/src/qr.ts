// 二维码（ISO/IEC 18004）：只做配对网址用得着的：字节模式、纠错等级 M、版本 1 到 10（最多 213 字节）

/** 每个版本：每块的纠错码字数、块数（等级 M） */
const ECC = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];

/** GF(256)，多项式 0x11d */
function mul(a: number, b: number): number {
  let r = 0;
  for (let i = 7; i >= 0; i--) {
    r = (r << 1) ^ ((r >>> 7) * 0x11d);
    r ^= ((b >>> i) & 1) * a;
  }
  return r;
}

/** Reed–Solomon 的纠错码字 */
export function ecc(data: readonly number[], degree: number): number[] {
  const gen = Array<number>(degree).fill(0);
  gen[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) gen[j] = mul(gen[j]!, root) ^ (gen[j + 1] ?? 0);
    root = mul(root, 2);
  }
  const rem = Array<number>(degree).fill(0);
  for (const b of data) {
    const f = b ^ rem.shift()!;
    rem.push(0);
    gen.forEach((g, i) => (rem[i]! ^= mul(g, f)));
  }
  return rem;
}

/** 这个版本去掉定位图形、版本和格式信息以后放得下多少码字 */
function capacity(v: number): number {
  let bits = (16 * v + 128) * v + 64;
  if (v >= 2) {
    const n = Math.floor(v / 7) + 2;
    bits -= (25 * n - 10) * n - 55;
    if (v >= 7) bits -= 36;
  }
  return bits >> 3;
}

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** 一行行的格子，true 是深色；四周的空白由画的人留 */
export function qr(text: string): boolean[][] {
  const bytes = [...new TextEncoder().encode(text)];
  let v = 1;
  let room = 0;
  for (; ; v++) {
    if (v > 10) throw new Error("too long for a QR code");
    room = capacity(v) - ECC[v - 1]! * BLOCKS[v - 1]!;
    if (12 + (v > 9 ? 8 : 0) + bytes.length * 8 <= room * 8) break;
  }
  const bits: number[] = [];
  const put = (value: number, n: number) => {
    for (let i = n - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(4, 4);
  put(bytes.length, v > 9 ? 16 : 8);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, room * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let pad = 0xec; data.length < room; pad ^= 0xec ^ 0x11) data.push(pad);

  // 分块、交错
  const total = capacity(v);
  const n = BLOCKS[v - 1]!;
  const degree = ECC[v - 1]!;
  const short = n - (total % n);
  const size0 = Math.floor(total / n) - degree;
  const blocks: number[][] = [];
  for (let i = 0, at = 0; i < n; i++) {
    const len = size0 + (i < short ? 0 : 1);
    blocks.push(data.slice(at, at + len));
    at += len;
  }
  const checks = blocks.map((b) => ecc(b, degree));
  const words: number[] = [];
  for (let i = 0; i <= size0; i++) for (const b of blocks) if (i < b.length) words.push(b[i]!);
  for (let i = 0; i < degree; i++) for (const c of checks) words.push(c[i]!);

  const size = v * 4 + 17;
  const grid = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const set = (x: number, y: number, dark: boolean) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    grid[y]![x] = dark;
    fixed[y]![x] = true;
  };
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const) {
    for (let dy = -4; dy <= 4; dy++)
      for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        set(cx + dx, cy + dy, d !== 2 && d !== 4);
      }
  }
  if (v > 1) {
    const count = Math.floor(v / 7) + 2;
    const step = Math.ceil((v * 4 + 4) / (count * 2 - 2)) * 2;
    const pos = [6];
    for (let p = size - 7; pos.length < count; p -= step) pos.splice(1, 0, p);
    for (const [i, x] of pos.entries())
      for (const [j, y] of pos.entries()) {
        if ((i === 0 && j === 0) || (i === 0 && j === count - 1) || (i === count - 1 && j === 0)) continue;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
  }
  /** 等级 M 的格式位是 00 */
  const format = (mask: number) => {
    let rem = mask;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const f = ((mask << 10) | rem) ^ 0x5412;
    const bit = (i: number) => ((f >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  format(0);
  if (v >= 7) {
    let rem = v;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const info = (v << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((info >>> i) & 1) === 1;
      set(size - 11 + (i % 3), Math.floor(i / 3), dark);
      set(Math.floor(i / 3), size - 11 + (i % 3), dark);
    }
  }

  let at = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let k = 0; k < size; k++) {
      const y = ((right + 1) & 2) === 0 ? size - 1 - k : k;
      for (const x of [right, right - 1]) {
        if (fixed[y]![x] || at >= words.length * 8) continue;
        grid[y]![x] = ((words[at >>> 3]! >>> (7 - (at & 7))) & 1) === 1;
        at++;
      }
    }
  }
  const flip = (mask: number) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y]![x] && MASKS[mask]!(x, y)) grid[y]![x] = !grid[y]![x];
  };
  let best = 0;
  let least = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    flip(mask);
    format(mask);
    const p = penalty(grid);
    if (p < least) [best, least] = [mask, p];
    flip(mask);
  }
  flip(best);
  format(best);
  return grid;
}

/** 越小越好认：同色的长条、2×2 的同色块、像定位图形的条纹、深浅不均 */
function penalty(grid: boolean[][]): number {
  const size = grid.length;
  let score = 0;
  let dark = 0;
  const lines = [...grid, ...grid.map((_, x) => grid.map((row) => row[x]!))];
  for (const line of lines) {
    const s = line.map((d) => (d ? "1" : "0")).join("");
    for (const run of s.match(/0{5,}|1{5,}/g) ?? []) score += run.length - 2;
    for (let i = 0; i + 11 <= size; i++) if (s.startsWith("10111010000", i) || s.startsWith("00001011101", i)) score += 40;
  }
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const d = grid[y]![x]!;
      if (d) dark++;
      if (x + 1 < size && y + 1 < size && grid[y]![x + 1] === d && grid[y + 1]![x] === d && grid[y + 1]![x + 1] === d) score += 3;
    }
  return score + Math.floor(Math.abs((dark * 20) / (size * size) - 10)) * 10;
}
