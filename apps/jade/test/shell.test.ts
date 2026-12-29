// bash 工具（plugins/shell）：从旧 jade 的 test/jade.test.ts "fs tools" 里的 bash 测试移植。

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolContext } from "uncarved";
import { shellService } from "../plugins/shell/service.ts";
import { shellTool, shellTools } from "../plugins/shell/shell.ts";
import type { UI } from "../src/index.ts";
import type { CommandContext, Commands } from "../plugins/commands/types.ts";
import { cleanup, say, scriptedHost, textOf, use } from "./scripted-ui.ts";
import { plain as plainText } from "../plugins/tui/screen.ts";
import type { Text } from "@uncarved/jade-api";
/** 插件给的是带样式的文字（Text）：只比文字 */
const shown = (r: unknown) => plainText(r as Text);

let tmp: string[] = [];
afterEach(async () => {
  for (const d of tmp) await rm(d, { recursive: true, force: true }).catch(() => {});
  tmp = [];
});

async function workspace() {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "jade-shell-"));
  tmp.push(cwd);
  return cwd;
}

const ctx = (progress: unknown[] = []): ToolContext => ({
  sessionId: "s",
  toolUseId: "t",
  signal: new AbortController().signal,
  parent: { sessionId: "s", eventId: "e" },
  progress: (u) => progress.push(u),
});

describe("bash", () => {
  test("reports exit code and output, streaming it as progress", async () => {
    const cwd = await workspace();
    const progress: unknown[] = [];
    const r = await shellTool({ cwd }).execute({ command: "echo hi; exit 3" }, ctx(progress));
    expect(r.content).toBe("Exit code 3\n<stdout>\nhi\n</stdout>");
    expect(r.isError).toBe(true);
    expect(progress).toEqual([{ kind: "output", stream: "stdout", text: "hi\n" }]);
  });

  test("is left out when the shell cannot be found", () => {
    const shell = shellTools({ cwd: os.tmpdir(), shell: "no-such-shell-for-jade" });
    expect(shell.tools).toEqual([]);
    expect(shell.unavailable).toContain("no-such-shell-for-jade was not found");
    expect(() => shellTool({ cwd: os.tmpdir(), shell: "no-such-shell-for-jade" })).toThrow("was not found");
  });

  test("timeout and abort kill the shell's children instead of waiting for them", async () => {
    const cwd = await workspace();
    const tool = shellTool({ cwd });
    // 机器忙时杀进程本身也要几秒：上限远小于 sleep 的时间就够区分
    let t0 = Date.now();
    const r = await tool.execute({ command: "sleep 30; echo done", timeout_ms: 1000 }, ctx());
    expect(r.content).toStartWith("Timed out after 1000ms");
    expect(Date.now() - t0).toBeLessThan(15_000);

    const ac = new AbortController();
    setTimeout(() => ac.abort("stop"), 500);
    t0 = Date.now();
    await tool.execute({ command: "sleep 30; echo done" }, { ...ctx(), signal: ac.signal }).catch(() => {});
    expect(Date.now() - t0).toBeLessThan(15_000);
  }, 70_000);

  test("keeps the start and end of large output and drops the middle", async () => {
    const cwd = await workspace();
    const tool = shellTool({ cwd });
    // 约 2MB：开头一行 first，结尾一行 last
    const r = await tool.execute({ command: "echo first; head -c 2000000 /dev/zero | tr '\\0' x; echo; echo last" }, ctx());
    const text = r.content as string;
    expect(text).toContain("<stdout>\nfirst\n");
    expect(text).toEndWith("last\n</stdout>");
    expect(text).toMatch(/… \(\d+ characters omitted\) …/);
    expect(text.length).toBeLessThan(31_000);
  }, 20_000);

  test("cutting large output does not leave half an emoji", async () => {
    const cwd = await workspace();
    const tool = shellTool({ cwd });
    // 前面多一个字母，两头的切口都落在 emoji 中间
    for (const pad of ["", "a"]) {
      const r = await tool.execute({ command: `printf '${pad}'; printf '\\360\\237\\230\\200%.0s' $(seq 20000)` }, ctx());
      expect(r.content).toMatch(/characters omitted/);
      expect(r.content as string).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
    }
  }, 20_000);

  test("stdout and stderr share one output limit; a short stream is kept whole", async () => {
    const cwd = await workspace();
    const tool = shellTool({ cwd });
    const big = (await tool.execute({ command: "head -c 200000 /dev/zero | tr '\\0' o; head -c 200000 /dev/zero | tr '\\0' e >&2" }, ctx())).content as string;
    expect(big).toContain("<stdout>");
    expect(big).toContain("<stderr>");
    expect(big.length).toBeLessThan(31_000);
    const mixed = (await tool.execute({ command: "head -c 200000 /dev/zero | tr '\\0' o; echo oops >&2" }, ctx())).content as string;
    expect(mixed).toContain("<stderr>\noops\n</stderr>");
    expect(mixed.length).toBeLessThan(31_000);
  }, 20_000);

  test("coreutils are on PATH (Git Bash on Windows is started without its launcher)", async () => {
    const cwd = await workspace();
    const shell = shellTools({ cwd });
    // -maxdepth 是 Unix 的 find 才有的（GNU 和 macOS 的 BSD find 都有）：Windows 自带的 find.exe 会报参数格式错
    const r = await shell.run!("echo hi | cat | grep -c hi; find . -maxdepth 0", { timeoutMs: 20_000 });
    expect(r.code).toBe(0);
    expect(r.output.trim()).toBe("1\n.");
  }, 30_000);

  test("a background shell's dropped output is not cut in the middle of an emoji", async () => {
    const shell = shellTools({ cwd: await workspace() });
    const exec = async (name: string, input: unknown) => (await shell.tools.find((t) => t.name === name)!.execute(input, ctx())).content as string;
    try {
      // 60 万个表情（各占两个字符）加三个字符：留下的一百万个字符从半个表情开始
      await exec("bash", { command: `yes 😀 | head -n 600000 | tr -d '\\n'; echo xy; sleep 30`, run_in_background: true });
      for (let i = 0; i < 100 && !shell.list()[0]; i++) await Bun.sleep(100);
      await Bun.sleep(3000);
      const out = await exec("bash_output", { id: "bg1" });
      expect(out).toContain("earlier characters were dropped");
      expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
    } finally {
      shell.shutdown();
    }
  }, 30_000);

  test("background shells return at once; bash_output reads new output; kill_shell stops them", async () => {
    const cwd = await workspace();
    const shell = shellTools({ cwd });
    const exec = async (name: string, input: unknown) => {
      const r = await shell.tools.find((t) => t.name === name)!.execute(input, ctx());
      return { text: r.content as string, isError: r.isError ?? false };
    };
    try {
      const t0 = Date.now();
      const started = await exec("bash", { command: "echo first; sleep 30; echo never", run_in_background: true });
      expect(started.text).toStartWith("Started background shell bg1");
      expect(Date.now() - t0).toBeLessThan(2000);

      let out = "";
      for (let i = 0; i < 50 && !out.includes("<output>"); i++) {
        out = (await exec("bash_output", { id: "bg1" })).text;
        await Bun.sleep(100);
      }
      expect(out).toContain("running");
      expect(out).toContain("first");
      // 读走的输出不会再出现
      expect((await exec("bash_output", { id: "bg1" })).text).toContain("(no new output)");

      expect((await exec("kill_shell", { id: "bg1" })).text).toStartWith("bg1 stopped");
      expect((await exec("bash_output", { id: "bg1" })).text).not.toContain("running");
      expect((await exec("bash_output", { id: "bg9" })).isError).toBe(true);
    } finally {
      shell.shutdown();
    }
  }, 20_000);

  test("a background shell that ends by itself is reported once; one stopped with kill is not", async () => {
    const cwd = await workspace();
    const exits: string[] = [];
    const shell = shellTools({ cwd, onExit: (bg) => void exits.push(`${bg.id} ${bg.command} -> ${bg.exitCode}`) });
    const bash = shell.tools.find((t) => t.name === "bash")!;
    try {
      await bash.execute({ command: "exit 3", run_in_background: true }, ctx());
      await bash.execute({ command: "sleep 30", run_in_background: true }, ctx());
      for (let i = 0; i < 50 && exits.length === 0; i++) await Bun.sleep(100);
      expect(shell.list()).toEqual([
        { id: "bg1", command: "exit 3", status: "exited with code 3", endedAt: expect.any(Number) },
        { id: "bg2", command: "sleep 30", status: "running" },
      ]);
      expect(await shell.kill("bg2")).toBe(true);
      expect(await shell.kill("bg9")).toBe(false);
      await Bun.sleep(200);
      expect(exits).toEqual(["bg1 exit 3 -> 3"]);
    } finally {
      shell.shutdown();
    }
  }, 20_000);
});

// shell@1：其他插件执行命令的入口（jade/checks 用它跑项目的检查）
describe("shell@1", () => {
  test("runs a command and collects its output", async () => {
    const cwd = await workspace();
    const service = shellService();
    if (!service.executable) return; // 这台机器上没有 shell：下面只测"没有 shell"的情形
    const r = await service.run("echo one; echo two >&2; exit 4", { cwd, timeoutMs: 20_000 });
    expect(r.code).toBe(4);
    expect(r.timedOut).toBe(false);
    expect(r.output).toContain("one");
    expect(r.output).toContain("two");
  }, 20_000);

  test("kills the command on abort and on timeout", async () => {
    const cwd = await workspace();
    const service = shellService();
    if (!service.executable) return;
    const t0 = Date.now();
    const timed = await service.run("sleep 10; echo done", { cwd, timeoutMs: 500 });
    expect(timed.timedOut).toBe(true);
    expect(timed.code).toBeNull();
    expect(Date.now() - t0).toBeLessThan(5000);

    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("stop")), 300);
    await expect(service.run("sleep 10", { cwd, timeoutMs: 20_000, signal: ac.signal })).rejects.toThrow();
  }, 20_000);

  test("a command cancelled while its process is starting is killed too", async () => {
    const cwd = await workspace();
    const service = shellService();
    if (!service.executable) return;
    const t0 = Date.now();
    const ac = new AbortController();
    const running = service.run("sleep 30", { cwd, timeoutMs: 60_000, signal: ac.signal });
    ac.abort(new Error("stop"));
    await expect(running).rejects.toThrow("stop");
    const tool = shellTool({ cwd });
    const at = new AbortController();
    const call = tool.execute({ command: "sleep 30" }, { ...ctx(), signal: at.signal });
    at.abort(new Error("stop"));
    await expect(call).rejects.toThrow("stop");
    expect(Date.now() - t0).toBeLessThan(25_000);
  }, 70_000);

  test("without a shell the service says so instead of failing at call time", async () => {
    const service = shellService({ shell: "no-such-shell-for-jade" });
    expect(service.executable).toBeUndefined();
    expect(service.unavailable).toContain("no-such-shell-for-jade");
    await expect(service.run("echo hi", { timeoutMs: 1000 })).rejects.toThrow("no-such-shell-for-jade");
    // which 不依赖 shell 在不在
    expect(typeof service.which("no-such-program-for-jade")).toBe("undefined");
  });
});

describe("jade/shell in a session", () => {
  afterEach(cleanup);

  test("a background command that ends is announced to the user and told to the model; /shells lists it", async () => {
    const w = await scriptedHost();
    w.shared.script.push(use("u1", "bash", { command: "exit 3", run_in_background: true }), say("started"), say("ok"));
    const s = await w.host.sessions.open();
    await w.send(s, "start it");
    for (let i = 0; i < 100 && w.shared.requests.length < 3; i++) await Bun.sleep(100);
    await s.idle();
    expect(w.shared.notes.some((n) => n.startsWith("Background shell bg1 (exit 3) exited with code 3"))).toBe(true);
    const shells = w.host.service<Commands>("commands@1")!.get("shells")!.command;
    const c: CommandContext = { signal: new AbortController().signal, ui: w.host.service<UI>("ui@1")!, sessions: w.host.sessions, print: () => {} };
    expect(await shells.run("", c)).toBe("bg1  exited with code 3  exit 3");
    expect(await shells.run("kill bg7", c)).toBe("There is no background command bg7.");
    // 第一轮还没结束就并进去，结束了就唤醒：在整段对话里找，而不只看最后一条
    expect(w.shared.requests.at(-1)!.messages.map((m) => textOf(m.content)).join("\n")).toContain("[Note from jade] Background shell bg1 (exit 3) exited with code 3. It produced no new output.");
  }, 30_000);

  test("a background command is listed in the frontend's background jobs with its output; the user can stop it there", async () => {
    const w = await scriptedHost();
    // 第一次有输出时当作用户在列表里按了停
    w.shared.stopJobs = true;
    w.shared.script.push(use("u1", "bash", { command: "echo serving; sleep 30", run_in_background: true }), say("started"));
    const s = await w.host.sessions.open();
    await w.send(s, "start it");
    const job = () => w.shared.jobs[0];
    for (let i = 0; i < 50 && !job()?.statuses.some((t) => t.endsWith("(done)")); i++) await Bun.sleep(100);
    expect(job()).toMatchObject({ session: s.id, kind: "shell", title: "bg1 echo serving; sleep 30" });
    expect(job()!.output).toContain("serving");
    expect(job()!.statuses).toEqual(["running", "stopped by you (done)"]);
    // 被停掉的不当作"自己结束了"再报一次；模型下一次请求时知道是用户停的
    expect(w.shared.notes.some((n) => n.includes("bg1"))).toBe(false);
    w.shared.script.push(say("ok"));
    await w.send(s, "and now?");
    expect(w.shared.requests.at(-1)!.messages.map((m) => textOf(m.content)).join("\n")).toContain("The user stopped background shell bg1 (echo serving; sleep 30).");
    // 会话关闭时从列表里去掉
    await w.host.sessions.close();
    expect(job()!.disposed).toBe(true);
  }, 30_000);

  test("in the background jobs, a command the model stopped says stopped, and only the latest finished commands are kept", async () => {
    const w = await scriptedHost();
    w.shared.script.push(
      use("u1", "bash", { command: "sleep 30", run_in_background: true }),
      use("u2", "kill_shell", { id: "bg1" }),
      ...Array.from({ length: 11 }, (_, i) => use(`e${i}`, "bash", { command: `echo ${i}`, run_in_background: true })),
      say("done"),
    );
    const s = await w.host.sessions.open();
    await w.send(s, "go");
    const finished = () => w.shared.jobs.filter((j) => j.statuses.some((t) => t.endsWith("(done)"))).length;
    for (let i = 0; i < 100 && finished() < 12; i++) await Bun.sleep(100);
    expect(w.shared.jobs[0]!.statuses).toEqual(["running", "stopped (done)"]);
    expect(w.shared.jobs[1]!.statuses).toEqual(["running", "exited with code 0 (done)"]);
    // 12 个都结束了，只留最后结束的 10 个
    expect(w.shared.jobs.filter((j) => !j.disposed)).toHaveLength(10);
    await w.host.sessions.close();
  }, 30_000);

  test("/sh runs the user's command without the model and notes the output for the next request", async () => {
    const w = await scriptedHost();
    const s = await w.host.sessions.open();
    const sh = w.host.service<Commands>("commands@1")!.get("sh")!.command;
    const printed: unknown[] = [];
    const live: (string | undefined)[] = [];
    const base = { ui: w.host.service<UI>("ui@1")!, sessions: w.host.sessions, print: (t: Text, o?: { details?: Text }) => void printed.push([shown(t), o?.details === undefined ? o : { details: shown(o.details) }]), progress: (t: string | undefined) => void live.push(t) };
    const c: CommandContext = { ...base, signal: new AbortController().signal };
    await sh.run("echo hi", c);
    // 输出一到就交给前端显示
    expect(live).toEqual(["hi\n"]);
    await sh.run("echo no; echo more; exit 3", c);
    // 用户中途停掉（esc）：已经输出的留下来
    const ac = new AbortController();
    const stopping = sh.run("echo started; sleep 10", { ...base, signal: ac.signal });
    for (let i = 0; i < 50 && !live.some((t) => t?.includes("started")); i++) await Bun.sleep(100);
    ac.abort(new Error("interrupted by user"));
    await stopping;
    // 一行摘要；多行的输出折叠在 details 里
    expect(printed).toEqual([
      ["⎿ hi", undefined],
      ["⎿ exit code 3 · no (+1 lines)", { details: "    no\n    more" }],
      ["⎿ stopped by the user · started", undefined],
    ]);
    expect(await sh.run("  ", c)).toContain("Usage");
    expect(w.shared.requests).toEqual([]);
    w.shared.script.push(say("ok"));
    await w.send(s, "what did it print?");
    expect(w.shared.requests.at(-1)!.messages.map((m) => textOf(m.content)).join("\n")).toContain("[Note from jade] The user ran this shell command themselves (exit code 0):\n$ echo hi\nhi");
  }, 30_000);

  test("/sh in a conversation that has started sends the result as the user's message, so the agent continues", async () => {
    const w = await scriptedHost();
    const s = await w.host.sessions.open();
    w.shared.script.push(say("run npm login first"));
    await w.send(s, "publish it");
    const sh = w.host.service<Commands>("commands@1")!.get("sh")!.command;
    const c: CommandContext = { signal: new AbortController().signal, ui: w.host.service<UI>("ui@1")!, sessions: w.host.sessions, print: () => {} };
    expect(await sh.run("echo logged in; exit 1", c)).toEqual({ prompt: "I ran this shell command myself (exit code 1):\n$ echo logged in; exit 1\nlogged in" });
    // 用户按 esc 停掉的不接着做：只留说明
    const ac = new AbortController();
    const stopping = sh.run("sleep 10", { ...c, signal: ac.signal });
    await Bun.sleep(300);
    ac.abort(new Error("interrupted by user"));
    expect(await stopping).toBeUndefined();
  }, 30_000);
});
