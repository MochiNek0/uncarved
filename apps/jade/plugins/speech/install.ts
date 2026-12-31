// 下载识别程序和模型（清单在 files.ts）。

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { filesFor, LANGUAGES, type Download } from "./files.ts";

const FILES = filesFor(process.platform, process.arch);
function need(): readonly Download[] {
  if (!FILES) throw new Error(`speech recognition is not available on ${process.platform} ${process.arch}`);
  return FILES;
}
const here = (dir: string, f: Download) => Object.values(f.keep).every((to) => existsSync(path.join(dir, to)));

export const speechDir = (home: string) => path.join(home, "speech");
/** 有没有给这个系统的程序 */
export const speechSupported = FILES !== undefined;
/** 程序和模型都在 */
export const speechInstalled = (home: string) => FILES?.every((f) => here(speechDir(home), f)) ?? false;
/** 还要下载多少 MB */
export const speechMissingMB = (home: string) => Math.round((FILES ?? []).reduce((n, f) => n + (here(speechDir(home), f) ? 0 : f.size), 0) / 1e6);

/** 日、韩、粤语的模型在不在，还要下载多少 MB */
export const languagesInstalled = (home: string) => speechSupported && here(speechDir(home), LANGUAGES);
export const languagesMB = Math.round(LANGUAGES.size / 1e6);

/** 下载一个文件，边下边算 sha256；progress 收到已下载的字节数 */
async function download(url: string, to: string, signal: AbortSignal, progress: (bytes: number) => void): Promise<string> {
  const res = await fetch(url, { signal, redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`downloading ${url} failed: HTTP ${res.status}`);
  const hash = createHash("sha256");
  const file = createWriteStream(to);
  // 写不进去（磁盘满、没有权限）时 error 事件要有人接：不接是未捕获的异常，等 drain、等 end 的也会一直等下去
  const failed = new Promise<never>((_, reject) => file.once("error", reject));
  failed.catch(() => undefined);
  let bytes = 0;
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      hash.update(chunk);
      bytes += chunk.length;
      progress(bytes);
      if (!file.write(chunk)) await Promise.race([new Promise((r) => file.once("drain", r)), failed]);
    }
  } finally {
    await Promise.race([new Promise<void>((r) => file.end(r)), failed]).finally(() => file.destroy());
  }
  return hash.digest("hex");
}

/** Windows 自带的 tar（bsdtar）能解 .tar.bz2、.tgz；Git Bash 的 GNU tar 不认 C:\ 路径，所以写死 System32 里那个 */
function untar(archive: string, into: string, signal: AbortSignal): Promise<void> {
  const windows = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  return new Promise((resolve, reject) => {
    const p = spawn(process.platform === "win32" && existsSync(windows) ? windows : "tar", ["-xf", archive, "-C", into], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"], signal });
    let err = "";
    p.stderr.on("data", (d: Buffer) => (err += d.toString()));
    p.on("error", reject);
    // 精简过的 Linux 上可能没有 bzip2：tar 的话里会说
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`unpacking ${path.basename(archive)} failed: ${err.trim() || `exit ${code}`}`))));
  });
}

/** 下载到一半退出了的留下的临时目录（几百 MB）删掉；一天以内的可能是另一个 jade 正在下。导出给测试 */
export async function dropLeftovers(dir: string): Promise<void> {
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    if (!f.startsWith("download-")) continue;
    const old = await stat(path.join(dir, f)).then((s) => Date.now() - s.mtimeMs > 86_400_000, () => false);
    if (old) await rm(path.join(dir, f), { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * 下载、校验、解开，只留用得到的文件；文件都已经在的那一组跳过。几组同时下，say 收到的是全部加起来的进度
 * （以前一组一组下、各报各的 0 到 100%，看着像重来了好几遍）。
 * 先下到 speech 目录里的临时目录，全部成功才搬进去，中途失败不留半套。languages：日、韩、粤语的也要
 */
export async function installSpeech(home: string, signal: AbortSignal, say: (line: string, percent?: number) => void, languages = false): Promise<void> {
  const files = languages ? [...need(), LANGUAGES] : need();
  const dir = speechDir(home);
  await mkdir(dir, { recursive: true });
  await dropLeftovers(dir);
  const tmp = await mkdtemp(path.join(dir, "download-"));
  const missing = files.filter((f) => !here(dir, f));
  const total = missing.reduce((n, f) => n + f.size, 0);
  const mb = Math.round(total / 1e6);
  const got = missing.map(() => 0);
  let shown = -1;
  const report = () => {
    // 100% 留给全部弄好之后
    const pct = Math.min(99, Math.floor((got.reduce((a, b) => a + b, 0) / total) * 100));
    if (pct < shown + 5 && shown >= 0) return;
    shown = pct;
    say(`Downloading speech recognition: ${pct}% of ${mb} MB`, pct);
  };
  let loading = missing.length;
  // 一组失败了别的也停下
  const stop = new AbortController();
  const all = AbortSignal.any([signal, stop.signal]);
  try {
    if (missing.length) report();
    const jobs = missing.map(async (f, i) => {
      const name = path.basename(new URL(f.url).pathname);
      const target = path.join(tmp, name);
      const sum = await download(f.url, target, all, (b) => {
        got[i] = b;
        report();
      });
      if (sum !== f.sha256) throw new Error(`${name} does not match its checksum (got ${sum}); try again`);
      // 都下完了还要解压二十来秒：说一声，不像卡住了
      if (--loading === 0) say("Unpacking…", 99);
      const keep = Object.entries(f.keep);
      for (const [, to] of keep) await mkdir(path.dirname(path.join(tmp, to)), { recursive: true });
      if (/\.(tar\.bz2|tgz)$/.test(name)) {
        const out = path.join(tmp, `${name}.d`);
        await mkdir(out);
        await untar(target, out, all);
        for (const [from, to] of keep) await rename(path.join(out, from), path.join(tmp, to));
        await rm(out, { recursive: true, force: true });
        await rm(target, { force: true });
      } else {
        for (const [, to] of keep) if (path.join(tmp, to) !== target) await rename(target, path.join(tmp, to));
      }
      return keep.map(([, to]) => to);
    });
    let moved: string[][];
    try {
      moved = await Promise.all(jobs);
    } catch (err) {
      stop.abort();
      // 等别的都停了再删临时目录
      await Promise.allSettled(jobs);
      throw err;
    }
    for (const f of moved.flat()) {
      await mkdir(path.dirname(path.join(dir, f)), { recursive: true });
      await rename(path.join(tmp, f), path.join(dir, f));
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  // 以前的版本留下、现在用不到的程序和模型删掉；日、韩、粤语的装过就留着
  const used = new Set([...files, LANGUAGES].flatMap((f) => Object.values(f.keep).map((to) => to.split("/")[0]!)));
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    if (!used.has(f) && /\.(exe|dll|onnx)$|^tokens\.txt$|^(addon|x-asr|sense-voice)-/i.test(f)) await rm(path.join(dir, f), { recursive: true, force: true }).catch(() => undefined);
  }
  // 搬完再看一遍：杀毒软件有时会把刚解开的程序挪走
  const lost = files.flatMap((f) => Object.values(f.keep)).filter((f) => !existsSync(path.join(dir, f)));
  if (lost.length) throw new Error(`these files are missing after unpacking: ${lost.join(", ")}`);
}
