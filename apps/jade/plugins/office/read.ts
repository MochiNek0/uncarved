// 把一份 Office 文件读成带行号的文字，按行分页（和 read_file 读文本一样）。

import { createHash } from "node:crypto";
import path from "node:path";
import { LEGACY } from "./kinds.ts";
import { readWorkbook } from "./sheet.ts";
import { readSlides } from "./slides.ts";
import type { Office } from "./types.ts";
import { readWord } from "./word.ts";
import { type Doc, load, rels } from "./xml.ts";
import { Zip } from "./zip.ts";

const MAX_LINES = 2000;
const MAX_CHARS = 100_000;
/** 更长的一行（一整段、一个长单元格）折成几行：截断的话后面的内容就读不到了 */
const MAX_LINE_CHARS = 2000;
/** 开头列出的表、幻灯片最多这么多 */
const MAX_OUTLINE = 200;

async function convert(data: Uint8Array, signal?: AbortSignal): Promise<Doc> {
  const zip = new Zip(data);
  const main = [...(await rels(zip, "", signal)).values()].find((r) => r.type === "officeDocument")?.target;
  const root = await load(zip, main, signal);
  if (main && root?.name === "document") return readWord(zip, main, root, signal);
  if (main && root?.name === "workbook") return readWorkbook(zip, main, root, signal);
  if (main && root?.name === "presentation") return readSlides(zip, main, root, signal);
  throw new Error("it is a zip file, but not a Word, Excel or PowerPoint file");
}

/** 折行，去掉连着的空行；各段的位置跟着改 */
function wrap(doc: Doc): void {
  const lines: string[] = [];
  const starts = new Map(doc.sections.map((s) => [s.start, s]));
  for (const [i, line] of doc.lines.entries()) {
    const section = starts.get(i);
    if (line === "" && !section && (lines.length === 0 || lines.at(-1) === "")) continue;
    if (section) section.start = lines.length;
    if (line.length <= MAX_LINE_CHARS) lines.push(line);
    else for (let at = 0; at < line.length; ) {
      let end = Math.min(at + MAX_LINE_CHARS, line.length);
      // 不把一个 emoji 拆成两半
      if (end < line.length && /[\uD800-\uDBFF]/.test(line[end - 1]!)) end--;
      lines.push((at ? "… " : "") + line.slice(at, end));
      at = end;
    }
  }
  while (lines.at(-1) === "") lines.pop();
  doc.lines = lines;
}

/**
 * 最近读过的长文件，转好的：模型一页一页地读，不用每页都解压、解析整个文件。按内容认。
 * 一页就读完的不留；一会儿没人读就放掉，大表格的文字能有上百 MB
 */
const KEEP = 2;
const KEEP_MS = 5 * 60_000;
let recent: { size: number; hash: string; doc: Doc }[] = [];
let forget: ReturnType<typeof setTimeout> | undefined;
const hashOf = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

async function converted(data: Uint8Array, signal?: AbortSignal): Promise<Doc> {
  const hash = recent.some((r) => r.size === data.length) ? hashOf(data) : undefined;
  const had = recent.find((r) => r.hash === hash);
  const doc = had?.doc ?? (await convert(data, signal));
  if (!had) wrap(doc);
  if (!had && doc.lines.length <= MAX_LINES && doc.lines.reduce((n, l) => n + l.length, 0) <= MAX_CHARS) return doc;
  const entry = had ?? { size: data.length, hash: hash ?? hashOf(data), doc };
  // 按内容去重：同时读同一个文件的几页时，每次都转了一份
  recent = [entry, ...recent.filter((r) => r.hash !== entry.hash)].slice(0, KEEP);
  clearTimeout(forget);
  forget = setTimeout(() => (recent = []), KEEP_MS);
  forget.unref?.();
  return doc;
}

export const readOffice: Office["read"] = async (data, { name, offset = 1, limit = MAX_LINES, signal }) => {
  signal?.throwIfAborted();
  const fail = (why: string) => ({ content: `${name}: ${why}`, isError: true });
  const ext = path.extname(name).toLowerCase();
  if (data[0] === 0xd0 && data[1] === 0xcf && data[2] === 0x11 && data[3] === 0xe0) {
    // 旧格式和加了密码的新格式都是这种容器
    return LEGACY[ext]
      ? fail(`this is the old binary format of Office 97-2003, which cannot be read. Ask the user to save it as ${LEGACY[ext]}, or convert it with an office program if one is installed`)
      : fail("the file is protected by a password, or it is an old binary Office file with a new extension");
  }
  let doc: Doc;
  try {
    doc = await converted(data, signal);
  } catch (err) {
    signal?.throwIfAborted();
    return fail(`the file could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  const { lines, sections, kind } = doc;
  const notes = doc.notes.length ? `\n(${doc.notes.join("; ")})` : "";
  if (lines.length === 0) return { content: `${kind} ${name}: it has no text${notes}` };
  const start = Math.max(1, Math.floor(offset) || 1);
  if (start > lines.length) return fail(`its text has ${lines.length} lines; offset ${start} is past the end`);

  const out: string[] = [];
  let size = 0;
  for (const line of lines.slice(start - 1, start - 1 + Math.max(1, Math.min(limit, MAX_LINES)))) {
    const row = `${start + out.length}\t${line}`;
    if (out.length > 0 && size + row.length + 1 > MAX_CHARS) break;
    out.push(row);
    size += row.length + 1;
  }
  const end = start + out.length - 1;
  const all = start === 1 && end === lines.length;
  const head = [`${kind} ${name}, as text: lines ${start}-${end} of ${lines.length}${end < lines.length ? `; read on with offset ${end + 1}` : ""}${notes}`];
  // 没读全时列出每张表、每页在哪几行，可以直接跳过去
  if (!all && start === 1 && sections.length > 1) {
    head.push(...sections.slice(0, MAX_OUTLINE).map((s, i) => `  lines ${s.start + 1}-${sections[i + 1]?.start ?? lines.length}: ${s.title}`));
    if (sections.length > MAX_OUTLINE) head.push(`  and ${sections.length - MAX_OUTLINE} more`);
  }
  const inside = sections.findLast((s) => s.start < start - 1);
  if (inside && !sections.some((s) => s.start === start - 1)) head.push(`(continues ${inside.title}${inside.head ? `, columns: ${inside.head}` : ""})`);
  return { content: `${head.join("\n")}\n\n${out.join("\n")}` };
};
