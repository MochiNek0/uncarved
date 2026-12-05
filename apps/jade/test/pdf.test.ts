// jade/fs 的 pdf.ts：按页读 PDF，模型能读 PDF 时拆出这些页，否则在本地取文字

import { describe, expect, test } from "bun:test";
import { PDFDocument } from "pdf-lib";
import type { Block } from "uncarved";
import { parsePages, pdfOverview, readPdf, readsPdf } from "../plugins/fs/pdf.ts";
import { makePdf } from "./pdf-fixture.ts";
import type { Pdf } from "@uncarved/jade-api/services";
import fsPlugin from "../plugins/fs/index.ts";

const origin = { by: "tool" as const, name: "read_file" };

describe("parsePages", () => {
  test("a page, a range, an open range; errors say why", () => {
    expect(parsePages("3", 12)).toEqual({ first: 3, last: 3 });
    expect(parsePages(" 2 - 5 ", 12)).toEqual({ first: 2, last: 5 });
    expect(parsePages("11-", 12)).toEqual({ first: 11, last: 12 });
    expect(parsePages("10-30", 12)).toEqual({ first: 10, last: 12 });
    expect(parsePages("13", 12)).toContain("past the end");
    expect(parsePages("1-21", 50)).toContain("at most 20 pages");
    expect(parsePages("5-2", 12)).toContain("not a valid range");
    expect(parsePages("one", 12)).toContain("page number or a range");
  });
});

describe("readPdf", () => {
  test("without documents: the text of the first 10 pages, and where to read on", async () => {
    const r = await readPdf(await makePdf(12), { documents: false, name: "a.pdf", origin });
    expect(r.isError).toBeUndefined();
    const text = r.content as string;
    expect(text).toStartWith('PDF a.pdf: pages 1-10 of 12; read on with read_file and pages "11-12"');
    expect(text).toContain("text extracted on this computer");
    expect(text).toContain("--- page 1 ---\nPage 1 says hello 1");
    expect(text).toContain("--- page 10 ---");
    expect(text).not.toContain("page 11 ---");
  });

  test("without documents: given pages, and pages with no text are pointed out", async () => {
    const r = await readPdf(await makePdf(5, [4]), { pages: "3-5", documents: false, name: "a.pdf", origin });
    const text = r.content as string;
    expect(text).toStartWith("PDF a.pdf: pages 3-5 of 5\n");
    expect(text).toContain("page 4 has little or no text");
    expect(text).toContain("--- page 4 ---\n(no text)");
    expect(text).toContain("Page 5 says hello 5");
  });

  test("with documents: the asked pages are split out into a PDF of their own", async () => {
    const r = await readPdf(await makePdf(12), { pages: "2-3", documents: true, name: "a.pdf", origin });
    const blocks = r.content as Block[];
    expect(blocks[0]).toMatchObject({ kind: "text", text: 'PDF a.pdf: pages 2-3 of 12; read on with read_file and pages "4-12"' });
    expect(blocks[1]).toMatchObject({ kind: "document", source: { type: "base64", media_type: "application/pdf" }, trust: "untrusted" });
    const part = Buffer.from((blocks[1] as { source: { data: string } }).source.data, "base64");
    const doc = await PDFDocument.load(part);
    expect(doc.getPageCount()).toBe(2);
    const again = await readPdf(part, { documents: false, name: "part.pdf", origin });
    expect(again.content as string).toContain("Page 2 says hello 2");
  });

  test("with documents: a short PDF read whole is sent as it is", async () => {
    const data = await makePdf(3);
    const blocks = (await readPdf(data, { documents: true, name: "a.pdf", origin })).content as Block[];
    expect((blocks[1] as { source: { data: string } }).source.data).toBe(Buffer.from(data).toString("base64"));
  });

  test("bad pages and broken files are errors", async () => {
    const data = await makePdf(3);
    expect(await readPdf(data, { pages: "4", documents: true, name: "a.pdf", origin })).toMatchObject({ isError: true, content: expect.stringContaining("past the end") });
    const broken = await readPdf(new TextEncoder().encode("%PDF-1.4\nnot really"), { documents: false, name: "b.pdf", origin });
    expect(broken).toMatchObject({ isError: true, content: expect.stringContaining("b.pdf: the PDF could not be read") });
  });
});

test("pdfOverview: pages, and the opening text", async () => {
  const o = await pdfOverview(await makePdf(4), 40);
  expect(o).toMatchObject({ pages: 4 });
  expect((o as { preview: string }).preview).toStartWith("Page 1 says hello 1");
  expect((o as { preview: string }).preview.length).toBeLessThanOrEqual(41);
});

test("readsPdf: asks models@1 each time, the sub-session's own model first", () => {
  const described: string[] = [];
  let current = true;
  const models = {
    current: () => ({ pdf: current }),
    describe: (name: string) => (described.push(name), { pdf: name === "claude" }),
  } as never;
  const main = readsPdf(models, undefined);
  expect(main()).toBe(true);
  current = false;
  expect(main()).toBe(false);
  expect(readsPdf(models, "claude")()).toBe(true);
  expect(readsPdf(models, "egg")()).toBe(false);
  expect(described).toEqual(["claude", "egg"]);
  expect(readsPdf(undefined, undefined)()).toBe(false);
});

// 会话 cac16717：jade/fs 比 jade/models 先激活，process() 里取不到 models@1，pdf@1 一直当模型能读 PDF，
// 把简历作为 document 块发给了 egg-alpha-004。models@1 要在读的时候取
test("pdf@1 asks models@1 when it reads, not when jade/fs starts", async () => {
  const services = new Map<string, unknown>();
  const ctx = {
    service: (name: string) => services.get(name),
    provide: (name: string, value: unknown) => services.set(name, value),
    cwd: process.cwd(),
  };
  fsPlugin.process!(ctx as never);
  const pdf = services.get("pdf@1") as Pdf;
  let canRead = false;
  services.set("models@1", { current: () => ({ pdf: canRead }) });
  const data = await makePdf(1);
  const asText = await pdf.read(data, { name: "a.pdf", origin });
  expect(asText.content as string).toContain("Page 1 says hello 1");
  canRead = true;
  expect(((await pdf.read(data, { name: "a.pdf", origin })).content as Block[])[1]).toMatchObject({ kind: "document" });
});
