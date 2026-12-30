// office@1 的约定一致性检查（decoupling.md 第 5 节）：jade/office 和 replaces 它的插件都要通过。
// 用一份两段的小 docx（"contract text"、"second line"）。

import assert from "node:assert/strict";
import type { Office } from "./types.ts";

const DOCX =
  "UEsDBBQAAAAAAAAAAABtzU0AqwAAAKsAAAALAAAAX3JlbHMvLnJlbHM8UmVsYXRpb25zaGlwcz48UmVsYXRpb25zaGlwIElkPSJyMSIgVHlwZT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdH" +
  "Mub3JnL29mZmljZURvY3VtZW50LzIwMDYvcmVsYXRpb25zaGlwcy9vZmZpY2VEb2N1bWVudCIgVGFyZ2V0PSJ3b3JkL2RvY3VtZW50LnhtbCIvPjwvUmVsYXRpb25zaGlwcz5QSwMEFAAAAAAAAAAA" +
  "AEyeDe2EAAAAhAAAABEAAAB3b3JkL2RvY3VtZW50LnhtbDx3OmRvY3VtZW50Pjx3OmJvZHk+PHc6cD48dzpyPjx3OnQ+Y29udHJhY3QgdGV4dDwvdzp0PjwvdzpyPjwvdzpwPjx3OnA+PHc6cj48dz" +
  "p0PnNlY29uZCBsaW5lPC93OnQ+PC93OnI+PC93OnA+PC93OmJvZHk+PC93OmRvY3VtZW50PlBLAwQUAAAAAAAAAAAAa3OHXR8AAAAfAAAAHAAAAHdvcmQvX3JlbHMvZG9jdW1lbnQueG1sLnJlbHM8" +
  "UmVsYXRpb25zaGlwcz48L1JlbGF0aW9uc2hpcHM+UEsBAhQAFAAAAAAAAAAAAG3NTQCrAAAAqwAAAAsAAAAAAAAAAAAAAAAAAAAAAF9yZWxzLy5yZWxzUEsBAhQAFAAAAAAAAAAAAEyeDe2EAAAAhA" +
  "AAABEAAAAAAAAAAAAAAAAA1AAAAHdvcmQvZG9jdW1lbnQueG1sUEsBAhQAFAAAAAAAAAAAAGtzh10fAAAAHwAAABwAAAAAAAAAAAAAAAAAhwEAAHdvcmQvX3JlbHMvZG9jdW1lbnQueG1sLnJlbHNQ" +
  "SwUGAAAAAAMAAwDCAAAA4AEAAAAA";

export default async function checkOffice(office: Office): Promise<void> {
  assert.equal(typeof office.read, "function", "office.read is a function");
  assert.ok(typeof office.maxBytes === "number" && office.maxBytes > 0, "office.maxBytes is a positive number");
  assert.equal(office.handles("dir/A.DOCX"), true, "handles ignores case");
  assert.equal(office.handles("notes.txt"), false, "handles leaves text files alone");

  const data = new Uint8Array(Buffer.from(DOCX, "base64"));
  const whole = await office.read(data, { name: "contract.docx" });
  assert.notEqual(whole.isError, true, "reading a good file is not an error");
  assert.match(whole.content, /^1\tcontract text$/m, "lines are numbered from 1");
  assert.match(whole.content, /^2\tsecond line$/m);
  const second = await office.read(data, { name: "contract.docx", offset: 2, limit: 1 });
  assert.match(second.content, /^2\tsecond line$/m, "offset starts at that line and keeps its number");
  assert.doesNotMatch(second.content, /contract text/, "offset leaves out the lines before");

  // 超出末尾、文件坏了：isError，不抛
  assert.equal((await office.read(data, { name: "contract.docx", offset: 99 })).isError, true, "an offset past the end is an error result");
  assert.equal((await office.read(new TextEncoder().encode("not a docx"), { name: "bad.docx" })).isError, true, "a broken file is an error result");
  await assert.rejects(() => office.read(data, { name: "contract.docx", signal: AbortSignal.abort() }), "an aborted signal throws");
}
