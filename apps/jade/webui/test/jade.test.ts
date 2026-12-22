// 到 jade 的连接（src/jade.ts）：jade 退出时在途的请求带着它 stderr 里最后一行有字的话失败。

import { expect, test } from "bun:test";
import { Connection, lastLine, type PipeEvents } from "../src/jade.ts";

test("the last line of stderr skips the trailing newline and blank lines", () => {
  expect(lastLine("first\nboom: it broke\n")).toBe("boom: it broke");
  expect(lastLine("a\r\nb\r\n\r\n  \n")).toBe("b");
  expect(lastLine("")).toBeUndefined();
  expect(lastLine("\n\n")).toBeUndefined();
});

test("a request in flight when jade exits fails with the last line jade wrote to stderr, not an empty one", async () => {
  let on!: PipeEvents;
  const c = await Connection.start(
    async (_cwd, events) => {
      on = events;
      return { write: () => {}, close: () => {} };
    },
    "/w",
    () => undefined,
  );
  const pending = c.request("initialize").then(
    () => "resolved",
    (e: unknown) => String(e),
  );
  on.exit(1, "loading plugins\nError: plugin jade/x crashed\n");
  expect(await pending).toBe("Error: jade exited with code 1: Error: plugin jade/x crashed");
  expect((await c.exited).stderr).toContain("loading plugins");
});
