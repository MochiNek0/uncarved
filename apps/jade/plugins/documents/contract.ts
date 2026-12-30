// documents@1 的约定一致性检查（decoupling.md 第 5 节）：jade/documents 和 replaces 它的插件都要通过。不启动办公程序、不下载。

import assert from "node:assert/strict";
import type { Documents } from "./types.ts";

export default async function checkDocuments(documents: Documents): Promise<void> {
  assert.equal(typeof documents.install, "function", "documents.install is a function");
  // 文件的问题说出来，不 reject
  for (const file of ["missing.docx", "../outside.docx", "notes.txt"]) {
    const r = await documents.pages(file, 1, 1);
    assert.ok("error" in r && r.error.code === "failed" && r.error.message !== "", `${file} is an error result`);
  }
  await assert.rejects(async () => documents.pages("a.docx", 0, 1), "pages are counted from 1");
  await assert.rejects(async () => documents.pages("a.docx", 1, 100), "at most 8 pages at a time");
  const off = documents.subscribe(() => {});
  assert.equal(typeof off, "function", "subscribe returns a function");
  off();
}
