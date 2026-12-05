// 读 PDF 用的库只经这里导入（pdf.ts 用到时才 import）。构建时 scripts/build-plugins.ts 把编译出的 vendor.js
// 连同依赖打成一个文件。unpdf 带着 pdf.js（不用 worker 的版本）取文字，pdf-lib 拆出指定的页。

export { getDocumentProxy } from "unpdf";
export { PDFDocument } from "pdf-lib";
