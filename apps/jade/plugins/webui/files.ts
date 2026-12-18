// 界面右栏的"工作区文件"、附件的图片、"用默认程序打开"：原来在桌面版的 Rust 里（src-tauri/src/panel.rs、lib.rs），
// 搬到 jade 这一侧，浏览器里也能用（docs/design/web.md 4.4）。规则照搬：
// - 相对路径是工作区里的（"/" 分隔，"" 是工作区本身），不能带 ..，解开链接后也要还在工作区里；
// - 绝对路径是对话里点的工作区之外的文件链接（例如装好的依赖包的源码），只读地给看；
// - 只读。会执行代码的文件"打开"时只在文件夹里选中它

import { spawn } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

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
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** rel 是工作区里的相对路径：拼出完整路径（解开链接），不在工作区里的不给 */
export async function inside(cwd: string, rel: string): Promise<string> {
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

/** 这一层里 git 忽略了的名字（git check-ignore，跟踪着的不算）。不是 git 仓库、没装 git 时都当没有 */
function ignoredNames(dir: string, names: string[]): Promise<Set<string>> {
  if (names.length === 0) return Promise.resolve(new Set());
  return new Promise((done) => {
    const child = spawn("git", ["check-ignore", "-z", "--stdin"], { cwd: dir, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", () => done(new Set()));
    child.on("close", () => done(new Set(Buffer.concat(chunks).toString("utf8").split("\0").filter(Boolean))));
    child.stdin.on("error", () => {});
    child.stdin.end(names.map((n) => `${n}\0`).join(""));
  });
}

/** 列一层目录：文件夹在前，再按名字（不分大小写）；.git 不列。checkIgnored 时问 git 哪些被忽略了 */
export async function listDir(cwd: string, p: string, checkIgnored: boolean): Promise<{ entries: Entry[]; more?: true }> {
  const dir = await resolve(cwd, p);
  const dirents = await readdir(dir, { withFileTypes: true }).catch((e) => {
    throw new Error(`cannot read ${p}: ${errMsg(e)}`);
  });
  const entries: Entry[] = await Promise.all(
    dirents
      .filter((d) => d.name !== ".git")
      // 指向文件夹的链接也算文件夹（stat 跟着链接走）
      .map(async (d) => ({ name: d.name, dir: d.isDirectory() || (d.isSymbolicLink() && (await stat(path.join(dir, d.name)).then((s) => s.isDirectory(), () => false))) })),
  );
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
  const size = await stat(full).then(
    (s) => s.size,
    (e) => {
      throw new Error(`cannot read ${p}: ${errMsg(e)}`);
    },
  );
  if (size > MAX_TEXT) return { tooLarge: true };
  return sniffText(
    await readFile(full).catch((e) => {
      throw new Error(`cannot read ${p}: ${errMsg(e)}`);
    }),
  );
}

/** 图片的 mediaType；不是那四种时 undefined */
export const imageType = (p: string): string | undefined => IMAGE_TYPES[path.extname(p).slice(1).toLowerCase()];

/** 读一张图片（附件、右栏预览）：只读那四种，限大小。p 是绝对路径，或者工作区里的相对路径 */
export async function readImage(cwd: string, p: string): Promise<{ bytes: Buffer; mediaType: string }> {
  const mediaType = imageType(p);
  if (!mediaType) throw new Error(`${p} is not a PNG, JPEG, GIF or WebP image`);
  const full = await resolve(cwd, p);
  const size = await stat(full).then(
    (s) => s.size,
    (e) => {
      throw new Error(`cannot read ${p}: ${errMsg(e)}`);
    },
  );
  if (size > MAX_IMAGE) throw new Error(`${p} is larger than ${MAX_IMAGE / 1024 / 1024} MB`);
  return { bytes: await readFile(full), mediaType };
}

/** 会执行代码的扩展名：用默认程序"打开"它们等于运行，只在文件夹里选中（同 lib.rs 的 RUNS_CODE） */
const RUNS_CODE = new Set(
  (
    "exe com bat cmd ps1 psm1 psd1 ps1xml psc1 vbs vbe vb js jse ws wsc wsf wsh msi msp mst msix msixbundle appx appxbundle appinstaller lnk scr hta cpl reg jar url " +
    "website pif scf chm xbap diagcab settingcontent-ms library-ms search-ms searchconnector-ms application appref-ms gadget msc inf py pyw pyc pyo pyz pl rb app command " +
    "tool workflow pkg mpkg terminal desktop sh bash zsh csh ksh fish"
  ).split(" "),
);

/** 只在文件夹里选中、不打开它：会执行代码的、带执行权限的，和不在工作区里的 */
export async function revealOnly(cwd: string, full: string): Promise<boolean> {
  const [root, file] = await Promise.all([realpath(cwd).catch(() => undefined), realpath(full).catch(() => undefined)]);
  if (!root || !file || !within(root, file)) return true;
  if (RUNS_CODE.has(path.extname(file).slice(1).toLowerCase())) return true;
  if (process.platform === "win32") return false;
  return stat(file).then((s) => s.isFile() && (s.mode & 0o111) !== 0, () => false);
}

/** "用默认程序打开"：path 是工作区里的相对路径（也可能是绝对的） */
export async function openFile(cwd: string, p: string): Promise<void> {
  const full = path.resolve(cwd, p);
  await stat(full).catch(() => {
    throw new Error(`${p} does not exist`);
  });
  const reveal = await revealOnly(cwd, full);
  const [cmd, args] =
    process.platform === "win32"
      ? ["explorer.exe", [reveal ? `/select,${full.replaceAll("/", "\\")}` : full.replaceAll("/", "\\")]]
      : process.platform === "darwin"
        ? ["open", reveal ? ["-R", full] : [full]]
        : ["xdg-open", [reveal ? path.dirname(full) : full]];
  await new Promise<void>((done, fail) => {
    // explorer 的退出码不可靠（成功也常是 1），不看；起得来就算
    const child = spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: false });
    child.on("error", (e) => fail(new Error(`cannot open ${p}: ${errMsg(e)}`)));
    child.on("spawn", () => {
      child.unref();
      done();
    });
  });
}
