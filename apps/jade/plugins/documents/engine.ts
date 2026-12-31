// 用哪个程序、怎么转：render_office、convert_office 和右栏的预览共用。
//
// 文件先复制到临时目录再打开：Office 会在原处放锁文件，用户正开着它时也打不开。
// 转成的 PDF 留着（按路径、大小、修改时间），接着看后面几页、预览过再转成 PDF 都不用重转；jade 退出时删掉。

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Office } from "../office/types.ts";
import { drawPages } from "./draw.ts";
import { convertWithLibre, findLibre } from "./libre.ts";
import { type OfficeKind, type Render, type Rendered, type RenderJob, renderOnWindows } from "./windows.ts";

const TIMEOUT_MS = 60_000;
/** LibreOffice 第一次启动要建配置目录 */
const LIBRE_TIMEOUT_MS = 120_000;
/** 留几份转好的 PDF */
const KEEP = 4;
const PREFIX = "jade-office-";

/** 旧格式和加了密码的新格式的开头 */
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]);
/** 97-2003 的二进制格式：能给程序打开，但开头是 OLE 不说明有密码 */
export const LEGACY = /^\.(doc|dot|xls|xlt|ppt|pps)$/;

/** 右栏预览还能看 PDF：不用转，直接画 */
const isPdf = (file: string) => path.extname(file).toLowerCase() === ".pdf";

/** 给用户、模型看的原因。code 是 none：没有能用的程序 */
export class OfficeError extends Error {
  readonly code: "none" | "failed";
  constructor(message: string, code: "none" | "failed" = "failed") {
    super(message);
    this.code = code;
  }
}

/** 临时目录的名字里有建它的 jade 的进程号；那个进程还在 */
function ownerAlive(name: string): boolean {
  const pid = Number(/^(\d+)-/.exec(name.slice(PREFIX.length))?.[1]);
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface Shown {
  /** 排版的程序；本来就是 PDF 的是空的 */
  engine: string;
  /** 总页数 */
  pages: number;
  /** 画好的 PNG，按页的顺序；first 超出总页数时为空 */
  images: Buffer[];
  /** 文件没变时一样 */
  stamp: string;
}

function kindOf(ext: string): OfficeKind {
  return /^\.(doc|dot)/.test(ext) ? "word" : ext.startsWith(".xl") ? "excel" : "powerpoint";
}

interface Made {
  dir: string;
  pdf: string;
  engine: string;
}

/** 测试时换掉 */
export interface Backends {
  windows: Render | undefined;
  libre: (home: string) => string | undefined;
  convert: typeof convertWithLibre;
  draw: typeof drawPages;
}
const REAL: Backends = { windows: process.platform === "win32" ? renderOnWindows : undefined, libre: findLibre, convert: convertWithLibre, draw: drawPages };

export class Engine {
  private readonly made = new Map<string, Made>();
  private root: Promise<string> | undefined;
  /** 一个一个来：LibreOffice 的配置目录同时只能一个用，Office 那边本来也要排队 */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly home: string;
  private readonly office: Pick<Office, "handles" | "maxBytes">;
  private readonly use: Backends;

  constructor(home: string, office: Pick<Office, "handles" | "maxBytes">, use: Backends = REAL) {
    this.home = home;
    this.office = office;
    this.use = use;
  }

  /** 文件的内容变了就不一样 */
  async stamp(file: string): Promise<string> {
    const s = await stat(file).catch(() => undefined);
    if (!s?.isFile()) throw new OfficeError(`${s ? "not a file" : "file not found"}: ${file}`);
    if (s.size > this.office.maxBytes) throw new OfficeError(`the file is ${s.size} bytes; at most ${this.office.maxBytes} can be opened`);
    return createHash("sha256").update(`${path.resolve(file)}\0${s.size}\0${s.mtimeMs}`).digest("hex").slice(0, 32);
  }

  /** 画第 first 到 last 页 */
  show(file: string, o: { first: number; last: number; side: number }, signal: AbortSignal): Promise<Shown> {
    return this.next(signal, async () => {
      const stamp = await this.stamp(file);
      const had = await this.kept(stamp);
      if (!had) {
        const r = await this.toPdf(file, stamp, o, signal);
        if (r.shown) return { ...r.shown, engine: r.made.engine, stamp };
        return { ...(await this.draw(r.made, o, signal)), engine: r.made.engine, stamp };
      }
      // 最近用过的放在最后
      this.made.delete(stamp);
      this.made.set(stamp, had);
      return { ...(await this.draw(had, o, signal)), engine: had.engine, stamp };
    });
  }

  /** 右栏的预览：同 show，也能看 PDF。工具不用它：模型读 PDF 用 read_file */
  preview(file: string, o: { first: number; last: number; side: number }, signal: AbortSignal): Promise<Shown> {
    if (!isPdf(file)) return this.show(file, o, signal);
    return this.next(signal, async () => {
      const stamp = await this.stamp(file);
      // 单独的键：show、pdf 不能从这里拿到，它们只认 Office 文件
      const key = `pdf ${stamp}`;
      const made = (await this.kept(key)) ?? (await this.takePdf(file, key));
      this.made.delete(key);
      this.made.set(key, made);
      return { ...(await this.draw(made, o, signal)), engine: made.engine, stamp };
    });
  }

  /** 转成 PDF，返回内容 */
  pdf(file: string, signal: AbortSignal): Promise<{ data: Buffer; engine: string }> {
    return this.next(signal, async () => {
      const stamp = await this.stamp(file);
      const made = (await this.kept(stamp)) ?? (await this.toPdf(file, stamp, undefined, signal)).made;
      return { data: await readFile(made.pdf), engine: made.engine };
    });
  }

  /** 旧格式存成新格式，返回内容 */
  modern(file: string, signal: AbortSignal): Promise<{ data: Buffer; engine: string }> {
    return this.next(signal, async () => {
      await this.stamp(file);
      const { dir, copy, ext } = await this.copy(file);
      try {
        const kind = kindOf(ext);
        const to = { word: "docx", excel: "xlsx", powerpoint: "pptx" }[kind];
        const saveAs = path.join(dir, `saved.${to}`);
        const r = await this.convert({ kind, file: copy, pdf: "", saveAs, out: dir, first: 0, last: 0, side: 0, timeoutMs: TIMEOUT_MS }, signal);
        if (r && !("error" in r)) return { data: await readFile(saveAs), engine: r.engine };
        if (r && r.error !== "none") throw this.why(r);
        return { data: await readFile(await this.libre(copy, to, dir, signal)), engine: "LibreOffice" };
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      }
    });
  }

  async dispose(): Promise<void> {
    // 正在转的那次（signal 已经中止）收尾了才放开文件
    await this.queue;
    this.made.clear();
    const root = await this.root?.catch(() => undefined);
    // 刚退出的程序可能还占着文件，删不掉就等以后清理
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }

  private next<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      signal.throwIfAborted();
      // 还在排队时中止就马上走，不等前面的转完；轮到了以后由 fn 自己收尾
      const leave = () => reject(signal.reason as Error);
      signal.addEventListener("abort", leave, { once: true });
      const mine = this.queue.then(() => {
        signal.removeEventListener("abort", leave);
        signal.throwIfAborted();
        return fn();
      });
      mine.then(resolve, reject);
      this.queue = mine.catch(() => {});
    });
  }

  /** 转好的那份；临时文件被清理掉了时没有 */
  private async kept(stamp: string): Promise<Made | undefined> {
    const had = this.made.get(stamp);
    if (!had || existsSync(had.pdf)) return had;
    this.made.delete(stamp);
    await rm(had.dir, { recursive: true, force: true }).catch(() => {});
    return undefined;
  }

  private async dir(): Promise<string> {
    // 上次没建成，或者被清理临时文件的程序删了：重新建
    const had = await this.root?.catch(() => undefined);
    if (had !== undefined && existsSync(had)) return had;
    return (this.root = (async () => {
      const tmp = os.tmpdir();
      // 上次没删掉的；别的 jade 还开着的不动，它可能很久没用了
      for (const f of await readdir(tmp).catch(() => [] as string[])) {
        if (f.startsWith(PREFIX) && !ownerAlive(f) && (await stat(path.join(tmp, f)).then((s) => Date.now() - s.mtimeMs > 7 * 86_400_000, () => false))) await rm(path.join(tmp, f), { recursive: true, force: true }).catch(() => {});
      }
      // Windows 的接口不认 8.3 短路径（TEMP 常常是）
      return realpath(await mkdtemp(path.join(tmp, `${PREFIX}${process.pid}-`)));
    })());
  }

  private async copy(file: string): Promise<{ dir: string; copy: string; ext: string }> {
    if (!this.office.handles(file)) throw new OfficeError("it is not a Word, Excel or PowerPoint file");
    const ext = path.extname(file).toLowerCase();
    const dir = await mkdtemp(path.join(await this.dir(), "f-"));
    try {
      const copy = path.join(dir, `document${ext}`);
      await copyFile(file, copy);
      // 坏了的、加了密码的新格式不交给程序去试：WPS 会把别的内容当文字打开，或者卡在修复的对话框上
      if (!LEGACY.test(ext)) {
        const data = await readFile(copy);
        if (data.subarray(0, 4).equals(OLE)) throw new OfficeError("it is protected by a password, or it is an old binary Office file with a new extension");
        // zip 的目录在末尾，只传了一半的文件没有它；后面最多还有 65535 字节的注释
        if (data.subarray(-22 - 65535).lastIndexOf("PK\x05\x06") < 0) throw new OfficeError("it is damaged: not a complete Office file");
      }
      return { dir, copy, ext };
    } catch (e) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  }

  /** 本来就是 PDF 的：也复制一份再画，看着的时候不占着原文件，前后几次画的是同一份 */
  private async takePdf(file: string, key: string): Promise<Made> {
    const dir = await mkdtemp(path.join(await this.dir(), "f-"));
    try {
      const pdf = path.join(dir, "out.pdf");
      await copyFile(file, pdf);
      // 开头的标记前面可以有别的内容，阅读器都认前 1024 字节里的
      if (!(await readFile(pdf)).subarray(0, 1024).includes("%PDF-")) throw new OfficeError("it is damaged: not a PDF file");
      const made = { dir, pdf, engine: "" };
      await this.keep(key, made);
      return made;
    } catch (e) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  }

  private async keep(key: string, made: Made): Promise<void> {
    this.made.set(key, made);
    while (this.made.size > KEEP) {
      const [oldest, old] = this.made.entries().next().value!;
      this.made.delete(oldest);
      await rm(old.dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** 给了 o 时 Windows 上一次转好、画好，少起一次 PowerShell */
  private async toPdf(file: string, stamp: string, o: { first: number; last: number; side: number } | undefined, signal: AbortSignal): Promise<{ made: Made; shown?: { pages: number; images: Buffer[] } }> {
    const { dir, copy, ext } = await this.copy(file);
    try {
      const pdf = path.join(dir, "out.pdf");
      const r = await this.convert({ kind: kindOf(ext), file: copy, pdf, out: dir, first: 0, last: 0, side: 0, ...o, timeoutMs: TIMEOUT_MS }, signal);
      if (r && "error" in r && r.error !== "none") throw this.why(r);
      let made: Made;
      let shown: { pages: number; images: Buffer[] } | undefined;
      if (r && !("error" in r)) {
        made = { dir, pdf, engine: r.engine };
        if (o) shown = { pages: r.pages, images: await this.take(r.files) };
      } else made = { dir, pdf: await this.libre(copy, "pdf", dir, signal), engine: "LibreOffice" };
      await rm(copy, { force: true }).catch(() => {});
      await this.keep(stamp, made);
      return { made, ...(shown ? { shown } : {}) };
    } catch (e) {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      throw e;
    }
  }

  private async draw(made: Made, o: { first: number; last: number; side: number }, signal: AbortSignal): Promise<{ pages: number; images: Buffer[] }> {
    if (this.use.windows) {
      const r = await this.use.windows({ kind: "word", pdf: made.pdf, out: made.dir, ...o, timeoutMs: TIMEOUT_MS }, signal);
      if ("error" in r) {
        const why = r.message ?? "the pages could not be drawn in time";
        // 用户自己的 PDF：系统给的原因可能只是一个错误码，还会重复几行
        throw new OfficeError(made.engine ? why : `${why.split(/\r?\n/)[0]!.replace(/[.。]$/, "")}. The file may be damaged or protected by a password`);
      }
      return { pages: r.pages, images: await this.take(r.files) };
    }
    try {
      const r = await this.use.draw({ pdf: made.pdf, out: made.dir, ...o }, signal);
      return { pages: r.pages, images: await this.take(r.files) };
    } catch (e) {
      signal.throwIfAborted();
      throw new OfficeError(e instanceof Error ? e.message : String(e));
    }
  }

  /** 读出来就删：同一页下次可能是另一个大小 */
  private take(files: string[]): Promise<Buffer[]> {
    return Promise.all(
      files.map(async (f) => {
        const data = await readFile(f);
        await rm(f, { force: true }).catch(() => {});
        return data;
      }),
    );
  }

  /** Office 或 WPS。报错时再试一次：WPS 偶尔启动时出错（实测约五十次里一次），同一个文件再来就好 */
  private async convert(job: RenderJob, signal: AbortSignal): Promise<Rendered | undefined> {
    const r = await this.use.windows?.(job, signal);
    if (!r || !("error" in r) || r.error !== "failed") return r;
    signal.throwIfAborted();
    return this.use.windows?.(job, signal);
  }

  private async libre(copy: string, to: string, out: string, signal: AbortSignal): Promise<string> {
    const exe = this.use.libre(this.home);
    if (!exe) throw new OfficeError("no program that can open it was found: Microsoft Office, WPS Office or LibreOffice", "none");
    const profile = path.join(await this.dir(), "profile");
    await mkdir(profile, { recursive: true });
    try {
      return await this.use.convert(exe, { file: copy, to, out, profile, timeoutMs: LIBRE_TIMEOUT_MS }, signal);
    } catch (e) {
      signal.throwIfAborted();
      throw new OfficeError(`${e instanceof Error ? e.message : String(e)}. The file may be damaged or protected by a password`);
    }
  }

  private why(r: { error: string; engine?: string; message?: string }): OfficeError {
    const who = r.engine ?? "The office program";
    if (r.error === "timeout") return new OfficeError(`${who} did not finish within ${TIMEOUT_MS / 1000}s. The file may be damaged, protected by a password, or very large`);
    return new OfficeError(`${who} could not open it: ${r.message ?? "unknown error"}. It may be damaged or protected by a password`);
  }
}
