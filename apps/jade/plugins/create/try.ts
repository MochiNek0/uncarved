// 试运行：另起一个 jade，JADE_HOME 是临时目录，里面只有要试的插件（链接过去，不复制）和 try/ 下的两个插件：
// 假模型、按步骤执行的前端。自带插件照常加载。所以碰不到用户的配置、密钥、会话，也不花模型的钱。
// 插件的代码仍以用户的账号运行：隔离的是 jade 的数据，不是权限。

import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Manifest } from "./check.ts";
import type { Job, Report, Step } from "./try/run/index.ts";

export type { Report, Step } from "./try/run/index.ts";

const BOOT_MS = 60_000;
const STEP_MS = 30_000;
const WEB_MS = 30_000;
const TAIL = 4000;

/** 和正在运行的是同一个 jade：同一个 node、同一个入口，不找 PATH 里的（同 jade/webui） */
export interface JadeCommand {
  command: string;
  args: string[];
}

export function thisJade(): JadeCommand | undefined {
  const entry = process.argv[1];
  return entry ? { command: process.execPath, args: [...process.execArgv, entry] } : undefined;
}

const TRY_DIR = fileURLToPath(new URL("./try/", import.meta.url));
const link = (from: string, to: string) => symlink(from, to, process.platform === "win32" ? "junction" : "dir");

interface Home {
  home: string;
  cwd: string;
  dispose(): Promise<void>;
}

async function makeHome(dir: string, manifest: Manifest, config: Record<string, unknown> | undefined, cwd: string | undefined, web: boolean): Promise<Home> {
  const home = await mkdtemp(path.join(os.tmpdir(), "jade-try-"));
  const plugins = path.join(home, "plugins");
  const links: string[] = [];
  const dispose = async () => {
    // 先去掉链接再删目录：绝不能顺着它删到用户的插件
    for (const l of links) await unlink(l).catch(() => {});
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  };
  try {
    await Promise.all([mkdir(plugins), mkdir(path.join(home, "cwd"))]);
    const add = async (name: string, from: string) => {
      const to = path.join(plugins, name);
      await link(from, to);
      links.push(to);
    };
    await add("plugin", dir);
    // 插件自己提供模型服务时不放假模型：两个同层的提供者会都不加载
    if (!(Array.isArray(manifest.provides) && manifest.provides.some((s) => /^(provider|models)@/.test(s)))) await add("try-model", path.join(TRY_DIR, "model"));
    if (!web) await add("try-run", path.join(TRY_DIR, "run"));
    await writeFile(path.join(home, "config.json"), JSON.stringify({ ...(config ? { [manifest.id]: config } : {}), "jade/approval": { mode: "yolo" } }));
    return { home, cwd: cwd ?? path.join(home, "cwd"), dispose };
  } catch (e) {
    await dispose();
    throw e;
  }
}

/** 连同它起的进程（Python 插件、步骤里的命令）一起结束：它们还拿着输出管道，留着就等不到 close，临时目录也删不掉 */
function killTree(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill("SIGKILL"));
  else {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

const start = (jade: JadeCommand, args: string[], h: Home): ChildProcess =>
  spawn(jade.command, [...jade.args, ...args], {
    cwd: h.cwd,
    env: { ...process.env, JADE_HOME: h.home, JADE_UPDATE_CHECK: "off", JADE_AUTO_UPDATE: "off" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    // 自成一个进程组，killTree 才能一起结束
    detached: process.platform !== "win32",
  });

export interface TryOptions {
  jade: JadeCommand;
  dir: string;
  manifest: Manifest;
  steps: Step[];
  config?: Record<string, unknown>;
  answers?: string[];
  cwd?: string;
  signal: AbortSignal;
}

export interface Tried {
  report?: Report;
  /** 进程打印的东西（末尾一段） */
  output: string;
  /** 没做完的原因 */
  failure?: string;
}

export async function tryPlugin(o: TryOptions): Promise<Tried> {
  const h = await makeHome(o.dir, o.manifest, o.config, o.cwd, false);
  try {
    const job: Job = { id: o.manifest.id, steps: o.steps, answers: o.answers ?? [], stepMs: STEP_MS };
    await writeFile(path.join(h.home, "try.json"), JSON.stringify(job));
    const child = start(o.jade, ["--try-plugin"], h);
    let output = "";
    const keep = (d: Buffer) => void (output = (output + d.toString("utf8")).slice(-TAIL));
    child.stdout!.on("data", keep);
    child.stderr!.on("data", keep);
    child.stdin!.on("error", () => {});
    child.stdin!.end();
    const limit = AbortSignal.timeout(BOOT_MS + o.steps.length * STEP_MS);
    const stop = AbortSignal.any([o.signal, limit]);
    const code = await new Promise<number | string | null>((resolve) => {
      const kill = () => killTree(child);
      stop.addEventListener("abort", kill, { once: true });
      if (stop.aborted) kill();
      child.once("error", (e) => resolve(e.message));
      child.once("close", (c) => {
        stop.removeEventListener("abort", kill);
        resolve(c);
      });
    });
    o.signal.throwIfAborted();
    const report = await readFile(path.join(h.home, "result.json"), "utf8").then((t) => JSON.parse(t) as Report, () => undefined);
    const failure = limit.aborted ? "jade did not finish in time and was stopped" : typeof code === "string" ? `could not start jade: ${code}` : code !== 0 ? `jade exited with code ${code}` : report && report.state === "active" && report.steps.length < o.steps.length ? "jade ended before all steps were done" : undefined;
    return { ...(report ? { report } : {}), output, ...(failure ? { failure } : {}) };
  } finally {
    await h.dispose();
  }
}

export interface Page {
  url: string;
  close(): Promise<void>;
}

/** 起一个 jade --web 给人（截图工具、用户）看插件的界面；用完要 close */
export async function openPage(o: Pick<TryOptions, "jade" | "dir" | "manifest" | "config" | "cwd" | "signal">): Promise<Page> {
  const h = await makeHome(o.dir, o.manifest, o.config, o.cwd, true);
  const child = start(o.jade, ["--web", "--no-open", "--port", "0", h.cwd], h);
  const exited = new Promise<void>((r) => {
    child.once("close", () => r());
    child.once("error", () => r());
  });
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      // 关掉 stdin 它自己收尾（连同各工作区的子进程）；不听话再结束它
      child.stdin!.end();
      const timer = setTimeout(() => killTree(child), 5000);
      await exited;
      clearTimeout(timer);
      await h.dispose();
    })());
  child.stdin!.on("error", () => {});
  let errors = "";
  child.stderr!.on("data", (d: Buffer) => void (errors = (errors + d.toString("utf8")).slice(-TAIL)));
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const stop = AbortSignal.any([o.signal, AbortSignal.timeout(WEB_MS)]);
      const late = () => reject(new Error("jade --web did not start in time"));
      stop.addEventListener("abort", late, { once: true });
      if (stop.aborted) late();
      void exited.then(() => reject(new Error(`jade --web ended early${errors ? `:\n${errors}` : ""}`)));
      createInterface({ input: child.stdout! }).on("line", (line) => {
        try {
          const { url } = JSON.parse(line) as { url?: unknown };
          if (typeof url === "string") resolve(url);
        } catch {
          // 插件往 stdout 打印的东西
        }
      });
    });
    return { url, close };
  } catch (e) {
    await close();
    throw e;
  }
}

/** 用正在运行的 jade 装插件：和 jade plugins add 是同一套代码（装依赖、记安装记录） */
export async function installPlugin(o: { jade: JadeCommand; home: string; dir: string; force: boolean; signal: AbortSignal }): Promise<{ ok: boolean; text: string }> {
  const child = spawn(o.jade.command, [...o.jade.args, "plugins", "add", o.dir, ...(o.force ? ["--force"] : [])], {
    env: { ...process.env, JADE_HOME: o.home },
    stdio: ["ignore", "pipe", "pipe"],
    signal: o.signal,
    windowsHide: true,
  });
  let text = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (d: Buffer) => void (text += d.toString("utf8")));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  return { ok: code === 0, text: text.trim().slice(-TAIL) };
}
