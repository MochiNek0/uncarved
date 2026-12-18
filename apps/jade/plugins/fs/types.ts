// pdf@1（jade/fs）的服务类型；只有类型，没有运行时值。

import type { Block } from "uncarved";

/**
 * pdf@1：按页读 PDF，和 read_file 读 PDF 是同一套。模型能直接读 PDF 时（models@1 的 pdf）把要读的页拆成一个小 PDF，
 * 作为 document 块；不能读时在本地取出这些页的文字
 */
export interface Pdf {
  /** 能读的文件大小上限（字节） */
  readonly maxBytes: number;
  /**
   * 读 pages 页（"3"、"1-10"；不给时页数少就全读，否则读前几页）。name 是给模型看的文件名或路径。
   * model 是会话自己配的模型（ctx.session.model）：按它判断能不能直接读 PDF，不给时看会话 session 用的模型，都不给时看新会话的默认模型。
   * 页码不对、有密码、文件坏了时 isError
   */
  read(data: Uint8Array, opts: { pages?: string; name: string; origin: Block["origin"]; model?: string; session?: string; signal?: AbortSignal }): Promise<{ content: Block[] | string; isError?: boolean }>;
  /** 页数、标题、开头 previewChars 个字符的文字（最多看前 20 页）；读不了时返回原因。signal 停了时抛出 */
  overview(data: Uint8Array, previewChars?: number, signal?: AbortSignal): Promise<{ pages: number; title?: string; preview: string } | string>;
}
