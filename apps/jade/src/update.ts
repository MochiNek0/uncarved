// jade 本身的升级：查 npm 上的最新版本，按 jade 的安装方式（npm、bun、pnpm、yarn 全局安装）升级。
// jade update 直接用这里（核心命令，插件坏了也能升级）；启动时的检查和后台升级在 jade/update 插件里，经核心的 update@1 服务（updater）用这里。
// 启动时和每 6 小时检查，结果按通道缓存在 $JADE_HOME/update-check*.json，查不到时什么也不说

import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AutoUpdateResult, Install, UpdateAttempt, UpdateChannel, UpdateLog, UpdateStatus, Updater } from "./api.ts";
import { npmCommand, shimTarget, which } from "./fetch.ts";
import { locked, writeAtomic } from "./home-files.ts";

export type { AutoUpdateResult, Install } from "./api.ts";

export const PACKAGE = "@uncarved/jade";
/** 正在运行的 jade 的版本 */
export const VERSION: string = JSON.parse(readFileSync(path.join(packageDir(), "package.json"), "utf8")).version;
/** 和 npm 客户端一样只转义作用域后面的 /（@uncarved%2fjade） */
const REGISTRY_URL = `https://registry.npmjs.org/${PACKAGE.replace("/", "%2f")}`;
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const TIMEOUT_MS = 5000;
/** 后台升级最多跑这么久；锁文件比这更旧就当作上次升级的进程已经不在了 */
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
/** 同一个版本升级失败后，隔这么久才再自动试 */
const RETRY_FAILED_MS = 24 * 60 * 60 * 1000;

/** 用到时才加载：宿主启动就要这个文件，semver 有四十多个模块，启动时一个也用不上 */
const semver = () => import("semver");

/** 完整 SemVer 比较；非法版本不算更新 */
export async function isNewer(a: string, b: string): Promise<boolean> {
  const { gt, valid } = await semver();
  return valid(a) !== null && valid(b) !== null && gt(a, b);
}

/**
 * 稳定版取 latest（必须是正式版）；预发布取 latest 和 next 里更新的那个：next 落后或者没有时照样拿到正式版。
 * 安装时始终固定到查到的确切版本
 */
export async function fetchLatest(channel: UpdateChannel = "stable", signal?: AbortSignal, fetcher: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = fetch): Promise<string> {
  const res = await fetcher(REGISTRY_URL, {
    // 精简的包信息（只有 dist-tags 和各版本的安装信息），不带每个版本的 README
    headers: { accept: "application/vnd.npm.install-v1+json" },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`npm registry answered ${res.status}`);
  const { gt, prerelease, valid } = await semver();
  const { "dist-tags": tags } = (await res.json()) as { "dist-tags"?: Record<string, unknown> };
  const tag = (name: string) => {
    const v = tags?.[name];
    return typeof v === "string" && valid(v) ? v : undefined;
  };
  const latest = tag("latest");
  if (channel === "stable") {
    if (!latest) throw new Error("npm registry gave no stable version");
    if (prerelease(latest) !== null) throw new Error(`npm latest tag points to a prerelease (${latest})`);
    return latest;
  }
  const next = tag("next");
  const newest = latest && next ? (gt(next, latest) ? next : latest) : (next ?? latest);
  if (!newest) throw new Error("npm registry gave no version");
  return newest;
}

const cacheFile = (home: string, channel: UpdateChannel) => path.join(home, channel === "stable" ? "update-check.json" : "update-check-prerelease.json");

interface CheckCache {
  checkedAt: number;
  latest: string | null;
  channel: UpdateChannel;
}

/**
 * 有比当前更新的版本时返回它的版本号。默认每 6 小时最多查一次，其余时候用缓存；
 * force：绕过缓存和自动检查开关立即查；失败时抛错。默认任何错误都当作没有新版本
 */
export async function newerVersion(home: string, opts: { now?: number; current?: string; latest?: () => Promise<string>; force?: boolean; channel?: UpdateChannel } = {}): Promise<string | undefined> {
  if (!opts.force && /^(0|off|false|no)$/i.test(process.env.JADE_UPDATE_CHECK?.trim() ?? "")) return undefined;
  const now = opts.now ?? Date.now();
  const current = opts.current ?? VERSION;
  const channel = opts.channel ?? "stable";
  const file = cacheFile(home, channel);
  let cache: CheckCache | undefined;
  try {
    const c = JSON.parse(await readFile(file, "utf8")) as Partial<CheckCache>;
    if (typeof c.checkedAt === "number" && (typeof c.latest === "string" || c.latest === null)) cache = c as CheckCache;
  } catch {}
  // 旧版缓存没有 channel（当时也不分通道），一律重查
  if (cache?.channel !== channel) cache = undefined;
  if (opts.force || !cache || now - cache.checkedAt >= CHECK_EVERY_MS || now < cache.checkedAt) {
    try {
      cache = { checkedAt: now, latest: await (opts.latest ?? (() => fetchLatest(channel)))(), channel };
    } catch (e) {
      if (opts.force) throw e;
      // 失败也记时间，避免频繁重试；保留上一次成功查到的版本
      cache = { checkedAt: now, latest: cache?.latest ?? null, channel };
    }
    await mkdir(home, { recursive: true })
      .then(() => writeAtomic(file, JSON.stringify(cache) + "\n"))
      .catch(() => {});
  }
  return cache.latest && (await isNewer(cache.latest, current)) ? cache.latest : undefined;
}

/**
 * 看 jade 的包目录（解析符号链接后）在哪：不在 node_modules 里就是仓库里的开发版或 npm link；
 * 在 bun、pnpm、yarn 的全局目录里按对应工具算，其余按 npm 算
 */
export function detectInstall(dir: string = packageDir()): Install {
  const p = dir.replace(/\\/g, "/");
  if (!/\/node_modules\//.test(p)) return { kind: "dev", dir };
  if (/\/\.bun\/install\/global\//.test(p)) return { kind: "bun", dir };
  if (/\/pnpm\/|\/\.pnpm\//.test(p)) return { kind: "pnpm", dir };
  // Windows 上是 AppData/Local/Yarn/Data/global
  if (/\/yarn\/(data\/)?global\//i.test(p)) return { kind: "yarn", dir };
  return { kind: "npm", dir };
}

/** jade 的包根目录：src/update.ts 和 dist/update.js 都在它下面一层 */
function packageDir(): string {
  const dir = fileURLToPath(new URL("..", import.meta.url));
  try {
    return realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** 给用户看的升级命令 */
export function upgradeHint(kind: Install["kind"] = detectInstall().kind, version = "latest"): string {
  const spec = `${PACKAGE}@${version}`;
  if (kind === "bun") return `bun add -g ${spec}`;
  if (kind === "pnpm") return `pnpm add -g ${spec}`;
  if (kind === "yarn") return `yarn global add ${spec}`;
  return `npm install -g ${spec}`;
}

/** 实际执行的升级命令；找不到对应的程序时为 undefined */
function upgradeCommand(kind: Install["kind"], version: string): string[] | undefined {
  const spec = `${PACKAGE}@${version}`;
  if (kind === "npm") {
    const npm = npmCommand();
    return npm && [...npm, "install", "-g", spec];
  }
  const bin = which(kind);
  // Node 不能直接启动 .cmd（EINVAL）：换成它里面启动的那个程序
  const run = bin && (/\.(cmd|bat)$/i.test(bin) ? shimTarget(bin) : [bin]);
  if (!run) return undefined;
  if (kind === "yarn") return [...run, "global", "add", spec];
  return [...run, "add", "-g", spec];
}

/** jade update：返回退出码。输出直接写到终端，安装命令的输出也直接显示 */
export async function updateCli(args: string[]): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    console.log("Usage: jade update [--check] [--prerelease]\n\n  Upgrade jade to the latest version on npm.\n  --check       only report whether a newer version exists\n  --prerelease  use the npm next tag instead of latest");
    return 0;
  }
  const channel: UpdateChannel = args.includes("--prerelease") ? "prerelease" : "stable";
  const unknown = args.find((a) => a !== "--check" && a !== "--prerelease");
  if (unknown) {
    console.error(`jade update: unknown option ${unknown}`);
    return 2;
  }
  let latest: string;
  try {
    latest = await fetchLatest(channel);
  } catch (err) {
    console.error(`jade update: could not reach the npm registry: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (!(await isNewer(latest, VERSION))) {
    console.log(`jade ${VERSION} is up to date${latest !== VERSION ? ` (npm has ${latest})` : ""}.`);
    return 0;
  }
  const install = detectInstall();
  if (args.includes("--check")) {
    console.log(`jade ${latest} is available (you have ${VERSION}). Run: ${install.kind === "dev" ? upgradeHint("npm", latest) : upgradeHint(install.kind, latest)}`);
    return 0;
  }
  if (install.kind === "dev") {
    console.error(`jade update: this jade runs from ${install.dir}, not from a global install (a checkout or npm link); update it with git, or install the package with: ${upgradeHint("npm", latest)}`);
    return 1;
  }
  const cmd = upgradeCommand(install.kind, latest);
  if (!cmd) {
    console.error(`jade update: ${install.kind} was not found; run: ${upgradeHint(install.kind, latest)}`);
    return 1;
  }
  console.log(`Updating jade ${VERSION} → ${latest} with ${install.kind}…`);
  const code = await new Promise<number | null>((resolve) => {
    const child = spawn(cmd[0]!, cmd.slice(1), { stdio: "inherit" });
    child.on("error", () => resolve(-1));
    child.on("exit", (c) => resolve(c));
  });
  if (code !== 0) {
    console.error(`jade update: ${install.kind} failed${code === -1 ? " to start" : ` (exit ${code})`}. Run it yourself: ${upgradeHint(install.kind, latest)}`);
    return 1;
  }
  console.log(`jade ${latest} is installed.`);
  return 0;
}

const off = (v: string | undefined) => /^(0|off|false|no)$/i.test(v?.trim() ?? "");

/** 自动升级是否打开：JADE_AUTO_UPDATE=off 关闭；JADE_UPDATE_CHECK=off 时连检查都不做 */
export function autoUpdateEnabled(): boolean {
  return !off(process.env.JADE_AUTO_UPDATE) && !off(process.env.JADE_UPDATE_CHECK);
}

interface Attempt {
  version: string;
  at: number;
  ok: boolean;
}

/**
 * 在后台把 jade 升级到 latest。安装进程和 jade 脱离：jade 先退出时它照常装完，不会留下装了一半的包。
 * 多个 jade 同时启动时用 $JADE_HOME/update.lock 保证只有一个在装；输出写进 $JADE_HOME/update.log
 */
export async function autoUpdate(home: string, latest: string, opts: { install?: Install; command?: string[]; force?: boolean } = {}): Promise<AutoUpdateResult> {
  const { valid } = await semver();
  if (!valid(latest)) throw new Error(`not a version: ${latest}`);
  const install = opts.install ?? detectInstall();
  if (install.kind === "dev") return { status: "skipped", why: "unsupported" };
  const cmd = opts.command ?? upgradeCommand(install.kind, latest);
  if (!cmd) return { status: "skipped", why: "unsupported" };

  const attemptFile = path.join(home, "update-attempt.json");
  const last = await readFile(attemptFile, "utf8")
    .then((t) => JSON.parse(t) as Attempt)
    .catch(() => undefined);
  if (!opts.force && last && !last.ok && last.version === latest && Date.now() - last.at < RETRY_FAILED_MS) return { status: "skipped", why: "failed-recently" };
  if (!opts.force && last?.ok && last.version === latest) return { status: "skipped", why: "installed" };

  await mkdir(home, { recursive: true });
  const lock = path.join(home, "update.lock");
  if (!(await takeLock(lock))) return { status: "skipped", why: "busy" };

  const log = path.join(home, "update.log");
  let ok = false;
  try {
    const fd = openSync(log, "w");
    try {
      ok = await new Promise<boolean>((resolve) => {
        const child = spawn(cmd[0]!, cmd.slice(1), { stdio: ["ignore", fd, fd], detached: true, windowsHide: true });
        const timer = setTimeout(() => resolve(false), INSTALL_TIMEOUT_MS);
        timer.unref();
        child.on("error", () => resolve(false));
        child.on("exit", (code) => {
          clearTimeout(timer);
          resolve(code === 0);
        });
        // jade 退出时不等它，它自己装完
        child.unref();
      });
    } finally {
      closeSync(fd);
    }
  } catch {
    ok = false;
  } finally {
    await rm(lock, { force: true }).catch(() => {});
  }
  await writeAtomic(attemptFile, JSON.stringify({ version: latest, at: Date.now(), ok } satisfies Attempt) + "\n").catch(() => {});
  return ok ? { status: "installed" } : { status: "failed", log };
}

/** busy 和 takeLock 用同一个标准：比安装超时还旧的锁是上次异常退出留下的，不算在装 */
async function updateStatus(home: string, channel: UpdateChannel = "stable"): Promise<UpdateStatus> {
  const [attempt, checkedAt, busy] = await Promise.all([
    readFile(path.join(home, "update-attempt.json"), "utf8")
      .then((t) => JSON.parse(t) as UpdateAttempt)
      .catch(() => undefined),
    readFile(cacheFile(home, channel), "utf8")
      .then((t) => JSON.parse(t) as Partial<CheckCache>)
      .then((c) => (c.channel === channel && typeof c.checkedAt === "number" ? c.checkedAt : undefined))
      .catch(() => undefined),
    stat(path.join(home, "update.lock")).then((s) => Date.now() - s.mtimeMs < INSTALL_TIMEOUT_MS, () => false),
  ]);
  return { busy, ...(checkedAt !== undefined ? { checkedAt } : {}), ...(attempt ? { attempt } : {}), logPath: path.join(home, "update.log") };
}

/** 只读文件末尾：日志可能很大，也可能正在写入；单行和总字节都设上限 */
export async function readUpdateLog(home: string, lines = 80): Promise<UpdateLog> {
  const status = await updateStatus(home);
  const file = status.logPath;
  let handle;
  try {
    handle = await open(file, "r");
  } catch {
    return { ...status, lines: [], truncated: false };
  }
  try {
    const size = (await handle.stat()).size;
    const maxBytes = 64 * 1024;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    // 量完大小之后日志可能被新的一次升级清空：只要真读到的
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    let text = buffer.toString("utf8", 0, bytesRead);
    // 从多字节字符中间开始解码时，丢掉头部不完整的替换字符
    if (length < size) text = text.replace(/^\uFFFD+/, "");
    const all = text.split(/\r?\n/);
    if (all.at(-1) === "") all.pop();
    const keep = all.slice(-Math.max(1, Math.min(500, lines))).map((line) => line.length > 2000 ? `${line.slice(0, 2000)}…` : line);
    return { ...status, lines: keep, truncated: length < size || all.length > keep.length };
  } finally {
    await handle.close();
  }
}

/** update@1（3.4）：$JADE_HOME 固定下来的这一套。opts 是测试用的：假装的安装方式、最新版本和升级命令 */
export function updater(home: string, opts: { install?: Install; latest?: () => Promise<string>; command?: string[] } = {}): Updater {
  const install = opts.install ?? detectInstall();
  return {
    version: VERSION,
    install: install.kind,
    newer: (force, channel) => newerVersion(home, { ...(opts.latest ? { latest: opts.latest } : {}), ...(force ? { force } : {}), ...(channel ? { channel } : {}) }),
    autoEnabled: autoUpdateEnabled,
    upgrade: (latest, force) => autoUpdate(home, latest, { install, ...(opts.command ? { command: opts.command } : {}), ...(force ? { force } : {}) }),
    status: (channel) => updateStatus(home, channel),
    log: (lines) => readUpdateLog(home, lines),
  };
}

/**
 * 新建锁文件；已经有了且不算太旧时返回 false，太旧的（上次的进程不在了）删掉重来。
 * 删的时候一次只让一个进程来、再看一遍是不是还旧：不然会删掉别的进程刚接过去的那把，两个一起装
 */
async function takeLock(lock: string): Promise<boolean> {
  for (let i = 0; i < 2; i++) {
    try {
      await writeFile(lock, String(process.pid), { flag: "wx" });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
      const stale = () => stat(lock).then((s) => Date.now() - s.mtimeMs >= INSTALL_TIMEOUT_MS, () => false);
      if (!(await stale())) return false;
      await locked(`${lock}.takeover`, async () => {
        if (await stale()) await rm(lock, { force: true });
      }).catch(() => {});
    }
  }
  return false;
}
