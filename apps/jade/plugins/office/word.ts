// docx 转成文字：标题、自动编号、表格、文本框、修订、批注、脚注、页眉页脚、图表的数据。

import { chartLines } from "./chart.ts";
import { all, cell, child, type Doc, type El, els, load, MAX_LEVEL, MAX_TEXT, type Rel, rels, rid, small, table, textOf, val } from "./xml.ts";
import type { Zip } from "./zip.ts";

interface Style {
  name: string;
  basedOn?: string;
  outline?: number;
  numId?: string;
  ilvl?: number;
}
interface Level {
  start: number;
  format: string;
  text: string;
}
interface Num {
  abstract: string;
  /** 从这一级重新开始数 */
  restart: Map<number, number>;
  levels: Map<number, Level>;
}

export async function readWord(zip: Zip, part: string, root: El, signal?: AbortSignal): Promise<Doc> {
  const links = await rels(zip, part, signal);
  const byType = (type: string) => [...links.values()].filter((r) => r.type === type && !r.external);
  const one = (type: string) => load(zip, byType(type)[0]?.target, signal);

  const chartsOf = async (from: Map<string, Rel>) => {
    const charts = new Map<string, string[]>();
    for (const r of from.values()) if (r.type === "chart" && !r.external) charts.set(r.id, chartLines(await load(zip, r.target, signal)));
    return charts;
  };
  const w = new Writer(links, await chartsOf(links), stylesOf(await one("styles")), numbersOf(await one("numbering")));
  w.blocks(child(root, "body"));
  const { out } = w;

  /** 脚注、批注、页眉页脚：关系的编号各数各的，之后的链接和图表按这个文件的找 */
  const side = async (target: string | undefined) => {
    w.links = target === undefined ? new Map() : await rels(zip, target, signal);
    w.charts = await chartsOf(w.links);
    return load(zip, target, signal);
  };
  const extra = (title: string, body: () => void) => {
    const at = out.length;
    body();
    if (out.length > at) out.splice(at, 0, "", `--- ${title} ---`);
  };
  for (const [type, title, mark] of [
    ["footnotes", "footnotes", "footnote"],
    ["endnotes", "endnotes", "endnote"],
  ] as const) {
    const notes = els(await side(byType(type)[0]?.target)).filter((n) => val(n, "type") === undefined || val(n, "type") === "normal");
    extra(title, () => {
      for (const n of notes) out.push(`[${mark} ${val(n, "id")}] ${w.flat(n)}`);
    });
  }
  const comments = els(await side(byType("comments")[0]?.target)).filter((c) => c.name === "comment");
  extra("comments", () => {
    for (const c of comments) out.push(`[comment ${val(c, "id")}] ${val(c, "author") ?? ""}${val(c, "date") ? ` (${val(c, "date")!.slice(0, 10)})` : ""}: ${w.flat(c)}`);
  });
  const margins = new Set<string>();
  for (const type of ["header", "footer"]) {
    for (const r of byType(type)) {
      const text = w.flat(await side(r.target));
      if (text) margins.add(`${type}: ${text}`);
    }
  }
  extra("headers and footers", () => void out.push(...margins));

  return {
    kind: "Word document",
    lines: out,
    sections: [],
    notes: [
      ...(w.tracked ? ["it has tracked changes: [+inserted+] and [-deleted-] text is marked"] : []),
      ...(w.images ? [`${w.images} image${w.images === 1 ? " is" : "s are"} not shown`] : []),
    ],
  };
}

function stylesOf(root: El | undefined): Map<string, Style> {
  const out = new Map<string, Style>();
  for (const s of els(root)) {
    if (s.name !== "style") continue;
    const pPr = child(s, "pPr");
    const numPr = child(pPr, "numPr");
    const outline = val(child(pPr, "outlineLvl"), "val");
    const ilvl = val(child(numPr, "ilvl"), "val");
    out.set(val(s, "styleId") ?? "", {
      name: val(child(s, "name"), "val") ?? "",
      basedOn: val(child(s, "basedOn"), "val"),
      numId: val(child(numPr, "numId"), "val"),
      ...(outline !== undefined ? { outline: small(outline, 9) } : {}),
      ...(ilvl !== undefined ? { ilvl: small(ilvl, MAX_LEVEL) } : {}),
    });
  }
  return out;
}

function levelsOf(el: El): Map<number, Level> {
  const out = new Map<number, Level>();
  for (const l of els(el)) {
    if (l.name !== "lvl") continue;
    out.set(small(val(l, "ilvl"), MAX_LEVEL), { start: small(val(child(l, "start"), "val") ?? "1", 1e9), format: val(all(l, "numFmt")[0], "val") ?? "decimal", text: val(child(l, "lvlText"), "val") ?? "" });
  }
  return out;
}

function numbersOf(root: El | undefined): Map<string, Num> {
  const abstracts = new Map<string, El>();
  const byStyle = new Map<string, El>();
  const out = new Map<string, Num>();
  for (const a of els(root)) {
    if (a.name !== "abstractNum") continue;
    abstracts.set(val(a, "abstractNumId") ?? "", a);
    const style = val(child(a, "styleLink"), "val");
    if (style) byStyle.set(style, a);
  }
  for (const n of els(root)) {
    if (n.name !== "num") continue;
    let abstract = val(child(n, "abstractNumId"), "val") ?? "";
    // 列表样式：各级写在定义那个样式的 abstractNum 里
    const linked = byStyle.get(val(child(abstracts.get(abstract), "numStyleLink"), "val") ?? "");
    if (linked) abstract = val(linked, "abstractNumId") ?? abstract;
    const def = abstracts.get(abstract);
    const levels = def ? levelsOf(def) : new Map<number, Level>();
    const restart = new Map<number, number>();
    for (const o of els(n)) {
      if (o.name !== "lvlOverride") continue;
      const at = small(val(o, "ilvl"), MAX_LEVEL);
      const start = val(child(o, "startOverride"), "val");
      if (start !== undefined) restart.set(at, small(start, 1e9));
      for (const [i, l] of levelsOf(o)) levels.set(i, l);
    }
    out.set(val(n, "numId") ?? "", { abstract, restart, levels });
  }
  return out;
}

/** 不是正文的：属性、域代码、同一样东西的旧写法、注音 */
const SKIP = new Set(["pPr", "rPr", "sdtPr", "sdtEndPr", "tblPr", "tblGrid", "trPr", "tcPr", "sectPr", "instrText", "delInstrText", "Fallback", "rt", "fldData", "ctrlPr", "fPr", "radPr", "sSupPr", "sSubPr"]);

/** 同 all，不进文本框：里面的图和图表已经跟着文本框写了 */
const outside = (el: El, name: string): El[] => els(el).flatMap((k) => (k.name === name ? [k] : k.name === "txbxContent" || k.name === "Fallback" ? [] : outside(k, name)));

class Writer {
  readonly out: string[] = [];
  tracked = false;
  images = 0;
  private room = MAX_TEXT;
  /** 每个 abstractNum 各级数到几 */
  private readonly counts = new Map<string, (number | undefined)[]>();
  private readonly started = new Set<string>();
  /** 当前段落里的文本框、图表：放在这一段后面 */
  private aside: string[] = [];
  links: Map<string, Rel>;
  charts: Map<string, string[]>;
  private readonly styles: Map<string, Style>;
  private readonly nums: Map<string, Num>;

  constructor(links: Map<string, Rel>, charts: Map<string, string[]>, styles: Map<string, Style>, nums: Map<string, Num>) {
    this.links = links;
    this.charts = charts;
    this.styles = styles;
    this.nums = nums;
  }

  blocks(el: El | undefined, out = this.out): void {
    for (const k of els(el)) {
      if (k.name === "p") this.paragraph(k, out);
      else if (k.name === "tbl") {
        const rows = table(this.rows(k));
        if (rows.length === 0) continue;
        out.push("");
        // 不展开成参数：十几万行会超出调用栈
        for (const r of rows) out.push(r);
        out.push("");
      } else if (!SKIP.has(k.name)) this.blocks(k, out);
    }
  }

  /** 放进一行：表格的一格、批注、脚注 */
  flat(el: El | undefined): string {
    const out: string[] = [];
    this.blocks(el, out);
    return out.map((l) => l.trim()).filter(Boolean).join("<br>");
  }

  private paragraph(p: El, out: string[]): void {
    const outer = this.aside;
    this.aside = [];
    const pPr = child(p, "pPr");
    const raw = this.inline(p);
    const { label, bullet, depth } = this.number(pPr);
    // 一个很长的链接、图表、编号格式可以被引用很多次：按写出来的长度算
    this.room -= raw.length + label.length + this.aside.reduce((n, l) => n + l.length, 0);
    if (this.room < 0) throw new Error("it has too much text to read");
    // 一行一行地去掉末尾的空白：用正则的话，一长串空格要花平方级的时间
    const text = raw.split("\n").map((l) => l.trimEnd()).join("\n");
    const level = this.heading(pPr);
    // 空的编号段落也占一个号，但不显示
    if (text.trim()) {
      const [first = "", ...rest] = text.split("\n");
      if (level) out.push(...(out.length && out.at(-1) !== "" ? [""] : []), `${"#".repeat(Math.min(level, 6))} ${label ? `${label} ` : ""}${[first, ...rest].join(" ").trim()}`);
      else out.push(`${"  ".repeat(depth)}${bullet ? "- " : label ? `${label} ` : ""}${first}`, ...rest);
    }
    out.push(...this.aside);
    this.aside = outer;
  }

  /** 样式上的设置，沿着 basedOn 往上找 */
  private inherited<K extends keyof Style>(id: string | undefined, key: K): Style[K] | undefined {
    for (let i = 0, s = this.styles.get(id ?? ""); s && i < 20; i++, s = this.styles.get(s.basedOn ?? "")) if (s[key] !== undefined) return s[key];
    return undefined;
  }

  private heading(pPr: El | undefined): number {
    const id = val(child(pPr, "pStyle"), "val");
    const own = val(child(pPr, "outlineLvl"), "val");
    const outline = own !== undefined ? small(own, 9) : this.inherited(id, "outline");
    if (outline !== undefined) return outline < 9 ? outline + 1 : 0;
    const name = this.styles.get(id ?? "")?.name ?? "";
    const m = /^heading (\d)$/i.exec(name);
    return m ? Number(m[1]) : /^title$/i.test(name) ? 1 : 0;
  }

  /** 自动编号：文件里只有格式，数字要自己数（合同里的"第三条"） */
  private number(pPr: El | undefined): { label: string; bullet: boolean; depth: number } {
    const none = { label: "", bullet: false, depth: 0 };
    const id = val(child(pPr, "pStyle"), "val");
    const numPr = child(pPr, "numPr");
    const numId = val(child(numPr, "numId"), "val") ?? this.inherited(id, "numId");
    const num = numId === undefined || numId === "0" ? undefined : this.nums.get(numId);
    if (!num) return none;
    const own = val(child(numPr, "ilvl"), "val");
    const at = own !== undefined ? small(own, MAX_LEVEL) : (this.inherited(id, "ilvl") ?? 0);
    const level = num.levels.get(at);
    if (!level || level.format === "none") return none;
    if (level.format === "bullet") return { label: "", bullet: true, depth: at };
    let counts = this.counts.get(num.abstract);
    if (!counts) this.counts.set(num.abstract, (counts = []));
    if (!this.started.has(numId!)) {
      this.started.add(numId!);
      for (const [i, start] of num.restart) counts[i] = start - 1;
    }
    counts[at] = (counts[at] ?? level.start - 1) + 1;
    counts.length = at + 1;
    const label = level.text.replace(/%(\d)/g, (_, d: string) => {
      const i = Number(d) - 1;
      const l = num.levels.get(i);
      return l ? formatNumber(counts[i] ?? l.start, l.format) : "";
    });
    return { label: label.trim(), bullet: false, depth: at };
  }

  private inline(el: El): string {
    let s = "";
    for (const k of el.kids) if (typeof k !== "string") s += this.run(k);
    return s;
  }

  private run(k: El): string {
    if (SKIP.has(k.name)) return "";
    switch (k.name) {
      case "t":
      case "delText":
        return textOf(k);
      case "tab":
      case "ptab":
        return "\t";
      case "br":
        return val(k, "type") === "page" || val(k, "type") === "column" ? "" : "\n";
      case "cr":
        return "\n";
      case "noBreakHyphen":
        return "-";
      case "del":
      case "moveFrom":
      case "ins":
      case "moveTo": {
        const text = this.inline(k);
        if (!text.trim()) return text;
        this.tracked = true;
        return k.name === "ins" || k.name === "moveTo" ? `[+${text}+]` : `[-${text}-]`;
      }
      case "hyperlink": {
        const text = this.inline(k);
        const link = this.links.get(rid(k.attrs) ?? "");
        return link?.external && text.trim() && link.target !== text ? `[${text}](${link.target})` : text;
      }
      case "footnoteReference":
        return `[footnote ${val(k, "id")}]`;
      case "endnoteReference":
        return `[endnote ${val(k, "id")}]`;
      case "commentReference":
        return `[comment ${val(k, "id")}]`;
      case "txbxContent": {
        const text = this.flat(k);
        if (text) this.aside.push(`[text box] ${text}`);
        return "";
      }
      case "drawing":
      case "pict":
      case "object": {
        const text = this.inline(k);
        const chart = outside(k, "chart").map((c) => this.charts.get(rid(c.attrs) ?? "")).find(Boolean);
        if (chart) this.aside.push("", ...chart, "");
        else if (outside(k, "pic").length || outside(k, "imagedata").length) {
          this.images++;
          const about = val(all(k, "docPr")[0], "descr");
          return `${text}[image${about ? `: ${about.replace(/\s+/g, " ")}` : ""}]`;
        }
        return text;
      }
      // 公式：常见的几种写成一行，其余只取文字
      case "f":
        return `(${this.inline(child(k, "num") ?? k)})/(${this.inline(child(k, "den") ?? k)})`;
      case "sSup":
        return `${this.part(k, "e")}^${this.part(k, "sup")}`;
      case "sSub":
        return `${this.part(k, "e")}_${this.part(k, "sub")}`;
      case "rad":
        return `${this.part(k, "deg")}√(${this.part(k, "e")})`;
      default:
        return this.inline(k);
    }
  }

  private part(el: El, name: string): string {
    const k = child(el, name);
    return k ? this.inline(k) : "";
  }

  private rows(tbl: El): string[][] {
    const rows: string[][] = [];
    // 行和格可能套在 sdt、ins 里；格子里面的表格不展开
    const find = (el: El, name: string): El[] => els(el).flatMap((k) => (k.name === name ? [k] : SKIP.has(k.name) ? [] : find(k, name)));
    for (const tr of find(tbl, "tr")) {
      const row: string[] = Array.from({ length: small(val(child(child(tr, "trPr"), "gridBefore"), "val"), 100) }, () => "");
      for (const tc of find(tr, "tc")) {
        const pr = child(tc, "tcPr");
        const merge = child(pr, "vMerge");
        row.push(merge && val(merge, "val") !== "restart" ? "" : cell(this.flat(tc)));
        // 横着合并的格子后面补空格子，列才对得齐
        for (let i = 1; i < Math.min(Number(val(child(pr, "gridSpan"), "val") ?? 1), 100); i++) row.push("");
      }
      rows.push(row);
    }
    return rows;
  }
}

const DIGITS = "〇一二三四五六七八九";
/** 1-99999 的中文数字；小于 20 时不写"一十" */
function chinese(n: number): string {
  if (n < 0 || n > 99999) return String(n);
  if (n === 0) return "〇";
  let s = "";
  let gap = false;
  for (const [unit, name] of [[10000, "万"], [1000, "千"], [100, "百"], [10, "十"], [1, ""]] as const) {
    const d = Math.floor(n / unit) % 10;
    if (d === 0) gap = s !== "";
    else {
      s += (gap ? "零" : "") + DIGITS[d] + name;
      gap = false;
    }
  }
  return s.replace(/^一十/, "十");
}

function letters(n: number): string {
  // Word 的字母编号 27 是 aa、28 是 bb
  return n < 1 ? String(n) : String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.min(Math.floor((n - 1) / 26) + 1, 10));
}

function roman(n: number): string {
  if (n < 1 || n > 3999) return String(n);
  let s = "";
  for (const [v, r] of [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]] as const) {
    while (n >= v) {
      s += r;
      n -= v;
    }
  }
  return s;
}

export function formatNumber(n: number, format: string): string {
  switch (format) {
    case "lowerLetter":
      return letters(n);
    case "upperLetter":
      return letters(n).toUpperCase();
    case "lowerRoman":
      return roman(n);
    case "upperRoman":
      return roman(n).toUpperCase();
    case "decimalZero":
      return String(n).padStart(2, "0");
    case "chineseCounting":
    case "chineseCountingThousand":
    case "japaneseCounting":
    case "taiwaneseCountingThousand":
    case "ideographDigital":
      return chinese(n);
    case "decimalEnclosedCircle":
    case "decimalEnclosedCircleChinese":
      return n >= 1 && n <= 20 ? String.fromCharCode(0x245f + n) : String(n);
    case "ideographTraditional":
      return "甲乙丙丁戊己庚辛壬癸"[n - 1] ?? String(n);
    default:
      return String(n);
  }
}
