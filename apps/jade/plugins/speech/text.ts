// 识别出来的字怎么拼、怎么加标点。

/** 停顿比这长（秒）、又比平常两个字之间长一倍，才算一处停顿 */
const PAUSE = 0.5;

/** 识别程序给的一段：文字，每个字和它的时间 */
export interface Raw {
  text?: unknown;
  tokens?: unknown;
  timestamps?: unknown;
}

/** 一段的文字：SenseVoice 偶尔留下的 <|zh|> 之类的标记去掉 */
export const plain = (r: Raw): string => String(r.text ?? "").replace(/<\|[^|]*\|>/g, "").trim();

/** 同 plain，另外按每个字的时间在停顿处补逗号：这个模型说中文常常不给标点 */
export function withPauses(r: Raw): string {
  const text = plain(r);
  return Array.isArray(r.tokens) && Array.isArray(r.timestamps) ? commas(text, r.tokens.map(String), r.timestamps.map(Number)) : text;
}

function commas(text: string, tokens: readonly string[], times: readonly number[]): string {
  const cjk = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
  const gaps = times.slice(1).map((t, i) => t - times[i]!);
  const usual = [...gaps].sort((a, b) => a - b)[gaps.length >> 1] ?? 0;
  const found = align(text, tokens.map((t) => (cjk.test(t) ? t : "")));
  let out = "";
  let pos = 0;
  for (let i = 0; i < tokens.length; i++) {
    // 数字之类改写过的字在文字里找不到：跳过
    const k = found[i]!;
    if (k < 0) continue;
    const pause = i > 0 && gaps[i - 1]! >= Math.max(PAUSE, usual * 2) && cjk.test(tokens[i - 1]!);
    out += text.slice(pos, k) + (pause && k === pos ? "，" : "") + tokens[i]!;
    pos = k + tokens[i]!.length;
  }
  return out + text.slice(pos);
}

/**
 * 每个 token 在文字里的位置，没有的是 -1；空的 token 不找。对上的越多越好（最长公共子序列）：一个一个往后找时，
 * "一" 改写成了 "1"，会对到后面别的"一"上，中间的停顿就全错了
 */
function align(text: string, tokens: readonly string[]): number[] {
  const width = text.length + 1;
  // best[i * width + j]：第 i 个 token 起、文字第 j 个位置起，最多对上几个
  const best = new Uint16Array((tokens.length + 1) * width);
  const hit = (i: number, j: number) => tokens[i] !== "" && text.startsWith(tokens[i]!, j);
  for (let i = tokens.length - 1; i >= 0; i--) {
    for (let j = text.length - 1; j >= 0; j--) {
      const skip = Math.max(best[(i + 1) * width + j]!, best[i * width + j + 1]!);
      best[i * width + j] = hit(i, j) ? Math.max(skip, 1 + best[(i + 1) * width + j + tokens[i]!.length]!) : skip;
    }
  }
  const out: number[] = [];
  let j = 0;
  for (let i = 0; i < tokens.length; i++) {
    const want = best[i * width + j]!;
    // 这个 token 不要也不少对上：它对不上
    if (want === best[(i + 1) * width + j]!) {
      out.push(-1);
      continue;
    }
    while (!hit(i, j) || 1 + best[(i + 1) * width + j + tokens[i]!.length]! !== want) j++;
    out.push(j);
    j += tokens[i]!.length;
  }
  return out;
}

/** 几句拼成一段：中文、日文之间不加空格，两句之间没有标点时补个逗号（这个模型常常不给标点）；别的语言隔一个空格。导出给测试 */
export function joinTexts(texts: readonly string[]): string {
  const tight = "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3000-\\u303f\\uff00-\\uffef]";
  const [ends, starts] = [new RegExp(`${tight}$`, "u"), new RegExp(`^${tight}`, "u")];
  return texts.reduce((all, t) => {
    if (!all || !t) return all + t;
    if (!ends.test(all) && !starts.test(t)) return `${all} ${t}`;
    return /\p{P}$/u.test(all) || /^\p{P}/u.test(t) ? all + t : `${all}，${t}`;
  }, "");
}

const MARKS = /[，。？！、；：]/u;

/**
 * 加标点。model 是标点模型（ct-transformer，只懂中英文）；它按意思断句，会给问号、句号，但把停顿处的逗号也当成字、
 * 再加一个（"你好，。"），还会改空格、把 3.5 拆成 3 . 5。所以给它没有标点的字，只取它的标点，字用原来的；它没加的地方留着停顿处的逗号。
 * 没有汉字的（英文识别程序自己给标点）、有假名和谚文的不加
 */
export function punctuate(text: string, model: (text: string) => string): string {
  if (!/\p{Script=Han}/u.test(text) || /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)) return text;
  const own = split(text);
  const its = split(model(own.letters));
  // 字对不上：不敢用
  if (its.letters.replace(/\s/g, "") !== own.letters.replace(/\s/g, "")) return text;
  let out = "";
  let n = 0;
  for (const c of own.letters) {
    out += c;
    if (/\s/.test(c)) continue;
    n++;
    const mark = its.marks.get(n) ?? own.marks.get(n);
    if (mark) out += mark;
  }
  // 标点后面不留空格
  return out.replace(/([，。？！、；：])\s+/gu, "$1");
}

/** 字，和第几个字（空白不算）后面有什么标点；连着几个时留最后一个 */
function split(text: string): { letters: string; marks: Map<number, string> } {
  const marks = new Map<number, string>();
  let letters = "";
  let n = 0;
  for (const c of text) {
    if (MARKS.test(c)) {
      if (n) marks.set(n, c);
      continue;
    }
    letters += c;
    if (!/\s/.test(c)) n++;
  }
  return { letters, marks };
}
