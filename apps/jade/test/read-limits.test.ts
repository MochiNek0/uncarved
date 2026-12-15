// read_file 和 @ 引用：不读 FIFO、设备这类特殊文件，文本文件有大小上限，读的时候能被中止（I-9）。

import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolContext } from "uncarved";
import { fsTools, MAX_TEXT_BYTES, readCapped } from "../plugins/fs/fs.ts";
import { attachMentions } from "../plugins/mentions/attach.ts";

let tmp: string[] = [];
afterEach(async () => {
  for (const d of tmp.splice(0)) await rm(d, { recursive: true, force: true });
});

async function workspace() {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "jade-read-"));
  tmp.push(cwd);
  return cwd;
}

const ctx = (signal = new AbortController().signal): ToolContext => ({ sessionId: "s", toolUseId: "t", signal, parent: { sessionId: "s", eventId: "e" }, progress: () => {} });

/** 一个 size 字节的稀疏文件：建得快，不占磁盘 */
async function sparse(file: string, size: number) {
  const fh = await open(file, "w");
  await fh.truncate(size);
  await fh.close();
}

test("read_file refuses a text file over the cap without reading it, and says how to look at part of it", async () => {
  const cwd = await workspace();
  await sparse(path.join(cwd, "big.log"), MAX_TEXT_BYTES + 1);
  const r = await fsTools(cwd).find((t) => t.name === "read_file")!.execute({ path: "big.log" }, ctx());
  expect(r.isError).toBe(true);
  expect(r.content as string).toContain(`up to ${MAX_TEXT_BYTES} bytes`);
});

test("read_file stops when its signal is aborted", async () => {
  const cwd = await workspace();
  await writeFile(path.join(cwd, "a.txt"), "hello\n");
  const stop = new AbortController();
  stop.abort();
  await expect(fsTools(cwd).find((t) => t.name === "read_file")!.execute({ path: "a.txt" }, ctx(stop.signal))).rejects.toThrow();
});

test("readCapped reads up to the cap and reports a file that turns out to be bigger than its stat said", async () => {
  const cwd = await workspace();
  const file = path.join(cwd, "a.txt");
  await writeFile(file, "x".repeat(3000));
  expect(((await readCapped(file, 5000)) as Buffer).length).toBe(3000);
  expect(await readCapped(file, 1000)).toEqual({ over: 3000 });
});

test("an @mention of a file over the cap is reported as not attached", async () => {
  const cwd = await workspace();
  await sparse(path.join(cwd, "big.log"), MAX_TEXT_BYTES + 1);
  const r = await attachMentions("look at @big.log", { cwd, plugin: "jade/mentions" });
  expect(r.attached).toEqual([]);
  expect(r.failed[0]?.reason).toContain("bytes");
});

test("an @mention stops reading when the hook's signal is aborted", async () => {
  const cwd = await workspace();
  await writeFile(path.join(cwd, "a.txt"), "hello\n");
  const stop = new AbortController();
  // 先 stat 再读：stat 之后中止，读的那一步要停下（之前读完整个文件才看下一个引用）
  const r = attachMentions("look at @a.txt", { cwd, plugin: "jade/mentions", signal: stop.signal });
  stop.abort();
  const out = await r.catch((e: unknown) => e);
  expect(out instanceof Error || (out as { attached: string[] }).attached.length === 0).toBe(true);
});

test.skipIf(process.platform === "win32")("a FIFO is refused by read_file and by @mentions instead of waiting forever", async () => {
  const cwd = await workspace();
  execFileSync("mkfifo", [path.join(cwd, "pipe")]);
  const r = await fsTools(cwd).find((t) => t.name === "read_file")!.execute({ path: "pipe" }, ctx());
  expect(r.isError).toBe(true);
  expect(r.content as string).toContain("not a regular file");
  const m = await attachMentions("see @pipe", { cwd, plugin: "jade/mentions" });
  expect(m.failed[0]?.reason).toContain("not a regular file");
});
