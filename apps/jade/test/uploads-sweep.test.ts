// 传上来的文件跟着对话删（plugins/desktop/uploads.ts）

import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sweepUploads, uploadsOf } from "../plugins/desktop/uploads.ts";

let home = "";
afterEach(() => rm(home, { recursive: true, force: true }));

const A = "2026-01-01-aaaaaaaaaaaa";
const B = "2026-01-02-bbbbbbbbbbbb";
const C = "2026-01-03-cccccccccccc";
const D = "2026-01-04-dddddddddddd";

test("files uploaded to a deleted conversation go with it, unless another conversation still mentions them", async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "jade-sweep-"));
  await mkdir(path.join(home, "sessions"));
  for (const x of [A, B, C, D, "mine"]) {
    await mkdir(path.join(home, "uploads", x), { recursive: true });
    await writeFile(path.join(home, "uploads", x, "f.txt"), x);
  }
  const log = (id: string, ...names: string[]) =>
    writeFile(path.join(home, "sessions", `${id}.jsonl`), names.map((n) => `${JSON.stringify({ text: `[Attached file: f.txt (1 B), saved at C:\\j\\uploads\\${n}\\f.txt]` })}\n`).join(""));
  await log("gone", A, B);
  await log("fork", B);
  // D 是很久以前传的、没有对话提到；C 刚传，可能还在输入框里；mine 不是这里存的
  const old = new Date(Date.now() - 8 * 86_400_000);
  await utimes(path.join(home, "uploads", D), old, old);
  await utimes(path.join(home, "uploads", "mine"), old, old);

  const names = await uploadsOf(home, ["GONE", "../x", "nothing"]);
  expect([...names].sort()).toEqual([A, B]);
  await rm(path.join(home, "sessions", "gone.jsonl"));
  expect((await sweepUploads(home, names)).sort()).toEqual([A, D]);
  expect((await readdir(path.join(home, "uploads"))).sort()).toEqual([B, C, "mine"]);
});

test("when the logs cannot be read nothing is deleted", async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "jade-sweep-"));
  await mkdir(path.join(home, "uploads", A), { recursive: true });
  await expect(sweepUploads(home, new Set([A]))).rejects.toThrow();
  // 日志的位置上是个目录：读不了
  await mkdir(path.join(home, "sessions", "odd.jsonl"), { recursive: true });
  await expect(sweepUploads(home, new Set([A]))).rejects.toThrow();
  expect(await readdir(path.join(home, "uploads"))).toEqual([A]);
});
