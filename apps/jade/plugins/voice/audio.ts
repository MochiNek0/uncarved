// jade/voice 浏览器一半用的纯函数（client.ts 打包时并进去），单独放着好测。

/** 几个声道混成一个，转成 16 位小端的 PCM */
export function pcm16(channels: readonly Float32Array[]): Uint8Array {
  const n = channels[0]?.length ?? 0;
  const out = new DataView(new ArrayBuffer(n * 2));
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (const c of channels) v += c[i]!;
    out.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, v / channels.length)) * 32767), true);
  }
  return new Uint8Array(out.buffer);
}

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  // 一次展开太多参数会爆栈
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** 一条回复里念得出来的部分：代码、表格、网址不念，markdown 的记号去掉；一段一条 */
export function speakable(markdown: string): string[] {
  return markdown
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^\n]*$|$(?![\s\S]))/gm, "\n")
    .split("\n")
    .filter((l) => !/^\s*\|/.test(l) && !/^\s*([-*_]\s*){3,}$/.test(l))
    .map((l) =>
      l
        .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?)+/, "")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/https?:\/\/[^\s)\]，。；]+/g, "")
        .replace(/\*\*|__|~~|`/g, "")
        .trim(),
    )
    .filter((l) => /[\p{L}\p{N}]/u.test(l));
}

/** 这段话用哪种语言的声音念 */
export function langOf(text: string): "zh" | "ja" | "ko" | "en" {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "ja";
  if (/\p{Script=Hangul}/u.test(text)) return "ko";
  return /\p{Script=Han}/u.test(text) ? "zh" : "en";
}

/**
 * Linux 上 Firefox 的声音来自本机的 speech-dispatcher，却都报 localService: false（只有叫 default 的不是）：按 voiceURI 认。
 * 一个声音有上百个变体，名字是"声音+变体"（"English (America)+Andy"），次序不定
 */
const SPEECHD = /^urn:moz-tts:speechd:/i;

/** 只用本机的声音：联网的（localService 是 false）会把回复发给别人的服务器。没有合适的时是 undefined */
export function pickVoice<V extends { lang: string; localService: boolean; default: boolean; name?: string; voiceURI?: string }>(voices: readonly V[], lang: string): V | undefined {
  const speechd = (v: V) => SPEECHD.test(v.voiceURI ?? "");
  // espeak（Linux）的普通话是 cmn，不是 zh
  const codes = lang === "zh" ? ["zh", "cmn"] : [lang];
  const fit = voices.filter((v) => (v.localService || speechd(v)) && codes.includes(v.lang.toLowerCase().split(/[-_]/)[0]!));
  // 中文优先普通话
  const usual = fit.find((v) => v.default) ?? fit.find((v) => /^zh[-_](cn|hans)/i.test(v.lang));
  if (usual) return usual;
  // speech-dispatcher 的：不要变体，优先通用的那个（不然可能挑到苏格兰口音、拼音输入的）
  const plain = fit.filter((v) => !(speechd(v) && v.name?.includes("+")));
  return plain.find((v) => speechd(v) && /^(cmn|en[-_]us)$/i.test(v.lang)) ?? plain[0] ?? fit[0];
}

const loudness = (x: Float32Array) => Math.sqrt(x.reduce((sum, v) => sum + v * v, 0) / (x.length || 1));

/**
 * 戴着耳机没有：看没做回声消除的那一路，jade 出声时它和平时一样安静，就是没有漏进麦克风。
 * 要知道是因为没有回声可消时，回声消除会把和 jade 同时说的话压掉（实测"别改"听成"也改"）
 */
export class Leak {
  /** 最近的，jade 没出声时和出声时各一份 */
  #still: number[] = [];
  #talk: number[] = [];

  /** 一块约 0.17 秒的声音；playing：jade 正在出声 */
  add(samples: Float32Array, playing: boolean): void {
    const list = playing ? this.#talk : this.#still;
    list.push(loudness(samples));
    if (list.length > (playing ? 6 : 60)) list.shift();
  }

  /** 连着约 1 秒都没有漏进来。用户也在说时不算，等下一次 */
  none(): boolean {
    // 平时有多安静：取最安静的四分之一处，用户说着话的那些不算
    const floor = [...this.#still].sort((a, b) => a - b)[this.#still.length >> 2];
    return floor !== undefined && this.#talk.length === 6 && Math.max(...this.#talk) < Math.max(floor, 0.001) * 2;
  }

  /** 重新听满 1 秒再说 */
  reset(): void {
    this.#talk = [];
  }
}

// ---------- 声音是不是 jade 自己的 ----------
// 回声只漏进来一点时，识别出来的字常常全错（"的代码"听成"干嘛"），按字认不出来。放出去的是什么声音页面自己知道，直接比：
// 两边都分成十几个频带，看各频带的强弱是不是一起变。阈值是用合成的回声和别的话量的（my-skydive.md 第 6 步）

const ALIKE_RATE = 8000;
const FRAME = 256;
const HOP = 128;
/** 频带的边界：200 到 3600 Hz */
const EDGES = Array.from({ length: 15 }, (_, i) => Math.round(((200 * 18 ** (i / 14)) / ALIKE_RATE) * FRAME)).reduce<number[]>((all, k) => [...all, Math.max(k, (all.at(-1) ?? 0) + 1)], []);
const BANDS = EDGES.length - 1;
const WINDOW = Float32Array.from({ length: FRAME }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FRAME));
/** 放出去到录进来最多差这么久（秒）：播放和录音的缓冲、蓝牙。两边的时刻都有误差，所以也往前找一点 */
const EARLY = 0.1;
const LATEST = 0.8;
/** 最多比最后这么多秒 */
const ALIKE_MAX = 8;

/** 降到 8 kHz */
function lower(x: Float32Array, rate: number): Float32Array {
  const step = rate / ALIKE_RATE;
  return Float32Array.from({ length: Math.floor(x.length / step) }, (_, i) => {
    const [from, to] = [Math.floor(i * step), Math.max(Math.floor(i * step) + 1, Math.floor((i + 1) * step))];
    let sum = 0;
    for (let k = from; k < to; k++) sum += x[k]!;
    return sum / (to - from);
  });
}

/** 每 16 毫秒一行，每行是各频带的强弱（开四次方：轻的也算数） */
function bands(x: Float32Array): Float32Array {
  const rows = Math.max(0, Math.floor((x.length - FRAME) / HOP) + 1);
  const out = new Float32Array(rows * BANDS);
  const re = new Float64Array(FRAME);
  const im = new Float64Array(FRAME);
  for (let f = 0; f < rows; f++) {
    im.fill(0);
    for (let i = 0; i < FRAME; i++) {
      let r = 0;
      for (let b = 0, k = i; b < 8; b++, k >>= 1) r = (r << 1) | (k & 1);
      re[r] = x[f * HOP + i]! * WINDOW[i]!;
    }
    // FFT
    for (let size = 2; size <= FRAME; size <<= 1) {
      const half = size >> 1;
      for (let k = 0; k < half; k++) {
        const c = Math.cos((-2 * Math.PI * k) / size);
        const s = Math.sin((-2 * Math.PI * k) / size);
        for (let i = k; i < FRAME; i += size) {
          const j = i + half;
          const u = re[j]! * c - im[j]! * s;
          const v = re[j]! * s + im[j]! * c;
          re[j] = re[i]! - u;
          im[j] = im[i]! - v;
          re[i]! += u;
          im[i]! += v;
        }
      }
    }
    for (let b = 0; b < BANDS; b++) {
      let power = 0;
      for (let k = EDGES[b]!; k < EDGES[b + 1]!; k++) power += re[k]! ** 2 + im[k]! ** 2;
      out[f * BANDS + b] = power ** 0.25;
    }
  }
  return out;
}

/** heard 的各行和 played 从第 shift 行起的有多像，-1 到 1 */
function match(heard: Float32Array, played: Float32Array, shift: number): number {
  const rows = heard.length / BANDS;
  let [both, a, b] = [0, 0, 0];
  for (let band = 0; band < BANDS; band++) {
    let [ma, mb] = [0, 0];
    for (let f = 0; f < rows; f++) {
      ma += heard[f * BANDS + band]!;
      mb += played[(shift + f) * BANDS + band]!;
    }
    ma /= rows;
    mb /= rows;
    for (let f = 0; f < rows; f++) {
      const x = heard[f * BANDS + band]! - ma;
      const y = played[(shift + f) * BANDS + band]! - mb;
      both += x * y;
      a += x * x;
      b += y * y;
    }
  }
  return a && b ? both / Math.sqrt(a * b) : 0;
}

/** 有时刻（毫秒）的一段声音 */
export interface Clip {
  at: number;
  rate: number;
  samples: Float32Array;
}
const endOf = (c: Clip) => c.at + (c.samples.length / c.rate) * 1000;

/** 从 from 到 to 这段时间的声音，8 kHz；没有声音的地方是 0 */
function between(clips: readonly Clip[], from: number, to: number): Float32Array {
  const out = new Float32Array(Math.max(0, Math.round(((to - from) / 1000) * ALIKE_RATE)));
  for (const c of clips) {
    if (endOf(c) <= from || c.at >= to) continue;
    const x = lower(c.samples, c.rate);
    const at = Math.round(((c.at - from) / 1000) * ALIKE_RATE);
    for (let i = Math.max(0, -at); i < x.length && at + i < out.length; i++) out[at + i] = x[i]!;
  }
  return out;
}

/**
 * from 到 to（毫秒）录进来的和放出去的有多像，-1 到 1：是它的回声时 0.7 以上，别人说的话约 0.2。
 * 最后一秒单独也比，取低的：前面漏进来一点、后面是用户在说的不算像。没录到声音、太短时是 0；那时没有放声音，比不了，是 undefined
 */
export function alike(heard: readonly Clip[], played: readonly Clip[], from: number, to: number): number | undefined {
  if (loudness(between(played, from - LATEST * 1000, to + EARLY * 1000)) < 0.002) return undefined;
  let mic = between(heard, Math.max(from, to - ALIKE_MAX * 1000), to);
  // 两头没有声音的不比
  const chunk = HOP;
  const levels = Array.from({ length: Math.floor(mic.length / chunk) }, (_, i) => loudness(mic.subarray(i * chunk, (i + 1) * chunk)));
  const loud = levels.reduce((a, v) => Math.max(a, v), 0) * 0.15;
  const [first, last] = [levels.findIndex((v) => v > loud), levels.findLastIndex((v) => v > loud)];
  const start = to - (mic.length / ALIKE_RATE) * 1000 + ((first * chunk) / ALIKE_RATE) * 1000;
  mic = mic.subarray(Math.max(0, first) * chunk, (last + 1) * chunk);
  if (first < 0 || mic.length < ALIKE_RATE * 0.2) return 0;
  const ref = between(played, start - LATEST * 1000, start + (mic.length / ALIKE_RATE + EARLY) * 1000);
  const [a, b] = [bands(mic), bands(ref)];
  const best = (rows: Float32Array, skip: number) => {
    let top = -1;
    for (let shift = skip; (shift * BANDS + rows.length) <= b.length && shift - skip <= ((LATEST + EARLY) * ALIKE_RATE) / HOP; shift++) top = Math.max(top, match(rows, b, shift));
    return top;
  };
  const rows = a.length / BANDS;
  const tail = Math.max(0, rows - Math.round(ALIKE_RATE / HOP));
  const whole = best(a, 0);
  // 不到半秒的碰巧像的多一些：要更像才算
  if (mic.length < ALIKE_RATE * 0.5) return whole - 0.15;
  return tail ? Math.min(whole, best(a.subarray(tail * BANDS), tail)) : whole;
}
/** 像到这个程度就是回声 */
export const ALIKE = 0.7;
/** 没做回声消除的那一路，像到这个程度就是有声音漏进来（没戴耳机） */
export const LEAKS = 0.35;

/** 最近录到的声音，每块带时刻 */
export class Heard {
  /** at：从第几秒开始 */
  #blocks: { at: number; came: number; samples: Float32Array }[] = [];
  #seconds = 0;
  readonly #rate: number;
  constructor(rate: number) {
    this.#rate = rate;
  }

  /** 刚录完的一块；now：现在的时刻（毫秒） */
  add(samples: Float32Array, now: number): void {
    const at = this.#seconds;
    this.#seconds += samples.length / this.#rate;
    this.#blocks.push({ at, came: now - this.#seconds * 1000, samples });
    while (this.#blocks.length > 1 && this.#seconds - this.#blocks[0]!.at > ALIKE_MAX + 4) this.#blocks.shift();
  }

  /** 第 0 秒的时刻。页面忙时一块会来得晚，不会早：取最早的 */
  #zero(): number {
    return this.#blocks.reduce((a, b) => Math.min(a, b.came), Infinity);
  }

  /** 第几秒是什么时刻 */
  when(seconds: number): number {
    return this.#zero() + seconds * 1000;
  }

  /** 录到的最后的时刻 */
  end(): number {
    return this.when(this.#seconds);
  }

  clips(): Clip[] {
    const zero = this.#zero();
    return this.#blocks.map((b) => ({ at: zero + b.at * 1000, rate: this.#rate, samples: b.samples }));
  }
}

/** 比较用：一个汉字、一个英文词或数字算一个 */
const units = (text: string): string[] => text.toLowerCase().match(/\p{Script=Han}|[\p{L}\p{N}]+/gu) ?? [];

/**
 * 听到的是不是 jade 自己刚念的（回声没消干净）。听回来会有错字，所以相邻两个都对得上的占七成就算；
 * 只有一个字时念过就算，除了喊停：宁可多停一次
 */
export function echoes(heard: string, spoken: readonly string[]): boolean {
  const h = units(heard);
  if (!h.length) return false;
  const said = spoken.map(units);
  if (h.length === 1) return !/^(?:停|stop)$/.test(h[0]!) && said.some((s) => s.includes(h[0]!));
  const pairs = new Set(said.flatMap((s) => s.slice(1).map((u, i) => `${s[i]} ${u}`)));
  const same = (i: number) => pairs.has(`${h[i - 1]} ${h[i]}`);
  return h.filter((_, i) => same(i) || same(i + 1)).length >= h.length * 0.7;
}

/** 只是在附和（"嗯""对""ok"）：听的人常常边听边说，不是要插话 */
export const nods = (text: string) => /^(?! *$)(?:[嗯啊哦噢唔哈对好是行]|好的|是的|明白|知道了|m+|h+m+|uh ?huh|yeah|yep|yes|ok|okay|right|sure|i see| )+$/iu.test(units(text).join(" ").replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, ""));

/** 自然的声音一次最多念这么多字（引擎的限制） */
export const MAX_SPOKEN = 240;

/** 切成一次念得完的几段：先按句子，还太长的按逗号、空格，再不行就硬切 */
export function pieces(text: string, max = 120): string[] {
  const out: string[] = [];
  const cut = (t: string, marks: readonly RegExp[]) => {
    if (t.length <= max) return void out.push(t);
    const [mark, ...rest] = marks;
    if (!mark) {
      for (let i = 0; i < t.length; i += max) out.push(t.slice(i, i + max));
      return;
    }
    let now = "";
    for (const part of t.split(mark)) {
      if (now && now.length + part.length > max) {
        cut(now, rest);
        now = "";
      }
      now += part;
    }
    if (now) cut(now, rest);
  };
  // 一句一段：短的先出声
  for (const s of text.split(/(?<=[。！？；…]+|[.!?]+(?=\s))(?![。！？；…"'”’」』）)\]])/u)) cut(s, [/(?<=[，、：,:])/u, /(?<=\s)/u]);
  return out.map((t) => t.trim()).filter((t) => /[\p{L}\p{N}]/u.test(t));
}

/** 16 位小端的 PCM（base64）变成播放用的采样 */
export function fromPcm16(base64: string): Float32Array<ArrayBuffer> {
  const s = atob(base64);
  const out = new Float32Array(s.length >> 1);
  for (let i = 0; i < out.length; i++) {
    const v = s.charCodeAt(i * 2) | (s.charCodeAt(i * 2 + 1) << 8);
    out[i] = (v >= 0x8000 ? v - 0x10000 : v) / 0x8000;
  }
  return out;
}
