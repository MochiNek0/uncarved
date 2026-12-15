// jade -p（jade/print）：回复写到终端时不能带着能操纵终端的控制序列。

import { expect, test } from "bun:test";
import type { Frontend } from "../src/index.ts";
import { scripted, say, use } from "./scripted-host.ts";

/** 跑 frontend.run，期间接住 stdout、stderr；tty 是 stdout 是不是终端 */
async function capture(run: () => Promise<number | void>, tty: boolean): Promise<{ code: number | void; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const out = process.stdout.write;
  const err = process.stderr.write;
  const wasTty = process.stdout.isTTY;
  process.stdout.write = ((c: string | Uint8Array) => ((stdout += String(c)), true)) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => ((stderr += String(c)), true)) as typeof process.stderr.write;
  process.stdout.isTTY = tty;
  try {
    const code = await run();
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
    process.stdout.isTTY = wasTty;
  }
}

// 模型的文字（可能是照着读到的网页、文件说的）里带着切换备用屏幕、写剪贴板、改标题的序列
const HOSTILE = "\x1b[?1049hhello \x1b[31mred\x1b[39m \x1b]52;c;aGk=\x07\x1b]0;pwned\x07done\x07";

test("-p on a terminal drops escape sequences that drive the terminal from the reply and tool lines, keeping colours", async () => {
  const { host } = await scripted([use(["t1", "list_dir", { path: "\x1b]0;t\x07." }]), say(HOSTILE)], { flags: ["-p"], config: { "jade/prompts": { claudeInstructions: false } } });
  try {
    const frontend = host.service<Frontend>("frontend@1")!;
    const { code, stdout, stderr } = await capture(() => frontend.run({ argv: ["-p", "hi"], sessions: host.sessions, signal: new AbortController().signal }), true);
    expect(code).toBe(0);
    expect(stdout).toContain("hello \x1b[31mred\x1b[39m done");
    for (const bad of ["\x1b[?1049h", "\x1b]52", "\x1b]0;", "\x07"]) {
      expect(stdout).not.toContain(bad);
      expect(stderr).not.toContain(bad);
    }
  } finally {
    await host.close();
  }
});

test("-p into a pipe writes the reply as the model wrote it", async () => {
  const { host } = await scripted([say(HOSTILE)], { flags: ["-p"], config: { "jade/prompts": { claudeInstructions: false } } });
  try {
    const frontend = host.service<Frontend>("frontend@1")!;
    const { stdout } = await capture(() => frontend.run({ argv: ["-p", "hi"], sessions: host.sessions, signal: new AbortController().signal }), false);
    expect(stdout).toBe(`${HOSTILE}\n`);
  } finally {
    await host.close();
  }
});
