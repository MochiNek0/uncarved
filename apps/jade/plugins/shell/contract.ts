// shell@1 的约定一致性检查（decoupling.md 第 5 节）：jade/shell 和 replaces 它的插件都要通过。
// 不依赖测试框架，违反约定时抛 AssertionError。跑的命令只有 echo（每种 shell 都有）。

import assert from "node:assert/strict";
import type { Shell } from "./types.ts";

export default async function checkShell(shell: Shell): Promise<void> {
  assert.equal(typeof shell.run, "function", "shell.run is a function");
  assert.equal(typeof shell.which, "function", "shell.which is a function");
  assert.equal(shell.which("jade-contract-check-no-such-program"), undefined, "which of a program that is not there is undefined");
  if (shell.executable === undefined) {
    assert.equal(typeof shell.unavailable, "string", "without a shell, unavailable says why");
    return;
  }
  assert.equal(typeof shell.executable, "string", "shell.executable is a string when there is a shell");
  const seen: string[] = [];
  const r = await shell.run("echo jade-contract-check", { timeoutMs: 20_000, onOutput: (t) => void seen.push(t) });
  assert.equal(r.code, 0, "a command that succeeds exits with 0");
  assert.equal(r.timedOut, false);
  assert.ok(r.output.includes("jade-contract-check"), "the output is collected");
  assert.ok(seen.join("").includes("jade-contract-check"), "onOutput gets the output as it arrives");
  const failed = await shell.run("exit 3", { timeoutMs: 20_000 });
  assert.equal(failed.code, 3, "the exit code comes back");
  // 已经中止了的：不等命令跑完
  const started = Date.now();
  const aborted = await shell.run("echo late", { timeoutMs: 20_000, signal: AbortSignal.abort() }).catch(() => undefined);
  assert.ok(Date.now() - started < 10_000, "run with an aborted signal does not wait for the command");
  if (aborted) assert.equal(typeof aborted.output, "string");
}
