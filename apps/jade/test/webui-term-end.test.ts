// webui/src/term-end.ts：断线时关掉的终端，连上以后再告诉服务端

import { expect, test } from "bun:test";
import { termEnds } from "../webui/src/term-end.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));

test("a terminal closed while offline is ended once the server is reachable, and only until then", async () => {
  let online = false;
  let now = 0;
  const sent: string[] = [];
  const ends = termEnds(async (id) => {
    sent.push(id);
    if (!online) throw new Error("offline");
  }, () => now);
  ends.end("a");
  await tick();
  ends.flush();
  await tick();
  expect(sent).toEqual(["a", "a"]);
  online = true;
  ends.flush();
  await tick();
  ends.flush();
  expect(sent).toEqual(["a", "a", "a"]);
  // 太久了：服务端早就自己结束了它
  online = false;
  ends.end("b");
  await tick();
  now = 60 * 60_000;
  ends.flush();
  expect(sent).toEqual(["a", "a", "a", "b"]);
});
