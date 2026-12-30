// jade/documents 写文档的部分：给脚本用的工具库（lib.ts，经 skill 里的 office.mjs 导入）、skill 里的示例、办公模式。

import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { docx, newBook, openBook, openFile, PptxGenJS, saveBook, saveDocx, savePptx } from "../plugins/documents/lib.ts";
import { readOffice } from "../plugins/office/read.ts";
import type { Roles } from "../plugins/roles/types.ts";
import { relsXml, zip } from "./office-fixture.ts";
import { msg, resultText, say, scripted, turn, use } from "./scripted-host.ts";

const SKILL = path.resolve(import.meta.dir, "../plugins/documents/skills/office-files");
const dir = await mkdtemp(path.join(os.tmpdir(), "jade-office-write-"));
afterAll(() => rm(dir, { recursive: true, force: true }));
const at = (name: string) => path.join(dir, name);
const text = async (name: string) => (await readOffice(await readFile(at(name)), { name })).content;

test("docx: replaces text that is split over runs, keeps the formats, and leaves the other parts alone", async () => {
  const { Document, Paragraph, TextRun, Footer } = docx;
  const runs = [new TextRun("Pay ACME "), new TextRun({ text: "Lt", bold: true }), new TextRun("d, then ACME Ltd again.")];
  await saveDocx(new Document({ sections: [{ footers: { default: new Footer({ children: [new Paragraph("ACME Ltd")] }) }, children: [new Paragraph({ children: runs }), new Paragraph("ACME"), new Paragraph("Ltd")] }] }), at("a.docx"));

  const f = await openFile(at("a.docx"));
  expect(await f.replace("ACME Ltd", "Example & Co")).toBe(3);
  expect(await f.replace("not there", "x")).toBe(0);
  await f.save(at("b.docx"));
  const out = await text("b.docx");
  expect(out).toContain("Pay Example & Co, then Example & Co again.");
  expect(out).not.toContain("ACME Ltd");
  // 不跨段落
  expect(out).toMatch(/\tACME\n/);

  const [a, b] = [await openFile(at("a.docx")), await openFile(at("b.docx"))];
  expect(b.parts().sort()).toEqual(a.parts().sort());
  expect(String(await b.xml("word/styles.xml"))).toBe(String(await a.xml("word/styles.xml")));
  expect(String(await b.xml("word/document.xml"))).toContain("<w:b/>");
  // 只在给的部分里换
  expect(await b.replace("Example & Co", "X", { parts: ["word/document.xml"] })).toBe(2);
  await expect(f.replace("", "x")).rejects.toThrow("empty");
  await expect(b.xml("word/none.xml")).rejects.toThrow("there is no");
});

test("pptx: slides are copied and removed in order, notes stay with the original", async () => {
  const show = new PptxGenJS() as InstanceType<typeof PptxGenJS> & { addSlide(): { addText(t: string, o: object): void; addNotes(t: string): void } };
  for (const t of ["One", "Two", "Three"]) {
    const s = show.addSlide();
    s.addText(t, { x: 1, y: 1, w: 5, h: 1 });
    s.addNotes(`note ${t}`);
  }
  await savePptx(show, at("a.pptx"));
  const f = await openFile(at("a.pptx"));
  const copy = await f.copySlide(2);
  expect((await f.slides()).indexOf(copy)).toBe(2);
  expect(await f.replace("Two", "Copy", { parts: [copy] })).toBe(1);
  await f.removeSlide(1);
  await expect(f.removeSlide(4)).rejects.toThrow("there is no slide 4; the file has 3");
  await f.save(at("b.pptx"));
  const g = await openFile(at("b.pptx"));
  const titles = await Promise.all((await g.slides()).map(async (p) => (await g.xml(p)).documentElement!.textContent));
  expect(titles).toEqual(["Two", "Copy", "Three"].map((t) => expect.stringContaining(t)));
  const out = await text("b.pptx");
  expect(out).toContain("note Two");
  expect(out).not.toContain("One");
  // 删掉的页在包里什么都不留
  const types = String(await g.xml("[Content_Types].xml"));
  for (const [, name] of types.matchAll(/PartName="\/(ppt\/(?:slides|notesSlides)\/[^"]+)"/g)) expect(g.parts()).toContain(name!);
});

test("xlsx: saved to be recalculated on opening", async () => {
  const book = await newBook();
  book.sheet(0).cell("A1").value([[1], [2]]);
  book.sheet(0).cell("A3").formula("SUM(A1:A2)");
  await saveBook(book, at("a.xlsx"));
  const again = await openBook(at("a.xlsx"));
  expect(again.sheet(0).cell("A3").formula()).toBe("SUM(A1:A2)");
  const { JSZip } = await import("../plugins/documents/vendor.ts");
  const xml = await (await JSZip.loadAsync(await readFile(at("a.xlsx")))).file("xl/workbook.xml")!.async("string");
  expect(xml.match(/<calcPr[^>]*fullCalcOnLoad="1"/g)).toHaveLength(1);
  await expect(openFile(at("a.xlsx"))).rejects.toThrow("use openBook");
});

test("the examples in the skill run as they are written", async () => {
  const url = pathToFileURL(path.join(SKILL, "office.mjs")).href;
  const work = at("work").replaceAll("\\", "/");
  await mkdir(work);
  for (const [name, made] of [["word", "report.docx"], ["excel", "revenue.xlsx"], ["slides", "review.pptx"]] as const) {
    const md = await readFile(path.join(SKILL, "references", `${name}.md`), "utf8");
    const code = /## New [\s\S]*?```js\r?\n([\s\S]*?)```/.exec(md)![1]!.replaceAll("C:/work", work);
    await writeFile(path.join(work, `${name}.mjs`), `import { newBook, saveBook, saveDocx, savePptx, docx, PptxGenJS } from ${JSON.stringify(url)};\n${code}`);
    await import(pathToFileURL(path.join(work, `${name}.mjs`)).href);
    expect((await readOffice(await readFile(path.join(work, made)), { name: made })).content).toContain("Revenue");
  }
});

test("jade/fs is not held up by the services the mode and the skill need; without jade/office the rest goes too", async () => {
  const h = await scripted([]);
  try {
    const order = h.host.plan.order.map((s) => s.manifest.id);
    expect(order.indexOf("jade/fs")).toBeLessThan(order.indexOf("jade/skills"));
    expect(order.indexOf("jade/documents")).toBeGreaterThan(order.indexOf("jade/roles"));
  } finally {
    await h.host.close();
  }
  const without = await scripted([], { disabled: ["jade/office"] });
  try {
    expect(without.host.service<Roles>("roles@1")!.state("").roles.map((r) => r.id)).not.toContain("office");
  } finally {
    await without.host.close();
  }
}, 30_000);

test("office mode: its own prompt, the skill, and render_office from the start; the skill is in standard mode too", async () => {
  const h = await scripted([say("hi"), use(["c1", "skill", { name: "office-files" }]), say("ok")]);
  try {
    const roles = h.host.service<Roles>("roles@1")!;
    const s = await h.host.sessions.open();
    roles.choose(s.id, "office");
    await turn(s, msg("hello"));
    const system = (i: number) => h.requests[i]!.system.map((x) => x.text).join("\n\n");
    const tools = (i: number) => h.requests[i]!.tools.map((t) => t.name);
    expect(system(0)).toContain("helps the user with office work");
    expect(system(0)).not.toContain("coding agent");
    expect(system(0)).toContain("office-files");
    expect(tools(0)).toContain("write_file");
    expect(tools(0).includes("render_office")).toBe(process.platform === "win32");

    const std = await h.host.sessions.open();
    await turn(std, msg("make a report"));
    expect(system(1)).toContain("office-files");
    expect(tools(1)).not.toContain("render_office");
    // 加载 skill 之后有了；结果里说了 office.mjs 在哪个目录
    expect(tools(2).includes("render_office")).toBe(process.platform === "win32");
    expect(resultText(h.requests[2]!.messages.flatMap((m) => m.content).find((b) => b.kind === "tool_result"))).toContain(SKILL);
  } finally {
    await h.host.close();
  }
}, 30_000);

test("parts that start with a byte order mark can be changed", async () => {
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  await writeFile(at("bom.docx"), zip({
    "_rels/.rels": relsXml([["r1", "officeDocument", "word/document.xml"]]),
    "word/document.xml": `\uFEFF<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body><w:p><w:r><w:t>hello</w:t></w:r></w:p></w:body></w:document>`,
  }));
  const f = await openFile(at("bom.docx"));
  expect(await f.replace("hello", "bye")).toBe(1);
  await f.save(at("bom2.docx"));
  expect(await text("bom2.docx")).toContain("bye");
});

test("pptx: removing a slide takes the links to it along, and a later copy does not inherit them", async () => {
  const show = new PptxGenJS() as InstanceType<typeof PptxGenJS> & { addSlide(): { addText(t: unknown, o: object): void } };
  const box = { x: 1, y: 1, w: 5, h: 1 };
  show.addSlide().addText([{ text: "to two ", options: { hyperlink: { slide: 2 } } }, { text: "to three", options: { hyperlink: { slide: 3 } } }], box);
  show.addSlide().addText("Two", box);
  show.addSlide().addText("Three", box);
  await savePptx(show, at("links.pptx"));
  const f = await openFile(at("links.pptx"));
  const [agenda, , three] = await f.slides();
  const doc = await f.xml("ppt/presentation.xml");
  const ids = Array.from(doc.getElementsByTagName("p:sldId")).map((s) => s.getAttribute("r:id")!);
  const P = "http://schemas.openxmlformats.org/presentationml/2006/main";
  const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const list = doc.createElementNS(P, "p:custShowLst");
  const custom = list.appendChild(doc.createElementNS(P, "p:custShow")).appendChild(doc.createElementNS(P, "p:sldLst"));
  for (const id of ids) {
    const s = doc.createElementNS(P, "p:sld");
    s.setAttributeNS(R, "r:id", id);
    custom.appendChild(s);
  }
  doc.documentElement!.appendChild(list);

  await f.removeSlide(3);
  expect(await f.copySlide(2)).toBe(three!);
  await f.save(at("links2.pptx"));
  const g = await openFile(at("links2.pptx"));
  const rels = String(await g.xml("ppt/slides/_rels/slide1.xml.rels"));
  expect(rels).toContain("slide2.xml");
  expect(rels).not.toContain("slide3.xml");
  const slide = String(await g.xml(agenda!));
  expect(slide.match(/<a:hlinkClick /g)).toHaveLength(1);
  expect(slide).toContain("to three");
  const after = await g.xml("ppt/presentation.xml");
  expect(Array.from(after.getElementsByTagName("p:sld")).map((s) => s.getAttribute("r:id"))).toEqual(ids.slice(0, 2));
});
