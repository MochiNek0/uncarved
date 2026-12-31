// 界面右栏的"工作区文件"、附件的图片、"用默认程序打开"：原来在桌面版的 Rust 里（src-tauri/src/panel.rs、lib.rs），
// 搬到 jade 这一侧，浏览器里也能用（docs/design/web.md 4.4）。规则照搬：
// - 相对路径是工作区里的（"/" 分隔，"" 是工作区本身），不能带 ..，解开链接后也要还在工作区里；
// - 绝对路径是对话里点的工作区之外的文件链接（例如装好的依赖包的源码），只读地给看；
// - 只读。会执行代码的文件"打开"时只在文件夹里选中它

import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** 一层目录最多列这么多项，多了的不列（界面说明还有） */
export const MAX_ENTRIES = 2000;
/** 比这大的文件不预览 */
export const MAX_TEXT = 1024 * 1024;
/** 前面这么多字节里有 NUL 就当二进制 */
const SNIFF = 8000;
/** 附件的图片最大这么大 */
export const MAX_IMAGE = 20 * 1024 * 1024;

const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

const errMsg = (e: unknown) => (e instanceof Error ? e.message.replace(/^[A-Z]+: /, "") : String(e));

const within = (root: string, full: string) => {
  const rel = path.relative(root, full);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** Windows NTFS Alternate Data Stream（驱动器前缀 C: 之后再出现冒号） */
const hasNtfsAds = (p: string): boolean => process.platform === "win32" && p.replace(/^[a-z]:/i, "").includes(":");

/**
 * 拒绝 Windows UNC 路径（\\server\share、//server/share，会触发出站 SMB/NTLMv2 认证）、设备路径（\\?\、\\.\）
 * 与 NTFS ADS（file.txt:stream）
 */
export const isUnsafeHostPath = (p: string): boolean => p.includes("\0") || /^[\\/]{2}/.test(p) || hasNtfsAds(p);

/**
 * 打开要读的文件：POSIX 上带 O_NONBLOCK，FIFO 没有写端时 open 也立即返回（随后 fstat 发现不是普通文件就拒绝），
 * 不会卡住；普通文件不受 O_NONBLOCK 影响。Windows 没有 FIFO 这回事，照旧 "r"
 */
const READ_FLAGS = process.platform === "win32" ? "r" : constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOCTTY ?? 0);

/** 仅允许读取普通文件，且严格按上限分块读（防 FIFO 阻塞、/dev/zero OOM 与 stat→readFile TOCTOU） */
async function readBounded(full: string, maxBytes: number, label: string): Promise<{ bytes?: Buffer; tooLarge?: true }> {
  const fh = await open(full, READ_FLAGS).catch((e) => {
    throw new Error(`cannot read ${label}: ${errMsg(e)}`);
  });
  try {
    const s = await fh.stat().catch((e) => {
      throw new Error(`cannot read ${label}: ${errMsg(e)}`);
    });
    if (!s.isFile()) throw new Error(`cannot read ${label}: not a regular file`);
    if (s.size > maxBytes) return { tooLarge: true };
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, maxBytes + 1);
    while (total <= maxBytes) {
      const want = Math.min(chunkSize, maxBytes + 1 - total);
      const buf = Buffer.allocUnsafe(want);
      const { bytesRead } = await fh.read(buf, 0, want, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return { tooLarge: true };
      chunks.push(bytesRead === want ? buf : buf.subarray(0, bytesRead));
    }
    return { bytes: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total) };
  } finally {
    await fh.close().catch(() => {});
  }
}

/** rel 是工作区里的相对路径：拼出完整路径（解开链接），不在工作区里的不给 */
export async function inside(cwd: string, rel: string): Promise<string> {
  if (isUnsafeHostPath(cwd) || isUnsafeHostPath(rel)) throw new Error(`${rel} is not a path inside the folder`);
  const parts = rel.split(/[\\/]/);
  if (path.isAbsolute(rel) || /^[a-z]:/i.test(rel) || parts.some((p) => p === "..")) throw new Error(`${rel} is not a path inside the folder`);
  const root = await realpath(cwd).catch((e) => {
    throw new Error(`cannot open ${cwd}: ${errMsg(e)}`);
  });
  const full = await realpath(path.join(root, ...parts.filter((p) => p && p !== "."))).catch((e) => {
    throw new Error(`cannot open ${rel}: ${errMsg(e)}`);
  });
  if (!within(root, full)) throw new Error(`${rel} is outside the folder`);
  return full;
}

/** 预览读文件、列目录用的路径：相对路径要在工作区里；绝对路径只读地给 */
export async function resolve(cwd: string, p: string): Promise<string> {
  if (isUnsafeHostPath(p)) throw new Error(`cannot open ${p}: unsupported path`);
  if (path.isAbsolute(p)) {
    return realpath(p).catch((e) => {
      throw new Error(`cannot open ${p}: ${errMsg(e)}`);
    });
  }
  return inside(cwd, p);
}

export interface Entry {
  name: string;
  dir: boolean;
  ignored?: true;
}

/** git check-ignore 最多等这么久，防坏仓库或网络盘卡死 */
const GIT_IGNORE_MS = 8000;
/** 目录 git check-ignore 结果缓存时长（毫秒），.gitignore 改动时立即失效 */
const GIT_IGNORE_CACHE_MS = 10_000;
/** 同仓库并发/连续展开目录时，合并到同一次 git check-ignore 的微批窗口（毫秒） */
const GIT_IGNORE_BATCH_MS = 12;
const MAX_IGNORE_CACHE = 256;

const gitRootCache = new Map<string, { at: number; root: string | null }>();
const ignoreResultCache = new Map<string, { at: number; ignored: Promise<Set<string>> }>();

/** 向上找最近的 .git 目录/文件所在根（带 10s 缓存）；非 git 仓库返回 null，避免每次展开目录白白 spawn git */
async function findGitRoot(dir: string): Promise<string | null> {
  const now = Date.now();
  const cached = gitRootCache.get(dir);
  if (cached && now - cached.at < GIT_IGNORE_CACHE_MS) return cached.root;
  const visited: string[] = [];
  let cur = dir;
  let found: string | null = null;
  for (;;) {
    const hit = gitRootCache.get(cur);
    if (hit && now - hit.at < GIT_IGNORE_CACHE_MS) {
      found = hit.root;
      break;
    }
    visited.push(cur);
    const hasGit = await lstat(path.join(cur, ".git")).then(() => true, () => false);
    if (hasGit) {
      found = cur;
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const v of visited) {
    if (gitRootCache.size >= MAX_IGNORE_CACHE) gitRootCache.delete(gitRootCache.keys().next().value!);
    gitRootCache.set(v, { at: now, root: found });
  }
  return found;
}

const mtimeOf = (p: string) => stat(p).then((s) => s.mtimeMs, () => 0);

/** 同一个 git 仓库短时间内的多个目录查询合批到一次 git check-ignore */
interface IgnoreBatch {
  timer: ReturnType<typeof setTimeout>;
  items: { relPrefix: string; names: string[]; resolve: (s: Set<string>) => void }[];
}
const pendingBatches = new Map<string, IgnoreBatch>();

/** 测试钩子：替换底层 git check-ignore 进程执行，验证缓存与合批 */
export let runGitCheckIgnore = (gitRoot: string, relPaths: string[]): Promise<Set<string>> => {
  if (relPaths.length === 0) return Promise.resolve(new Set());
  return new Promise((done) => {
    let settled = false;
    const finish = (s: Set<string>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(s);
    };
    const child = spawn("git", ["-c", "core.fsmonitor=false", "check-ignore", "-z", "--stdin"], { cwd: gitRoot, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish(new Set());
    }, GIT_IGNORE_MS);
    timer.unref?.();
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", () => finish(new Set()));
    child.on("close", (code) => finish(code === 0 ? new Set(Buffer.concat(chunks).toString("utf8").split("\0").filter(Boolean)) : new Set()));
    child.stdin.on("error", () => {});
    child.stdin.end(relPaths.map((n) => `${n}\0`).join(""));
  });
};

export function setRunGitCheckIgnoreForTest(fn: typeof runGitCheckIgnore): () => void {
  const prev = runGitCheckIgnore;
  runGitCheckIgnore = fn;
  gitRootCache.clear();
  ignoreResultCache.clear();
  return () => {
    runGitCheckIgnore = prev;
    gitRootCache.clear();
    ignoreResultCache.clear();
  };
}

function enqueueIgnoreBatch(gitRoot: string, relPrefix: string, names: string[]): Promise<Set<string>> {
  return new Promise((resolve) => {
    let batch = pendingBatches.get(gitRoot);
    if (!batch) {
      const created: IgnoreBatch = {
        items: [],
        timer: setTimeout(() => {
          pendingBatches.delete(gitRoot);
          const allPaths: string[] = [];
          for (const item of created.items) {
            for (const name of item.names) {
              allPaths.push(item.relPrefix ? `${item.relPrefix}/${name}` : name);
            }
          }
          void runGitCheckIgnore(gitRoot, allPaths).then(
            (ignoredAll) => {
              for (const item of created.items) {
                const matched = new Set<string>();
                for (const name of item.names) {
                  const fullRel = item.relPrefix ? `${item.relPrefix}/${name}` : name;
                  if (ignoredAll.has(fullRel)) matched.add(name);
                }
                item.resolve(matched);
              }
            },
            () => {
              for (const item of created.items) item.resolve(new Set());
            },
          );
        }, GIT_IGNORE_BATCH_MS),
      };
      // 不 unref：等着这一批的请求只靠它往下走。unref 了之后没有别的事撑着事件循环时（测试里），Windows 上的 Bun 会一直睡下去，连测试超时都不触发
      pendingBatches.set(gitRoot, created);
      batch = created;
    }
    batch.items.push({ relPrefix, names, resolve });
  });
}

/** 这一层里 git 忽略了的名字（git check-ignore，跟踪着的不算）。非 git 仓库直接跳过；同仓库短时间并发合批并按 .gitignore mtime 缓存 */
async function ignoredNames(dir: string, names: string[]): Promise<Set<string>> {
  if (names.length === 0) return new Set();
  const gitRoot = await findGitRoot(dir);
  if (!gitRoot) return new Set();
  const relDir = path.relative(gitRoot, dir).replaceAll("\\", "/");
  const [dirIgnoreMtime, rootIgnoreMtime] = await Promise.all([
    mtimeOf(path.join(dir, ".gitignore")),
    relDir ? mtimeOf(path.join(gitRoot, ".gitignore")) : Promise.resolve(0),
  ]);
  const cacheKey = `${dir}\0${dirIgnoreMtime}\0${rootIgnoreMtime}\0${names.join("\0")}`;
  const now = Date.now();
  const hit = ignoreResultCache.get(cacheKey);
  if (hit && now - hit.at < GIT_IGNORE_CACHE_MS) return hit.ignored;
  const ignored = enqueueIgnoreBatch(gitRoot, relDir, names);
  if (ignoreResultCache.size >= MAX_IGNORE_CACHE) ignoreResultCache.delete(ignoreResultCache.keys().next().value!);
  ignoreResultCache.set(cacheKey, { at: now, ignored });
  return ignored;
}

/** 列一层目录：文件夹在前，再按名字（不分大小写）；.git 不列。checkIgnored 时问 git 哪些被忽略了 */
export async function listDir(cwd: string, p: string, checkIgnored: boolean): Promise<{ entries: Entry[]; more?: true }> {
  const dir = await resolve(cwd, p);
  const dirents = await readdir(dir, { withFileTypes: true }).catch((e) => {
    throw new Error(`cannot read ${p}: ${errMsg(e)}`);
  });
  const visible = dirents.filter((d) => d.name.toLowerCase() !== ".git");
  const entries: Entry[] = new Array(visible.length);
  // 限制符号链接 stat 的并发，避免海量链接打满文件描述符
  let next = 0;
  const worker = async () => {
    while (next < visible.length) {
      const i = next++;
      const d = visible[i]!;
      const isDir = d.isDirectory() || (d.isSymbolicLink() && (await stat(path.join(dir, d.name)).then((s) => s.isDirectory(), () => false)));
      entries[i] = { name: d.name, dir: isDir };
    }
  };
  await Promise.all(Array.from({ length: Math.min(32, visible.length) }, worker));
  const lower = (s: string) => s.toLowerCase();
  entries.sort((a, b) => Number(b.dir) - Number(a.dir) || (lower(a.name) < lower(b.name) ? -1 : lower(a.name) > lower(b.name) ? 1 : 0));
  const more = entries.length > MAX_ENTRIES;
  entries.length = Math.min(entries.length, MAX_ENTRIES);
  if (checkIgnored) {
    const ignored = await ignoredNames(dir, entries.map((e) => e.name));
    for (const e of entries) if (ignored.has(e.name)) e.ignored = true;
  }
  return more ? { entries, more } : { entries };
}

/** 列磁盘时每个最多等这么久：断了的网络盘要等很久 */
const DRIVE_MS = 1000;

/**
 * 选文件夹用（浏览器拿不到路径，webui/src/ui/Folders.tsx）：一个文件夹里的文件夹。没给 path 从用户目录开始；
 * Windows 上 "" 是磁盘列表。"." 开头的和系统的不列，要用时输入路径
 */
export async function browse(p?: string): Promise<{ path: string; parent?: string; dirs: { name: string; path: string }[]; more?: true }> {
  if (p === "" && process.platform === "win32") {
    const drives = await Promise.all(
      Array.from({ length: 26 }, (_, i) => `${String.fromCharCode(65 + i)}:\\`).map((d) => Promise.race([stat(d).then(() => d, () => undefined), sleep(DRIVE_MS, undefined, { ref: false })])),
    );
    return { path: "", dirs: drives.filter((d) => d !== undefined).map((d) => ({ name: d, path: d })) };
  }
  // "C:" 在 Windows 上是那个盘的当前文件夹，不是根
  const want = p === undefined ? homedir() : /^[a-z]:$/i.test(p) ? `${p}\\` : p;
  if (!path.isAbsolute(want) || isUnsafeHostPath(want)) throw new Error(`${want} is not a full path on this computer`);
  const dir = path.resolve(want);
  const { entries, more } = await listDir(dir, "", false);
  const up = path.dirname(dir);
  return {
    path: dir,
    ...(up !== dir ? { parent: up } : process.platform === "win32" ? { parent: "" } : {}),
    dirs: entries.filter((e) => e.dir && !/^[.$]|^System Volume Information$/i.test(e.name)).map((e) => ({ name: e.name, path: path.join(dir, e.name) })),
    // 文件夹排在前面：最后一项是文件时文件夹已经列全了
    ...(more && entries.at(-1)?.dir ? { more } : {}),
  };
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** 判断读到的内容是不是文本：前面有 NUL 或不是 UTF-8 的算二进制 */
export function sniffText(bytes: Uint8Array): { text?: string; binary?: true } {
  if (bytes.subarray(0, SNIFF).includes(0)) return { binary: true };
  try {
    return { text: utf8.decode(bytes) };
  } catch {
    return { binary: true };
  }
}

/** 读一个文件来预览：太大的、二进制的不给内容 */
export async function readText(cwd: string, p: string): Promise<{ text?: string; binary?: true; tooLarge?: true }> {
  const full = await resolve(cwd, p);
  const res = await readBounded(full, MAX_TEXT, p);
  if (res.tooLarge) return { tooLarge: true };
  return sniffText(res.bytes!);
}

/** 图片的 mediaType；不是那四种时 undefined */
export const imageType = (p: string): string | undefined => IMAGE_TYPES[path.extname(p).slice(1).toLowerCase()];

/** 读一张图片（附件、右栏预览）：只读那四种，限大小。p 是绝对路径，或者工作区里的相对路径 */
export async function readImage(cwd: string, p: string): Promise<{ bytes: Buffer; mediaType: string }> {
  const mediaType = imageType(p);
  if (!mediaType) throw new Error(`${p} is not a PNG, JPEG, GIF or WebP image`);
  const full = await resolve(cwd, p);
  // 解开符号链接后的真实文件也必须是图片，防止 a.png -> secret.txt
  const realType = imageType(full);
  if (!realType) throw new Error(`${p} is not a PNG, JPEG, GIF or WebP image`);
  const res = await readBounded(full, MAX_IMAGE, p);
  if (res.tooLarge) throw new Error(`${p} is larger than ${MAX_IMAGE / 1024 / 1024} MB`);
  return { bytes: res.bytes!, mediaType: realType };
}

/** 会执行代码的扩展名：用默认程序"打开"它们等于运行，只在文件夹里选中（同 lib.rs 的 RUNS_CODE） */
const RUNS_CODE = new Set(
  (
    "exe com bat cmd ps1 psm1 psd1 ps1xml psc1 vbs vbe vb js jse mjs cjs ws wsc wsf wsh msi msp mst msix msixbundle appx appxbundle appinstaller lnk scr hta cpl reg jar jnlp url " +
    "website pif scf chm xbap diagcab settingcontent-ms library-ms search-ms searchconnector-ms application appref-ms gadget msc inf py pyw pyc pyo pyz pl rb app command " +
    "tool workflow pkg mpkg terminal desktop sh bash zsh csh ksh fish xll dmg iso vhd vhdx docm xlsm pptm scpt scptd applescript action inetloc webloc themepack theme"
  ).split(" "),
);

/** 只在文件夹里选中、不打开它：会执行代码的、带执行权限的、符号链接、NTFS ADS，和不在工作区里的 */
export async function revealOnly(cwd: string, full: string): Promise<boolean> {
  if (isUnsafeHostPath(cwd) || isUnsafeHostPath(full)) return true;
  if (RUNS_CODE.has(path.extname(full).slice(1).toLowerCase())) return true;
  const isLink = await lstat(full).then((s) => s.isSymbolicLink(), () => true);
  if (isLink) return true;
  const [root, file] = await Promise.all([realpath(cwd).catch(() => undefined), realpath(full).catch(() => undefined)]);
  if (!root || !file || !within(root, file) || isUnsafeHostPath(file)) return true;
  if (RUNS_CODE.has(path.extname(file).slice(1).toLowerCase())) return true;
  if (process.platform === "win32") return false;
  return stat(file).then((s) => s.isFile() && (s.mode & 0o111) !== 0, () => false);
}

/** xdg-open 这么久还没退出就算打开了 */
const XDG_OPEN_MS = 2000;

/** "用默认程序打开"：path 是工作区里的相对路径（也可能是绝对的） */
export async function openFile(cwd: string, p: string): Promise<void> {
  if (isUnsafeHostPath(cwd) || isUnsafeHostPath(p)) throw new Error(`cannot open ${p}: unsupported path`);
  const full = path.resolve(cwd, p);
  if (isUnsafeHostPath(full)) throw new Error(`cannot open ${p}: unsupported path`);
  await stat(full).catch(() => {
    throw new Error(`${p} does not exist`);
  });
  const reveal = await revealOnly(cwd, full);
  const target = reveal ? full : await realpath(full).catch(() => full);
  // explorer.exe 自己解析命令行，引号外的逗号会把参数切开（打开和 /select 都是）。
  // Windows 的路径里不会有双引号，所以整段加引号、原样传（windowsVerbatimArguments），逗号就留在路径里
  const winTarget = `"${target.replaceAll("/", "\\")}"`;
  const winArgs = [reveal ? `/select,${winTarget}` : winTarget];
  const [cmd, args] =
    process.platform === "win32"
      ? ["explorer.exe", winArgs]
      : process.platform === "darwin"
        ? ["open", reveal ? ["-R", target] : [target]]
        : ["xdg-open", [reveal ? path.dirname(target) : target]];
  await new Promise<void>((done, fail) => {
    // explorer 的退出码不可靠（成功也常是 1），不看；起得来就算
    const child = spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: false, windowsVerbatimArguments: process.platform === "win32" });
    child.on("error", (e) => fail(new Error(`cannot open ${p}: ${errMsg(e)}`)));
    // xdg-open 没有能打开它的程序时以非 0 退出；它也可能一直等到打开的程序关掉，所以只等一会儿
    if (cmd === "xdg-open") child.on("exit", (code) => (code ? fail(new Error(`cannot open ${p}: no program could open it (xdg-open exit ${code})`)) : done()));
    child.on("spawn", () => {
      child.unref();
      if (cmd === "xdg-open") setTimeout(done, XDG_OPEN_MS);
      else done();
    });
  });
}
