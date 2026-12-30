// 传上来的文件跟着对话删（plugins/desktop/uploads.ts）

import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Jade } from "@uncarved/jade-api";
import { JsonlLogStore } from "@uncarved/store-jsonl";
import { sweepUploads, uploadLogs, type UploadLogs, uploadsOf } from "../plugins/desktop/uploads.ts";

let home = "";
afterEach(() => (home ? rm(home, { recursive: true, force: true }) : undefined));

/** 直接读存储，读不了照抛（jade@1.history 的 strict） */
const logs = (): UploadLogs => {
  const store = new JsonlLogStore(path.join(home, "sessions"));
  return {
    list: async () => (await store.list()).map((l) => l.sessionId),
    async read(id) {
      const out = [];
      for await (const e of store.read(id)) out.push(e);
      return out;
    },
  };
};
const event = (seq: number, text: string) => `${JSON.stringify({ v: 1, id: `e${seq}`, seq, at: "2026-01-01T00:00:00Z", type: "input.received", data: { text }, origin: { by: "user" } })}\n`;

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
    writeFile(path.join(home, "sessions", `${id}.jsonl`), names.map((n, i) => event(i + 1, `[Attached file: f.txt (1 B), saved at C:\\j\\uploads\\${n}\\f.txt]`)).join(""));
  await log("gone", A, B);
  await log("fork", B);
  // D 是很久以前传的、没有对话提到；C 刚传，可能还在输入框里；mine 不是这里存的
  const old = new Date(Date.now() - 8 * 86_400_000);
  await utimes(path.join(home, "uploads", D), old, old);
  await utimes(path.join(home, "uploads", "mine"), old, old);

  const names = await uploadsOf(logs(), ["GONE", "../x", "nothing"]);
  expect([...names].sort()).toEqual([A, B]);
  await rm(path.join(home, "sessions", "gone.jsonl"));
  expect((await sweepUploads(home, logs(), names)).sort()).toEqual([A, D]);
  expect((await readdir(path.join(home, "uploads"))).sort()).toEqual([B, C, "mine"]);
});

test("when the logs cannot be read nothing is deleted", async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "jade-sweep-"));
  await mkdir(path.join(home, "uploads", A), { recursive: true });
  // 存储列不出全部会话（换掉的 store@1）
  const jade = { logs: async () => undefined, history: async () => [] } as unknown as Jade;
  await expect(sweepUploads(home, uploadLogs(jade)!, new Set([A]))).rejects.toThrow("cannot list");
  // 日志的位置上是个目录：读不了
  await mkdir(path.join(home, "sessions", "odd.jsonl"), { recursive: true });
  await expect(sweepUploads(home, logs(), new Set([A]))).rejects.toThrow();
  expect(await readdir(path.join(home, "uploads"))).toEqual([A]);
});

test("a name far into a big log still counts; files no conversation mentions are looked for once a day", async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "jade-sweep-"));
  await mkdir(path.join(home, "sessions"));
  const old = new Date(Date.now() - 8 * 86_400_000);
  const add = async (x: string) => {
    await mkdir(path.join(home, "uploads", x), { recursive: true });
    await utimes(path.join(home, "uploads", x), old, old);
  };
  await add(A);
  await add(B);
  await writeFile(path.join(home, "sessions", "big.jsonl"), event(1, `${"中".repeat(500_000)} ${A} and more`));
  expect([...(await uploadsOf(logs(), ["big"]))]).toEqual([A]);
  expect(await sweepUploads(home, logs(), new Set())).toEqual([B]);
  await add(B);
  await add(C);
  // 当天不再找没人提到的，删掉的对话提到过的照删
  expect(await sweepUploads(home, logs(), new Set([C]))).toEqual([C]);
  expect(await sweepUploads(home, logs(), new Set(), Date.now() + 86_400_000 + 1000)).toEqual([B]);
  expect(await readdir(path.join(home, "uploads"))).toEqual([A]);
});
