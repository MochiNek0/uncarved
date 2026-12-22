// 插件各自的 sys.ts 里的 spawn：调用方开始读之前进程就退出了，输出也不能丢。
// child_process 在进程退出时会把没人读的 stdout、stderr resume 掉（数据丢弃）；macOS CI 机器很慢时，
// hook 和 bash 工具因此只拿到退出码、输出是空的。

import { describe, expect, test } from "bun:test";
import { spawn as fsSpawn } from "../plugins/fs/sys.ts";
import { spawn as promptsSpawn } from "../plugins/prompts/sys.ts";
import { spawn as shellSpawn } from "../plugins/shell/sys.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** 一个会往 stdout、stderr 各写一行再退出的进程：用当前的运行时跑，不依赖 shell */
const CMD = [process.execPath, "-e", "process.stdout.write('out line\\n'); process.stderr.write('err line\\n'); process.exit(3)"];

async function read(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let s = "";
  for await (const chunk of stream) s += decoder.decode(chunk, { stream: true });
  return s + decoder.decode();
}

describe.each([
  ["shell", shellSpawn],
  ["fs", fsSpawn],
  ["prompts", promptsSpawn],
] as const)("%s/sys.ts spawn", (_name, spawn) => {
  test("output written before the caller starts reading, even after the process exited, is all there", async () => {
    const proc = await spawn(CMD);
    expect(await proc.exited).toBe(3);
    await sleep(200);
    const [out, err] = await Promise.all([read(proc.stdout), read(proc.stderr)]);
    expect(out).toBe("out line\n");
    expect(err).toBe("err line\n");
  });

  test("stopping early closes the pipe and ends the iteration", async () => {
    const proc = await spawn([process.execPath, "-e", "setInterval(() => process.stdout.write('x'.repeat(1000)), 5)"]);
    let chunks = 0;
    for await (const _ of proc.stdout) if (++chunks >= 2) break;
    expect(chunks).toBe(2);
    proc.kill();
    await proc.exited;
  });
});
