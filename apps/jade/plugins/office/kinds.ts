// 认哪些文件。启动时就要用，所以不和解析的代码放在一起。

import path from "node:path";

/** 能读的文件大小上限：大多是图片，图片不解压 */
export const MAX_OFFICE_BYTES = 100_000_000;

const MODERN = new Set([".docx", ".docm", ".dotx", ".dotm", ".xlsx", ".xlsm", ".xltx", ".xltm", ".pptx", ".pptm", ".potx", ".potm", ".ppsx", ".ppsm"]);
/** 97-2003 的二进制格式：读不了，要先另存为右边的 */
export const LEGACY: Record<string, string> = { ".doc": ".docx", ".dot": ".docx", ".xls": ".xlsx", ".xlt": ".xlsx", ".ppt": ".pptx", ".pps": ".pptx" };

export function handles(file: string): boolean {
  const ext = path.extname(file).toLowerCase();
  return MODERN.has(ext) || ext in LEGACY;
}
