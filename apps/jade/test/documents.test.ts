// jade/documents 的边角：pptx 的关系、跨换行的替换、网络路径、下载的进度和同意、排队时中止。平常的用法在 office.test.ts、office-write.test.ts。

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import { type Backends, Engine } from "../plugins/documents/engine.ts";
import { openFile } from "../plugins/documents/lib.ts";
import { installable, Installer, installLibre } from "../plugins/documents/libre.ts";
import { createOffer } from "../plugins/documents/offer.ts";
import { convertTool, renderTool } from "../plugins/documents/render.ts";
import { renderOnWindows } from "../plugins/documents/windows.ts";
import { docx, relsXml, zip } from "./office-fixture.ts";

const dir = await mkdtemp(path.join(os.tmpdir(), "jade-documents-"));
afterAll(() => rm(dir, { recursive: true, force: true }));
const at = (name: string) => path.join(dir, name);
const tick = () => new Promise((r) => setTimeout(r, 5));

const P = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
/** 两页的演示：第 1 页有到第 2 页的链接，第 2 页有备注和批注，关系都写成从包的根算起 */
const deck = () =>
  zip({
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${["slides/slide1", "slides/slide2", "notesSlides/notesSlide1", "comments/comment1"].map((n) => `<Override PartName="/ppt/${n}.xml" ContentType="x"/>`).join("")}</Types>`,
    "ppt/presentation.xml": `<p:presentation ${P} ${R}><p:sldIdLst><p:sldId id="256" r:id="r1"/><p:sldId id="257" r:id="r2"/></p:sldIdLst></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": relsXml([["r1", "slide", "/ppt/slides/slide1.xml"], ["r2", "slide", "/ppt/slides/slide2.xml"]]),
    "ppt/slides/slide1.xml": `<p:sld ${P} ${A} ${R}><a:p><a:r><a:rPr><a:hlinkClick r:id="r1"/></a:rPr><a:t>go</a:t></a:r></a:p></p:sld>`,
    "ppt/slides/_rels/slide1.xml.rels": relsXml([["r1", "slide", "/ppt/slides/slide2.xml"]]),
    "ppt/slides/slide2.xml": `<p:sld ${P}/>`,
    "ppt/slides/_rels/slide2.xml.rels": relsXml([["r1", "notesSlide", "/ppt/notesSlides/notesSlide1.xml"], ["r2", "comments", "/ppt/comments/comment1.xml"]]),
    "ppt/notesSlides/notesSlide1.xml": `<p:notes ${P}/>`,
    "ppt/notesSlides/_rels/notesSlide1.xml.rels": relsXml([["r1", "slide", "/ppt/slides/slide2.xml"]]),
    "ppt/comments/comment1.xml": `<p:cmLst ${P}/>`,
  });

test("pptx: a removed slide takes its notes and comments along, and a copy made before saving has no link to it", async () => {
  await writeFile(at("deck.pptx"), deck());
  const f = await openFile(at("deck.pptx"));
  await f.removeSlide(2);
  const copy = await f.copySlide(1);
  await f.save(at("deck2.pptx"));
  const g = await openFile(at("deck2.pptx"));
  expect(g.parts().filter((n) => /notes|comments/.test(n))).toEqual([]);
  expect(String(await g.xml("[Content_Types].xml"))).not.toMatch(/notesSlide1|comment1/);
  expect(copy).toBe("ppt/slides/slide2.xml");
  // 复制的那页用了删掉的那页的名字：带回来的话就链到自己
  expect(String(await g.xml("ppt/slides/_rels/slide2.xml.rels"))).not.toContain("<Relationship ");
});

test("replace does not join text over a tab or a line break", async () => {
  await writeFile(at("toc.docx"), zip({ "word/document.xml": '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:tabs><w:tab w:val="right" w:pos="9000"/></w:tabs></w:pPr><w:r><w:t>Chapter 1</w:t><w:tab/><w:t>10</w:t><w:br/><w:t>11</w:t></w:r></w:p></w:body></w:document>' }));
  const f = await openFile(at("toc.docx"));
  expect(await f.replace("11", "12")).toBe(1);
  expect(await f.replace("Chapter 1", "Part 1")).toBe(1);
  const xml = String(await f.xml("word/document.xml"));
  expect(xml.match(/<w:t[ >][^<]*/g)!.map((t) => t.replace(/.*>/, ""))).toEqual(["Part 1", "10", "12"]);
  expect(xml.match(/<w:tab\/>/g)).toHaveLength(1);
});

test.if(process.platform === "win32")("nothing is read from or written to another computer", async () => {
  const touched: string[] = [];
  const engine = { show: async () => (touched.push("show"), {}), pdf: async () => (touched.push("pdf"), {}), modern: async () => (touched.push("modern"), {}) } as never;
  const common = { cwd: dir, office: { handles: () => true }, engine, offer: async () => "no" };
  const ctx = { signal: new AbortController().signal, progress: () => {} } as never;
  for (const share of ["\\\\host\\share\\a", "//host/share/a", "\\\\?\\UNC\\host\\share\\a"]) {
    expect(await renderTool(common).execute({ path: `${share}.docx` }, ctx)).toMatchObject({ isError: true, content: expect.stringContaining("another computer") });
    expect(await convertTool(common).execute({ source: "a.docx", path: `${share}.pdf` }, ctx)).toMatchObject({ isError: true, content: expect.stringContaining("another computer") });
  }
  expect(touched).toEqual([]);
});

describe("the download", () => {
  test("progress that comes after it was stopped does not count as a running download", async () => {
    let say: (p: number) => void = () => {};
    const it = new Installer("home", (_home, s, fn) => {
      say = fn;
      return new Promise((_, reject) => s.addEventListener("abort", () => reject(s.reason as Error)));
    });
    const stop = new AbortController();
    const run = it.run(stop.signal);
    stop.abort();
    await expect(run).rejects.toThrow();
    say(41);
    expect(it.percent).toBeUndefined();
  });

  test("closing waits for every stopped download to clean up", async () => {
    const clean: (() => void)[] = [];
    const it = new Installer("home", () => new Promise((_, reject) => clean.push(() => reject(new Error("stopped")))));
    for (let i = 0; i < 2; i++) {
      const stop = new AbortController();
      const run = it.run(stop.signal);
      stop.abort();
      await expect(run).rejects.toThrow();
    }
    let closed = false;
    const close = it.close().then(() => (closed = true));
    clean[1]!();
    await tick();
    expect(closed).toBe(false);
    clean[0]!();
    await close;
  });

  test("a download started elsewhere while the question was open is waited for, and its progress shown at once", async () => {
    let finish = () => {};
    const installer = new Installer("home", (_home, _s, say) => (say(86), new Promise<void>((r) => (finish = r))));
    const signal = new AbortController().signal;
    const said: unknown[] = [];
    const offer = createOffer({
      home: "home", installable: true, installer, installed: () => false, signal,
      ui: () => ({ interactive: true, select: (async () => (void installer.run(signal), "no")) as never }),
    });
    const got = offer({ signal, progress: (u) => said.push(u) });
    await tick();
    expect(said).toEqual([{ text: "unpacking LibreOffice" }]);
    finish();
    expect(await got).toBe(true);
  });

  test.if(installable)("a wrong file from both addresses is refused and nothing is left", async () => {
    const home = await mkdtemp(at("home-"));
    const real = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = (async () => (asked++, new Response("not LibreOffice"))) as never;
    try {
      await expect(installLibre(home, new AbortController().signal, () => {})).rejects.toThrow("checksum");
    } finally {
      globalThis.fetch = real;
    }
    expect(asked).toBe(2);
    expect(await readdir(home)).toEqual([]);
  });
});

test("a call that waits its turn can be stopped at once; closing waits for the one that runs", async () => {
  await writeFile(at("a.docx"), docx("<w:p/>"));
  let finish = () => {};
  let out = "";
  const windows: Backends["windows"] = async (job) => {
    out = job.out;
    await new Promise<void>((r) => (finish = r));
    await writeFile(job.pdf, "%PDF");
    return { engine: "WPS Office", pages: 0, files: [] };
  };
  const engine = new Engine(dir, { handles: () => true, maxBytes: 1e6 }, { windows } as Backends);
  const first = engine.pdf(at("a.docx"), new AbortController().signal);
  const stop = new AbortController();
  const second = engine.pdf(at("a.docx"), stop.signal);
  while (!out) await tick();
  stop.abort();
  await expect(second).rejects.toThrow();
  let closed = false;
  const close = engine.dispose().then(() => (closed = true));
  await tick();
  expect(closed).toBe(false);
  finish();
  await first;
  await close;
  expect(await readdir(out).catch(() => "gone")).toBe("gone");
});

describe("a PDF in the preview", () => {
  const office = { handles: (f: string) => f.endsWith(".docx"), maxBytes: 1e6 };
  const signal = new AbortController().signal;
  const o = { first: 1, last: 4, side: 300 };

  test("is drawn from one copy without an office program, again after it changes, and only in the preview", async () => {
    const jobs: { file?: string; pdf: string }[] = [];
    const windows: Backends["windows"] = async (job) => {
      jobs.push(job);
      const file = path.join(job.out, "page-1.png");
      await writeFile(file, "png");
      return { engine: "", pages: 1, files: [file] };
    };
    const engine = new Engine(dir, office, { windows } as Backends);
    try {
      await writeFile(at("a.PDF"), "junk\n%PDF-1.7");
      const one = await engine.preview(at("a.PDF"), o, signal);
      expect(one).toMatchObject({ engine: "", pages: 1, images: [Buffer.from("png")] });
      expect((await engine.preview(at("a.PDF"), o, signal)).stamp).toBe(one.stamp);
      expect(jobs.map((j) => j.file)).toEqual([undefined, undefined]);
      expect(jobs[0]!.pdf).not.toBe(at("a.PDF"));
      expect(jobs[1]!.pdf).toBe(jobs[0]!.pdf);
      await writeFile(at("a.PDF"), "%PDF-1.7 changed");
      expect((await engine.preview(at("a.PDF"), o, signal)).stamp).not.toBe(one.stamp);
      expect(jobs[2]!.pdf).not.toBe(jobs[0]!.pdf);

      await writeFile(at("fake.pdf"), "hello");
      await expect(engine.preview(at("fake.pdf"), o, signal)).rejects.toThrow("not a PDF");
      await expect(engine.show(at("a.PDF"), o, signal)).rejects.toThrow("not a Word");
      expect(jobs).toHaveLength(3);
    } finally {
      await engine.dispose();
    }
  });

  test.if(process.platform === "win32")("Windows draws real pages", async () => {
    const doc = await PDFDocument.create();
    for (let i = 1; i <= 6; i++) doc.addPage([200, 300]).drawText(`Page ${i}`);
    await writeFile(at("real.pdf"), await doc.save());
    const engine = new Engine(dir, office, { windows: renderOnWindows } as Backends);
    try {
      const r = await engine.preview(at("real.pdf"), { ...o, first: 5, last: 8 }, signal);
      expect(r).toMatchObject({ engine: "", pages: 6 });
      expect(r.images.map((b) => [b.readUInt32BE(16), b.readUInt32BE(20)])).toEqual([[200, 300], [200, 300]]);
    } finally {
      await engine.dispose();
    }
  }, 60_000);
});
