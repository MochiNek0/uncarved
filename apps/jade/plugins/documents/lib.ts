// 给模型写的脚本用的工具库：经 skills/office-files/office.mjs 导入，说明在同一个 skill 里。
//
// 修改已有的 docx、pptx 直接改包里的 XML，没碰的部分一个字节都不变；常见的坑在这里处理掉：
// 一句话被拆成几段（replace）、公式的旧结果（saveBook）、写到一半坏了（先写临时文件再换）。
// 各个库的比较见 docs/design/modes-and-skills.md 第 6 节。

import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { docx, DOMParser, JSZip, PptxGenJS as Pptx, XlsxPopulate, XMLSerializer } from "./vendor.ts";

export { docx };
// 打包后和直接导入时，CommonJS 的 default 可能多包一层
export const PptxGenJS = ((Pptx as { default?: unknown }).default ?? Pptx) as new () => { write(opts: { outputType: "uint8array" }): Promise<unknown> };

type Zip = Awaited<ReturnType<typeof JSZip.loadAsync>>;
type XmlDocument = ReturnType<InstanceType<typeof DOMParser>["parseFromString"]>;
type XmlElement = NonNullable<XmlDocument["documentElement"]>;

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

async function put(file: string, data: Uint8Array): Promise<void> {
  const tmp = path.join(path.dirname(path.resolve(file)), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    await writeFile(tmp, data);
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    if (["EPERM", "EBUSY", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "")) {
      throw new Error(`${file} cannot be written; it is probably open in Office or WPS. Save under another name, or ask the user to close it.`, { cause: err });
    }
    throw err;
  }
}

/** 有的程序写的 XML 带 BOM：解析器当成根元素外面的内容，会报错 */
const noBom = (xml: string) => xml.replace(/^\uFEFF/, "");

/** 关系里的 Target：相对于 part 所在的目录，"/" 开头的从包的根算起 */
const resolve = (part: string, target: string) => (target.startsWith("/") ? target.slice(1) : path.posix.join(path.posix.dirname(part), target));

const elements = (node: XmlDocument | XmlElement, name: string) => Array.from(node.getElementsByTagName(name)) as XmlElement[];

/** 一份 docx 或 pptx */
export class OfficeFile {
  readonly kind: "docx" | "pptx";
  private readonly zip: Zip;
  private readonly docs = new Map<string, XmlDocument>();

  constructor(zip: Zip) {
    this.zip = zip;
    if (zip.file("word/document.xml")) this.kind = "docx";
    else if (zip.file("ppt/presentation.xml")) this.kind = "pptx";
    else throw new Error("this is not a docx or pptx file; for a workbook use openBook");
  }

  /** 包里的文件名 */
  parts(): string[] {
    return Object.keys(this.zip.files).filter((n) => !this.zip.files[n]!.dir);
  }

  /** 一个 XML 文件的 DOM；改了它，save 时就写进去 */
  async xml(part: string): Promise<XmlDocument> {
    const had = this.docs.get(part);
    if (had) return had;
    const doc = await this.parse(part);
    this.docs.set(part, doc);
    return doc;
  }

  private async parse(part: string): Promise<XmlDocument> {
    const f = this.zip.file(part);
    if (!f) throw new Error(`there is no ${part} in the file`);
    return new DOMParser({
      onError: (level, message) => {
        if (level !== "warning") throw new Error(`${part}: ${message}`);
      },
    }).parseFromString(noBom(await f.async("string")), "text/xml");
  }

  /** 加上或换掉包里的一个文件，例如图片 */
  write(part: string, data: string | Uint8Array): void {
    this.docs.delete(part);
    this.zip.file(part, data);
  }

  /** 有正文的部分：正文、页眉页脚、脚注尾注、批注；幻灯片按放映的顺序，后面是备注 */
  async textParts(): Promise<string[]> {
    const all = this.parts();
    if (this.kind === "docx") return all.filter((n) => /^word\/(document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/.test(n));
    return [...(await this.slides()), ...all.filter((n) => /^ppt\/notesSlides\/[^/]+\.xml$/.test(n))];
  }

  /**
   * 把 find 都换成 to，返回换了几处。一句话被拆成几段（一部分加粗、改过几次）也找得到；新的文字用 find 开头那一段的格式。
   * 不跨段落。parts 不给时是所有有正文的部分
   */
  async replace(find: string, to: string, opts: { parts?: string[] } = {}): Promise<number> {
    if (!find) throw new Error("the text to find is empty");
    const [P, T] = this.kind === "docx" ? ["w:p", "w:t"] : ["a:p", "a:t"];
    // 换行、制表符占一个找不到的字符：两边的文字不算连着
    const GAP = "\0";
    const GAPS = this.kind === "docx" ? ["w:br", "w:cr", "w:tab"] : ["a:br"];
    let total = 0;
    for (const part of opts.parts ?? (await this.textParts())) {
      // 没有要改的就不留着：没碰的部分原样写回去
      const doc = this.docs.get(part) ?? (await this.parse(part));
      let hits = 0;
      for (const p of elements(doc, P)) {
        // 文本框是段落里面的段落：每段文字只算在最近的段落里
        const runs = elements(p, "*").filter((t) => {
          if (t.nodeName !== T && !GAPS.includes(t.nodeName)) return false;
          let up = t.parentNode;
          while (up && up.nodeName !== P) up = up.parentNode;
          return up === p;
        });
        const texts = runs.map((t) => (t.nodeName === T ? (t.textContent ?? "") : GAP));
        const whole = texts.join("");
        const found: number[] = [];
        for (let at = whole.indexOf(find); at >= 0; at = whole.indexOf(find, at + find.length)) found.push(at);
        // 从后往前换，前面的位置不变
        for (const at of found.reverse()) {
          let start = 0;
          let first = true;
          for (const [i, original] of runs.map((_, i) => texts[i]!).entries()) {
            const from = Math.max(0, at - start);
            const end = Math.min(original.length, at + find.length - start);
            start += original.length;
            if (from >= end) continue;
            texts[i] = original.slice(0, from) + (first ? to : "") + original.slice(end);
            first = false;
          }
        }
        if (found.length) {
          runs.forEach((t, i) => {
            if (t.nodeName !== T || t.textContent === texts[i]) return;
            t.textContent = texts[i]!;
            if (T === "w:t") t.setAttribute("xml:space", "preserve");
          });
        }
        hits += found.length;
      }
      if (hits) this.docs.set(part, doc);
      total += hits;
    }
    return total;
  }

  /** pptx：每页幻灯片的文件名，按放映的顺序 */
  async slides(): Promise<string[]> {
    const [show, rels] = await Promise.all([this.show(), this.rels("ppt/presentation.xml")]);
    return elements(show, "p:sldId").map((s) => {
      const id = s.getAttributeNS(REL, "id");
      const rel = elements(rels, "Relationship").find((r) => r.getAttribute("Id") === id);
      return resolve("ppt/presentation.xml", rel?.getAttribute("Target") ?? "");
    });
  }

  /** pptx：复制第 n 页（从 1 开始），放在它后面，返回新的一页的文件名。备注不复制 */
  async copySlide(n: number): Promise<string> {
    const from = await this.slide(n);
    let k = 1;
    while (this.zip.file(`ppt/slides/slide${k}.xml`)) k++;
    const part = `ppt/slides/slide${k}.xml`;
    this.zip.file(part, new XMLSerializer().serializeToString(this.docs.get(from) ?? (await this.parse(from))));
    // 从改过、还没保存的关系复制：不然会带回已经删掉的页
    this.zip.file(relsOf(part), new XMLSerializer().serializeToString(await this.rels(from)));
    const rels = await this.parse(relsOf(part));
    for (const r of elements(rels, "Relationship")) if (/\/(notesSlide|comments)$/.test(r.getAttribute("Type") ?? "")) r.parentNode!.removeChild(r);
    this.zip.file(relsOf(part), new XMLSerializer().serializeToString(rels));

    const types = await this.xml("[Content_Types].xml");
    const type = types.createElementNS(types.documentElement!.namespaceURI, "Override");
    type.setAttribute("PartName", `/${part}`);
    type.setAttribute("ContentType", "application/vnd.openxmlformats-officedocument.presentationml.slide+xml");
    types.documentElement!.appendChild(type);

    const list = await this.xml(relsOf("ppt/presentation.xml"));
    const used = new Set(elements(list, "Relationship").map((r) => r.getAttribute("Id")));
    let r = 1;
    while (used.has(`rId${r}`)) r++;
    const rel = list.createElementNS(list.documentElement!.namespaceURI, "Relationship");
    rel.setAttribute("Id", `rId${r}`);
    rel.setAttribute("Type", `${REL}/slide`);
    rel.setAttribute("Target", `slides/slide${k}.xml`);
    list.documentElement!.appendChild(rel);

    const show = await this.xml("ppt/presentation.xml");
    const ids = elements(show, "p:sldId");
    const entry = ids[n - 1]!.cloneNode(false) as XmlElement;
    entry.setAttribute("id", String(Math.max(255, ...ids.map((s) => Number(s.getAttribute("id")))) + 1));
    entry.setAttributeNS(REL, `${ids[n - 1]!.getAttributeNodeNS(REL, "id")!.prefix}:id`, `rId${r}`);
    ids[n - 1]!.parentNode!.insertBefore(entry, ids[n - 1]!.nextSibling);
    return part;
  }

  /** pptx：删掉第 n 页（从 1 开始） */
  async removeSlide(n: number): Promise<void> {
    const part = await this.slide(n);
    const show = await this.xml("ppt/presentation.xml");
    const entry = elements(show, "p:sldId")[n - 1]!;
    const id = entry.getAttributeNS(REL, "id");
    const sldId = entry.getAttribute("id");
    entry.parentNode!.removeChild(entry);
    // 分节里也记着每一页
    for (const s of elements(show, "p14:sldId")) if (s.getAttribute("id") === sldId) s.parentNode!.removeChild(s);
    const rels = await this.xml(relsOf("ppt/presentation.xml"));
    for (const r of elements(rels, "Relationship")) if (r.getAttribute("Id") === id) r.parentNode!.removeChild(r);
    const gone = [part];
    const own = this.zip.file(relsOf(part)) ? await this.rels(part) : undefined;
    for (const r of own ? elements(own, "Relationship") : []) {
      if (/\/(notesSlide|comments)$/.test(r.getAttribute("Type") ?? "")) gone.push(resolve(part, r.getAttribute("Target")!));
    }
    const types = await this.xml("[Content_Types].xml");
    for (const g of gone) {
      for (const t of elements(types, "Override")) if (t.getAttribute("PartName") === `/${g}`) t.parentNode!.removeChild(t);
      for (const f of [g, relsOf(g)]) {
        this.docs.delete(f);
        this.zip.remove(f);
      }
    }
    // 自定义放映里的这一页
    for (const s of elements(show, "p:custShowLst").flatMap((l) => elements(l, "p:sld"))) if (s.getAttributeNS(REL, "id") === id) s.parentNode!.removeChild(s);
    await this.unlink(part);
  }

  /** 别的页（目录页、版式）上跳到 part 的链接：连同关系一起去掉，文字留着 */
  private async unlink(part: string): Promise<void> {
    for (const f of this.parts()) {
      const m = /^(ppt\/.+)\/_rels\/([^/]+)\.rels$/.exec(f);
      if (!m || f === relsOf("ppt/presentation.xml")) continue;
      const owner = `${m[1]}/${m[2]}`;
      // 没有要改的就不留着：没碰的部分原样写回去
      const rels = this.docs.get(f) ?? (await this.parse(f));
      const dead = elements(rels, "Relationship").filter((r) => {
        return r.getAttribute("TargetMode") !== "External" && resolve(owner, r.getAttribute("Target") ?? "") === part;
      });
      if (!dead.length) continue;
      const ids = new Set(dead.map((r) => r.getAttribute("Id")));
      for (const r of dead) r.parentNode!.removeChild(r);
      this.docs.set(f, rels);
      if (!this.zip.file(owner)) continue;
      const doc = await this.xml(owner);
      for (const e of elements(doc, "*")) if (ids.has(e.getAttributeNS(REL, "id"))) e.parentNode!.removeChild(e);
    }
  }

  async save(file: string): Promise<void> {
    const xml = new XMLSerializer();
    for (const [part, doc] of this.docs) this.zip.file(part, xml.serializeToString(doc));
    await put(file, await this.zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
  }

  private show = () => this.docs.get("ppt/presentation.xml") ?? this.parse("ppt/presentation.xml");
  private rels = (part: string) => this.docs.get(relsOf(part)) ?? this.parse(relsOf(part));
  private async slide(n: number): Promise<string> {
    if (this.kind !== "pptx") throw new Error("only a pptx file has slides");
    const all = await this.slides();
    const part = all[n - 1];
    if (!part) throw new Error(`there is no slide ${n}; the file has ${all.length}`);
    return part;
  }
}

const relsOf = (part: string) => path.posix.join(path.posix.dirname(part), "_rels", `${path.posix.basename(part)}.rels`);

/** 打开已有的 docx、pptx（和带宏的、模板） */
export async function openFile(file: string): Promise<OfficeFile> {
  return new OfficeFile(await JSZip.loadAsync(await readFile(file)));
}

/** 打开已有的 xlsx：xlsx-populate 的 Workbook，图表、透视表、条件格式都留着 */
export const openBook = async (file: string) => await XlsxPopulate.fromDataAsync(await readFile(file));
export const newBook = async () => await XlsxPopulate.fromBlankAsync();

/** 保存 xlsx。公式存着的旧结果不会自己变：标上打开时重算 */
export async function saveBook(book: { outputAsync(): Promise<Uint8Array> }, file: string): Promise<void> {
  const zip = await JSZip.loadAsync(await book.outputAsync());
  const part = "xl/workbook.xml";
  const xml = noBom(await zip.file(part)!.async("string"));
  const doc = new DOMParser().parseFromString(xml, "text/xml");
  const root = doc.documentElement!;
  const prefix = root.prefix ? `${root.prefix}:` : "";
  let calc = elements(doc, `${prefix}calcPr`)[0];
  if (!calc) {
    calc = doc.createElementNS(root.namespaceURI, `${prefix}calcPr`);
    // 元素的顺序是定死的：calcPr 紧跟在这几个里最后出现的那个后面
    const before = ["definedNames", "externalReferences", "functionGroups", "sheets"].map((n) => elements(doc, prefix + n)[0]).find((e) => e)!;
    before.parentNode!.insertBefore(calc, before.nextSibling);
  }
  calc.setAttribute("fullCalcOnLoad", "1");
  zip.file(part, new XMLSerializer().serializeToString(doc));
  await put(file, await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
}

/** 保存 docx 库的 Document */
export const saveDocx = async (doc: InstanceType<typeof docx.Document>, file: string) => put(file, await docx.Packer.toBuffer(doc));
/** 保存 pptxgenjs 的演示 */
export const savePptx = async (show: { write(opts: { outputType: "uint8array" }): Promise<unknown> }, file: string) => put(file, (await show.write({ outputType: "uint8array" })) as Uint8Array);
