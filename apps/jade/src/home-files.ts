// 读写 $JADE_HOME 里几个 jade 进程共用的文件：完整地替换、加锁地改。插件里的那份是 plugins/models/home-files.ts。

import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/** 文件的内容；文件不存在时是 undefined。其他的读取错误照样抛出：当成空的，写回时里面的密钥就没了 */
export async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/**
 * 先写临时文件再改名：别的 jade 进程任何时候读到的都是完整的旧内容或新内容（直接写会先清空文件）。
 * 文件是符号链接时换掉它指向的那个，已有的权限保留；新文件只有自己能读（里面有密钥）
 */
export async function writeAtomic(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const target = await realpath(file).catch(() => file);
  const mode = await stat(target).then((s) => s.mode & 0o777, () => 0o600);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, text, { mode });
    for (let attempt = 1; ; attempt++) {
      try {
        await rename(tmp, target);
        return;
      } catch (e) {
        // Windows 上别的程序（另一个 jade、杀毒软件）正开着这个文件时改不了名，多半等一下就好
        if (!["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
        if (attempt >= 8) break;
        await new Promise((r) => setTimeout(r, 10 * attempt));
      }
    }
    // 一直开着（例如在 Zed 里打开着 .env）：原地写
    await overwrite(target, text);
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

/** 原地写：先写新内容再截短，不像 writeFile 那样先清空，别的进程不会读到空文件 */
async function overwrite(file: string, text: string): Promise<void> {
  const data = Buffer.from(text);
  const f = await open(file, "r+");
  try {
    for (let at = 0; at < data.length; ) at += (await f.write(data, at, data.length - at, at)).bytesWritten;
    await f.truncate(data.length);
  } finally {
    await f.close();
  }
}

/** 锁超过这么久没释放，当作持有它的进程已经不在了（正常只持有几毫秒） */
const STALE_MS = 10_000;
const WAIT_MS = 15_000;

/** 几个 jade 进程（终端、桌面版）会同时改同一个文件：读、改、写在一把锁文件里做，不互相盖掉 */
export async function locked<T>(lock: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + WAIT_MS;
  // 释放时只删自己的锁：持有太久被别人当成过期删掉、重新上了锁时，不去删别人的
  const mine = randomBytes(8).toString("hex");
  for (;;) {
    try {
      await writeFile(lock, mine, { flag: "wx" });
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      // Windows 上锁文件正在被删掉时是 EPERM 这几个，不是 EEXIST
      if (code !== "EEXIST" && !(process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code))) throw e;
      if (Date.now() > deadline) throw code === "EEXIST" ? new Error(`${lock} is held by another jade; remove it if no jade is running`) : e;
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > STALE_MS) await rm(lock, { force: true }).catch(() => {});
      else await new Promise((r) => setTimeout(r, 10 + Math.random() * 20));
    }
  }
  try {
    return await fn();
  } finally {
    const owner = await readFile(lock, "utf8").catch(() => undefined);
    if (owner === mine) await rm(lock, { force: true, maxRetries: 5 }).catch(() => {});
  }
}
