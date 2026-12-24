// 读写 $JADE_HOME 里共用文件的小工具：插件之间不共享代码，各有一份，这里保证几份不走样。

import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const text = (p: string) => readFile(path.resolve(import.meta.dir, "..", p), "utf8");

test("the copies of home-files.ts are the same code", async () => {
  const models = await text("plugins/models/home-files.ts");
  expect(await text("plugins/web/home-files.ts")).toBe(models);
  // 核心的只有读、写、加锁
  const core = await text("src/home-files.ts");
  const body = core.slice(core.indexOf("/** 文件的内容"));
  expect(body.length).toBeGreaterThan(1000);
  expect(models).toContain(body.trimEnd());
});
