// xlsx 转成文字：每张表一段，一行一个表格行，带行号、列字母、公式。

import { type Attrs, cell, child, type Doc, type El, els, load, MAX_TEXT, rels, rid, scan, textOf, val } from "./xml.ts";
import type { Zip } from "./zip.ts";

/** 一张表最多读这么多行 */
const MAX_ROWS = 200_000;
/** 列比这还多时不排成表格，写成 "B=…"：远处有一个零散的格子时，每行都要带一长串空格子 */
const MAX_COLUMNS = 60;
/** Excel 的最后一列 XFD */
const LAST_COLUMN = 16_384;

type NumberFormat = { date: boolean; time: boolean; elapsed: boolean } | undefined;

export async function readWorkbook(zip: Zip, part: string, root: El, signal?: AbortSignal): Promise<Doc> {
  const links = await rels(zip, part, signal);
  const target = (type: string) => [...links.values()].find((r) => r.type === type)?.target;
  const strings: string[] = [];
  const shared = await zip.text(target("sharedStrings") ?? "");
  if (shared) await readStrings(shared, strings, signal);
  const formats = formatsOf(await load(zip, target("styles"), signal));
  const date1904 = /^(1|true)$/.test(val(child(root, "workbookPr"), "date1904") ?? "");

  const doc: Doc = { kind: "Excel workbook", lines: [], sections: [], notes: [] };
  let drawings = false;
  const book = { strings, formats, date1904, room: MAX_TEXT };
  for (const s of els(child(root, "sheets"))) {
    signal?.throwIfAborted();
    const name = val(s, "name") ?? "";
    const link = links.get(rid(s.attrs) ?? "");
    const state = val(s, "state");
    const hidden = state === "hidden" || state === "veryHidden" ? " (hidden)" : "";
    if (doc.lines.length) doc.lines.push("");
    const xml = link?.type === "worksheet" ? await zip.text(link.target) : undefined;
    if (xml === undefined) {
      const title = `Sheet "${name}"${hidden}${link?.type === "chartsheet" ? " (a chart)" : ""}`;
      doc.sections.push({ title, start: doc.lines.length });
      doc.lines.push(`## ${title}`);
      continue;
    }
    const sheet = await readSheet(xml, book, signal);
    const title = `Sheet "${name}"${hidden}`;
    const wide = sheet.last > MAX_COLUMNS;
    const head = wide || sheet.rows.length === 0 ? undefined : `| row | ${Array.from({ length: sheet.last }, (_, i) => column(i + 1)).join(" | ")} |`;
    doc.sections.push({ title, start: doc.lines.length, ...(head ? { head } : {}) });
    doc.lines.push(`## ${title}`);
    if (head) doc.lines.push(head, `|${" --- |".repeat(sheet.last + 1)}`);
    else if (sheet.rows.length === 0) doc.lines.push("(empty)");
    for (const r of sheet.rows) {
      const no = `${r.n}${r.hidden ? " (hidden)" : ""}`;
      if (wide) doc.lines.push(`row ${no}: ${r.cells.map(([c, t]) => `${column(c)}=${t}`).join("; ")}`);
      else {
        const row: string[] = [];
        for (const [c, t] of r.cells) row[c - 1] = t;
        // 行尾的空格子不写
        doc.lines.push(`| ${no} | ${Array.from(row, (t) => t ?? "").join(" | ")} |`);
      }
    }
    if (sheet.more) doc.lines.push(`(only the first ${sheet.rows.length} rows are shown)`);
    if (sheet.merged.length) doc.lines.push(`Merged cells: ${sheet.merged.slice(0, 100).join(", ")}${sheet.merged.length > 100 ? ` and ${sheet.merged.length - 100} more` : ""}`);
    const own = [...(await rels(zip, link!.target, signal)).values()];
    drawings ||= own.some((r) => r.type === "drawing");
    const comments = await load(zip, own.find((r) => r.type === "comments")?.target, signal);
    const authors = els(child(comments, "authors")).map((a) => textOf(a).slice(0, 200));
    for (const c of els(child(comments, "commentList"))) {
      const by = authors[Number(val(c, "authorId"))];
      doc.lines.push(`Comment on ${val(c, "ref")}${by ? ` by ${by}` : ""}: ${cell(richText(child(c, "text")))}`);
    }
  }
  if (drawings) doc.notes.push("its charts and images are not shown");
  if (doc.lines.some((l) => l.includes("{="))) doc.notes.push("a formula follows its last saved value as {=…}");
  return doc;
}

/** 带格式的文字：各段连起来，不要注音 */
const richText = (el: El | undefined): string => els(el).map((k) => (k.name === "t" ? textOf(k) : k.name === "r" ? textOf(child(k, "t")) : "")).join("");

async function readStrings(xml: string, out: string[], signal?: AbortSignal): Promise<void> {
  let text = "";
  let reading = false;
  let phonetic = 0;
  await scan(
    xml,
    {
      open(name) {
        if (name === "si") text = "";
        else if (name === "rPh") phonetic++;
        else if (name === "t") reading = phonetic === 0;
      },
      text: (t) => void (reading && (text += t)),
      close(name) {
        if (name === "si") out.push(text);
        else if (name === "rPh") phonetic--;
        else if (name === "t") reading = false;
      },
    },
    signal,
  );
}

interface Row {
  n: number;
  hidden: boolean;
  cells: [column: number, text: string][];
}

async function readSheet(xml: string, book: { strings: string[]; formats: NumberFormat[]; date1904: boolean; room: number }, signal?: AbortSignal) {
  const rows: Row[] = [];
  let no = 0;
  let phonetic = 0;
  const merged: string[] = [];
  let last = 0;
  let more = false;
  let row: Row | undefined;
  let at = 0;
  let attrs: Attrs = {};
  let value = "";
  let formula = "";
  let sharedFrom = "";
  let into: "value" | "formula" | undefined;
  /** 共用公式：只有第一格写着公式，其余的只写编号 */
  const masters = new Map<string, string>();
  await scan(
    xml,
    {
      open(name, a) {
        if (name === "row") {
          // 没写行号的接着上一行数，空行也占一行
          no = Number(a.r) || no + 1;
          row = { n: no, hidden: /^(1|true)$/.test(a.hidden ?? ""), cells: [] };
        } else if (name === "c") {
          attrs = a;
          at = columnOf(a.r ?? "") ?? at + 1;
          value = formula = sharedFrom = "";
        } else if (name === "rPh") phonetic++;
        else if (name === "v" || (name === "t" && attrs.t === "inlineStr" && phonetic === 0)) into = "value";
        else if (name === "f") {
          into = "formula";
          if (a.t === "shared" && a.si !== undefined) {
            const master = masters.get(a.si);
            if (master === undefined) masters.set(a.si, attrs.r ?? "");
            else sharedFrom = master;
          }
        } else if (name === "mergeCell" && a.ref) merged.push(a.ref);
      },
      text(t) {
        if (into === "value") value += t;
        else if (into === "formula") formula += t;
      },
      close(name) {
        if (name === "v" || name === "t" || name === "f") into = undefined;
        else if (name === "rPh") phonetic--;
        else if (name === "c" && row && !more) {
          const shown = cell(display(value, attrs, book));
          const f = formula ? `{=${cell(formula)}}` : sharedFrom ? `{=same formula as ${sharedFrom}}` : "";
          if (shown || f) row.cells.push([at, [shown, f].filter(Boolean).join(" ")]);
          // 一个很长的共用字符串可以被许多格引用：按写出来的长度算
          if ((book.room -= shown.length + f.length) < 0) more = true;
        } else if (name === "row") {
          at = 0;
          if (row?.cells.length) {
            if (rows.length >= MAX_ROWS) more = true;
            else {
              rows.push(row);
              for (const [c] of row.cells) if (c > last) last = c;
            }
          }
          row = undefined;
        }
      },
      done: () => more,
    },
    signal,
  );
  return { rows, merged, last, more };
}

function display(raw: string, a: Attrs, book: { strings: string[]; formats: NumberFormat[]; date1904: boolean }): string {
  switch (a.t) {
    case "s":
      return raw === "" ? "" : (book.strings[Number(raw)] ?? "");
    case "b":
      return raw === "1" ? "TRUE" : raw === "0" ? "FALSE" : raw;
    case "inlineStr":
    case "str":
    case "e":
    case "d":
      return raw;
  }
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n)) return raw;
  const format = book.formats[Number(a.s ?? 0)];
  // 和 Excel 一样只看 15 位有效数字：0.30000000000000004 是 0.3
  return (format && dateText(n, format, book.date1904)) ?? String(Number(n.toPrecision(15)));
}

/** Excel 的日期是从 1899-12-30（或 1904-01-01）起的天数 */
export function dateText(serial: number, f: NonNullable<NumberFormat>, date1904 = false): string | undefined {
  if (serial < 0 || serial > 2_958_466) return undefined;
  const two = (n: number) => String(n).padStart(2, "0");
  const seconds = Math.round(serial * 86400);
  if (f.elapsed) return `${Math.floor(seconds / 3600)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
  // Excel 以为有 1900-02-29：在它之前的日期差一天
  const days = date1904 ? serial + 1462 : serial < 60 ? serial + 1 : serial;
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round(days * 86400) * 1000);
  const date = `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`;
  const clock = `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}${d.getUTCSeconds() ? `:${two(d.getUTCSeconds())}` : ""}`;
  return f.date && f.time ? `${date} ${clock}` : f.date ? date : clock;
}

/** 每种单元格样式的数字格式是不是日期、时间 */
function formatsOf(styles: El | undefined): NumberFormat[] {
  const custom = new Map<number, string>();
  for (const f of els(child(styles, "numFmts"))) custom.set(Number(val(f, "numFmtId")), val(f, "formatCode") ?? "");
  return els(child(styles, "cellXfs")).map((xf) => {
    const id = Number(val(xf, "numFmtId") ?? 0);
    const code = custom.get(id);
    if (code !== undefined) return parseFormat(code);
    if (id === 22) return { date: true, time: true, elapsed: false };
    if (id === 46) return { date: false, time: true, elapsed: true };
    if ((id >= 18 && id <= 21) || (id >= 32 && id <= 35) || id === 45 || id === 47 || id === 55 || id === 56) return { date: false, time: true, elapsed: false };
    if ((id >= 14 && id <= 17) || (id >= 27 && id <= 36) || (id >= 50 && id <= 58)) return { date: true, time: false, elapsed: false };
    return undefined;
  });
}

export function parseFormat(code: string): NumberFormat {
  // Excel 里最长 255 个字符
  const first = code.slice(0, 255).replace(/"[^"]*"|\\.|_.|\*./g, "").split(";")[0]!;
  const elapsed = /\[(h+|m+|s+)\]/i.test(first);
  const bare = first.replace(/\[[^\]]*\]/g, "").replace(/general/gi, "").replace(/am\/pm|a\/p|上午\/下午/gi, "h");
  // 有数字占位符的是数字：HK$#,##0.00、CHF 0.00 里的字母是货币。秒的小数（ss.00）除外
  if (!elapsed && /[#0?]/.test(bare.replace(/s\.0+/gi, "s"))) return undefined;
  const time = elapsed || /[hs]/i.test(bare);
  const date = !elapsed && (/[yd]/i.test(bare) || (/m/i.test(bare) && !time));
  return date || time ? { date, time, elapsed } : undefined;
}

export function column(n: number): string {
  let s = "";
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** 引用里的列号；没有列字母或超出 Excel 的范围时 undefined */
function columnOf(ref: string): number | undefined {
  let n = 0;
  for (const ch of ref) {
    const c = ch.charCodeAt(0) & ~32;
    if (c < 65 || c > 90) break;
    n = n * 26 + c - 64;
    if (n > LAST_COLUMN) return undefined;
  }
  return n || undefined;
}
