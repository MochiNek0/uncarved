// 传上来的文件跟着对话删（plugins/desktop/uploads.ts）

import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sweepUploads, uploadsOf } from "../plugins/desktop/uploads.ts";

let home = "";
afterEach(() => (home ? rm(home, { recursive: true, force: true }) : undefined));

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

test("a name split across two reads of a big log still counts; files no conversation mentions are looked for once a day", async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "jade-sweep-"));
  await mkdir(path.join(home, "sessions"));
  const old = new Date(Date.now() - 8 * 86_400_000);
  const add = async (x: string) => {
    await mkdir(path.join(home, "uploads", x), { recursive: true });
    await utimes(path.join(home, "uploads", x), old, old);
  };
  await add(A);
  await add(B);
  // 名字正好跨在 1 MB 的边上
  await writeFile(path.join(home, "sessions", "big.jsonl"), `${"中".repeat(349_520)}${" ".repeat(6)}${A} and more`);
  expect([...(await uploadsOf(home, ["big"]))]).toEqual([A]);
  expect(await sweepUploads(home, new Set())).toEqual([B]);
  await add(B);
  await add(C);
  // 当天不再找没人提到的，删掉的对话提到过的照删
  expect(await sweepUploads(home, new Set([C]))).toEqual([C]);
  expect(await sweepUploads(home, new Set(), Date.now() + 86_400_000 + 1000)).toEqual([B]);
  expect(await readdir(path.join(home, "uploads"))).toEqual([A]);
});
