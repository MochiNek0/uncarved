// 测试用的 Office 文件：给出包里的各个 XML，打成 zip（不压缩；packed 时用 deflate）。
import { crc32, deflateRawSync } from "node:zlib";

export function zip(files: Record<string, string>, packed = false): Uint8Array {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const plain = Buffer.from(text);
    const data = packed ? deflateRawSync(plain) : plain;
    const n = Buffer.from(name);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(packed ? 8 : 0, 4);
    common.writeUInt32LE(crc32(plain), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(plain.length, 18);
    common.writeUInt16LE(n.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(at, 10);
    parts.push(Buffer.from("PK\x03\x04"), common, n, data);
    directory.push(Buffer.from("PK\x01\x02\x14\x00"), common, tail, n);
    at += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", 0, "latin1");
  end.writeUInt16LE(directory.length / 4, 8);
  end.writeUInt16LE(directory.length / 4, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, dir, end]);
}

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
export const relsXml = (list: [id: string, type: string, target: string, external?: boolean][]) =>
  `<Relationships>${list.map(([id, type, target, ext]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"${ext ? ' TargetMode="External"' : ""}/>`).join("")}</Relationships>`;

/** parts 里是 word/ 下的其他文件；rels 是 document.xml 引用的 */
export function docx(body: string, parts: Record<string, string> = {}, rels: Parameters<typeof relsXml>[0] = []): Uint8Array {
  return zip({
    "_rels/.rels": relsXml([["r1", "officeDocument", "word/document.xml"]]),
    "word/document.xml": `<w:document><w:body>${body}</w:body></w:document>`,
    "word/_rels/document.xml.rels": relsXml(rels),
    ...Object.fromEntries(Object.entries(parts).map(([k, v]) => [`word/${k}`, v])),
  });
}

/** sheets：表名和 sheetData 里的内容。p 是命名空间前缀，例如 "x:" */
export function xlsx(sheets: [name: string, rows: string, attrs?: string][], parts: { styles?: string; strings?: string } = {}, p = ""): Uint8Array {
  return zip({
    "_rels/.rels": relsXml([["r1", "officeDocument", "/xl/workbook.xml"]]),
    "xl/workbook.xml": `<${p}workbook><${p}sheets>${sheets.map(([n, , a], i) => `<${p}sheet name="${n}" sheetId="${i + 1}" r:id="s${i}" ${a ?? ""}/>`).join("")}</${p}sheets></${p}workbook>`,
    "xl/_rels/workbook.xml.rels": relsXml([...sheets.map((_, i): [string, string, string] => [`s${i}`, "worksheet", `worksheets/sheet${i + 1}.xml`]), ["st", "styles", "styles.xml"], ["ss", "sharedStrings", "sharedStrings.xml"]]),
    ...Object.fromEntries(sheets.map(([, rows], i) => [`xl/worksheets/sheet${i + 1}.xml`, `<${p}worksheet><${p}sheetData>${rows}</${p}sheetData></${p}worksheet>`])),
    ...(parts.styles ? { "xl/styles.xml": parts.styles } : {}),
    ...(parts.strings ? { "xl/sharedStrings.xml": parts.strings } : {}),
  }, true);
}
