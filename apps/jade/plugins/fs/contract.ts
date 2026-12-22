// pdf@1 的约定一致性检查（decoupling.md 第 5 节）：jade/fs 和 replaces 它的插件都要通过。
// 不依赖测试框架，违反约定时抛 AssertionError。用一份两页的小 PDF（每页一行 "contract page n"，标题 Contract）。

import assert from "node:assert/strict";
import type { Pdf } from "./types.ts";

const PDF =
  "JVBERi0xLjcKJYGBgYEKCjEgMCBvYmoKPDwKL1R5cGUgL1BhZ2VzCi9LaWRzIFsgNSAwIFIgNyAwIFIgXQovQ291bnQgMgo+PgplbmRvYmoKCjIgMCBvYmoKPDwKL1R5cGUgL0NhdGFs" +
  "b2cKL1BhZ2VzIDEgMCBSCj4+CmVuZG9iagoKMyAwIG9iago8PAovUHJvZHVjZXIgPEZFRkYwMDZBMDA2MTAwNjQwMDY1PgovTW9kRGF0ZSAoRDoxOTcwMDEwMTAwMDAwMFopCi9DcmVh" +
  "dG9yIDxGRUZGMDA2QTAwNjEwMDY0MDA2NT4KL0NyZWF0aW9uRGF0ZSAoRDoxOTcwMDEwMTAwMDAwMFopCi9UaXRsZSA8RkVGRjAwNDMwMDZGMDA2RTAwNzQwMDcyMDA2MTAwNjMwMDc0" +
  "Pgo+PgplbmRvYmoKCjQgMCBvYmoKPDwKL1R5cGUgL0ZvbnQKL1N1YnR5cGUgL1R5cGUxCi9CYXNlRm9udCAvSGVsdmV0aWNhCi9FbmNvZGluZyAvV2luQW5zaUVuY29kaW5nCj4+CmVu" +
  "ZG9iagoKNSAwIG9iago8PAovVHlwZSAvUGFnZQovUGFyZW50IDEgMCBSCi9SZXNvdXJjZXMgPDwKL0ZvbnQgPDwKL0hlbHZldGljYS03MDk4NDgwNzg5IDQgMCBSCj4+Ci9YT2JqZWN0" +
  "IDw8Cj4+Ci9FeHRHU3RhdGUgPDwKPj4KPj4KL01lZGlhQm94IFsgMCAwIDIwMCAxMDAgXQovQW5ub3RzIFsgXQovQ29udGVudHMgWyA2IDAgUiBdCj4+CmVuZG9iagoKNiAwIG9iago8" +
  "PAovRmlsdGVyIC9GbGF0ZURlY29kZQovTGVuZ3RoIDEwNwo+PgpzdHJlYW0KeJwr5HIK4TJQAMGidC59j9ScstSSzOREXXMDSwsTCwNzC0sFQwOFkDQuIxOFEB8uQ7BSQ5CYKVA4l8vG" +
  "zNjMzczV3MTcyMzQzNjcxMjA3ADIMjczNTIwNrRTCMniCtHicg3hCuQCAFoyF8kKZW5kc3RyZWFtCmVuZG9iagoKNyAwIG9iago8PAovVHlwZSAvUGFnZQovUGFyZW50IDEgMCBSCi9S" +
  "ZXNvdXJjZXMgPDwKL0ZvbnQgPDwKL0hlbHZldGljYS05NzQyNjgyNTY4IDQgMCBSCj4+Ci9YT2JqZWN0IDw8Cj4+Ci9FeHRHU3RhdGUgPDwKPj4KPj4KL01lZGlhQm94IFsgMCAwIDIw" +
  "MCAxMDAgXQovQW5ub3RzIFsgXQovQ29udGVudHMgWyA4IDAgUiBdCj4+CmVuZG9iagoKOCAwIG9iago8PAovRmlsdGVyIC9GbGF0ZURlY29kZQovTGVuZ3RoIDEwNgo+PgpzdHJlYW0K" +
  "eJwr5HIK4TJQAMGidC59j9ScstSSzOREXUtzEyMzCyNTMwsFQwOFkDQuIxOFEB8uQ7BSQ5CYKVA4l8vGzNjMzczV3MTcyMzQzBioy8DcAMgyNzM1MjA2slMIyeIK0eJyDeEK5AIAWWwX" +
  "xwplbmRzdHJlYW0KZW5kb2JqCgp4cmVmCjAgOQowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTYgMDAwMDAgbiAKMDAwMDAwMDA4MiAwMDAwMCBuIAowMDAwMDAwMTMyIDAwMDAw" +
  "IG4gCjAwMDAwMDAzMjggMDAwMDAgbiAKMDAwMDAwMDQyNiAwMDAwMCBuIAowMDAwMDAwNjIxIDAwMDAwIG4gCjAwMDAwMDA4MDEgMDAwMDAgbiAKMDAwMDAwMDk5NiAwMDAwMCBuIAoK" +
  "dHJhaWxlcgo8PAovU2l6ZSA5Ci9Sb290IDIgMCBSCi9JbmZvIDMgMCBSCj4+CgpzdGFydHhyZWYKMTE3NQolJUVPRg==";

const origin = { by: "user" as const };

export default async function checkPdf(pdf: Pdf): Promise<void> {
  assert.equal(typeof pdf.read, "function", "pdf.read is a function");
  assert.equal(typeof pdf.overview, "function", "pdf.overview is a function");
  assert.ok(typeof pdf.maxBytes === "number" && pdf.maxBytes > 0, "pdf.maxBytes is a positive number");
  const data = new Uint8Array(Buffer.from(PDF, "base64"));

  const o = await pdf.overview(data, 200);
  assert.equal(typeof o, "object", "overview of a good PDF is an object, not a reason");
  if (typeof o === "object") {
    assert.equal(o.pages, 2, "overview counts the pages");
    assert.equal(typeof o.preview, "string");
    assert.ok(o.preview.includes("contract page 1"), "overview previews the text");
  }
  const page = await pdf.read(data, { pages: "2", name: "contract.pdf", origin });
  assert.notEqual(page.isError, true, "reading a page that exists is not an error");
  assert.ok(typeof page.content === "string" || Array.isArray(page.content), "read returns text or blocks");

  // 页码不对、文件坏了：isError，不抛
  assert.equal((await pdf.read(data, { pages: "9", name: "contract.pdf", origin })).isError, true, "a page past the end is an error result");
  assert.equal((await pdf.read(new TextEncoder().encode("not a pdf"), { name: "bad.pdf", origin })).isError, true, "a broken file is an error result");
  assert.equal(typeof (await pdf.overview(new TextEncoder().encode("not a pdf"))), "string", "overview of a broken file is the reason");
  // signal 停了：overview 抛出
  await assert.rejects(() => pdf.overview(data, 10, AbortSignal.abort()), "overview with an aborted signal throws");
}
