// 读 PDF：read_file、@ 引用（jade/mentions）和 web_fetch（jade/web）共用。
//
// 模型能直接读 PDF 时（models@1 的 pdf，见 jade/models 的 JADE_PDF）把要读的页拆成一个小 PDF，作为 document 块发给模型，
// 版面、图表和扫描件都看得到；不能读时在本地用 pdf.js 取出这些页的文字。不认 document 块的服务收到它会拒绝整个请求，
// 而它一直留在历史里，之后每次请求都失败（会话 e84eaace，基元律动的 egg-alpha-004）。
// 一次最多读 MAX_PDF_PAGES 页，大文件按页分几次读，不一次占满上下文。

import type { Models } from "@uncarved/jade-api/services";
import type { Block } from "uncarved";

/** 能读的 PDF 文件大小上限 */
export const MAX_PDF_BYTES = 50_000_000;
/** 一次最多读的页数 */
export const MAX_PDF_PAGES = 20;
/** 不给 pages 时：页数不超过这么多就全读，否则读前这么多页 */
export const DEFAULT_PDF_PAGES = 10;
/** 转成文字时一次返回的上限（和 read_file 读文本一样，约 25k token） */
const MAX_TEXT_CHARS = 100_000;
/**
 * 拆出的 PDF 超过这么大就改成文字。Claude 的请求整个不能超过 32 MB，document 一直留在历史里：
 * 8 MB 的原文 base64 后约 10.7 MB，历史里有两三块还发得出去（20 MB 时两块就超，之后每次请求都失败）
 */
const MAX_DOCUMENT_BYTES = 8_000_000;
/** web_fetch 的概况最多看这么多页找开头的文字：扫描件每页都没有字，不能把几千页都过一遍 */
const OVERVIEW_PAGES = 20;
/** 一页去掉空白后少于这么多字符，算没有文字（扫描件、图） */
const BLANK_CHARS = 10;

type Origin = Block["origin"];

/**
 * 模型能不能直接读 PDF，每次读时问：/model 换了模型之后按新的。子会话配了自己的模型（sessionModel）时看那个模型。
 * 不知道时（没有 models@1、它没说）算不能读：发了 document 块而服务不认，整个请求被拒绝，而它一直留在历史里；
 * 转成文字只是看不到版面
 */
export function readsPdf(models: Models | undefined, sessionModel: string | undefined, session?: string): () => boolean {
  return () => {
    if (!models) return false;
    const model = sessionModel ? models.describe?.(sessionModel) : models.current(session);
    return model?.pdf ?? false;
  };
}

/** 模型能不能直接看视频（models@1 的 video）：同 readsPdf */
export function readsVideo(models: Models | undefined, sessionModel: string | undefined, session?: string): () => boolean {
  return () => {
    if (!models) return false;
    const model = sessionModel ? models.describe?.(sessionModel) : models.current(session);
    return model?.video ?? false;
  };
}

/** pages 参数的说明，read_file 的 inputSchema 和提示里用 */
export const PAGES_HELP = `PDF only: the pages to read, e.g. "3" or "1-10" (at most ${MAX_PDF_PAGES} per call). Without it a PDF of up to ${DEFAULT_PDF_PAGES} pages is read whole, a longer one from page 1 to ${DEFAULT_PDF_PAGES}.`;

/** "3"、"1-10"、"5-"（到最后一页）；不合法时返回原因 */
export function parsePages(spec: string, total: number): { first: number; last: number } | string {
  const m = /^\s*(\d+)\s*(?:(-)\s*(\d*)\s*)?$/.exec(spec);
  if (!m) return `pages must be a page number or a range such as "1-10", got ${JSON.stringify(spec)}`;
  const first = Number(m[1]);
  const asked = m[2] ? (m[3] ? Number(m[3]) : Math.min(total, first + MAX_PDF_PAGES - 1)) : first;
  if (first < 1 || asked < first) return `pages ${JSON.stringify(spec)} is not a valid range`;
  if (first > total) return `the PDF has ${total} page${total === 1 ? "" : "s"}; page ${first} is past the end`;
  // 超出最后一页的部分不算
  const last = Math.min(asked, total);
  if (last - first + 1 > MAX_PDF_PAGES) return `at most ${MAX_PDF_PAGES} pages can be read per call; ask for a smaller range such as "${first}-${first + MAX_PDF_PAGES - 1}"`;
  return { first, last };
}

/** pdf.js 的文档对象里用到的部分 */
interface PdfDoc {
  numPages: number;
  getPage(n: number): Promise<{ getTextContent(): Promise<{ items: Array<{ str?: string; hasEOL?: boolean }> }>; cleanup(): void }>;
  getMetadata(): Promise<{ info?: unknown }>;
  /** 文档本身没有 destroy：关掉加载它的任务才释放 */
  loadingTask: { destroy(): Promise<void> };
}

async function open(data: Uint8Array): Promise<PdfDoc | string> {
  const { getDocumentProxy } = await import("./vendor.ts");
  try {
    // 复制一份：pdf.js 会占用传进去的缓冲区。verbosity 0：字体之类的警告不打到终端上
    return (await getDocumentProxy(new Uint8Array(data), { verbosity: 0 })) as unknown as PdfDoc;
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (name === "PasswordException") return "the PDF is protected by a password";
    return `the PDF could not be read: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function pageText(doc: PdfDoc, n: number): Promise<string> {
  const page = await doc.getPage(n);
  try {
    let text = "";
    for (const item of (await page.getTextContent()).items) {
      if (typeof item.str !== "string") continue;
      text += item.str + (item.hasEOL ? "\n" : "");
    }
    return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  } finally {
    page.cleanup();
  }
}

/** 拆出 first 到 last 页；整个文件就是这些页时原样返回。加密等拆不了时返回 undefined */
async function slice(data: Uint8Array, first: number, last: number, total: number): Promise<Uint8Array | undefined> {
  if (first === 1 && last === total) return data;
  const { PDFDocument } = await import("./vendor.ts");
  try {
    const src = await PDFDocument.load(data, { ignoreEncryption: true });
    if (src.isEncrypted) return undefined;
    const out = await PDFDocument.create();
    for (const p of await out.copyPages(src, Array.from({ length: last - first + 1 }, (_, i) => first - 1 + i))) out.addPage(p);
    return await out.save();
  } catch {
    return undefined;
  }
}

const range = (first: number, last: number) => (first === last ? `page ${first}` : `pages ${first}-${last}`);
const nextHint = (last: number, total: number) =>
  last < total ? `; read on with read_file and pages "${last + 1}-${Math.min(total, last + DEFAULT_PDF_PAGES)}"` : "";

export interface PdfReadOptions {
  /** read_file 的 pages 参数 */
  pages?: string;
  /** 模型能不能直接读 PDF：能读时发 document 块，否则发文字 */
  documents: boolean;
  /** 显示给模型的文件名或路径 */
  name: string;
  origin: Origin;
  /** 取消时在页与页之间停下 */
  signal?: AbortSignal;
}

/** 读 PDF 的指定页；出错（页码不对、有密码、文件坏了）时返回 isError 的说明 */
export async function readPdf(data: Uint8Array, opts: PdfReadOptions): Promise<{ content: Block[] | string; isError?: boolean }> {
  const doc = await open(data);
  if (typeof doc === "string") return { content: `${opts.name}: ${doc}`, isError: true };
  try {
    const total = doc.numPages;
    if (total === 0) return { content: `${opts.name} has no pages` };
    let first = 1;
    let last = Math.min(total, DEFAULT_PDF_PAGES);
    if (opts.pages !== undefined) {
      const r = parsePages(opts.pages, total);
      if (typeof r === "string") return { content: r, isError: true };
      ({ first, last } = r);
    }
    const head = `PDF ${opts.name}: ${range(first, last)} of ${total}`;
    const text = (t: string): Block => ({ kind: "text", text: t, origin: opts.origin, trust: "untrusted" });

    let fallback = "";
    if (opts.documents) {
      const bytes = await slice(data, first, last, total);
      if (bytes && bytes.length <= MAX_DOCUMENT_BYTES) {
        return {
          content: [
            text(`${head}${nextHint(last, total)}`),
            { kind: "document", source: { type: "base64", media_type: "application/pdf", data: Buffer.from(bytes).toString("base64") }, origin: opts.origin, trust: "untrusted" },
          ],
        };
      }
      fallback = bytes ? " (these pages are too large to send as a PDF file, so their text is shown)" : " (these pages could not be split out of the file, so their text is shown)";
    }

    // 转成文字：按整页截断到 MAX_TEXT_CHARS，至少给一页
    const parts: string[] = [];
    const blank: number[] = [];
    let size = 0;
    let shown = first - 1;
    for (let n = first; n <= last; n++) {
      opts.signal?.throwIfAborted();
      const t = await pageText(doc, n);
      const part = `--- page ${n} ---\n${t || "(no text)"}`;
      if (parts.length > 0 && size + part.length > MAX_TEXT_CHARS) break;
      if (t.replace(/\s/g, "").length < BLANK_CHARS) blank.push(n);
      parts.push(part.length > MAX_TEXT_CHARS ? `${part.slice(0, MAX_TEXT_CHARS)}… [page truncated]` : part);
      size += part.length;
      shown = n;
    }
    const notes = [
      opts.documents ? fallback.trim() : "text extracted on this computer, since this model is set not to read PDF files: layout, images and charts are not shown",
      ...(blank.length ? [`${blank.length === 1 ? "page" : "pages"} ${blank.join(", ")} ${blank.length === 1 ? "has" : "have"} little or no text, probably scanned images or drawings`] : []),
      ...(shown < last ? [`output capped at about ${MAX_TEXT_CHARS} characters`] : []),
    ].filter(Boolean);
    return { content: `PDF ${opts.name}: ${range(first, shown)} of ${total}${nextHint(shown, total)}\n(${notes.join("; ")})\n\n${parts.join("\n\n")}` };
  } finally {
    void doc.loadingTask.destroy();
  }
}

/** web_fetch 存下 PDF 后告诉模型的概况：页数、标题、开头的文字；读不了时返回原因 */
export async function pdfOverview(data: Uint8Array, previewChars = 1500, signal?: AbortSignal): Promise<{ pages: number; title?: string; preview: string } | string> {
  const doc = await open(data);
  if (typeof doc === "string") return doc;
  try {
    const info = (await doc.getMetadata().catch(() => ({ info: undefined }))).info as { Title?: unknown } | undefined;
    const title = typeof info?.Title === "string" && info.Title.trim() ? info.Title.trim() : undefined;
    let preview = "";
    for (let n = 1; n <= Math.min(doc.numPages, OVERVIEW_PAGES) && preview.length < previewChars; n++) {
      signal?.throwIfAborted();
      preview += (preview ? "\n\n" : "") + (await pageText(doc, n));
    }
    return { pages: doc.numPages, ...(title ? { title } : {}), preview: preview.length > previewChars ? `${preview.slice(0, previewChars)}…` : preview };
  } finally {
    void doc.loadingTask.destroy();
  }
}
