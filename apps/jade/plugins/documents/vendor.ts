// 写 Office 文件用的库只经这里导入。构建时 scripts/build-plugins.ts 把它连同依赖打成一个文件（同 jade/fs）。
// jade 自己不加载它：只有模型写的脚本经 lib.ts 用到。

export * as docx from "docx";
export { DOMParser, XMLSerializer } from "@xmldom/xmldom";
export { default as JSZip } from "jszip";
export { default as PptxGenJS } from "pptxgenjs";
// @ts-expect-error 没有类型声明
export { default as XlsxPopulate } from "xlsx-populate";
