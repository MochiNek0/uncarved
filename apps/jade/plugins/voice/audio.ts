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

/** 只用本机的声音：联网的（localService 是 false）会把回复发给别人的服务器。没有合适的时是 undefined */
export function pickVoice<V extends { lang: string; localService: boolean; default: boolean }>(voices: readonly V[], lang: string): V | undefined {
  const fit = voices.filter((v) => v.localService && v.lang.toLowerCase().replace("_", "-").split("-")[0] === lang);
  // 中文优先普通话
  return fit.find((v) => v.default) ?? fit.find((v) => /^zh[-_](cn|hans)/i.test(v.lang)) ?? fit[0];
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
