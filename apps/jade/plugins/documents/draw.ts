// 把 PDF 的几页画成 PNG，macOS 和 Linux 上用的（Windows 上在 windows.ts）。没有在真的机器上试过（2026-12-30）。

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

export interface DrawJob {
  pdf: string;
  out: string;
  first: number;
  last: number;
  side: number;
}

const run = (cmd: string, args: string[], signal: AbortSignal) =>
  new Promise<string>((resolve, reject) => {
    execFile(cmd, args, { signal, timeout: 60_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => (err ? reject(signal.aborted ? signal.reason : new Error(stderr.trim() || err.message)) : resolve(stdout)));
  });

/** macOS 自带的 PDFKit，经 osascript 用：不用装东西 */
const JXA = `ObjC.import("Quartz"); ObjC.import("AppKit");
function run(a) {
  const [pdf, out, first, last, side] = [a[0], a[1], Number(a[2]), Number(a[3]), Number(a[4])];
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(pdf));
  if (doc.isNil()) throw new Error("the PDF could not be read");
  const count = Number(doc.pageCount);
  for (let n = first; n <= Math.min(last, count); n++) {
    const page = doc.pageAtIndex(n - 1);
    const size = page.boundsForBox(0).size;
    const scale = side / Math.max(size.width, size.height);
    const image = page.thumbnailOfSizeForBox($.NSMakeSize(size.width * scale, size.height * scale), 0);
    const png = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation).representationUsingTypeProperties(4, $.NSDictionary.dictionary);
    png.writeToFileAtomically(out + "/page-" + n + ".png", true);
  }
  return String(count);
}`;

/** 返回总页数和画好的文件，first 超出总页数时没有文件 */
export async function drawPages(o: DrawJob, signal: AbortSignal): Promise<{ pages: number; files: string[] }> {
  let pages: number;
  if (process.platform === "darwin") {
    pages = Number(await run("osascript", ["-l", "JavaScript", "-e", JXA, o.pdf, o.out, String(o.first), String(o.last), String(o.side)], signal));
  } else {
    try {
      pages = Number(/^Pages:\s+(\d+)/m.exec(await run("pdfinfo", [o.pdf], signal))?.[1]);
      for (let n = o.first; n <= Math.min(o.last, pages); n++) {
        await run("pdftoppm", ["-png", "-singlefile", "-f", String(n), "-l", String(n), "-scale-to", String(o.side), o.pdf, path.join(o.out, `page-${n}`)], signal);
      }
    } catch (e) {
      if (/ENOENT/.test(String(e))) throw new Error("drawing the pages needs pdftoppm (the poppler-utils package)");
      throw e;
    }
  }
  if (!Number.isInteger(pages)) throw new Error("the PDF could not be read");
  const files: string[] = [];
  for (let n = o.first; n <= Math.min(o.last, pages); n++) {
    const f = path.join(o.out, `page-${n}.png`);
    if (!existsSync(f)) throw new Error(`page ${n} could not be drawn`);
    files.push(f);
  }
  return { pages, files };
}
