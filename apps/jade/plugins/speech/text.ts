// 识别出来的字怎么整理、怎么断句、怎么拼。

/** 识别程序给的一段：文字，每个 token 和它的时间（秒，从这一段的开头算） */
export interface Raw {
  text?: unknown;
  tokens?: unknown;
  timestamps?: unknown;
  /** SenseVoice 听出来的语言：<|ja|> 之类 */
  lang?: unknown;
}

/** 整理一段的文字：标点前后的空格、一个字母一个字母隔开的缩写（A P I → API）、中文前面的半角逗号；SenseVoice 的 <|zh|> 之类的标记去掉 */
export const plain = (r: Raw): string => tidy(String(r.text ?? ""));

function tidy(text: string): string {
  return text
    .replace(/<\|[^|]*\|>/g, "")
    .replace(/\s+([，。？！、；：,.?!;:])/gu, "$1")
    .replace(/([，。？！、；：])\s+/gu, "$1")
    .replace(/,\s*(?=\p{Script=Han})/gu, "，")
    .replace(/(?<![A-Za-z'])[A-Z](?: [A-Z])+(?![A-Za-z'])/g, (s) => s.replaceAll(" ", ""))
    .replace(/\s+/g, " ")
    .trim();
}

/** 字的时间比真的开口晚这么多秒（实测的中位数） */
const LATE = 0.2;
/** 最后一个字说多久（秒） */
const LAST = 0.4;

/**
 * 一段切成几句：在句号、问号、叹号后面断开，每句的时间按它的字算。底下垫着音乐时 VAD 会把几句连成一段，靠这个分开。
 * 文字从 text 里切：token 自己带的空格和它不一样（每个汉字前面都有）。没有字的时间、和文字对不上时整段算一句。
 * start、end 是这一段在录音里的位置
 */
export function sentences(r: Raw, start: number, end: number): { start: number; end: number; text: string }[] {
  const text = String(r.text ?? "");
  const tokens = Array.isArray(r.tokens) ? r.tokens.map((t) => String(t).replace(/\s/g, "")) : [];
  const times = Array.isArray(r.timestamps) ? r.timestamps.map(Number) : [];
  if (!tokens.length || tokens.length !== times.length || tokens.join("") !== text.replace(/\s/g, "")) {
    const whole = plain(r);
    return whole ? [{ start, end, text: whole }] : [];
  }
  const out: { start: number; end: number; text: string }[] = [];
  /** 这一句的字的时间 */
  let said: number[] = [];
  let from = 0;
  let at = 0;
  tokens.forEach((token, i) => {
    for (let n = token.length; n > 0; at++) if (!/\s/.test(text[at]!)) n--;
    if (/[\p{L}\p{N}]/u.test(token)) said.push(times[i]!);
    // 英文的句点后面要有空格：3.5、Node.js 不断开
    const over = i === tokens.length - 1 || /[。？！]$/u.test(token) || (/[.?!]$/.test(token) && /\s/.test(text[at] ?? ""));
    if (!over) return;
    if (said.length) {
      const begin = Math.max(start, out.at(-1)?.end ?? start, start + said[0]! - LATE);
      out.push({ start: begin, end: Math.max(begin, Math.min(end, start + said.at(-1)! + LAST)), text: tidy(text.slice(from, at)) });
    }
    said = [];
    from = at;
  });
  return out;
}

/** 几段拼成一段：中文、日文之间不加空格，两段之间没有标点时补个逗号；别的语言隔一个空格。导出给测试 */
export function joinTexts(texts: readonly string[]): string {
  const tight = "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3000-\\u303f\\uff00-\\uffef]";
  const [ends, starts] = [new RegExp(`${tight}$`, "u"), new RegExp(`^${tight}`, "u")];
  return texts.reduce((all, t) => {
    if (!all || !t) return all + t;
    if (!ends.test(all) && !starts.test(t)) return `${all} ${t}`;
    return /\p{P}$/u.test(all) || /^\p{P}/u.test(t) ? all + t : `${all}，${t}`;
  }, "");
}
