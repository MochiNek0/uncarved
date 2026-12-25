// 读写 $JADE_HOME 里几个 jade 进程共用的文件：完整地替换、加锁地改，和从旧的 .env 里取走变量。
// 插件之间不共享代码：用到的插件各有一份 home-files.ts，内容必须一样（test/home-files.test.ts 检查）。

import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

/** 解析 KEY=VALUE 格式：忽略空行和 # 注释，允许 export 前缀，去掉成对的引号（双引号里的 \n 换成换行） */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m) continue;
    let value = m[2]!;
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
      value = value.slice(1, -1);
      if (quote === '"') value = value.replaceAll("\\n", "\n");
    } else {
      // 未加引号的值里，空白之后的 # 是注释
      value = value.replace(/\s+#.*$/, "");
    }
    out[m[1]!] = value;
  }
  return out;
}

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

/** 锁文件超过这么久没更新，当作持有它的进程已经不在了：持有的时候隔一会儿更新一次（里面再等别的锁时可能要好几秒） */
const STALE_MS = 10_000;
const WAIT_MS = 15_000;

/** 文件多久没更新了；不在了是 0 */
const ageOf = (file: string) => stat(file).then((s) => Date.now() - s.mtimeMs, () => 0);

/**
 * 删掉过期的锁。看和删之间别的进程可能已经删掉它、重新上了锁，直接删会删掉那把新的：
 * 所以一次只让一个进程删（再上一把锁），上了以后再看一遍是不是真的过期
 */
async function removeStale(lock: string): Promise<void> {
  const guard = `${lock}.stale`;
  try {
    await writeFile(guard, "", { flag: "wx" });
  } catch {
    // 别的进程正在删；它删到一半退出了的，也会过期
    if ((await ageOf(guard)) > STALE_MS) await rm(guard, { force: true }).catch(() => {});
    return;
  }
  try {
    if ((await ageOf(lock)) > STALE_MS) await rm(lock, { force: true }).catch(() => {});
  } finally {
    await rm(guard, { force: true, maxRetries: 5 }).catch(() => {});
  }
}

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
      if ((await ageOf(lock)) > STALE_MS) await removeStale(lock);
      await new Promise((r) => setTimeout(r, 10 + Math.random() * 20));
    }
  }
  const alive = setInterval(() => void utimes(lock, new Date(), new Date()).catch(() => {}), STALE_MS / 4);
  alive.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(alive);
    const owner = await readFile(lock, "utf8").catch(() => undefined);
    if (owner === mine) await rm(lock, { force: true, maxRetries: 5 }).catch(() => {});
  }
}

/**
 * 从旧的配置文件 .env 里取走变量：在锁里把里面的变量交给 fn，fn 存到新的地方、返回存好了的变量名，这些行才从文件里删掉；
 * 注释和没取走的行保持不变，什么都不剩时删掉文件。fn 抛错时文件不变。文件不存在时什么都不做
 */
export async function takeFromEnvFile(file: string, fn: (vars: Record<string, string>) => Promise<string[]>): Promise<void> {
  if (!(await readText(file))?.trim()) return;
  await locked(`${file}.lock`, async () => {
    const text = (await readText(file)) ?? "";
    const taken = new Set(await fn(parseEnv(text)));
    if (taken.size === 0) return;
    const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
    const kept = lines.filter((l) => !taken.has(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(l)?.[1] ?? ""));
    if (kept.length === lines.length) return;
    // 编辑器开着时删不掉（Windows）：清空它
    if (kept.join("").trim() === "") await rm(file, { force: true }).catch(() => writeAtomic(file, ""));
    else await writeAtomic(file, kept.join("\n") + "\n");
  });
}

/** 改 config.json 里插件 id 的配置：fn 拿到现在的，返回改好的（值为 undefined 的去掉），别的插件的原样留下 */
export async function changeConfig(file: string, id: string, fn: (section: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
  await locked(`${file}.lock`, async () => {
    const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
    const raw: unknown = JSON.parse((await readText(file)) ?? "{}");
    if (!isObject(raw) || (raw[id] !== undefined && !isObject(raw[id]))) throw new Error(`${file}: expected an object of plugin ids`);
    raw[id] = fn((raw[id] as Record<string, unknown> | undefined) ?? {});
    await writeAtomic(file, JSON.stringify(raw, null, 2) + "\n");
  });
}
