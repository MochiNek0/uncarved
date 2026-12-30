// 没有 Microsoft Office 和 WPS 时用 LibreOffice：找装好的；Windows 上没有时，用户同意了可以下载一份只给 jade 用的
// （放在 $JADE_HOME/libreoffice，只解开、不安装：不用管理员权限，不改文件的默认程序）。

import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const VERSION = "26.8.4";
const FILE = `LibreOffice_${VERSION}_Win_x86-64.msi`;
/** 新版本出来一段时间后，旧的从 stable 移到 archive */
const URLS = [
  `https://download.documentfoundation.org/libreoffice/stable/${VERSION}/win/x86_64/${FILE}`,
  `https://downloadarchive.documentfoundation.org/libreoffice/old/${VERSION}/win/x86_64/${FILE}`,
];
const SHA256 = "ee44cbdb322e78eb730ccc4f6a3363443f71918b8ac7970dd3297a44da4588db";
const SIZE = 376_360_960;
export const DOWNLOAD_MB = Math.round(SIZE / 1e6);
/** 解开后的大小 */
export const DISK_MB = 1600;

const homeDir = (home: string) => path.join(home, "libreoffice");
export const installable = process.platform === "win32" && process.arch === "x64";

/** 装好的 LibreOffice；没有时 undefined */
export function findLibre(home: string): string | undefined {
  const env = process.env;
  const win = process.platform === "win32";
  const roots = win
    ? [homeDir(home), ...[env.ProgramFiles, env["ProgramFiles(x86)"]].filter((r): r is string => !!r).map((r) => path.join(r, "LibreOffice"))].map((r) => path.join(r, "program"))
    : ["/Applications/LibreOffice.app/Contents/MacOS", ...(env.PATH ?? "").split(path.delimiter).filter(Boolean), "/usr/lib/libreoffice/program", "/opt/libreoffice/program"];
  // Windows 上用 .com：它等转换完，退出码也对
  return roots.map((r) => path.join(r, win ? "soffice.com" : "soffice")).find((f) => existsSync(f));
}

/** 转成 to（pdf、docx、xlsx、pptx），返回结果的路径。profile 是单独的配置目录：不碰用户自己开着的 LibreOffice */
export async function convertWithLibre(exe: string, o: { file: string; to: string; out: string; profile: string; timeoutMs: number }, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const args = ["--headless", "--norestore", "--nologo", "--nodefault", `-env:UserInstallation=${pathToFileURL(o.profile).href}`, "--convert-to", o.to, "--outdir", o.out, o.file];
  const child = spawn(exe, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
  let err = "";
  child.stderr.on("data", (b: Buffer) => (err = (err + b.toString()).slice(-1000)));
  let late = false;
  const kill = () => {
    if (child.pid === undefined) return;
    // soffice 只是启动器，干活的是它的子进程
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
    else {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  };
  const timer = setTimeout(() => {
    late = true;
    kill();
  }, o.timeoutMs);
  signal.addEventListener("abort", kill, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => resolve());
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", kill);
  }
  signal.throwIfAborted();
  if (late) throw new Error(`LibreOffice did not finish within ${o.timeoutMs / 1000}s`);
  const made = path.join(o.out, `${path.basename(o.file, path.extname(o.file))}.${o.to}`);
  // 打不开时退出码有的版本也是 0：看文件在不在
  if (!existsSync(made)) throw new Error(err.trim().split("\n").at(-1) || "LibreOffice could not open the file");
  return made;
}

/** 这么久一点数据都没来就换下一个地址 */
const STALL_MS = 60_000;

async function download(to: string, signal: AbortSignal, progress: (bytes: number) => void): Promise<void> {
  let last: unknown;
  for (const url of URLS) {
    const stall = new AbortController();
    const timer = setTimeout(() => stall.abort(new Error(`no data for ${STALL_MS / 1000}s`)), STALL_MS);
    try {
      const res = await fetch(url, { signal: AbortSignal.any([signal, stall.signal]), redirect: "follow" });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const hash = createHash("sha256");
      const file = createWriteStream(to);
      const failed = once(file, "error").then(([e]) => Promise.reject(e as Error));
      failed.catch(() => {});
      let bytes = 0;
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          timer.refresh();
          hash.update(chunk);
          // 比说好的大就不是这个文件：不接着写满磁盘
          if ((bytes += chunk.length) > SIZE) throw new Error("the file is larger than expected");
          progress(bytes);
          if (!file.write(chunk)) await Promise.race([once(file, "drain"), failed]);
        }
        // 等到真的关上：接着 msiexec 要打开它
        await Promise.race([new Promise<void>((r) => file.once("close", r).end()), failed]);
      } finally {
        file.destroy();
      }
      const sum = hash.digest("hex");
      if (sum !== SHA256) throw new Error(`the file does not match its checksum (got ${sum})`);
      return;
    } catch (e) {
      signal.throwIfAborted();
      last = e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`downloading LibreOffice failed: ${last instanceof Error ? last.message : String(last)}`);
}

/** 下载、校验、解开。先放临时目录，全部成功才换成正式的，中途失败不留半套。say 收到 0-100 */
export async function installLibre(home: string, signal: AbortSignal, say: (percent: number) => void): Promise<void> {
  if (!installable) throw new Error("jade can only download LibreOffice on 64-bit Windows; install it yourself on this computer");
  const dir = homeDir(home);
  // 上一次刚装好，或者另一个 jade 装好了
  if (existsSync(path.join(dir, "program", "soffice.com"))) return;
  await mkdir(home, { recursive: true });
  // 上次下到一半退出了留下的；一天以内的可能是另一个 jade 正在下
  for (const f of await readdir(home)) {
    if (!f.startsWith("libreoffice-download-")) continue;
    if (await stat(path.join(home, f)).then((s) => Date.now() - s.mtimeMs > 86_400_000, () => false)) await rm(path.join(home, f), { recursive: true, force: true }).catch(() => {});
  }
  const tmp = await mkdtemp(path.join(home, "libreoffice-download-"));
  try {
    const msi = path.join(tmp, FILE);
    // 解开约占一分钟：下载算到 85%
    await download(msi, signal, (bytes) => say(Math.min(85, Math.floor((bytes / SIZE) * 85))));
    say(86);
    const into = path.join(tmp, "x");
    const child = spawn("msiexec.exe", ["/a", `"${msi}"`, "/qn", `TARGETDIR="${into}"`], { stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true, signal });
    // 中止时先来 error、退出了才来 close：等它放开文件，不然下面删不掉（一两 GB）
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", (e) => child.pid === undefined && reject(e));
      child.once("close", resolve);
    });
    signal.throwIfAborted();
    if (code !== 0) throw new Error(code === 1618 ? "Windows is installing another program; try again when that is done" : `unpacking LibreOffice failed (msiexec exit ${code})`);
    // 管理安装在目标里留一份去掉了内容的安装包，用不到
    await rm(path.join(into, FILE), { force: true });
    // 另一个 jade 先装好了：用它的
    if (!existsSync(path.join(dir, "program", "soffice.com"))) {
      await rm(dir, { recursive: true, force: true });
      // 杀毒软件可能还在扫刚解开的文件
      for (let n = 1; ; n++) {
        try {
          await rename(into, dir);
          break;
        } catch (e) {
          if (n === 10) throw e;
          await sleep(1000, undefined, { signal });
        }
      }
    }
    say(100);
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

/** 同时来的几次下载合成一次；要的人都走了才停 */
export class Installer {
  private running: { done: Promise<void>; stop: AbortController; waiting: number } | undefined;
  /** 停掉的那次还在删临时文件 */
  private cleaning: Promise<unknown> | undefined;
  private readonly listeners = new Set<(percent: number | undefined) => void>();
  private readonly home: string;
  private readonly install: typeof installLibre;
  /** 正在下载：百分之几 */
  percent: number | undefined;

  constructor(home: string, install: typeof installLibre = installLibre) {
    this.home = home;
    this.install = install;
  }

  /** 进度变了时叫 fn；结束（不管成没成）时是 undefined */
  watch(fn: (percent: number | undefined) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  async run(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    let r = this.running;
    if (!r) {
      const stop = new AbortController();
      this.say(0);
      const mine = {
        stop,
        waiting: 0,
        // 停掉之后还可能来一次进度：记下来的话 percent 一直不清，offer 会当成正在下，不问用户就下载
        done: this.install(this.home, stop.signal, (p) => stop.signal.aborted || this.say(p)).finally(() => {
          if (this.running !== mine) return;
          this.running = undefined;
          this.say(undefined);
        }),
      };
      mine.done.catch(() => {});
      this.running = r = mine;
    }
    const at = r;
    at.waiting++;
    let left: (() => void) | undefined;
    try {
      await Promise.race([at.done, new Promise<never>((_, reject) => signal.addEventListener("abort", (left = () => reject(signal.reason as Error)), { once: true }))]);
    } finally {
      if (left) signal.removeEventListener("abort", left);
      if (--at.waiting === 0 && this.running === at) {
        // 马上又来要的重新下，不接着等这个停掉的
        this.running = undefined;
        this.say(undefined);
        at.stop.abort();
        this.cleaning = Promise.all([this.cleaning, at.done.catch(() => {})]);
      }
    }
  }

  /** jade 退出：停下，等下到一半的删掉 */
  async close(): Promise<void> {
    this.running?.stop.abort();
    await this.running?.done.catch(() => {});
    await this.cleaning;
  }

  private say(percent: number | undefined): void {
    if (percent === this.percent) return;
    this.percent = percent;
    for (const fn of [...this.listeners]) {
      try {
        fn(percent);
      } catch {
        // 听进度的出错不连累下载
      }
    }
  }
}
