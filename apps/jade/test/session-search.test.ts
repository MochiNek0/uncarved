// 在会话内容里找（plugins/sessions/search.ts、sessions@1.search）。

import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { JsonlLogStore } from "@uncarved/store-jsonl";
import { SAID_TYPES, type SearchSource, sessionSearch } from "../plugins/sessions/search.ts";

let dir: string;
beforeAll(async () => void (dir = await mkdtemp(path.join(os.tmpdir(), "jade-search-"))));
afterAll(() => rm(dir, { recursive: true, force: true }));

const logOf = (id: string) => path.join(dir, `${id}.jsonl`);
const line = (type: string, data: unknown) => `${JSON.stringify({ v: 1, id: "e", seq: 1, at: "2026-01-01T00:00:00Z", type, data })}\n`;
/** 同 jade/sessions 经 jade@1 读的：存储列出版本号，只读对话的两类事件 */
const source = (onRead = () => {}): SearchSource => {
  const store = new JsonlLogStore(dir);
  return {
    versions: async () => new Map((await store.list()).map((l) => [l.sessionId, l.version])),
    async read(id) {
      onRead();
      const out = [];
      for await (const e of store.read(id, 1, { media: false, types: SAID_TYPES })) out.push(e);
      return out;
    },
  };
};
const text = (t: string, by = "user") => ({ kind: "text", text: t, origin: { by } });
const user = (...content: object[]) => line("input.received", { kind: "message", content });
const model = (t: string) => line("model.responded", { content: [text(t, "model")] });
const s = (id: string, title = id) => ({ id, cwd: "/w", title, at: "2026-01-01T00:00:00Z" });

test("finds messages and replies, not tool output or what plugins attached; every word must appear", async () => {
  await writeFile(logOf("a"), user(text("Fix the Login page"), text("attached secret", "plugin")) + line("tool.completed", { content: [text("tooloutput", "tool")] }) + model("The cookie had expired."));
  await writeFile(logOf("b"), user(text("别的事情，修一下登录")) + '{"v":1,"type":"input.received","data":{"content":[{"kind":"te');
  const f = sessionSearch(source());
  const all = [s("a"), s("b", "Payments"), s("gone")];
  const find = async (q: string) => (await f.search(q, all, 50)).map((h) => [h.id, h.by, h.snippet]);
  expect(await find("login")).toEqual([["a", "user", "Fix the Login page"]]);
  expect(await find("COOKIE login")).toEqual([["a", "model", "The cookie had expired."]]);
  expect(await find("登录")).toEqual([["b", "user", "别的事情，修一下登录"]]);
  // 标题里一个词、内容里一个词
  expect(await find("payments 登录")).toEqual([["b", "user", "别的事情，修一下登录"]]);
  expect(await find("payments")).toEqual([["b", undefined, undefined]]);
  for (const q of ["secret", "tooloutput", "login 登录", "  "]) expect(await find(q)).toEqual([]);
  expect(await f.search("e", all, 1)).toHaveLength(1);
  // 会话接着说了：记着的那份不算数了
  await writeFile(logOf("b"), user(text("别的事情，修一下登录")) + model("新的回复"));
  expect(await find("新的回复")).toHaveLength(1);
  f.clear();
});

test("searches at the same time read a log once; a later one reads it again when it changed", async () => {
  await writeFile(logOf("busy"), user(text("alpha")));
  let reads = 0;
  const f = sessionSearch(source(() => void reads++));
  const all = [s("busy")];
  const hits = await Promise.all(["a", "al", "alp"].map((q) => f.search(q, all, 50)));
  expect(hits.map((h) => h.length)).toEqual([1, 1, 1]);
  expect(reads).toBe(1);
  await appendFile(logOf("busy"), user(text("beta")));
  expect(await f.search("beta", all, 50)).toHaveLength(1);
  f.clear();
});

test("a snippet keeps the match and does not cut an emoji in half", async () => {
  await writeFile(logOf("long"), user(text(`${"😀".repeat(100)}x needle ${"😀".repeat(200)}`)));
  const f = sessionSearch(source());
  const [hit] = await f.search("needle", [s("long")], 50);
  expect(hit!.snippet).toContain("needle");
  expect(hit!.snippet).not.toMatch(/\p{Surrogate}/u);
  expect(hit!.snippet!.length).toBeLessThan(170);
  f.clear();
});
