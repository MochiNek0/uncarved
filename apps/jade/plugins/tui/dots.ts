/**
 * 底部状态栏的 2×3 点阵动画，每种动作一种：
 * - 思考（Thinking）：潮水，两列从左往右涨落
 * - 写（Writing）：点按阅读顺序一个个写满，停一下再擦掉
 * - 运行工具（Running）：一串点绕着外圈转
 * - 其他（等模型、Working、Interrupting）：整片点一明一暗地呼吸
 * 对话里不用点阵：思考中的那一行、运行中的工具调用前面都是一个呼吸的 ●（breathe）。
 *
 * 一行文字里画不出几行点，所以用一个盲文字符：2 列 × 4 行的点，只用上面三行（1、2、3 和 4、5、6 号点）。
 * 盲文在字体里偏下，最下一行点落在基线下面（Cascadia Mono 里 y = -20），上面三行正好和大写字母一样高。
 * 只用一个字符：字体照真的盲文排点，字符里的两列挨得近、字符之间空得远（Cascadia Mono 字宽 1200 单位，
 * 两列在 350、850，下一个字符的左列在 1550），几个字符拼起来的点不等距；一个字符里列距 500、行距 437，接近方的。
 * 颜色按字符上色，整个点阵一个颜色。
 *
 * 动画都按同一个时钟（Date.now()）走，对话里的 ● 和底部的点阵是一个节奏。
 */

/** 呼吸一次（潮水涨落一次）的时间 */
export const BREATH_MS = 1800;
/** 潮水里右列落后左列多少个周期：小于 1/2，两列连成一道往右推的浪，而不是轮流亮起 */
const LAG = 0.2;
/** 写满一遍再擦掉的时间 */
const WRITE_MS = 2400;
/** 绕外圈转一圈的时间 */
const ORBIT_MS = 1000;

/** 第 0、1 列从上往下三个点的位 */
const BITS = [
  [0x01, 0x02, 0x04],
  [0x08, 0x10, 0x20],
];

/** 暗、亮两头，取自吉祥物的玉色 */
const LOW: RGB = [0x00, 0x4a, 0x33];
const HIGH: RGB = [0x8e, 0xee, 0xc0];
type RGB = [number, number, number];

const colors = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

/** 0 到 1 的亮度给 text 上色 */
function paint(text: string, h: number): string {
  if (!colors) return text;
  // 偏向亮的一头：暗下去时也看得清
  const t = 0.25 + 0.75 * h;
  const [r, g, b] = LOW.map((v, i) => Math.round(v + (HIGH[i]! - v) * t));
  return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
}

/** 0 到 1 之间来回，两头慢、中间快，像呼吸；delay 是落后多少个周期 */
function wave(now: number, period: number, delay = 0): number {
  return (1 - Math.cos(2 * Math.PI * (now / period - delay))) / 2;
}

/** 画一个点阵：lit(列, 行) 说哪些点亮（行从上往下），亮度 h。一个字符宽，没有点亮时也占着位置 */
function grid(lit: (col: number, row: number) => boolean, h: number): string {
  let bits = 0;
  for (let c = 0; c < 2; c++) for (let r = 0; r < 3; r++) if (lit(c, r)) bits |= BITS[c]![r]!;
  return paint(String.fromCodePoint(0x2800 + bits), h);
}

/** 潮水：每列的水位 1 到 3 个点，从下往上涨 */
function tide(now: number): string {
  const h = [0, 1].map((c) => wave(now, BREATH_MS, c * LAG));
  const level = h.map((v) => 1 + Math.round(v * 2));
  return grid((c, r) => r >= 3 - level[c]!, (h[0]! + h[1]!) / 2);
}

/** 写：一个周期分 9 步，前 6 步每步多写一个点（先第一行从左往右，再第二行……），写满停 2 步，最后一步擦掉 */
function write(now: number): string {
  const step = Math.floor(((now % WRITE_MS) / WRITE_MS) * 9);
  const count = step < 8 ? Math.min(6, step + 1) : 0;
  const glow = 0.6 + 0.4 * wave(now, BREATH_MS);
  return grid((c, r) => r * 2 + c < count, glow);
}

/** 外圈顺时针的六个位置（列, 行）：2×3 的点都在外圈上 */
const RING: [number, number][] = [[0, 0], [1, 0], [1, 1], [1, 2], [0, 2], [0, 1]];

/** 运行：头上一个点带着两个点的尾巴绕外圈转 */
function orbit(now: number): string {
  const head = Math.floor(((now % ORBIT_MS) / ORBIT_MS) * RING.length);
  const on = new Set([0, 1, 2].map((i) => RING[(head - i + RING.length) % RING.length]!.join()));
  return grid((c, r) => on.has(`${c},${r}`), 0.9);
}

/** 呼吸：整片点一起一明一暗 */
function pulse(now: number): string {
  const h = wave(now, BREATH_MS);
  return grid(() => true, h);
}

/** 底部状态栏上 label（screen.busy 的那个）对应的动画，一个字符宽 */
export function activityDots(label: string, now: number): string {
  if (label.startsWith("Thinking")) return tide(now);
  if (label.startsWith("Writing")) return write(now);
  if (label.startsWith("Running")) return orbit(now);
  return pulse(now);
}

/** 一明一暗地呼吸的 text：对话里思考中的那一行、运行中的工具调用前的 ● */
export function breathe(text: string, now: number): string {
  return paint(text, wave(now, BREATH_MS));
}
