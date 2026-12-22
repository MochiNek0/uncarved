// 跨运行时的进程和 glob：只用 Node 的标准库，Bun 和 Node ≥22.18 下走同一套代码。

import { spawn as nodeSpawn } from "node:child_process";
import type { Readable } from "node:stream";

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

/** 运行一条命令，返回 stdout 文本和退出码；启动失败时 reject */
export async function run(cmd: string[], opts: { cwd?: string } = {}): Promise<{ code: number | null; stdout: string }> {
  const proc = await spawn(cmd, { cwd: opts.cwd, stderr: "ignore" });
  const [stdout, code] = await Promise.all([text(proc.stdout), proc.exited]);
  return { code, stdout };
}

export async function text(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let out = "";
  for await (const chunk of stream) out += decoder.decode(chunk, { stream: true });
  return out + decoder.decode();
}

/**
 * 编译 glob，返回匹配函数。路径用正斜杠、相对于搜索根目录。
 * 和原先的 Bun.Glob#match 一致：* 也匹配点开头的文件，反斜杠是转义符而不是分隔符。
 * picomatch 第一次用 glob 时才加载：启动时导入它要十毫秒左右
 */
export async function globMatcher(pattern: string): Promise<(rel: string) => boolean> {
  const { default: picomatch } = await import("picomatch");
  return picomatch(pattern, { dot: true, windows: false });
}
