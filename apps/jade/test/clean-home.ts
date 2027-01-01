// 用户主目录换成空的临时目录：不读这台机器上的 ~/.claude/skills 之类，测试结果不随机器变。
// 在测试文件的顶层调用（不能靠 import 的副作用：同一个进程里几个测试文件共用这个模块，只会执行一次）。
// 换的是 os.homedir：Bun 的 os.homedir() 不看进程起来之后改的 HOME

import { afterAll, beforeAll, spyOn } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function useCleanHome(): void {
  let undo: (() => Promise<void>) | undefined;
  beforeAll(() => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "jade-userhome-"));
    const spy = spyOn(os, "homedir").mockReturnValue(dir);
    undo = async () => {
      spy.mockRestore();
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    };
  });
  afterAll(() => undo?.());
}
