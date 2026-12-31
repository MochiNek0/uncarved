// 模型一边写一边念：把一点点来的回复切成一句一句的。

/** 一句到这里为止：中文的句末标点，或者英文的后面跟着空白（3.5、auth.ts、网址里的不算） */
const END = /[。！？；…]|[.!?]+(?=["')\]]*\s)/gu;
/** 这一行要等写完才知道怎么念：表格、代码块的开头 */
const WHOLE = /^\s*(?:\||`{1,3}$|```|~~~)/;

/** markdown 的回复分句。代码块整个不要，别的记号留着，由念的那边去掉（audio.ts 的 speakable） */
export class Sentences {
  /** 还没写完的一行里没给出去的 */
  #rest = "";
  /** #rest 前面已经给出去了一部分 */
  #inside = false;
  /** 在代码块里：开头的记号 */
  #fence: string | undefined;

  push(text: string): string[] {
    this.#rest += text;
    const out: string[] = [];
    for (let i = this.#rest.indexOf("\n"); i >= 0; i = this.#rest.indexOf("\n")) {
      this.#line(this.#rest.slice(0, i), out);
      this.#rest = this.#rest.slice(i + 1);
      this.#inside = false;
    }
    if (this.#fence || (!this.#inside && WHOLE.test(this.#rest))) return out;
    const from = this.#cut(this.#rest, out);
    if (from) {
      this.#rest = this.#rest.slice(from);
      this.#inside = true;
    }
    return out;
  }

  /** 切出写完了的句子，返回切到哪里 */
  #cut(text: string, out: string[]): number {
    let from = 0;
    for (const m of text.matchAll(END)) {
      const end = m.index + m[0].length;
      // 列表的 "1. "：后面才是话
      if (!this.#inside && from === 0 && /^\s*\d+\.$/.test(text.slice(0, end))) continue;
      add(out, text.slice(from, end));
      from = end;
    }
    return from;
  }

  /** 写完了：剩下的 */
  end(): string[] {
    const out = this.push("\n");
    this.#fence = undefined;
    return out;
  }

  #line(line: string, out: string[]): void {
    const mark = this.#inside ? undefined : /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (this.#fence) {
      if (mark?.startsWith(this.#fence)) this.#fence = undefined;
    } else if (mark) this.#fence = mark;
    else if (!this.#inside && /^\s*\|/.test(line)) add(out, line);
    else add(out, line.slice(this.#cut(`${line}\n`, out)));
  }
}

/** 没有字的（标点、分隔线）不要；上一句的后引号、多出来的省略号去掉 */
function add(out: string[], text: string): void {
  if (/[\p{L}\p{N}]/u.test(text)) out.push(text.replace(/^[\s"'”’」』）)\]。！？；…]+/u, "").trim());
}
