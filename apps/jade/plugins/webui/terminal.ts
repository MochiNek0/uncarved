// 终端：jade --web 的进程里用 node-pty 起伪终端（Windows 上是 ConPTY；macOS、Linux 上用 Bun 跑时是 Bun 自己的），经 /ws/term 接到界面现有的终端接口（web.md 4.6）。
// 照 dsh 的做法：node-pty 放在 optionalDependencies 里、按需加载；装不上时 shells() 返回空，界面不显示"新建终端"，别的照常。

import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

export interface ShellInfo {
  id: string;
  label: string;
}

interface ShellCmd {
  info: ShellInfo;
  program: string;
  args: string[];
}

/** node-pty 的 IPty 里这里用到的部分（不 import node-pty 的类型：optional 依赖没装时也要能编译） */
interface PtyProcess {
  onData(cb: (data: string | Buffer) => void): { dispose(): void };
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  /** Unix 上默认 SIGHUP；Windows 上不认信号（传了会抛错） */
  kill(signal?: string): void;
  pause(): void;
  resume(): void;
}

interface PtyModule {
  spawn(
    file: string,
    args: string[],
    options: { name?: string; cols: number; rows: number; cwd: string; env: Record<string, string | undefined> },
  ): PtyProcess;
}

const require = createRequire(import.meta.url);
let ptyModule: PtyModule | null | undefined;

/** Bun 自己的伪终端，或者按需加载 node-pty；没装、原生模块起不来时返回 null */
function loadPty(): PtyModule | null {
  if (ptyModule !== undefined) return ptyModule;
  ptyModule = bunPty();
  if (ptyModule) return ptyModule;
  try {
    const mod = require("node-pty") as Partial<PtyModule> & { default?: Partial<PtyModule> };
    const api = mod.spawn ? mod : mod.default;
    ptyModule = typeof api?.spawn === "function" ? (api as PtyModule) : null;
  } catch {
    ptyModule = null;
  }
  return ptyModule;
}

/** Bun.spawn 的 terminal 选项里这里用到的部分（用 Node 编译，没有 Bun 的类型） */
interface BunPty {
  Terminal?: unknown;
  spawn(
    cmd: string[],
    options: {
      cwd: string;
      env: Record<string, string | undefined>;
      terminal: { name: string; cols: number; rows: number; data(t: unknown, d: Uint8Array): void; exit(): void };
    },
  ): {
    terminal: { write(data: string): void; resize(cols: number, rows: number): void; close(): void };
    exited: Promise<number>;
    kill(signal?: string): void;
  };
}

/** 停住时最多攒这么多输出，再多就丢最早的 */
const HELD_BYTES = 4 * 1024 * 1024;
/** 丢了的地方写上这一行：先中止停在一半的转义序列（CAN），颜色、字符集还原 */
const DROPPED = Buffer.from("\x18\x1b[0m\x0f\r\n[jade: output dropped, the connection was too slow]\r\n");

/** 前面的丢了，从哪里接着显示：下一行开头，或者下一个转义序列；都没有时从一个完整的字开始 */
function cleanStart(b: Buffer): Buffer {
  for (let i = 0; i < b.length; i++) {
    if (b[i] === 0x0a) return b.subarray(i + 1);
    if (b[i] === 0x1b) return b.subarray(i);
  }
  let i = 0;
  while (i < b.length && (b[i]! & 0xc0) === 0x80) i++;
  return b.subarray(i);
}
/** shell 退出后等剩下的输出这么久 */
const DRAIN_MS = 200;

/** Bun 自己的伪终端，接口同 node-pty。Bun 下 node-pty（Unix）刚起来就把 pty 关了，shell 收到 SIGHUP 退出 */
function bunPty(): PtyModule | undefined {
  const bun = (globalThis as { Bun?: BunPty }).Bun;
  if (process.platform === "win32" || typeof bun?.Terminal !== "function") return undefined;
  return {
    spawn(file, args, { name = "xterm-256color", cols, rows, cwd, env }) {
      let onData: ((d: Buffer) => void) | undefined;
      let onExit: ((e: { exitCode: number }) => void) | undefined;
      // Bun 的终端不能停下不读：停住时先攒着；攒太多就丢最早的，免得刷屏的程序把内存占满
      let paused = false;
      let held: Buffer[] = [];
      let size = 0;
      let dropped = false;
      const flush = () => {
        const all = held;
        if (dropped && all[0]) all.splice(0, 1, DROPPED, cleanStart(all[0]));
        held = [];
        size = 0;
        dropped = false;
        for (const d of all) onData?.(d);
      };
      let ended!: () => void;
      const eof = new Promise<void>((r) => (ended = r));
      const child = bun.spawn([file, ...args], {
        cwd,
        env,
        terminal: {
          name,
          cols,
          rows,
          data(_, d) {
            const b = Buffer.from(d);
            if (!paused && onData) return onData(b);
            held.push(b);
            size += b.length;
            while (size > HELD_BYTES && held.length > 1) {
              size -= held.shift()!.length;
              dropped = true;
            }
          },
          exit: () => ended(),
        },
      });
      void child.exited.then(async (exitCode) => {
        await Promise.race([eof, new Promise((r) => setTimeout(r, DRAIN_MS))]);
        flush();
        onExit?.({ exitCode });
        child.terminal.close();
      });
      return {
        onData(cb) {
          onData = cb;
          if (!paused) flush();
          return { dispose: () => void (onData = undefined) };
        },
        onExit(cb) {
          onExit = cb;
          return { dispose: () => void (onExit = undefined) };
        },
        write: (data) => child.terminal.write(data),
        resize: (c, r) => child.terminal.resize(c, r),
        kill: (signal = "SIGHUP") => child.kill(signal),
        pause: () => void (paused = true),
        resume() {
          paused = false;
          flush();
        },
      };
    },
  };
}

/** PATH 里的目录；Windows 上一项可能整个加了引号（"C:\Program Files\x"），去掉 */
const pathDirs = (): string[] =>
  (process.env.PATH ?? process.env.Path ?? "")
    .split(path.delimiter)
    .map((d) => (process.platform === "win32" ? d.trim().replace(/^"(.*)"$/, "$1") : d))
    .filter(Boolean);

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** 在 PATH 里找一个程序（Windows 上按 PATHEXT 补扩展名，名字本来带着其中一个扩展名时先试原名；带路径分隔符时只检查那个文件） */
function findExe(name: string, dirs = pathDirs()): string | undefined {
  if (path.isAbsolute(name) || name.includes("/") || name.includes("\\")) return isFile(name) ? name : undefined;
  let list = [""];
  if (process.platform === "win32") {
    const exts = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
    const lower = name.toLowerCase();
    list = exts.some((e) => lower.endsWith(e.toLowerCase())) ? ["", ...exts] : exts;
  }
  for (const dir of dirs) {
    for (const ext of list) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/** Git for Windows 的 bash：从 PATH 里的 git.exe 往上找（…\Git\cmd\git.exe → …\Git\bin\bash.exe），再找常见的安装位置。不用 System32 里的 bash.exe（那是 WSL） */
function gitBash(dirs: string[]): string | undefined {
  const git = findExe("git.exe", dirs);
  if (git) {
    let dir = path.dirname(git);
    for (let i = 0; i < 3; i++) {
      const candidate = path.join(dir, "bin", "bash.exe");
      if (existsSync(candidate)) return candidate;
      dir = path.dirname(dir);
    }
  }
  const installed = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe"),
    process.env.ProgramW6432 && path.join(process.env.ProgramW6432, "Git", "bin", "bash.exe"),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"),
  ];
  return installed.find((p): p is string => Boolean(p) && existsSync(p!));
}

/** 能起的 shell，第一个是默认的（和以前壳里 panel.rs 的列表一样） */
function findShells(): ShellCmd[] {
  const out: ShellCmd[] = [];
  const add = (id: string, label: string, program: string, args: string[]) => out.push({ info: { id, label }, program, args });
  if (process.platform === "win32") {
    const system = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    const dirs = pathDirs();
    const ps = path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
    if (existsSync(ps)) add("powershell", "PowerShell", ps, ["-NoLogo"]);
    const pwsh = findExe("pwsh.exe", dirs);
    if (pwsh) add("pwsh", "PowerShell 7", pwsh, ["-NoLogo"]);
    add("cmd", "Command Prompt", process.env.ComSpec ?? path.join(system, "cmd.exe"), []);
    const bash = gitBash(dirs);
    if (bash) add("gitbash", "Git Bash", bash, ["--login", "-i"]);
  } else {
    const sh = process.env.SHELL && existsSync(process.env.SHELL) ? process.env.SHELL : "/bin/sh";
    add("login", path.basename(sh), sh, ["-l"]);
  }
  return out;
}

/** 能起的 shell；node-pty 不可用时是空列表 */
export function listShells(): ShellInfo[] {
  if (!loadPty()) return [];
  return findShells().map((s) => s.info);
}

export interface TerminalSink {
  data(data: string): void;
  exit(code: number | null): void;
}

export interface TerminalHandle {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  close(): void;
}

export type OpenedTerminal = { ok: true; term: TerminalHandle } | { ok: false; error: string };

/** close() 之后这么久 shell 还没退出（忽略了 SIGHUP）就 SIGKILL */
const KILL_MS = 3000;

/** 终端大小：至少 10×2（太小 xterm 会出问题），封个上限，免得异常请求把 pty 撑爆 */
const clampCols = (n: number): number => Math.max(10, Math.min(1000, Math.floor(Number.isFinite(n) ? n : 80)));
const clampRows = (n: number): number => Math.max(2, Math.min(500, Math.floor(Number.isFinite(n) ? n : 24)));

/** 在 cwd 起一个终端：shell 是 listShells 里的 id */
export function openTerminal(opts: { cwd: string; shell: string; cols: number; rows: number }, on: TerminalSink): OpenedTerminal {
  const pty = loadPty();
  if (!pty) return { ok: false, error: "terminals are not available (node-pty is not installed)" };
  const sh = findShells().find((s) => s.info.id === opts.shell);
  if (!sh) return { ok: false, error: `no shell ${opts.shell}` };
  let child: PtyProcess;
  try {
    child = pty.spawn(sh.program, sh.args, {
      name: "xterm-256color",
      cols: clampCols(opts.cols),
      rows: clampRows(opts.rows),
      cwd: opts.cwd,
      env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", CHERE_INVOKING: "1" },
    });
  } catch (e) {
    return { ok: false, error: `cannot start ${sh.program}: ${e instanceof Error ? e.message : String(e)}` };
  }
  let exited = false;
  /**
   * 已经 close() 了：之后的写、改大小、再 close 都不再交给 node-pty。Windows 上对已经结束的 ConPTY 再 resize、kill，
   * node 会直接以非 0 退出（没有异常可接），而 close 之后、onExit 之前还会有输出进来，调用方可能照常再调
   */
  let closed = false;
  let dataSub: { dispose(): void } | undefined;
  let exitSub: { dispose(): void } | undefined;
  // Unix 上 node-pty 已经按 utf8 解成字符串；Windows 上给的是 Buffer，按 utf8 流式解码（一个汉字可能拆在两次读里）
  const decoder = new StringDecoder("utf8");
  dataSub = child.onData((data) => {
    if (exited) return;
    const text = typeof data === "string" ? data : decoder.write(data);
    if (text) on.data(text);
  });
  exitSub = child.onExit(({ exitCode }) => {
    if (exited) return;
    exited = true;
    dataSub?.dispose();
    exitSub?.dispose();
    const rest = decoder.end();
    if (rest) on.data(rest);
    on.exit(exitCode ?? null);
  });
  return {
    ok: true,
    term: {
      write(data) {
        if (exited || closed) return;
        try {
          child.write(data);
        } catch {}
      },
      resize(cols, rows) {
        if (exited || closed) return;
        try {
          child.resize(clampCols(cols), clampRows(rows));
        } catch {}
      },
      pause() {
        if (exited || closed) return;
        try {
          child.pause();
        } catch {}
      },
      resume() {
        if (exited || closed) return;
        try {
          child.resume();
        } catch {}
      },
      close() {
        if (exited || closed) return;
        closed = true;
        try {
          child.kill();
        } catch {}
        // Windows 上 kill 是直接结束 ConPTY 里的进程，没有信号可升级
        if (process.platform === "win32") return;
        const timer = setTimeout(() => {
          if (exited) return;
          try {
            child.kill("SIGKILL");
          } catch {}
        }, KILL_MS);
        timer.unref?.();
      },
    },
  };
}
