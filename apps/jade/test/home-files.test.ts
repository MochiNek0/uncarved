// 读写 $JADE_HOME 里共用文件的小工具：插件之间不共享代码，各有一份，这里保证几份不走样。

import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { changeConfig as fromComputer } from "../plugins/computer/home-files.ts";
import { locked } from "../src/home-files.ts";
import { changeConfig as fromUpdate } from "../plugins/update/home-files.ts";

const text = (p: string) => readFile(path.resolve(import.meta.dir, "..", p), "utf8");

test("the copies of home-files.ts are the same code", async () => {
  const models = await text("plugins/models/home-files.ts");
  for (const p of ["web", "computer", "update"]) expect(await text(`plugins/${p}/home-files.ts`)).toBe(models);
  // 核心的只有读、写、加锁
  const core = await text("src/home-files.ts");
  const body = core.slice(core.indexOf("/** 文件的内容"));
  expect(body.length).toBeGreaterThan(1000);
  expect(models).toContain(body.trimEnd());
});

test("a lock left behind is taken over by one at a time; a lock in use is kept fresh", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "jade-lock-"));
  const lock = path.join(home, "x.lock");
  try {
    for (let round = 0; round < 5; round++) {
      await writeFile(lock, "dead");
      const old = new Date(Date.now() - 60_000);
      await utimes(lock, old, old);
      let inside = 0;
      let most = 0;
      await Promise.all(
        Array.from({ length: 12 }, () =>
          locked(lock, async () => {
            most = Math.max(most, ++inside);
            await Bun.sleep(3);
            inside--;
          }),
        ),
      );
      expect(most).toBe(1);
    }
    expect(await readdir(home)).toEqual([]);
    await locked(lock, async () => {
      const at = (await stat(lock)).mtimeMs;
      await Bun.sleep(2_800);
      expect((await stat(lock)).mtimeMs).toBeGreaterThan(at);
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("plugins changing config.json at the same time keep each other's settings", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "jade-config-"));
  try {
    const file = path.join(home, "config.json");
    await writeFile(file, JSON.stringify({ "jade/other": { keep: true }, "jade/computer": { old: 1 } }));
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => (i % 2 ? fromComputer(file, "jade/computer", (now) => ({ ...now, [`c${i}`]: i, old: undefined })) : fromUpdate(file, "jade/update", (now) => ({ ...now, [`u${i}`]: i })))),
    );
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ "jade/other": { keep: true }, "jade/computer": { c1: 1, c3: 3, c5: 5, c7: 7, c9: 9 }, "jade/update": { u0: 0, u2: 2, u4: 4, u6: 6, u8: 8 } });
    // 写坏了的 config.json 不动
    await writeFile(file, "{ broken");
    await expect(fromUpdate(file, "jade/update", (now) => now)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("{ broken");
    expect(await readdir(home)).toEqual(["config.json"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
