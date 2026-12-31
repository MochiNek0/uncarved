import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Tool } from "uncarved";
import { fsTools } from "../plugins/fs/fs.ts";
import { attachMentions } from "../plugins/mentions/attach.ts";
import { handles } from "../plugins/office/kinds.ts";
import { readOffice } from "../plugins/office/read.ts";
import documentsClient from "../plugins/documents/client.ts";
import { drawPages } from "../plugins/documents/draw.ts";
import { type Backends, Engine } from "../plugins/documents/engine.ts";
import { convertWithLibre, installable, Installer, installLibre } from "../plugins/documents/libre.ts";
import { createOffer } from "../plugins/documents/offer.ts";
import { Pager } from "../plugins/documents/pager.ts";
import { convertTool, type Offer, renderTool } from "../plugins/documents/render.ts";
import { column, dateText, parseFormat } from "../plugins/office/sheet.ts";
import type { Office } from "../plugins/office/types.ts";
import { type Render, type Rendered, type RenderJob, renderOnWindows } from "../plugins/documents/windows.ts";
import { formatNumber } from "../plugins/office/word.ts";
import { table } from "../plugins/office/xml.ts";
import { Zip } from "../plugins/office/zip.ts";
import { docx, relsXml, xlsx, zip } from "./office-fixture.ts";
import { msg, resultText, say, scripted, turn, use } from "./scripted-host.ts";

const office: Office = { maxBytes: 1_000_000, handles, read: readOffice };
const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

/** 结果里的正文：去掉开头的说明和行号 */
async function lines(data: Uint8Array, name = "x.docx", opts: { offset?: number; limit?: number } = {}) {
  const r = await readOffice(data, { name, ...opts });
  if (r.isError) throw new Error(r.content);
  const at = r.content.indexOf("\n\n");
  return { head: r.content.slice(0, at), body: r.content.slice(at + 2).split("\n").map((l) => l.replace(/^\d+\t/, "")), text: r.content };
}
const p = (text: string, pPr = "") => `<w:p><w:pPr>${pPr}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
const num = (id: number, level = 0) => `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${id}"/></w:numPr>`;

describe("docx", () => {
  test("headings, and list numbers counted the way Word does", async () => {
    const styles = `<w:styles>
      <w:style w:styleId="1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
      <w:style w:styleId="mine"><w:name w:val="Mine"/><w:basedOn w:val="1"/></w:style></w:styles>`;
    const lvl = (i: number, fmt: string, text: string) => `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/></w:lvl>`;
    const numbering = `<w:numbering>
      <w:abstractNum w:abstractNumId="0">${lvl(0, "chineseCountingThousand", "第%1条")}${lvl(1, "decimal", "%1.%2")}</w:abstractNum>
      <w:abstractNum w:abstractNumId="1">${lvl(0, "bullet", "·")}</w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
      <w:num w:numId="3"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num></w:numbering>`;
    const body =
      p("总则", '<w:pStyle w:val="1"/>') + p("甲", num(1, 1)) + p("乙", num(1, 1)) + p("付款", '<w:pStyle w:val="mine"/>') + p("丙", num(1, 1)) + p("点", num(2)) + p("重来", num(3)) + p("无号", num(0));
    const { body: out } = await lines(docx(body, { "styles.xml": styles, "numbering.xml": numbering }, [["a", "styles", "styles.xml"], ["b", "numbering", "numbering.xml"]]));
    expect(out).toEqual(["# 第一条 总则", "  一.1 甲", "  一.2 乙", "", "# 第二条 付款", "  二.1 丙", "- 点", "第一条 重来", "无号"]);
  });

  test("tables with merged cells, tracked changes, links, text boxes once, fields, footnotes", async () => {
    const tc = (t: string, pr = "") => `<w:tc><w:tcPr>${pr}</w:tcPr>${p(t)}</w:tc>`;
    const box = `<w:txbxContent>${p("boxed")}</w:txbxContent>`;
    const body =
      `<w:tbl><w:tr>${tc("a|b", '<w:gridSpan w:val="2"/>')}${tc("c", '<w:vMerge w:val="restart"/>')}</w:tr><w:tr>${tc("d")}${tc("e")}${tc("x", "<w:vMerge/>")}</w:tr></w:tbl>` +
      `<w:p><w:r><w:t>old </w:t></w:r><w:del><w:r><w:delText>gone</w:delText></w:r></w:del><w:ins><w:r><w:t>new</w:t></w:r></w:ins></w:p>` +
      `<w:p><w:hyperlink r:id="l"><w:r><w:t>site</w:t></w:r></w:hyperlink><w:r><w:instrText>PAGE</w:instrText></w:r><w:r><w:footnoteReference w:id="2"/></w:r></w:p>` +
      `<w:p><w:r><w:t>with box</w:t><mc:AlternateContent><mc:Choice>${box}</mc:Choice><mc:Fallback>${box}</mc:Fallback></mc:AlternateContent></w:r></w:p>`;
    const { body: out, head } = await lines(
      docx(body, { "footnotes.xml": `<w:footnotes><w:footnote w:type="separator" w:id="0">${p("sep")}</w:footnote><w:footnote w:id="2">${p("the note")}</w:footnote></w:footnotes>` }, [["l", "hyperlink", "https://example.com", true], ["f", "footnotes", "footnotes.xml"]]),
    );
    expect(out).toEqual(["| a\\|b |  | c |", "| --- | --- | --- |", "| d | e |  |", "", "old [-gone-][+new+]", "[site](https://example.com)[footnote 2]", "with box", "[text box] boxed", "", "--- footnotes ---", "[footnote 2] the note"]);
    expect(head).toContain("tracked changes");
  });

  test("a long paragraph is folded, not cut", async () => {
    const long = "字".repeat(4500);
    const { body } = await lines(docx(p(long)));
    expect(body.length).toBe(3);
    expect(body.map((l) => l.replace(/^… /, "")).join("")).toBe(long);
  });

  test("footnotes, comments and footers use their own links and charts", async () => {
    const link = (text: string) => `<w:p><w:hyperlink r:id="rId1"><w:r><w:t>${text}</w:t></w:r></w:hyperlink></w:p>`;
    const own = (name: string): [string, string] => [`_rels/${name}.xml.rels`, relsXml([["rId1", "hyperlink", `https://${name}.example`, true], ["c", "chart", "charts/c.xml"]])];
    const data = docx(link("body"), {
      "footnotes.xml": `<w:footnotes><w:footnote w:id="2">${link("note")}</w:footnote></w:footnotes>`,
      "comments.xml": `<w:comments><w:comment w:id="1" w:author="Ann">${link("remark")}</w:comment></w:comments>`,
      "footer1.xml": `<w:ftr>${link("foot")}<w:p><w:r><w:drawing><c:chart r:id="c"/></w:drawing></w:r></w:p></w:ftr>`,
      "footer2.xml": `<w:ftr>${link("plain")}</w:ftr>`,
      "charts/c.xml": "<c:chartSpace><c:chart/></c:chartSpace>",
      ...Object.fromEntries([own("footnotes"), own("comments"), own("footer1")]),
    }, [["rId1", "hyperlink", "https://body.example", true], ["a", "footnotes", "footnotes.xml"], ["b", "comments", "comments.xml"], ["d", "footer", "footer1.xml"], ["e", "footer", "footer2.xml"]]);
    expect((await lines(data)).body.filter((l) => l && !l.startsWith("---"))).toEqual([
      "[body](https://body.example)", "[footnote 2] [note](https://footnotes.example)", "[comment 1] Ann: [remark](https://comments.example)", "footer: [foot](https://footer1.example)<br>[chart]", "footer: plain",
    ]);
  });

  test("an image inside a text box is counted once", async () => {
    const image = "<w:drawing><pic:pic/></w:drawing>";
    const { body, head } = await lines(docx(`<w:p><w:r><w:drawing><w:txbxContent><w:p><w:r>${image}</w:r></w:p></w:txbxContent></w:drawing></w:r></w:p>`));
    expect(body).toEqual(["[text box] [image]"]);
    expect(head).toContain("1 image is not shown");
  });

  test("odd files: long runs of spaces, huge numbers and very long tables", async () => {
    const started = performance.now();
    const spaces = await lines(docx(p(`${" ".repeat(90_000)}a  `)));
    expect(spaces.body.at(-1)).toMatch(/ a$/);
    expect(performance.now() - started).toBeLessThan(1000);

    const row = (n: string) => `<w:tr><w:trPr><w:gridBefore w:val="${n}"/></w:trPr><w:tc>${p("x")}</w:tc></w:tr>`;
    expect((await lines(docx(`<w:tbl>${row("100000000")}</w:tbl>`))).body[0]!.split("|")).toHaveLength(103);
    const numbering = `<w:numbering><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="900000000"><w:start w:val="abc"/><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`;
    expect((await lines(docx(p("deep", num(1, 900000000)) + p("up", '<w:outlineLvl w:val="-5"/>'), { "numbering.xml": numbering }, [["n", "numbering", "numbering.xml"]]))).body).toEqual([`${"  ".repeat(8)}- deep`, "", "# up"]);

    expect(table(Array.from({ length: 700_000 }, () => ["a"]))).toHaveLength(700_001);
    expect(() => table([Array.from({ length: 10_000 }, () => ""), ...Array.from({ length: 10_000 }, () => [])])).toThrow("too large");
    // 很长的链接被引用很多次：文件很小，写出来很大
    const link = '<w:p><w:hyperlink r:id="l"><w:r><w:t>x</w:t></w:r></w:hyperlink></w:p>';
    const many = await readOffice(docx(link.repeat(200), {}, [["l", "hyperlink", `https://${"a".repeat(1_000_000)}`, true]]), { name: "x.docx" });
    expect(many).toMatchObject({ isError: true, content: expect.stringContaining("too much text") });
  });

  test("numbers in Chinese, letters, roman", () => {
    expect([1, 10, 12, 20, 101, 110, 1005].map((n) => formatNumber(n, "chineseCounting"))).toEqual(["一", "十", "十二", "二十", "一百零一", "一百一十", "一千零五"]);
    expect([1, 26, 27].map((n) => formatNumber(n, "upperLetter"))).toEqual(["A", "Z", "AA"]);
    expect(formatNumber(14, "lowerRoman")).toBe("xiv");
  });
});

describe("xlsx", () => {
  test("shared strings, dates, formulas, gaps, hidden sheets", async () => {
    const styles = `<styleSheet><numFmts><numFmt numFmtId="170" formatCode="yyyy&quot;年&quot;m&quot;月&quot;d&quot;日&quot;"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="170"/></cellXfs></styleSheet>`;
    const strings = `<sst><si><t>plain</t></si><si><r><t>ri</t></r><r><t>ch</t></r><rPh><t>no</t></rPh></si></sst>`;
    const rows =
      `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>` +
      `<row r="5" hidden="1"><c r="A5" s="1"><v>46085</v></c><c r="B5" s="2"><v>46085</v></c><c r="C5"><f>0.1+0.2</f><v>0.30000000000000004</v></c></row>` +
      `<row r="6"><c r="A6" t="b"><v>1</v></c><c r="B6" t="e"><v>#N/A</v></c><c r="C6" t="inlineStr"><is><t>in</t></is></c></row>`;
    for (const prefix of ["", "x:"]) {
      const given = prefix ? rows.replace(/<(\/?)/g, `<$1${prefix}`) : rows;
      const { body } = await lines(xlsx([["一月", given], ["Notes", "", 'state="hidden"']], { styles, strings }, prefix), "x.xlsx");
      expect(body).toEqual([
        '## Sheet "一月"', "| row | A | B | C |", "| --- | --- | --- | --- |", "| 1 | plain |  | rich |", "| 5 (hidden) | 2026-03-04 | 2026-03-04 | 0.3 {=0.1+0.2} |", "| 6 | TRUE | #N/A | in |",
        "", '## Sheet "Notes" (hidden)', "(empty)",
      ]);
    }
  });

  test("a long workbook lists where each sheet starts, and a later page repeats the columns", async () => {
    const rows = Array.from({ length: 3000 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i + 1}</v></c></row>`).join("");
    const data = xlsx([["Big", rows], ["After", `<row r="1"><c r="A1"><v>7</v></c></row>`]]);
    const first = await lines(data, "x.xlsx");
    expect(first.head).toContain("lines 1-2000 of 3008; read on with offset 2001");
    expect(first.head).toContain('  lines 3005-3008: Sheet "After"');
    const next = await lines(data, "x.xlsx", { offset: 2001 });
    expect(next.head).toContain('(continues Sheet "Big", columns: | row | A |)');
    expect((await lines(data, "x.xlsx", { offset: 3005 })).body[0]).toBe('## Sheet "After"');
    expect(await readOffice(data, { name: "x.xlsx", offset: 9999 })).toMatchObject({ isError: true });
  });

  test("a stray cell far to the right does not widen every row", async () => {
    const { text } = await lines(xlsx([["S", `<row r="1"><c r="B1"><v>1</v></c><c r="XFD1"><v>2</v></c></row>`]]), "x.xlsx");
    expect(text).toContain("row 1: B=1; XFD=2");
    expect(text.length).toBeLessThan(200);
  });

  test("cell references that are not valid, rows without numbers, phonetic text", async () => {
    const { body } = await lines(xlsx([["S", `<row><c r="A1"><v>1</v></c><c r="${"A".repeat(300)}1"><v>2</v></c><c r="1"><v>3</v></c></row><row/><row><c t="inlineStr"><is><t>東京</t><rPh><t>トウキョウ</t></rPh></is></c></row>`]]), "x.xlsx");
    expect(body.slice(3)).toEqual(["| 1 | 1 | 2 | 3 |", "| 3 | 東京 |"]);
  });

  test("a long shared string used by many cells stops the sheet, not jade", async () => {
    const cells = Array.from({ length: 300 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="s"><v>0</v></c></row>`).join("");
    const data = xlsx([["S", cells]], { strings: `<sst><si><t>${"a".repeat(1_000_000)}</t></si></sst>` });
    const first = await readOffice(data, { name: "x.xlsx" });
    const total = Number(/of (\d+);/.exec(first.content)![1]);
    expect((await readOffice(data, { name: "x.xlsx", offset: total })).content).toContain("(only the first 135 rows are shown)");
  }, 30_000);

  test("number formats", () => {
    expect(column(16384)).toBe("XFD");
    for (const code of ["General", "0.00", '#,##0"day"', "[Red]0.0%", "0.00E+00", "@"]) expect(parseFormat(code)).toBeUndefined();
    expect(parseFormat("[$-804]yyyy/m/d;@")).toEqual({ date: true, time: false, elapsed: false });
    for (const code of ["HK$#,##0.00", "S$#,##0.00", "US$0.00", "CHF #,##0.00", "MX$#,##0", "[$HK$-C04]#,##0.00"]) expect(parseFormat(code)).toBeUndefined();
    expect(parseFormat("mm:ss.00")).toEqual({ date: false, time: true, elapsed: false });
    expect(parseFormat("[ss].00")).toEqual({ date: false, time: true, elapsed: true });
    expect(parseFormat("mm:ss")).toEqual({ date: false, time: true, elapsed: false });
    expect(dateText(1, { date: true, time: false, elapsed: false })).toBe("1900-01-01");
    expect(dateText(0, { date: true, time: false, elapsed: false }, true)).toBe("1904-01-01");
    expect(dateText(1.5, { date: false, time: true, elapsed: true })).toBe("36:00:00");
  });
});

test("pptx: slides in order, titles, levels, tables, charts, notes, hidden", async () => {
  const sp = (ph: string, body: string) => `<p:sp><p:nvSpPr><p:nvPr><p:ph type="${ph}"/></p:nvPr></p:nvSpPr><p:txBody>${body}</p:txBody></p:sp>`;
  const t = (s: string, pr = "") => `<a:p>${pr}<a:r><a:t>${s}</a:t></a:r></a:p>`;
  const slide = (inner: string, attrs = "") => `<p:sld ${attrs}><p:cSld><p:spTree>${inner}</p:spTree></p:cSld></p:sld>`;
  const cache = (vs: string[]) => vs.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join("");
  const data = zip({
    "_rels/.rels": relsXml([["r1", "officeDocument", "ppt/presentation.xml"]]),
    "ppt/presentation.xml": `<p:presentation><p:sldIdLst><p:sldId id="256" r:id="b"/><p:sldId id="257" r:id="a"/></p:sldIdLst></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": relsXml([["a", "slide", "slides/slide1.xml"], ["b", "slide", "slides/slide2.xml"]]),
    "ppt/slides/slide2.xml": slide(sp("title", t("First")) + sp("body", t("one") + t("two", '<a:pPr lvl="1"/>')) + sp("sldNum", t("9"))),
    "ppt/slides/_rels/slide2.xml.rels": relsXml([["n", "notesSlide", "../notesSlides/n.xml"]]),
    "ppt/notesSlides/n.xml": `<p:notes><p:cSld><p:spTree>${sp("body", t("say it"))}</p:spTree></p:cSld></p:notes>`,
    "ppt/slides/slide1.xml": slide(
      `<p:graphicFrame><a:tbl><a:tr><a:tc><a:txBody>${t("k")}</a:txBody></a:tc><a:tc><a:txBody>${t("v")}</a:txBody></a:tc></a:tr></a:tbl></p:graphicFrame><p:graphicFrame><c:chart r:id="c"/></p:graphicFrame>`,
      'show="0"',
    ),
    "ppt/slides/_rels/slide1.xml.rels": relsXml([["c", "chart", "../charts/c.xml"]]),
    "ppt/charts/c.xml": `<c:chartSpace><c:chart><c:title>${t("Sales")}</c:title><c:plotArea><c:ser><c:tx>${cache(["2026"])}</c:tx><c:cat>${cache(["Q1", "Q2"])}</c:cat><c:val>${cache(["3", "4"])}</c:val></c:ser></c:plotArea></c:chart></c:chartSpace>`,
  });
  expect((await lines(data, "x.pptx")).body).toEqual([
    "## Slide 1: First", "one", "  - two", "Speaker notes:", "> say it", "",
    "## Slide 2 (hidden)", "", "| k | v |", "| --- | --- |", "", "[chart: Sales]", "|  | 2026 |", "| --- | --- |", "| Q1 | 3 |", "| Q2 | 4 |",
  ]);
});

test("charts with two levels of categories; part names that are percent-encoded or not; SmartArt", async () => {
  const pts = (vs: Record<number, string>) => Object.entries(vs).map(([i, v]) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join("");
  const cat = `<c:cat><c:multiLvlStrRef><c:multiLvlStrCache><c:lvl>${pts({ 0: "Q1", 1: "Q2", 2: "Q1" })}</c:lvl><c:lvl>${pts({ 0: "2025", 2: "2026" })}</c:lvl></c:multiLvlStrCache></c:multiLvlStrRef></c:cat>`;
  const chart = `<c:chartSpace><c:chart><c:plotArea><c:ser>${cat}<c:val>${pts({ 0: "1", 1: "2", 2: "3" })}</c:val></c:ser></c:plotArea></c:chart></c:chartSpace>`;
  const para = (s: string) => `<a:p><a:r><a:t>${s}</a:t></a:r></a:p>`;
  for (const [stored, target] of [["图 1.xml", "../charts/%E5%9B%BE%201.xml"], ["%E5%9B%BE%201.xml", "../charts/图 1.xml"], ["c.xml", "..\\charts\\c.xml"]] as const) {
    const data = zip({
      "_rels/.rels": relsXml([["r1", "officeDocument", "./ppt/presentation.xml"]]),
      "ppt/presentation.xml": `<p:presentation><p:sldIdLst><p:sldId id="256" r:id="a"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": relsXml([["a", "slide", "slides/slide1.xml"]]),
      "ppt/slides/slide1.xml": `<p:sld><p:cSld><p:spTree><p:graphicFrame><c:chart r:id="c"/></p:graphicFrame><p:graphicFrame><dgm:relIds r:dm="d"/></p:graphicFrame></p:spTree></p:cSld></p:sld>`,
      "ppt/slides/_rels/slide1.xml.rels": relsXml([["c", "chart", target], ["d", "diagramData", "../diagrams/d.xml"]]),
      "ppt/diagrams/d.xml": `<dgm:dataModel><dgm:ptLst><dgm:pt><dgm:t><a:bodyPr/>${para("Plan")}${para("the work")}</dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>`,
      [`ppt/charts/${stored}`]: chart,
    });
    expect((await lines(data, "x.pptx")).body.slice(2)).toEqual(["[chart]", "|  | series 1 |", "| --- | --- |", "| 2025 Q1 | 1 |", "| 2025 Q2 | 2 |", "| 2026 Q1 | 3 |", "", "- Plan the work"]);
  }
});

test("a stored zip entry counts with its real size, whatever the directory says", async () => {
  const name = "big.xml";
  const data = Buffer.from(zip({ [name]: " ".repeat(130 * 1024 * 1024) }));
  data.writeUInt32LE(0, data.lastIndexOf("PK\x01\x02") + 24);
  await expect(new Zip(data).text(name)).rejects.toThrow("too large");
});

test("a zip comment that contains the end signature does not hide the real end", async () => {
  const data = Buffer.from(zip({ "a.xml": "<a/>" }));
  const comment = Buffer.concat([Buffer.from("PK\x05\x06"), Buffer.alloc(30, 0xff)]);
  data.writeUInt16LE(comment.length, data.length - 2);
  expect(await new Zip(Buffer.concat([data, comment])).text("a.xml")).toBe("<a/>");
});

test("files that cannot be read say why", async () => {
  const why = async (data: Uint8Array, name: string) => {
    const r = await readOffice(data, { name });
    expect(r.isError).toBe(true);
    return r.content;
  };
  const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0]);
  expect(await why(ole, "a.doc")).toContain("save it as .docx");
  expect(await why(ole, "a.docx")).toContain("password");
  expect(await why(new TextEncoder().encode("hello"), "a.docx")).toContain("not a complete zip");
  expect(await why(zip({ "a.txt": "x" }), "a.docx")).toContain("not a Word, Excel or PowerPoint");
  // 目录里把大小写成 1：解压时照样停下
  const bomb = Buffer.from(zip({ "_rels/.rels": " ".repeat(130 * 1024 * 1024) }, true));
  bomb.writeUInt32LE(1, bomb.lastIndexOf("PK\x01\x02") + 24);
  expect(bomb.length).toBeLessThan(1_000_000);
  expect(await why(bomb, "a.docx")).toContain("could not be read");
  await expect(readOffice(docx(p("x")), { name: "a.docx", signal: AbortSignal.abort() })).rejects.toThrow();
});

test("read_file and @ read them; the text tools refuse to write them", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "jade-office-"));
  dirs.push(cwd);
  const file = path.join(cwd, "a.docx");
  const data = docx(p("hello"));
  await writeFile(file, data);
  const call = async (tools: ReturnType<typeof fsTools>, name: string, input: object) =>
    tools.find((t) => t.name === name)!.execute(input, { signal: new AbortController().signal, toolUseId: "1" } as never);
  const tools = fsTools(cwd, { office: () => office });
  expect(tools[0]!.description).toContain("Word");
  expect((await call(tools, "read_file", { path: "a.docx" })).content).toContain("1\thello");
  expect((await call(tools, "edit_file", { path: "a.docx", old_string: "hello", new_string: "x" })).content).toContain("not a text file");
  expect((await call(tools, "read_file", { path: "a.docx", pages: "2" })).content).toContain("pages is only for PDF files and was ignored");
  for (const name of ["a.docx", "new.xlsx", "new.dotm", "new.xltm", "new.potm", "new.ppsm", "new.xlt", "new.pps"]) expect(await call(tools, "write_file", { path: name, content: "x" })).toMatchObject({ isError: true });
  expect(await readFile(file)).toEqual(Buffer.from(data));
  // Graphviz 的文件也叫 .dot
  expect(await call(tools, "write_file", { path: "graph.dot", content: "digraph {}" })).not.toMatchObject({ isError: true });
  // 停用 jade/office：和以前一样是二进制文件
  const plain = fsTools(cwd);
  expect(plain[0]!.description).not.toContain("Word");
  expect((await call(plain, "read_file", { path: "a.docx" })).content).toContain("binary file");

  const refs = await attachMentions("see @a.docx", { cwd, plugin: "p", office });
  expect(refs.attached).toEqual(["a.docx"]);
  expect(JSON.stringify(refs.blocks)).toContain("1\\thello");
  expect((await attachMentions("see @a.docx", { cwd, plugin: "p", office: { ...office, maxBytes: 5 } })).failed[0]!.reason).toContain("at most 5");
  // 按 Esc 停下的抛出去，下次再读；超时的记成读不了
  const stops = (reason?: Error) => {
    const c = new AbortController();
    const read = async () => (c.abort(reason), c.signal.throwIfAborted(), { content: "" });
    return attachMentions("see @a.docx", { cwd, plugin: "p", signal: c.signal, office: { ...office, read } });
  };
  await expect(stops()).rejects.toThrow();
  expect((await stops(new DOMException("timed out", "TimeoutError"))).failed).toHaveLength(1);
});

test("in jade: the bundled plugin gives read_file and @ the text; disabled, it is a binary file again", async () => {
  for (const disabled of [[], ["jade/office"]]) {
    const h = await scripted([use(["c1", "read_file", { path: "a.docx" }]), say("ok")], { disabled });
    try {
      await writeFile(path.join(h.cwd, "a.docx"), docx(p("hello from word")));
      const s = await h.host.sessions.open();
      await turn(s, msg("look at @a.docx"));
      const attached = JSON.stringify(h.requests[0]!.messages);
      const result = resultText(h.requests[1]!.messages.flatMap((m) => m.content).find((b) => b.kind === "tool_result"));
      if (disabled.length) {
        expect(attached).not.toContain("hello from word");
        expect(result).toContain("binary file");
      } else {
        expect(attached).toContain("1\\thello from word");
        expect(result).toContain("1\thello from word");
      }
    } finally {
      await h.host.close();
    }
  }
}, 30_000);

describe("pages and conversion", () => {
  const PNG = Buffer.from("89504e47", "hex");
  const signal = new AbortController().signal;
  interface Fake extends Backends {
    jobs: RenderJob[];
    converted: string[];
    drawn: number;
  }
  /** 假的程序：每份文件 pages 页。result 是 Windows 那边的结果；libre 是有没有 LibreOffice */
  function fake(pages: number, o: { result?: Rendered; windows?: boolean; libre?: boolean } = {}): Fake {
    const draw = async (job: { out: string; first: number; last: number }) => {
      const files: string[] = [];
      for (let n = job.first; n >= 1 && n <= Math.min(job.last, pages); n++) {
        files.push(path.join(job.out, `page-${n}.png`));
        await writeFile(files.at(-1)!, PNG);
      }
      return { pages, files };
    };
    const f: Fake = {
      jobs: [],
      converted: [],
      drawn: 0,
      windows: async (job) => {
        f.jobs.push(job);
        if (job.file) {
          expect(await Bun.file(job.file).exists()).toBe(true);
          if (o.result) return o.result;
          await writeFile(job.saveAs ?? job.pdf, job.saveAs ? "new format" : "%PDF");
        } else expect(await Bun.file(job.pdf).exists()).toBe(true);
        return { engine: "WPS Office", ...(await draw(job)) };
      },
      libre: () => (o.libre ? "soffice" : undefined),
      convert: async (_exe, job) => {
        f.converted.push(job.to);
        const to = path.join(job.out, `document.${job.to}`);
        await writeFile(to, `libre ${job.to}`);
        return to;
      },
      draw: async (job) => {
        f.drawn++;
        return draw(job);
      },
    };
    if (o.windows === false) f.windows = undefined;
    return f;
  }
  const engines: Engine[] = [];
  afterAll(() => Promise.all(engines.map((e) => e.dispose())));
  async function setup(f: Backends, o: { available?: boolean; offer?: Offer } = {}) {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "jade-test-office-"));
    dirs.push(cwd);
    await writeFile(path.join(cwd, "a.docx"), docx(p("x")));
    await writeFile(path.join(cwd, "old.xls"), Buffer.from("d0cf11e0a1b11ae1", "hex"));
    await writeFile(path.join(cwd, "locked.pptx"), Buffer.from("d0cf11e0a1b11ae1", "hex"));
    await writeFile(path.join(cwd, "broken.docx"), "not a docx");
    const engine = new Engine(cwd, office, f);
    engines.push(engine);
    const common = { cwd, office, engine, offer: o.offer ?? (async () => "no program") };
    const run = (tool: Tool) => async (input: object) => {
      const r = await tool.execute(input, { signal, toolUseId: "1", progress: () => {} } as never);
      const blocks = typeof r.content === "string" ? [] : r.content;
      return { isError: r.isError === true, text: typeof r.content === "string" ? r.content : (blocks[0] as { text: string }).text, images: blocks.filter((b) => b.kind === "image").length };
    };
    return { cwd, engine, show: run(renderTool({ ...common, available: () => o.available ?? true })), convert: run(convertTool(common)) };
  }

  test("shows the pages asked for from a copy, says what is left, and converts an unchanged file once", async () => {
    const f = fake(6);
    const { show, cwd, engine } = await setup(f);
    expect(await show({ path: "a.docx" })).toEqual({ isError: false, images: 4, text: 'a.docx laid out by WPS Office: pages 1-4 of 6; for more, pages "5-6"' });
    expect(await show({ path: "a.docx", pages: "5" })).toEqual({ isError: false, images: 1, text: 'a.docx laid out by WPS Office: page 5 of 6; for more, pages "6"' });
    expect((await show({ path: "a.docx", pages: "4-6" })).text).toBe("a.docx laid out by WPS Office: pages 4-6 of 6");
    expect(await show({ path: "a.docx", pages: "9" })).toMatchObject({ isError: true, text: "a.docx has 6 pages; page 9 is past the end" });
    expect(await show({ path: "old.xls" })).toMatchObject({ isError: false });
    // 后三次只画，不重转
    expect(f.jobs.map((j) => (j.file ? j.kind : "draw"))).toEqual(["word", "draw", "draw", "draw", "excel"]);
    expect(f.jobs[0]!.file).not.toContain("a.docx");
    await writeFile(path.join(cwd, "a.docx"), docx(p("changed")));
    await show({ path: "a.docx" });
    expect(f.jobs.at(-1)!.file).toBeDefined();
    await engine.dispose();
    for (const j of f.jobs) expect(await stat(j.out).catch(() => undefined)).toBeUndefined();
  });

  test("only the last few converted files are kept", async () => {
    const f = fake(1);
    const { cwd, engine } = await setup(f);
    for (let i = 0; i < 6; i++) {
      await writeFile(path.join(cwd, `${i}.docx`), docx(p(String(i))));
      await engine.pdf(path.join(cwd, `${i}.docx`), signal);
    }
    const left = await Promise.all(f.jobs.map((j) => stat(j.out).then(() => true, () => false)));
    expect(left).toEqual([false, false, true, true, true, true]);
  });

  test("goes on after its temporary folder was deleted; the folder of a jade that still runs is not cleaned up", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const week = new Date(Date.now() - 8 * 86_400_000);
    const [mine, left] = [`${process.pid}-test`, `${dead}-test`].map((n) => path.join(os.tmpdir(), `jade-office-${n}`));
    for (const d of [mine!, left!]) {
      dirs.push(d);
      await mkdir(d, { recursive: true });
      await utimes(d, week, week);
    }
    const f = fake(2);
    const { show, convert } = await setup(f);
    expect(await show({ path: "a.docx" })).toMatchObject({ isError: false });
    expect(await stat(mine!).then(() => true, () => false)).toBe(true);
    expect(await stat(left!).then(() => true, () => false)).toBe(false);

    await rm(path.dirname(f.jobs[0]!.out), { recursive: true, force: true });
    expect(await show({ path: "a.docx" })).toMatchObject({ isError: false, images: 2 });
    expect(await convert({ source: "a.docx", path: "a.pdf" })).toMatchObject({ isError: false });
    // 只少了那一份转好的
    await rm(f.jobs.at(-1)!.out, { recursive: true, force: true });
    expect(await show({ path: "a.docx" })).toMatchObject({ isError: false, images: 2 });
  });

  test("bad input, locked and damaged files never reach the office program", async () => {
    const f = fake(1, { libre: true });
    const { show, convert } = await setup(f);
    for (const [input, why] of [
      [{ path: "a.docx", pages: "x" }, "must look like"],
      [{ path: "a.docx", pages: "3-1" }, "must look like"],
      [{ path: "a.docx", pages: "0" }, "counted from 1"],
      [{ path: "a.docx", pages: "2-20" }, 'ask for "2-9"'],
      [{ path: "none.docx" }, "file not found"],
      [{ path: "locked.pptx" }, "password"],
      [{ path: "broken.docx" }, "damaged"],
    ] as const) {
      const r = await show(input);
      expect(r).toMatchObject({ isError: true });
      expect(r.text).toContain(why);
    }
    expect((await convert({ source: "locked.pptx", path: "x.pdf" })).text).toContain("password");
    expect((await (await setup(f, { available: false })).show({ path: "a.docx" })).text).toContain("cannot see images");
    expect(f.jobs).toEqual([]);
    expect(f.converted).toEqual([]);
  });

  test("a timeout and a failure are explained, and do not fall through to LibreOffice", async () => {
    for (const [result, why] of [
      [{ error: "timeout", engine: "WPS Office" }, "WPS Office did not finish"],
      [{ error: "failed", engine: "WPS Office", message: "boom" }, "boom"],
    ] as const) {
      const f = fake(1, { result, libre: true });
      const r = await (await setup(f)).show({ path: "a.docx" });
      expect(r).toMatchObject({ isError: true });
      expect(r.text).toContain(why);
      expect(f.converted).toEqual([]);
    }
  });

  test("a failure that does not come back is tried again", async () => {
    const f = fake(1);
    const real = f.windows!;
    let failed = false;
    f.windows = async (job, s) => (failed ? real(job, s) : ((failed = true), { error: "failed", engine: "WPS Office", message: "busy" }));
    expect(await (await setup(f)).show({ path: "a.docx" })).toMatchObject({ isError: false, images: 1 });
  });

  test("LibreOffice is used when Office and WPS are missing", async () => {
    const f = fake(2, { result: { error: "none" }, libre: true });
    const { show, convert, cwd } = await setup(f);
    expect(await show({ path: "a.docx" })).toMatchObject({ isError: false, images: 2, text: "a.docx laid out by LibreOffice: pages 1-2 of 2" });
    expect(f.jobs.at(-1)!.file).toBeUndefined();
    expect(await convert({ source: "old.xls", path: "new.xlsx" })).toMatchObject({ isError: false });
    expect(await readFile(path.join(cwd, "new.xlsx"), "utf8")).toBe("libre xlsx");
    // 不在 Windows 上
    const other = fake(2, { windows: false, libre: true });
    expect(await (await setup(other)).show({ path: "a.docx" })).toMatchObject({ isError: false, images: 2 });
    expect(other.drawn).toBe(1);
  });

  test("with no program the user is asked, and a yes goes on with the file", async () => {
    const f = fake(1, { result: { error: "none" } });
    expect(await (await setup(f)).show({ path: "a.docx" })).toMatchObject({ isError: true, text: "a.docx cannot be shown: no program" });
    const g = fake(1, { result: { error: "none" } });
    const offer: Offer = async () => {
      g.libre = () => "soffice";
      return true;
    };
    expect(await (await setup(g, { offer })).convert({ source: "a.docx", path: "a.pdf" })).toMatchObject({ isError: false });
  });

  test("convert_office writes what the extension says and leaves existing files alone", async () => {
    const f = fake(1);
    const { convert, cwd } = await setup(f);
    const at = (name: string) => readFile(path.join(cwd, name), "utf8");
    expect(await convert({ source: "a.docx", path: "out/a.pdf" })).toMatchObject({ isError: false, text: "Saved a.docx as out/a.pdf (4 bytes) with WPS Office" });
    expect(await at("out/a.pdf")).toBe("%PDF");
    await writeFile(path.join(cwd, "out/a.pdf"), "mine");
    expect((await convert({ source: "a.docx", path: "out/a.pdf" })).text).toContain("already exists");
    expect(await at("out/a.pdf")).toBe("mine");
    expect(await convert({ source: "a.docx", path: "out/a.pdf", overwrite: true })).toMatchObject({ isError: false });
    expect(await at("out/a.pdf")).toBe("%PDF");

    expect(await convert({ source: "old.xls", path: "old.xlsx" })).toMatchObject({ isError: false });
    expect(await at("old.xlsx")).toBe("new format");
    // 新格式的文件有 overwrite 也不盖
    expect((await convert({ source: "old.xls", path: "old.xlsx", overwrite: true })).text).toContain("already exists");
    for (const [input, why] of [
      [{ source: "old.xls", path: "old.docx" }, ".pdf or .xlsx"],
      [{ source: "a.docx", path: "b.docx" }, "must end in .pdf"],
      [{ source: "a.txt", path: "a.pdf" }, "not a Word"],
      [{ path: "a.pdf" }, "source is required"],
    ] as const) {
      expect((await convert(input)).text).toContain(why);
    }
    if (process.platform === "win32") expect((await convert({ source: "\\\\host\\share\\a.docx", path: "n.pdf" })).text).toContain("another computer");
  });

  test("downloads asked for at the same time are one, which stops when nobody waits for it", async () => {
    let runs = 0;
    let finish = () => {};
    let stopped: AbortSignal | undefined;
    const it = new Installer("home", (_home, s, say) => {
      runs++;
      stopped = s;
      say(40);
      return new Promise<void>((resolve, reject) => {
        finish = resolve;
        s.addEventListener("abort", () => reject(s.reason as Error));
      });
    });
    const heard: (number | undefined)[] = [];
    it.watch((p) => heard.push(p));
    const [a, b] = [new AbortController(), new AbortController()];
    const one = it.run(a.signal);
    const two = it.run(b.signal);
    a.abort();
    await expect(one).rejects.toThrow();
    expect(stopped!.aborted).toBe(false);
    finish();
    await two;
    expect(runs).toBe(1);
    expect(heard).toEqual([0, 40, undefined]);
    const three = it.run(b.signal);
    b.abort();
    await expect(three).rejects.toThrow();
    expect(stopped!.aborted).toBe(true);
    expect(it.percent).toBeUndefined();
  });

  test("the preview takes the same Office files as read_file, and PDF", () => {
    const files: string[] = [];
    documentsClient({ panel: (spec: { files?: readonly string[] }) => (files.push(...(spec.files ?? [])), () => {}) } as never);
    expect(files.filter((x) => !handles(`a.${x}`))).toEqual(["pdf"]);
    for (const x of ["docx", "xlsx", "pptx", "doc", "xls", "ppt", "docm", "xlsm", "potx", "ppsx"]) expect(files).toContain(x);
  });

  test("in jade: listed once an Office file is mentioned", async () => {
    const h = await scripted([say("hi"), say("ok"), say("still")]);
    try {
      const s = await h.host.sessions.open();
      await turn(s, msg("hello"));
      await turn(s, msg("make report.docx"));
      await turn(s, msg("thanks"));
      for (const name of ["render_office", "convert_office"]) expect(h.requests.map((r) => r.tools.some((t) => t.name === name))).toEqual([false, true, true]);
    } finally {
      await h.host.close();
    }
  }, 30_000);

  // 会启动本机的 Office 或 WPS（JADE_TEST_OFFICE=libre 时是 JADE_TEST_SOFFICE 指的 LibreOffice），平时不跑
  const real = process.env.JADE_TEST_OFFICE;
  test.if(process.platform === "win32" && !!real)("the installed office program draws a real page, a PDF and the new format", async () => {
    const soffice = process.env.JADE_TEST_SOFFICE;
    const windows: Render = (job, s) => (real === "libre" && job.file ? Promise.resolve({ error: "none" }) : renderOnWindows(job, s));
    const { show, convert, cwd } = await setup({ windows, libre: () => soffice, convert: convertWithLibre, draw: drawPages });
    const file = process.env.JADE_TEST_OFFICE_FILE;
    expect(file).toBeTruthy();
    expect(await show({ path: file!, pages: "1" })).toMatchObject({ isError: false, images: 1 });
    expect(await convert({ source: file!, path: "real.pdf" })).toMatchObject({ isError: false });
    expect((await readFile(path.join(cwd, "real.pdf"))).subarray(0, 5).toString()).toBe("%PDF-");
    const old = process.env.JADE_TEST_OFFICE_OLD;
    if (!old) return;
    const to = `${{ ".doc": "docx", ".xls": "xlsx", ".ppt": "pptx" }[path.extname(old)]}`;
    expect(await convert({ source: old, path: `real.${to}` })).toMatchObject({ isError: false });
    expect((await readOffice(await readFile(path.join(cwd, `real.${to}`)), { name: `real.${to}` })).isError).not.toBe(true);
  }, 200_000);
});

test("pptx: review comments with their authors, in the old and the new format", async () => {
  const slide = "<p:sld><p:cSld><p:spTree/></p:cSld></p:sld>";
  const body = (s: string) => `<p188:txBody><a:p><a:r><a:t>${s}</a:t></a:r></a:p></p188:txBody>`;
  const data = zip({
    "_rels/.rels": relsXml([["r1", "officeDocument", "ppt/presentation.xml"]]),
    "ppt/presentation.xml": `<p:presentation><p:sldIdLst><p:sldId id="256" r:id="a"/><p:sldId id="257" r:id="b"/></p:sldIdLst></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": relsXml([["a", "slide", "slides/slide1.xml"], ["b", "slide", "slides/slide2.xml"], ["c", "commentAuthors", "commentAuthors.xml"], ["d", "authors", "authors.xml"]]),
    "ppt/commentAuthors.xml": `<p:cmAuthorLst><p:cmAuthor id="0" name="Ann"/></p:cmAuthorLst>`,
    "ppt/authors.xml": `<p188:authorLst><p188:author id="{B}" name="Bo"/></p188:authorLst>`,
    "ppt/slides/slide1.xml": slide,
    "ppt/slides/_rels/slide1.xml.rels": relsXml([["c", "comments", "../comments/c1.xml"]]),
    "ppt/comments/c1.xml": `<p:cmLst><p:cm authorId="0" dt="2026-12-01T10:00:00"><p:pos x="1" y="1"/><p:text>shorter\nplease</p:text></p:cm></p:cmLst>`,
    "ppt/slides/slide2.xml": slide,
    "ppt/slides/_rels/slide2.xml.rels": relsXml([["c", "comments", "../comments/c2.xml"]]),
    "ppt/comments/c2.xml": `<p188:cmLst><p188:cm authorId="{B}" created="2026-12-02T10:00:00" status="resolved"><p188:replyLst><p188:reply authorId="{X}" created="2026-12-03T10:00:00">${body("done")}</p188:reply></p188:replyLst>${body("wrong year")}</p188:cm></p188:cmLst>`,
  });
  expect((await lines(data, "x.pptx")).body).toEqual([
    "## Slide 1", "Comments:", "- Ann (2026-12-01): shorter please", "",
    "## Slide 2", "Comments:", "- Bo (2026-12-02) [resolved]: wrong year", "  - unknown (2026-12-03): done",
  ]);
});

test("a long file is converted once for all its pages; a changed one again", async () => {
  const unzip = spyOn(Zip.prototype, "text");
  try {
    const make = (first: string) => docx(p(first) + Array.from({ length: 5000 }, (_, i) => p(`line ${i}`)).join(""));
    const data = make("aaaa");
    expect((await lines(data)).body[0]).toBe("aaaa");
    const once = unzip.mock.calls.length;
    expect(once).toBeGreaterThan(0);
    expect((await lines(new Uint8Array(data), "other.docx", { offset: 2001 })).body[0]).toBe("line 1999");
    expect((await lines(data, "x.docx", { offset: 4001 })).body.at(-1)).toBe("line 4999");
    expect(unzip.mock.calls.length).toBe(once);
    // 一样大、内容不同
    expect((await lines(make("bbbb"))).body[0]).toBe("bbbb");
    expect(unzip.mock.calls.length).toBe(once * 2);
  } finally {
    unzip.mockRestore();
  }
});

describe("the preview asks for the pages in view (pager.ts)", () => {
  function setup(pages: number, give = true) {
    const loaded = new Map<number, string>();
    const asked: number[] = [];
    const dropped: number[] = [];
    let release: (() => void)[] = [];
    const pager = new Pager({
      pages, chunk: 4, keep: 8, loaded,
      load: async (first, last) => {
        asked.push(first);
        await new Promise<void>((r) => release.push(r));
        if (give) for (let n = first; n <= last; n++) loaded.set(n, "png");
      },
      drop: (n) => {
        dropped.push(n);
        loaded.delete(n);
      },
    });
    const done = async () => {
      for (const r of release.splice(0)) r();
      await new Promise((r) => setTimeout(r, 0));
    };
    const show = (from: number, to: number) => {
      for (let n = 1; n <= pages; n++) if (n < from || n > to) pager.see(n, false);
      for (let n = from; n <= to; n++) pager.see(n, true);
      pager.update();
    };
    return { pager, loaded, asked, dropped, done, show };
  }

  test("pages scrolled past while one request runs are not asked for", async () => {
    const t = setup(300);
    for (let n = 1; n <= 290; n += 10) t.show(n, n + 1);
    expect(t.asked).toEqual([1]);
    await t.done();
    expect(t.asked).toEqual([1, 281]);
    await t.done();
    expect(t.asked).toHaveLength(2);
  });

  test("only so many pages are kept, never dropping one in view; a dropped one is asked for again", async () => {
    const t = setup(40);
    for (let n = 1; n <= 40; n += 4) {
      t.show(n, n + 3);
      await t.done();
      expect(t.loaded.size).toBeLessThanOrEqual(8);
      for (let i = n; i < n + 4; i++) expect(t.loaded.has(i)).toBe(true);
    }
    expect(t.dropped).toContain(1);
    t.show(1, 4);
    await t.done();
    expect(t.asked.at(-1)).toBe(1);
    expect(t.loaded.has(1)).toBe(true);
  });

  test("a group that gave nothing is not asked for forever, and nothing is after stop", async () => {
    const t = setup(8, false);
    t.show(1, 2);
    await t.done();
    await t.done();
    expect(t.asked).toEqual([1]);
    t.pager.stop();
    t.show(5, 6);
    expect(t.asked).toEqual([1]);
  });
});

describe("offering to download LibreOffice", () => {
  function setup(answer: () => Promise<string | undefined>) {
    let installed = false;
    let asked = 0;
    let runs = 0;
    let finish = () => {};
    const installer = new Installer("home", () => {
      runs++;
      return new Promise<void>((r) => (finish = () => ((installed = true), r())));
    });
    const offer = createOffer({
      home: "home", installable: true, installer, installed: () => installed, signal: new AbortController().signal,
      ui: () => ({ interactive: true, select: (async () => (asked++, answer())) as never }),
    });
    const call = () => offer({ signal: new AbortController().signal, progress: () => {} } as never);
    const tick = () => new Promise((r) => setTimeout(r, 5));
    return { call, tick, finish: () => finish(), count: () => ({ asked, runs }) };
  }

  test("calls at the same time ask once and share the download; later ones find it installed", async () => {
    const t = setup(async () => "yes");
    const both = Promise.all([t.call(), t.call()]);
    await t.tick();
    expect(t.count()).toEqual({ asked: 1, runs: 1 });
    t.finish();
    expect(await both).toEqual([true, true]);
    expect(await t.call()).toBe(true);
    expect(t.count()).toEqual({ asked: 1, runs: 1 });
  });

  test("a no counts for the calls waiting behind it", async () => {
    const t = setup(async () => "no");
    for (const r of await Promise.all([t.call(), t.call()])) expect(r).toContain("does not want");
    expect(t.count()).toEqual({ asked: 1, runs: 0 });
  });

  test.if(installable)("nothing is downloaded when it is already there", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "jade-libre-"));
    dirs.push(home);
    await mkdir(path.join(home, "libreoffice", "program"), { recursive: true });
    await writeFile(path.join(home, "libreoffice", "program", "soffice.com"), "");
    const real = globalThis.fetch;
    globalThis.fetch = (() => Promise.reject(new Error("no network in tests"))) as never;
    try {
      await installLibre(home, new AbortController().signal, () => {});
    } finally {
      globalThis.fetch = real;
    }
  });
});
