// 跨运行时的进程和可执行文件查找：只用 Node 的标准库，Bun 和 Node ≥22.18 下走同一套代码。

import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";
import type { Readable } from "node:stream";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

type Stdio = "pipe" | "ignore";

export interface Proc {
  pid: number;
  /** stdout 为 "pipe" 时才有；Node 的 Readable 可以直接 for await 读出 Uint8Array */
  stdout: AsyncIterable<Uint8Array>;
  stderr: AsyncIterable<Uint8Array>;
  /** 进程退出时 resolve 退出码；被信号杀掉时为 null */
  exited: Promise<number | null>;
  kill(): void;
}

export interface SpawnOptions {
  cwd?: string;
  stdout?: Stdio;
  stderr?: Stdio;
  /** POSIX 上自成进程组，便于连同子进程一起杀掉 */
  detached?: boolean;
  /** 子进程的环境变量，默认继承 process.env */
  env?: NodeJS.ProcessEnv;
}

const EMPTY: AsyncIterable<Uint8Array> = { async *[Symbol.asyncIterator]() {} };

/**
 * 进程一启动就开始读它的输出，先放进队列，调用方什么时候开始读都行。
 * child_process 在进程退出时会把没人在读的 stdout、stderr resume 掉，里面的数据就丢了（Node 的 flushStdio，Bun 照做）；
 * 机器很慢时，进程可能在调用方开始读之前就退出了，结果只剩退出码、输出是空的（macOS CI 上 hook、bash 工具都出现过）。
 * 一直在读也就没有背压：调用方都是边读边处理或截断，不会攒着不读
 */
function buffered(stream: Readable): AsyncIterable<Uint8Array> {
  const queue: Uint8Array[] = [];
  let done = false;
  let failed: unknown;
  let wake: (() => void) | undefined;
  const poke = () => {
    const w = wake;
    wake = undefined;
    w?.();
  };
  stream.on("data", (chunk: Uint8Array) => {
    queue.push(chunk);
    poke();
  });
  stream.once("end", () => ((done = true), poke()));
  stream.once("close", () => ((done = true), poke()));
  stream.once("error", (e) => ((failed = e), (done = true), poke()));
  // 不读了（读完、出错、调用方提前 return）：关掉管道。手写迭代器而不用 async generator：
  // generator 停在 await 上时 return() 要等它醒来才生效，进程杀掉后管道还被别的进程占着时就一直关不掉
  const finish = (): IteratorResult<Uint8Array> => {
    done = true;
    queue.length = 0;
    stream.destroy();
    poke();
    return { done: true, value: undefined };
  };
  const iterator: AsyncIterator<Uint8Array> = {
    async next() {
      for (;;) {
        if (queue.length > 0) return { done: false, value: queue.shift()! };
        if (failed) {
          const e = failed;
          finish();
          throw e;
        }
        if (done) return finish();
        await new Promise<void>((resolve) => (wake = resolve));
      }
    },
    async return() {
      return finish();
    },
  };
  return { [Symbol.asyncIterator]: () => iterator };
}

/**
 * 启动进程，等到确实启动了才返回。程序不存在（ENOENT）等启动错误会 reject，
 * 调用方用 try/catch 判断"没装"，和 Bun.spawn 同步抛错的用法一致
 */
export function spawn(cmd: string[], opts: SpawnOptions = {}): Promise<Proc> {
  const child = nodeSpawn(cmd[0]!, cmd.slice(1), {
    cwd: opts.cwd,
    stdio: ["ignore", opts.stdout ?? "pipe", opts.stderr ?? "pipe"],
    detached: opts.detached ?? false,
    env: opts.env,
    // Windows 上不弹出控制台窗口
    windowsHide: true,
  });
  // 同步地马上开始读：见 buffered
  const stdout = child.stdout ? buffered(child.stdout) : EMPTY;
  const stderr = child.stderr ? buffered(child.stderr) : EMPTY;
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => {
      child.off("error", reject);
      // 启动之后的错误（例如 kill 一个已经退出的进程）不应该变成未处理的异常
      child.on("error", () => {});
      resolve({
        pid: child.pid!,
        stdout,
        stderr,
        exited,
        kill: () => void child.kill(),
      });
    });
  });
}

/** runSync 最多等这么久：期间事件循环停住，子进程卡住时不能一直等下去 */
const SYNC_TIMEOUT_MS = 10_000;

/** 同步运行，忽略输出和错误；用于退出前的清理 */
export function runSync(cmd: string[], opts: { env?: NodeJS.ProcessEnv } = {}): void {
  nodeSpawnSync(cmd[0]!, cmd.slice(1), { stdio: "ignore", windowsHide: true, env: opts.env, timeout: SYNC_TIMEOUT_MS, killSignal: "SIGKILL" });
}

/** which 的结果，按 PATH 和 PATHEXT 记；找不到的过一会儿再查（会话中途装上的工具能用上） */
const found = new Map<string, { file: string | undefined; at: number }>();
const MISS_TTL_MS = 30_000;

/**
 * 在 PATH 里找可执行文件，找不到返回 undefined。Windows 上按 PATHEXT 补扩展名；带路径分隔符时只检查那个文件。
 * 结果会记住：编辑后检查每批修改都要找 ruff、go，每次同步扫一遍 PATH 要几毫秒，期间事件循环停住
 */
export function which(bin: string): string | undefined {
  if (bin.includes("/") || (process.platform === "win32" && bin.includes("\\"))) return lookup(bin);
  const key = `${bin}\0${process.env.PATH ?? process.env.Path ?? ""}\0${process.env.PATHEXT ?? ""}`;
  const hit = found.get(key);
  if (hit && (hit.file !== undefined || Date.now() - hit.at < MISS_TTL_MS)) return hit.file;
  const file = lookup(bin);
  found.set(key, { file, at: Date.now() });
  return file;
}

function lookup(bin: string): string | undefined {
  const win = process.platform === "win32";
  const exts = win ? ["", ...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""];
  const ok = (file: string) => {
    try {
      if (!statSync(file).isFile()) return false;
      if (!win) accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const tryAll = (base: string) => {
    for (const ext of exts) {
      // Windows 上没有扩展名的文件不能直接执行（例如 npm 旁边那个给 Git Bash 用的 sh 脚本）
      if (win && ext === "" && !path.extname(base)) continue;
      if (ok(base + ext)) return base + ext;
    }
    return undefined;
  };
  if (bin.includes("/") || (win && bin.includes("\\"))) return tryAll(path.resolve(bin));
  const dirs = (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const found = tryAll(path.join(dir.replace(/^"(.*)"$/, "$1"), bin));
    if (found) return found;
  }
  return undefined;
}
