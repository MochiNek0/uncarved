// 测试用的 PDF：每页写一行 "Page n says hello n"；blank 里的页什么也不写
import { PDFDocument, StandardFonts } from "pdf-lib";

export async function makePdf(pages: number, blank: number[] = []): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let n = 1; n <= pages; n++) {
    const page = doc.addPage([300, 200]);
    if (!blank.includes(n)) page.drawText(`Page ${n} says hello ${n}`, { x: 20, y: 100, size: 12, font });
  }
  return doc.save();
}
