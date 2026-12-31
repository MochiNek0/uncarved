// bash 工具：在工作目录里执行一条 shell 命令。输出边读边通过 ctx.progress 推给宿主。
//
// run_in_background 的命令立即返回一个编号，进程留在后台（开发服务器、watch 等）；
// 用 bash_output 读取它的新输出，kill_shell 停止它。后台进程只属于本进程，宿主退出时调用 shutdown 全部杀掉。

import { existsSync } from "node:fs";
import path from "node:path";
import type { Tool } from "uncarved";
import type { ToolMeta } from "@uncarved/jade-api";
import { runSync, spawn as spawnProc, which, type Proc } from "./sys.ts";
import type { RunCommand, RunResult } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_CHARS = 30_000;
/** 后台进程最多缓存这么多还没读取的输出，超出的丢弃最早的部分 */
const MAX_BUFFER_CHARS = 1_000_000;
/** 后台命令退出后最多再等这么久收完输出：它留下的子进程可能还占着管道 */
const DRAIN_MS = 1000;
/** 超时转到后台的命令，从开始算最多跑这么久：可能是卡住了、在等输入，不能一直占着 */
const MAX_DETACHED_MS = 30 * 60_000;

/** 自己结束了的后台命令 */
export interface Ended {
  id: string;
  command: string;
  exitCode: number | null;
  /** 超时转到后台之后跑满了时限，被停掉的 */
  expired: boolean;
  /** 模型已经从 bash_output、kill_shell 知道它结束了 */
  seen(): boolean;
  /** 还没读的输出。不超过 max 个字符时全部取走；更长时只给末尾一段（more），全部留给 bash_output */
  take(max: number): { text: string; more: boolean };
}

export interface ShellOptions {
  cwd: string;
  /** 默认 JADE_SHELL 环境变量，否则 bash（Windows 上是 Git Bash） */
  shell?: string;
  /** 后台命令自己结束时调用（被 kill_shell、shutdown 停掉的不算） */
  onExit?(bg: Ended): void;
  /** 后台命令自己结束时会告诉模型：写进工具的说明，免得它轮询 */
  notifies?: boolean;
  /** 前台命令超时后转到后台接着跑，不杀掉。只给会话不会马上结束的宿主用 */
  detach?: boolean;
  /** 转到后台的命令从开始算最多跑多久，默认 30 分钟（测试用） */
  maxDetachedMs?: number;
  /** 后台命令启动时调用，返回的 output 收到它的每一段输出，exit 在它结束时调用；killed 表示是被停掉的（kill_shell、shutdown），expired 表示跑满了时限被停掉的 */
  onBackground?(bg: { id: string; command: string }): { output(text: string): void; exit(code: number | null, killed: boolean, expired: boolean): void } | undefined;
}

export interface ShellTools {
  /** bash、bash_output、kill_shell；找不到 shell 时为空 */
  tools: Tool[];
  /** 实际执行的 shell 程序；找不到时为 undefined */
  executable?: string;
  /** 找不到 shell 时的说明，宿主显示给用户 */
  unavailable?: string;
  /** 杀掉所有还在运行的后台进程 */
  shutdown(): void;
  /** 本会话启动过的后台命令 */
  list(): { id: string; command: string; status: string; endedAt?: number }[];
  /** 停掉一个后台命令（连同它启动的进程）；没有这个编号时返回 false */
  kill(id: string): Promise<boolean>;
  /** 宿主和插件自己执行一条命令（不经过模型和审批），找不到 shell 时为 undefined */
  run?: RunCommand;
}

/** 只要 bash 工具时用（测试） */
export function shellTool(opts: ShellOptions): Tool {
  const { tools, unavailable } = shellTools(opts);
  if (!tools[0]) throw new Error(unavailable);
  return tools[0];
}

interface Background {
  id: string;
  command: string;
  proc: Tagged;
  /** 还没被 bash_output 读走的输出 */
  unread: string;
  /** 因超出缓存而丢弃的字符数，下次读取时告诉模型 */
  dropped: number;
  exitCode?: number | null;
  /** 是被停掉的（kill_shell、shutdown），不是自己结束的 */
  killed?: boolean;
  /** 退出的时间（performance 的钟，加上 timeOrigin） */
  endedAt?: number;
  /** 超时转到后台之后跑满了时限，被停掉的 */
  expired?: boolean;
  /** 退出了，输出也收完了 */
  settled?: boolean;
  /** 模型已经知道它结束了 */
  seen?: boolean;
}

export function shellTools(opts: ShellOptions): ShellTools {
  const shell = opts.shell ?? process.env.JADE_SHELL ?? "bash";
  const found = findShell(shell);
  // 找不到 shell 时不提供这几个工具：否则模型每次调用都要用户先批准，执行时才失败，模型还会反复重试
  if (!found) {
    const hint = process.platform === "win32" ? "install Git for Windows, or set JADE_SHELL to the path of a bash executable" : "set JADE_SHELL to the path of a shell";
    return { tools: [], unavailable: `${shell} was not found, so the bash tool is disabled; ${hint}`, shutdown() {}, list: () => [], kill: async () => false };
  }
  const executable = found;
  const env = shellEnv(executable);
  const background = new Map<string, Background>();
  let nextId = 1;

  const spawn = (command: string, cwd = opts.cwd) => launch(executable, env, command, cwd);

  async function startBackground(command: string): Promise<string> {
    const proc = await spawn(command);
    // 输出只进 unread，不另外累积：后台进程可能一直运行
    let append = (_: string) => {};
    const push = (text: string) => append(text);
    const drained = Promise.all([collect(proc.stdout, push, false), collect(proc.stderr, push, false)]);
    const tracked = track(command, proc, drained);
    append = tracked.append;
    return tracked.bg.id;
  }

  /** 把一个在跑的进程登记成后台命令；append 收它之后的输出，drained 在输出收完时 resolve */
  function track(command: string, proc: Tagged, drained: Promise<unknown>, before = ""): { bg: Background; append(text: string): void } {
    const id = `bg${nextId++}`;
    // 读取出错（被停掉时管道断了之类）不能成为没人接的 rejection
    drained.catch(() => {});
    const bg: Background = { id, command, proc, unread: "", dropped: 0 };
    const watcher = opts.onBackground?.({ id, command });
    if (before) watcher?.output(before);
    const append = (text: string) => {
      watcher?.output(text);
      bg.unread += text;
      if (bg.unread.length > MAX_BUFFER_CHARS) {
        const kept = last(bg.unread, MAX_BUFFER_CHARS);
        bg.dropped += bg.unread.length - kept.length;
        bg.unread = kept;
      }
    };
    void bg.proc.exited.then(async (code) => {
      bg.exitCode = code;
      bg.endedAt = performance.timeOrigin + performance.now();
      if (!bg.killed) await Promise.race([drained.catch(() => {}), new Promise((r) => setTimeout(r, DRAIN_MS))]);
      bg.settled = true;
      watcher?.exit(code, bg.killed === true, bg.expired === true);
      if (bg.killed) return;
      opts.onExit?.({
        id,
        command,
        exitCode: code,
        expired: bg.expired === true,
        seen: () => bg.seen === true,
        take(max) {
          const text = bg.unread;
          if (text.length > max) return { text: last(text, max), more: true };
          bg.unread = "";
          return { text, more: false };
        },
      });
    });
    background.set(id, bg);
    return { bg, append };
  }

  const status = (bg: Background) => (bg.exitCode === undefined ? "running" : bg.expired ? "stopped: it ran too long" : `exited with code ${bg.exitCode}`);
  /** 停掉一个还在运行的后台命令，等它退出 */
  const stop = async (bg: Background) => {
    if (bg.exitCode !== undefined) return;
    bg.killed = true;
    killTree(executable, env, bg.proc);
    await bg.proc.exited;
  };

  const maxDetached = opts.maxDetachedMs ?? MAX_DETACHED_MS;

  const bash: Tool & { meta: ToolMeta } = {
    name: "bash",
    meta: { shell: "command" },
    description:
      `Run a shell command with ${shell} -c in the working directory and return its exit code, stdout and stderr. ` +
      `Each call starts a fresh shell: cd and environment variables do not persist. ` +
      (opts.detach
        ? `Waits up to ${DEFAULT_TIMEOUT_MS / 1000}s (timeout_ms, max ${MAX_TIMEOUT_MS / 1000}s); a command still running then is moved to the background and keeps running, up to ${maxDetached / 60_000} minutes in all. `
        : `Default timeout ${DEFAULT_TIMEOUT_MS / 1000}s (timeout_ms, max ${MAX_TIMEOUT_MS / 1000}s). `) +
      `Output beyond ${MAX_OUTPUT_CHARS} characters (stdout and stderr together) keeps only the start and end. ` +
      "Set run_in_background for servers, watchers and other long-running commands: it returns an id at once, " +
      "then read new output with bash_output and stop it with kill_shell. " +
      (opts.notifies ? "You are told when it ends by itself, so do not sleep or poll for it: do other work, or end your turn if there is none, and you continue when it ends. " : "") +
      "Never start interactive programs. Prefer read_file/grep/glob over cat/grep/find.",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" }, timeout_ms: { type: "integer" }, run_in_background: { type: "boolean" } },
      required: ["command"],
      additionalProperties: false,
    },
    effect: "external",
    concurrency: "exclusive",
    idempotent: false,
    async execute(input, { signal, progress }) {
      signal.throwIfAborted();
      const { command, timeout_ms, run_in_background } = input as { command: string; timeout_ms?: number; run_in_background?: boolean };
      if (run_in_background) {
        const id = await startBackground(command);
        return { content: `Started background shell ${id}. Read its output with bash_output, stop it with kill_shell.` };
      }
      const timeout = Math.min(Math.max(timeout_ms ?? DEFAULT_TIMEOUT_MS, 1000), MAX_TIMEOUT_MS);
      const proc = await spawn(command);
      let timedOut = false;
      let exited = false;
      void proc.exited.then(() => (exited = true));
      const killed = giveUp();
      let moveOn = () => {};
      const moved = new Promise<"moved">((resolve) => (moveOn = () => resolve("moved")));
      const timer = setTimeout(() => {
        // shell 已经退出、只是它留下的进程还占着输出的，没有什么可以等的，照旧杀掉
        if (opts.detach && !exited && !signal.aborted) return moveOn();
        timedOut = true;
        killTree(executable, env, proc);
        killed.start();
      }, timeout);
      const kill = () => {
        killTree(executable, env, proc);
        killed.start();
      };
      signal.addEventListener("abort", kill, { once: true });
      // 等进程起来的时候就取消了：不会再有 abort 事件
      if (signal.aborted) kill();
      try {
        const out = emptyOutput();
        const err = emptyOutput();
        /** 转到后台之后，输出归后台命令 */
        let append: ((text: string) => void) | undefined;
        const to = (stream: "stdout" | "stderr") => (text: string) => (append ? append(text) : progress({ kind: "output", stream, text }));
        const drained = Promise.all([collect(proc.stdout, to("stdout"), () => !append, killed.done, out), collect(proc.stderr, to("stderr"), () => !append, killed.done, err)]);
        const ended = Promise.all([Promise.race([proc.exited, killed.done.then(() => null)]), drained]).then(([code]) => code);
        const code = await Promise.race([ended, moved]);
        signal.throwIfAborted();
        if (code === "moved") {
          // 之后不再等它：读取出错不能成为没人接的 rejection
          ended.catch(() => {});
          const [stdout, stderr] = clipStreams(out, err);
          const { bg, append: sink } = track(command, proc, drained, [stdout, stderr].filter(Boolean).join("\n"));
          append = sink;
          const limit = setTimeout(() => {
            if (bg.exitCode !== undefined || bg.killed) return;
            bg.expired = true;
            killTree(executable, env, proc);
          }, Math.max(maxDetached - timeout, 0));
          void proc.exited.then(() => clearTimeout(limit));
          const parts = [
            `Still running after ${timeout}ms, so it was moved to the background as ${bg.id} and keeps running (stopped after ${maxDetached / 60_000} minutes in all). Do not run it again. ` +
              (opts.notifies ? "You are told when it ends by itself; until then do other work, or end your turn if there is none. " : "Read its new output with bash_output. ") +
              "It may still be writing files: do not change the ones it uses. If it hangs or waits for input, stop it with kill_shell.",
          ];
          if (stdout) parts.push(`<stdout>\n${stdout}\n</stdout>`);
          if (stderr) parts.push(`<stderr>\n${stderr}\n</stderr>`);
          return { content: parts.join("\n") };
        }
        const [stdout, stderr] = clipStreams(out, err);
        const parts = [
          timedOut
            ? `Timed out after ${timeout}ms (killed). If it needs longer, raise timeout_ms (max ${MAX_TIMEOUT_MS / 1000}s); for servers and watchers use run_in_background.`
            : `Exit code ${code}`,
        ];
        if (stdout) parts.push(`<stdout>\n${stdout}\n</stdout>`);
        if (stderr) parts.push(`<stderr>\n${stderr}\n</stderr>`);
        return { content: parts.join("\n"), isError: timedOut || code !== 0 };
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", kill);
      }
    },
  };

  const idSchema = {
    type: "object",
    properties: { id: { type: "string", description: "id of the background shell, as given by bash" } },
    required: ["id"],
    additionalProperties: false,
  };
  const find = (id: string) => background.get(id);
  const unknown = (id: string) => ({
    content: `No background shell ${id}${background.size ? `; known: ${[...background.keys()].join(", ")}` : ""}`,
    isError: true,
  });

  const bashOutput: Tool = {
    name: "bash_output",
    description:
      "Return the output a background shell (started with bash run_in_background, or moved there when it ran too long) has produced since the last bash_output call, " +
      "and whether it is still running. stdout and stderr are interleaved.",
    inputSchema: idSchema,
    effect: "read",
    concurrency: "safe",
    // 读走的输出不会再出现
    idempotent: false,
    async execute(input) {
      const { id } = input as { id: string };
      const bg = find(id);
      if (!bg) return unknown(id);
      const { unread, dropped } = bg;
      bg.unread = "";
      bg.dropped = 0;
      if (bg.settled) bg.seen = true;
      const title = bg.command.split("\n")[0]!;
      const head = `${id} (${title.length > 100 ? title.slice(0, 100) + "…" : title}): ${status(bg)}`;
      const note = dropped > 0 ? `\n(${dropped} earlier characters were dropped)` : "";
      return { content: unread ? `${head}${note}\n<output>\n${clip(unread)}\n</output>` : `${head}${note}\n(no new output)` };
    },
  };

  const killShell: Tool = {
    name: "kill_shell",
    description: "Stop a background shell, together with the processes it started.",
    inputSchema: idSchema,
    // 只能停掉本会话自己启动、已经批准过的进程
    effect: "read",
    concurrency: "exclusive",
    idempotent: true,
    async execute(input) {
      const { id } = input as { id: string };
      const bg = find(id);
      if (!bg) return unknown(id);
      await stop(bg);
      bg.seen = true;
      return { content: `${id} stopped (${status(bg)})` };
    },
  };

  const run: RunCommand = (command, opts) => capture(executable, env, command, opts);

  return {
    tools: [bash, bashOutput, killShell],
    executable,
    run,
    shutdown() {
      for (const bg of background.values()) {
        if (bg.exitCode !== undefined) continue;
        bg.killed = true;
        killTree(executable, env, bg.proc);
      }
    },
    list: () => [...background.values()].map((bg) => ({ id: bg.id, command: bg.command, status: status(bg), ...(bg.endedAt !== undefined ? { endedAt: bg.endedAt } : {}) })),
    async kill(id) {
      const bg = background.get(id);
      if (!bg) return false;
      await stop(bg);
      return true;
    },
  };
}

/**
 * 执行一条命令并把输出收下来（不经过模型、不推进度）；超时或中止时连同子进程一起杀掉。
 * 后台命令和别的插件（`shell@1`，例如 jade/checks）都用它
 */
export async function capture(executable: string, env: NodeJS.ProcessEnv | undefined, command: string, opts: { cwd?: string; timeoutMs: number; signal?: AbortSignal; onOutput?: (text: string) => void }): Promise<RunResult> {
  opts.signal?.throwIfAborted();
  const proc = await launch(executable, env, command, opts.cwd);
  // 输出一到就推给调用方（用户自己执行的命令要边跑边看）；它出错不影响命令
  const onOutput = (text: string) => {
    try {
      opts.onOutput?.(text);
    } catch {
      // 调用方的错
    }
  };
  let timedOut = false;
  const killed = giveUp();
  const kill = () => {
    killTree(executable, env, proc);
    killed.start();
  };
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, opts.timeoutMs);
  opts.signal?.addEventListener("abort", kill, { once: true });
  // 等进程起来的时候就取消了：不会再有 abort 事件
  if (opts.signal?.aborted) kill();
  try {
    const [out, err, code] = await Promise.all([
      collect(proc.stdout, onOutput, true, killed.done),
      collect(proc.stderr, onOutput, true, killed.done),
      Promise.race([proc.exited, killed.done.then(() => null)]),
    ]);
    opts.signal?.throwIfAborted();
    const [stdout, stderr] = clipStreams(out, err);
    return { code: timedOut ? null : code, output: [stdout, stderr].filter(Boolean).join("\n"), timedOut };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", kill);
  }
}

/** ctx.progress 推送的内容 */
export interface ShellProgress {
  kind: "output";
  stream: "stdout" | "stderr";
  text: string;
}

/**
 * 找到要执行的 shell 程序，找不到返回 undefined。
 *
 * Windows 上 Git for Windows 安装时默认只把 Git\cmd 加进 PATH，PATH 里通常找不到 bash，
 * 所以 bash、sh 还要从 git.exe 的位置和常见安装目录找 Git 的安装目录。
 * Git 的 bin\bash.exe、bin\sh.exe 只是启动器，真正的 shell 是它启动的 usr\bin 下的同名程序；
 * killTree 按 WINPID 找 msys 进程，用启动器的 pid 找不到，所以直接用 usr\bin 下的。
 * Git Bash 优先于 PATH 里别的 bash（例如 System32\bash.exe 是 WSL 的启动器，看不到 Windows 路径）
 */
export function findShell(shell: string): string | undefined {
  const found = which(shell);
  if (process.platform !== "win32") return found;
  const name = /^(bash|sh)(\.exe)?$/i.exec(shell)?.[1]?.toLowerCase();
  if (!name) return found;
  const inGit = (root: string) => {
    const real = path.join(root, "usr", "bin", `${name}.exe`);
    return existsSync(real) ? real : undefined;
  };
  const m = /^(.*\\Git)\\(usr\\)?bin\\(bash|sh)\.exe$/i.exec(found ?? "");
  if (m) return inGit(m[1]!) ?? found;
  // git.exe 在 Git\cmd、Git\bin 或 Git\mingw64\bin 下
  const git = which("git");
  const roots = git ? [path.dirname(path.dirname(git)), path.dirname(path.dirname(path.dirname(git)))] : [];
  for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs")]) {
    if (base) roots.push(path.join(base, "Git"));
  }
  for (const root of roots) {
    const real = inGit(root);
    if (real) return real;
  }
  return found;
}

/**
 * 直接执行 Git 的 usr\bin\bash.exe 时没有经过 bin\bash.exe 启动器，启动器会把 /usr/bin、/mingw64/bin 加进 PATH；
 * 不补上的话 PATH 里只有 Windows 的目录，cat、grep、head、sed 都找不到，find 还会变成 Windows 的 find.exe。
 * 不是 Git Bash 时返回 undefined，继承当前环境
 */
export function shellEnv(executable: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv | undefined {
  if (process.platform !== "win32") return undefined;
  const m = /^(.*\\Git)\\usr\\bin\\(bash|sh)\.exe$/i.exec(executable);
  if (!m) return undefined;
  const root = m[1]!;
  // Windows 的环境变量名不分大小写，展开成普通对象后要沿用原来的键名（通常是 Path），否则会同时出现 Path 和 PATH
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const dirs = [path.join(root, "usr", "bin"), path.join(root, "mingw64", "bin")];
  return { ...env, [key]: [...dirs, env[key]].filter(Boolean).join(path.delimiter) };
}

/** 启动的命令和它的标记（killTree 用） */
type Tagged = Proc & { tag: string };

/** 标记用的环境变量：命令启动的进程都继承它，killTree 在 Windows 上靠它把它们找出来 */
const TAG = "JADE_SHELL_TAG";
let launched = 0;

/** 启动 shell 执行一条命令 */
async function launch(executable: string, env: NodeJS.ProcessEnv | undefined, command: string, cwd: string | undefined): Promise<Tagged> {
  const tag = `${process.pid}-${Date.now().toString(36)}-${++launched}`;
  const proc = await spawnProc([executable, "-c", command], {
    cwd,
    env: process.platform === "win32" ? { ...(env ?? process.env), [TAG]: tag } : env,
    // 自成进程组，超时/中断时能连同子进程一起杀掉
    detached: process.platform !== "win32",
  });
  return Object.assign(proc, { tag });
}

/**
 * 只杀 shell 本身不够：它启动的子进程还占着 stdout/stderr 管道，读取会一直等到它们退出。
 * POSIX 上杀整个进程组。Windows 上 Git Bash（msys）模拟 fork，Windows 进程树里看不到父子关系；
 * 按 WINPID 找也不行：msys 的 exec（bash -c "npm login" 直接换成 npm 那个脚本）会换一个 Windows 进程，
 * 我们手里的 pid 只剩一个空壳。所以启动时在环境变量里放一个标记，这里在 msys 的 /proc 里把带标记的进程
 * 找出来，连同它们的进程组（里面有 node 这类不是 msys 的子进程）一起杀掉
 */
function killTree(shell: string, env: NodeJS.ProcessEnv | undefined, proc: Tagged) {
  try {
    if (process.platform !== "win32") return process.kill(-proc.pid, "SIGKILL");
    // 整条变量都要相同（-z 按 NUL 分行）：…-1 不能把 …-10 也算进去。
    // 只起一次 grep，其余用 shell 自己的 read：msys 起一个进程要几十毫秒，每个进程各起几个的话事件循环要停住好几秒
    const script =
      `tagged=" $(grep -lazs "^${TAG}=${proc.tag}$" /proc/[0-9]*/environ | tr '\\n' ' ')"; ` +
      `for d in /proc/[0-9]*; do w=; g=; { read -r w < "$d/winpid"; read -r g < "$d/pgid"; } 2>/dev/null; ` +
      `case "$tagged" in *" $d/environ "*) ;; *) [ "$w" = "${proc.pid}" ] || continue ;; esac; ` +
      `kill -9 -- "-$g" "\${d#/proc/}" 2>/dev/null; done`;
    // 先按 Windows 的进程树杀：cmd、node 这类不是 msys 的进程启动的子进程只有这里找得到，先杀掉它们的父进程就找不到了
    runSync(["taskkill", "/T", "/F", "/PID", String(proc.pid)]);
    try {
      // 用没有标记的环境变量跑，免得它把自己也算进去
      runSync([shell, "-c", script], { env });
    } catch {
      // 不是 msys/cygwin 的 shell
    }
  } catch {
    // 已经退出
  }
}

/** 杀掉之后最多再等这么久就不等了：没杀干净的进程还占着输出管道时，读取永远等不到结束，这一轮（和整个界面）就卡在那里 */
const KILL_GRACE_MS = 2000;

/** start 之后过 KILL_GRACE_MS，done 就 resolve；不 start 永远不 resolve */
function giveUp(): { start(): void; done: Promise<void> } {
  let start = () => {};
  const done = new Promise<void>((resolve) => {
    start = () => void setTimeout(resolve, KILL_GRACE_MS);
  });
  return { start, done };
}

/** 读到的输出：total 不超过 MAX_OUTPUT_CHARS 时 head + tail 就是全部，否则 head 是开头一半、tail 至少是结尾一半 */
interface Collected {
  head: string;
  tail: string;
  total: number;
}

const emptyOutput = (): Collected => ({ head: "", tail: "", total: 0 });

/**
 * 边读边截，输出再多也只占几倍 MAX_OUTPUT_CHARS 的内存；最后截成多长由 clipStreams 按 stdout、stderr 合计决定。
 * keep 为 false（或返回 false）时只推给 onChunk，不累积。累积在 into 里，没读完时也能看到已经读到的
 */
async function collect(stream: AsyncIterable<Uint8Array>, onChunk: (text: string) => void, keep: boolean | (() => boolean) = true, stop?: Promise<void>, into = emptyOutput()): Promise<Collected> {
  const half = MAX_OUTPUT_CHARS / 2;
  const decoder = new TextDecoder();
  const add = (text: string) => {
    onChunk(text);
    if (!(typeof keep === "function" ? keep() : keep)) return;
    into.total += text.length;
    if (into.head.length < half) {
      const n = half - into.head.length;
      into.head += text.slice(0, n);
      text = text.slice(n);
    }
    into.tail += text;
    // 攒到两倍再截，不用每块都复制
    if (into.tail.length > 2 * half) into.tail = into.tail.slice(-half);
  };
  // stop：不再等（进程杀掉之后管道还被别的进程占着），返回已经读到的
  const it = stream[Symbol.asyncIterator]();
  const stopped = stop?.then(() => undefined);
  for (;;) {
    const r = await (stopped ? Promise.race([it.next(), stopped]) : it.next());
    if (!r) {
      void Promise.resolve(it.return?.()).catch(() => {});
      break;
    }
    if (r.done) break;
    const text = decoder.decode(r.value, { stream: true });
    if (text) add(text);
  }
  const rest = decoder.decode();
  if (rest) add(rest);
  return into;
}

/** 开头、结尾最多 n 个字符。emoji 之类占两个，不从中间切开：剩下的半个不是合法的文字，有的模型服务会拒绝整个请求 */
const first = (s: string, n: number) => s.slice(0, n).replace(/[\ud800-\udbff]$/, "");
const last = (s: string, n: number) => (n > 0 ? s.slice(-n).replace(/^[\udc00-\udfff]/, "") : "");

/** 截到最多 limit 个字符：保留开头和结尾各一半，中间截掉 */
function clipCollected(c: Collected, limit: number): string {
  const full = c.total <= MAX_OUTPUT_CHARS ? c.head + c.tail : undefined;
  if (c.total <= limit) return full!.trimEnd();
  const half = Math.floor(limit / 2);
  const head = first(full ?? c.head, half);
  const tail = last(full ?? c.tail, half);
  return `${head}\n… (${c.total - head.length - tail.length} characters omitted) …\n${tail}`.trimEnd();
}

/** stdout、stderr 合计最多 MAX_OUTPUT_CHARS：短的那路最多占一半，剩下的都给另一路 */
function clipStreams(out: Collected, err: Collected): [string, string] {
  const small = Math.min(out.total, err.total, MAX_OUTPUT_CHARS / 2);
  const outLimit = out.total <= err.total ? small : MAX_OUTPUT_CHARS - small;
  return [clipCollected(out, outLimit), clipCollected(err, MAX_OUTPUT_CHARS - outLimit)];
}

/** 保留开头和结尾，中间截掉 */
function clip(s: string): string {
  if (s.length <= MAX_OUTPUT_CHARS) return s.trimEnd();
  const head = first(s, MAX_OUTPUT_CHARS / 2);
  const tail = last(s, MAX_OUTPUT_CHARS / 2);
  return `${head}\n… (${s.length - head.length - tail.length} characters omitted) …\n${tail}`.trimEnd();
}
