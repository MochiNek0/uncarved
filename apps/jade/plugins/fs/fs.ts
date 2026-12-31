// 文件工具：read_file / write_file / edit_file / list_dir / glob，以及 grep（见 grep.ts）。
//
// 路径可以是相对路径（相对于工作目录）或绝对路径。工具本身不做权限判断：那是审批插件的事。
//
// 修改已有文件之前必须先读过它，且读过之后文件没有被别人（用户、bash 命令）改过，
// 否则模型是按过时的内容在改，会覆盖掉别人的修改。和修改在同一次回复里发出的读取不算：
// 那次修改的内容是模型看到读取结果之前就写好的。

import type { Stats } from "node:fs";
import { mkdir, open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Block, Message, Tool } from "uncarved";
import type { ToolMeta } from "@uncarved/jade-api";
import type { Office } from "../office/types.ts";
import { grepTool } from "./grep.ts";
import { MAX_PDF_BYTES, PAGES_HELP, readPdf } from "./pdf.ts";
import { globMatcher, run, spawn, text as readText } from "./sys.ts";
import { FRAMES_HELP, FROM_HELP, readVideo, TO_HELP, VIDEO_TYPES } from "./video.ts";

const MAX_LINES = 2000;
const MAX_LINE_CHARS = 2000;
/** 一次 read_file 返回的文本上限（约 25k token） */
const MAX_READ_CHARS = 100_000;
const MAX_GLOB = 500;
const MAX_IMAGE_BYTES = 5_000_000;
/** read_file 读文本文件的上限：整个文件要读进内存、按行切开，再大的（日志、数据文件）用 grep 或 shell 看一部分 */
export const MAX_TEXT_BYTES = 32 * 1024 * 1024;

/**
 * 读一个普通文件，最多 max 字节，每读一块看一次 signal（Esc 能停下，I-9）。超过 max 时返回读到的字节数（不再往下读）。
 * 不是普通文件（FIFO、设备、套接字）的要先挡掉：打开 FIFO 会一直等，/dev/zero 读不完
 */
export async function readCapped(full: string, max: number, signal?: AbortSignal): Promise<Buffer | { over: number }> {
  signal?.throwIfAborted();
  const fh = await open(full, "r");
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(1 << 20);
    while (true) {
      signal?.throwIfAborted();
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > max) return { over: total };
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await fh.close().catch(() => {});
  }
}

/** 能修改的已有文件：FIFO 一读就卡住，太大的 read_file 也读不了、改不了。不能时返回原因 */
const uneditable = (shown: string, info: Stats): string | undefined => {
  if (!info.isFile()) return notRegular(shown);
  if (info.size > MAX_TEXT_BYTES) return `${shown} is ${info.size} bytes; files of over ${MAX_TEXT_BYTES} bytes cannot be changed with this tool. Use the shell`;
  return undefined;
};

/** FIFO、设备、套接字之类：read_file 和 @ 引用都不读 */
export const notRegular = (shown: string) => `${shown} is not a regular file (a pipe, device or socket) and cannot be read`;
const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
/** 遍历目录时跳过 */
export const SKIP_DIRS = new Set([".git", "node_modules"]);
const SKIP_GIT = new Set([".git"]);

/**
 * 从 root 往下要跳过的目录：root 本身在 node_modules 里时（查一个依赖包的源码）不跳过 node_modules，
 * 不然包里套的 node_modules/@scope/... 全被跳过、什么都找不到，模型只好改用 bash 的 grep、find
 */
export function skipDirs(root: string): ReadonlySet<string> {
  return path.resolve(root).split(/[\\/]/).includes("node_modules") ? SKIP_GIT : SKIP_DIRS;
}

const str = { type: "string" } as const;
const int = { type: "integer" } as const;

export function resolveIn(cwd: string, p: string): string {
  return path.resolve(cwd, p);
}

/** 显示用：工作目录内的路径用相对形式，统一为正斜杠 */
export function display(cwd: string, full: string): string {
  const rel = path.relative(cwd, full);
  const shown = rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel : full;
  return shown.split(path.sep).join("/");
}

export interface FsOptions {
  /** 模型调用的次数，每次调用模型前加一（见 index.ts 的 model.before hook）。不给就不检查同一次回复里的先读后改 */
  responses?: { readonly calls: number };
  /** grep 用的 ripgrep，默认 "rg"；null 表示不用（测试） */
  rg?: string | null;
  /** 记录读过的文件；给了才能在压缩后让它们失效（见 SeenFiles.prune） */
  seen?: SeenFiles;
  /** 模型能不能直接读 PDF（models@1 的 pdf），每次读时取。不能读时 read_file 在本地把 PDF 转成文字；不给时算能读 */
  pdf?: () => boolean;
  /** 模型能不能直接看视频（models@1 的 video），每次读时取。不能看时 read_file 在本地抽帧；不给时算不能看 */
  video?: () => boolean;
  /** office@1（jade/office）：读 Word、Excel、PowerPoint 文件，每次读时取。没有时它们是读不了的二进制文件 */
  office?: () => Office | undefined;
}

/** 读过或写过的文件当时的样子；只在本会话、本进程内有效，恢复的会话要重新读 */
interface Seen {
  mtimeMs: number;
  size: number;
  /** 读取时的 responses.calls；写入的文件模型知道内容，记为 -1 */
  call: number;
  /**
   * 模型从哪一次调用知道这个文件的内容：read_file 或 write_file 的 toolUseId。
   * edit_file 只改了一部分，模型知道的仍是之前那次读取（加上改动），所以沿用原来的
   */
  id?: string;
}

/** 本会话读过、写过的文件 */
export class SeenFiles {
  readonly files = new Map<string, Seen>();
  /** 因为压缩而失效的文件：再改时说明原因，而不是说"没读过" */
  readonly dropped = new Set<string>();

  /**
   * 压缩或清理之后，模型看不到当初读到（写入）的内容了，但 mtime 和 size 没变，修改仍会放行；
   * write_file 可能凭摘要里的记忆写出整个文件。这里按最终的投影检查：那次调用已被总结掉（投影里没有它的 tool_use），
   * 或者结果已被清理（tool_result 里没有工具自己给的内容，只剩插件的占位说明），就当作没读过
   */
  prune(projection: Message[]): void {
    const uses = new Set<string>();
    const cleared = new Set<string>();
    for (const m of projection) {
      for (const b of m.content) {
        if (b.kind === "tool_use") uses.add(b.id);
        else if (b.kind === "tool_result" && !b.content.some((c) => c.origin.by === "tool")) cleared.add(b.toolUseId);
      }
    }
    for (const [full, s] of this.files) {
      if (s.id === undefined || (uses.has(s.id) && !cleared.has(s.id))) continue;
      this.files.delete(full);
      this.dropped.add(full);
    }
  }
}

export function fsTools(cwd: string, opts: FsOptions = {}): (Tool & { meta?: ToolMeta })[] {
  const at = (p: unknown) => resolveIn(cwd, p as string);
  const tracked = opts.seen ?? new SeenFiles();
  const seen = tracked.files;
  /**
   * 文件没变时保留更早的 call：之前的回复里读过，这次回复里又读一遍，不影响修改。
   * id 为 undefined 表示沿用原来的（edit_file）
   */
  const remember = (full: string, info: Stats, call: number, id: string | undefined) => {
    const s = seen.get(full);
    const same = s !== undefined && s.mtimeMs === info.mtimeMs && s.size === info.size;
    seen.set(full, { mtimeMs: info.mtimeMs, size: info.size, call: same ? Math.min(s.call, call) : call, id: id ?? s?.id });
    tracked.dropped.delete(full);
  };
  /** 不能修改已有文件的原因；可以修改时返回 undefined。text 是文件现在的内容 */
  const staleness = (full: string, info: Stats): string | undefined => {
    const shown = display(cwd, full);
    const modified = `${shown} has been modified since it was last read (by the user or a command). Read it again before changing it.`;
    const s = seen.get(full);
    if (s) {
      if (s.mtimeMs !== info.mtimeMs || s.size !== info.size) return modified;
      if (opts.responses && s.call === opts.responses.calls) {
        return `${shown} was read in the same response as this change, so the change was written before its content was seen. Check the read_file result, then make the change in your next response.`;
      }
      return undefined;
    }
    if (tracked.dropped.has(full)) {
      return `The earlier read of ${shown} was compacted out of the conversation, so its content is no longer in context. Read it again before changing it.`;
    }
    return `${shown} exists but has not been read in this session. Read it with read_file before changing it.`;
  };

  const readFileTool: Tool = {
    name: "read_file",
    description:
      "Read a UTF-8 text file, an image (png, jpg, gif, webp), a PDF or a video (mp4, mov, webm, mkv, avi and others; needs ffmpeg). Text is returned as lines prefixed with their 1-based line number and a tab. " +
      `At most ${MAX_LINES} lines (about ${MAX_READ_CHARS / 1000}k characters) are returned per call; use offset (1-based start line) and limit to page through larger files. ` +
      `Lines longer than ${MAX_LINE_CHARS} characters are cut and marked "[line truncated]"; do not copy a cut line into edit_file. ` +
      "A PDF is read in pages (see pages). " +
      (opts.office?.() ? "Word, Excel and PowerPoint files (docx, xlsx, pptx) are returned as text, in lines like a text file: with formulas, comments, tracked changes and speaker notes, without the layout. " : "") +
      "A video comes with its length, size and text subtitles, and as still frames with their times (or as the video itself when the model can watch videos): " +
      "read the whole video first, then read again with from, to and frames to look closely at a part; this is much quicker than taking frames with ffmpeg yourself.",
    inputSchema: {
      type: "object",
      properties: {
        path: str,
        offset: int,
        limit: int,
        pages: { type: "string", description: PAGES_HELP },
        from: { type: "string", description: FROM_HELP },
        to: { type: "string", description: TO_HELP },
        frames: { type: "integer", description: FRAMES_HELP },
      },
      required: ["path"],
      additionalProperties: false,
    },
    effect: "read",
    concurrency: "safe",
    idempotent: true,
    async execute(input, ctx) {
      const { path: p, offset = 1, limit = MAX_LINES, pages, from, to, frames } = input as {
        path: string;
        offset?: number;
        limit?: number;
        pages?: string;
        from?: string | number;
        to?: string | number;
        frames?: number;
      };
      if (limit < 1) return { content: "limit must be at least 1", isError: true };
      const full = at(p);
      const info = await stat(full);
      if (info.isDirectory()) return { content: `${display(cwd, full)} is a directory; use list_dir`, isError: true };
      if (!info.isFile()) return { content: notRegular(display(cwd, full)), isError: true };
      const mediaType = IMAGE_TYPES[path.extname(full).toLowerCase()];
      if (mediaType) {
        const data = info.size > MAX_IMAGE_BYTES ? { over: info.size } : await readCapped(full, MAX_IMAGE_BYTES, ctx.signal);
        if (!Buffer.isBuffer(data)) return { content: `image is ${data.over}${data.over > info.size ? "+" : ""} bytes; at most ${MAX_IMAGE_BYTES} can be read`, isError: true };
        const image: Block = {
          kind: "image",
          source: { type: "base64", media_type: mediaType, data: data.toString("base64") },
          origin: { by: "tool", name: "read_file" },
          trust: "untrusted",
        };
        return { content: [image] };
      }
      if (VIDEO_TYPES[path.extname(full).toLowerCase()]) {
        return readVideo(full, { from, to, frames, native: opts.video?.() ?? false, name: display(cwd, full), origin: { by: "tool", name: "read_file" }, signal: ctx.signal });
      }
      if (path.extname(full).toLowerCase() === ".pdf") {
        const data = info.size > MAX_PDF_BYTES ? { over: info.size } : await readCapped(full, MAX_PDF_BYTES, ctx.signal);
        if (!Buffer.isBuffer(data)) return { content: `PDF is ${data.over}${data.over > info.size ? "+" : ""} bytes; at most ${MAX_PDF_BYTES} can be read`, isError: true };
        // 有的模型把可选参数都填上，pages 给 ""：当没给
        return readPdf(data, { pages: pages || undefined, documents: opts.pdf?.() ?? true, name: display(cwd, full), origin: { by: "tool", name: "read_file" }, signal: ctx.signal });
      }
      // 有的模型把可选参数都填上：不管 pages、不报错，但说一声，免得它以为读到的就是那几页
      const pagesIgnored = pages ? "\n(pages is only for PDF files and was ignored; use offset and limit for text)" : "";
      const office = opts.office?.();
      if (office?.handles(full)) {
        const data = info.size > office.maxBytes ? { over: info.size } : await readCapped(full, office.maxBytes, ctx.signal);
        if (!Buffer.isBuffer(data)) return { content: `${display(cwd, full)} is ${data.over}${data.over > info.size ? "+" : ""} bytes; at most ${office.maxBytes} can be read`, isError: true };
        const r = await office.read(data, { name: display(cwd, full), offset, limit, signal: ctx.signal });
        return r.isError ? r : { content: r.content + pagesIgnored };
      }
      const read = info.size > MAX_TEXT_BYTES ? { over: info.size } : await readCapped(full, MAX_TEXT_BYTES, ctx.signal);
      if (!Buffer.isBuffer(read)) {
        return {
          content: `${display(cwd, full)} is ${read.over > info.size ? "over " : ""}${read.over > info.size ? MAX_TEXT_BYTES : read.over} bytes; read_file reads files of up to ${MAX_TEXT_BYTES} bytes. Use grep to find the part you need, or the shell to print part of it`,
          isError: true,
        };
      }
      const buf = read;
      if (buf.subarray(0, 8000).includes(0)) {
        return { content: `${display(cwd, full)} is a binary file (${buf.length} bytes) and cannot be shown as text`, isError: true };
      }
      // 不是 UTF-8 的文件（多半是 GBK）照样给模型看，但不算读过：改它会把原来的字节写坏
      const strict = utf8(buf);
      const text = strict ?? legacyText(buf);
      const pagesNote =
        pagesIgnored +
        ((from !== undefined && from !== "") || (to !== undefined && to !== "") || frames ? "\n(from, to and frames are only for videos and were ignored)" : "");
      const note = (strict === undefined ? `\n(${notUtf8(display(cwd, full))})` : "") + pagesNote;
      if (strict !== undefined) remember(full, info, opts.responses?.calls ?? -1, ctx?.toolUseId);
      if (text.length === 0) return { content: "(empty file)" };
      const lines = text.split(/\r?\n/);
      if (lines.at(-1) === "") lines.pop();
      const start = Math.max(1, offset);
      const slice = lines.slice(start - 1, start - 1 + Math.min(limit, MAX_LINES));
      if (slice.length === 0) return { content: `(file has ${lines.length} lines; offset ${start} is past the end)`, isError: true };
      // 按整行截断到 MAX_READ_CHARS：压缩过的代码、lock 文件一次就能占掉大半个上下文
      const out: string[] = [];
      let size = 0;
      for (const [i, l] of slice.entries()) {
        const row = `${start + i}\t${l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}… [line truncated: ${l.length} characters]` : l}`;
        if (out.length > 0 && size + row.length + 1 > MAX_READ_CHARS) break;
        out.push(row);
        size += row.length + 1;
      }
      const body = out.join("\n");
      const end = start + out.length - 1;
      if (out.length < slice.length) {
        return { content: `${body}\n(output capped at about ${MAX_READ_CHARS} characters: showing lines ${start}-${end} of ${lines.length}; continue with offset ${end + 1})${note}` };
      }
      return { content: (end < lines.length ? `${body}\n(showing lines ${start}-${end} of ${lines.length})` : body) + note };
    },
  };

  const writeFileTool: Tool & { meta: ToolMeta } = {
    name: "write_file",
    meta: { writes: "path" },
    description:
      "Create a file or overwrite it with the complete new content. Missing parent directories are created. " +
      "An existing file must have been read with read_file first. Prefer edit_file for changing part of an existing file.",
    inputSchema: {
      type: "object",
      properties: { path: str, content: str },
      required: ["path", "content"],
      additionalProperties: false,
    },
    effect: "write",
    concurrency: "exclusive",
    // 写入完整内容，重复执行结果相同
    idempotent: true,
    async execute(input, ctx) {
      const { path: p, content: given } = input as { path: string; content: string };
      const full = at(p);
      if (OFFICE_FILE.test(full)) return { content: notText(display(cwd, full)), isError: true };
      const info = await statOrUndefined(full);
      if (info?.isDirectory()) return { content: `${display(cwd, full)} is a directory`, isError: true };
      const unfit = info && uneditable(display(cwd, full), info);
      if (unfit) return { content: unfit, isError: true };
      // 同样内容重复写入（崩溃后重跑）不算覆盖别人的修改
      const before = info ? utf8(await readFile(full)) ?? undefined : null;
      if (before === undefined) return { content: notUtf8(display(cwd, full)), isError: true };
      // read_file 不显示换行风格和 BOM：覆盖已有文件时沿用原来的，否则整个文件每一行都算改了
      const content = before === null ? given : keepStyle(before, given);
      const problem = info && before !== null && before !== content ? staleness(full, info) : undefined;
      if (problem) return { content: problem, isError: true };
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content);
      remember(full, await stat(full), -1, ctx?.toolUseId);
      // 和 read_file 一样数行：末尾的换行不算多出一行
      const lines = content === "" ? 0 : content.split(/\r?\n/).length - (/\r?\n$/.test(content) ? 1 : 0);
      return { content: `Wrote ${lines} lines to ${display(cwd, full)}` };
    },
  };

  /** edit_file 和 multi_edit 共用：检查文件能否修改，按顺序应用全部替换，全部成功才写入 */
  const applyEdits = async (p: string, edits: Edit[]) => {
    const full = at(p);
    const shown = display(cwd, full);
    const info = await statOrUndefined(full);
    if (!info) {
      return { content: seen.has(full) ? `${shown} no longer exists` : `${shown} does not exist; use write_file to create it`, isError: true };
    }
    if (OFFICE_FILE.test(full)) return { content: notText(shown), isError: true };
    const unfit = uneditable(shown, info);
    if (unfit) return { content: unfit, isError: true };
    const text = utf8(await readFile(full));
    if (text === undefined) return { content: notUtf8(shown), isError: true };
    const problem = staleness(full, info);
    if (problem) return { content: problem, isError: true };
    let next = text;
    let total = 0;
    for (const [i, e] of edits.entries()) {
      const r = replaceIn(next, e, shown);
      if (typeof r === "string") return { content: edits.length > 1 ? `edit ${i + 1} of ${edits.length}: ${r}. No edits were applied.` : r, isError: true };
      next = r.text;
      total += r.count;
    }
    await writeFile(full, next);
    remember(full, await stat(full), -1, undefined);
    return { content: `Edited ${shown} (${total} replacement${total === 1 ? "" : "s"})` };
  };

  const editFileTool: Tool & { meta: ToolMeta } = {
    name: "edit_file",
    meta: { writes: "path" },
    description:
      "Replace exact text in a file. old_string must match the file exactly (including whitespace and indentation) " +
      "and must be unique unless replace_all is true. The file must have been read with read_file first, " +
      "and is refused if it changed since then. Use multi_edit for several changes to one file.",
    inputSchema: {
      type: "object",
      properties: { path: str, old_string: str, new_string: str, replace_all: { type: "boolean" } },
      required: ["path", "old_string", "new_string"],
      additionalProperties: false,
    },
    effect: "write",
    concurrency: "exclusive",
    // 第二次执行时 old_string 可能已经不存在，或者被替换两次
    idempotent: false,
    async execute(input) {
      const { path: p, ...edit } = input as { path: string } & Edit;
      return applyEdits(p, [edit]);
    },
  };

  const multiEditTool: Tool & { meta: ToolMeta } = {
    name: "multi_edit",
    meta: { writes: "path" },
    description:
      "Make several exact-text replacements in one file at once. The edits are applied in order, each to the result of the previous one, " +
      "with the same rules as edit_file. Either all edits succeed or the file is left unchanged.",
    inputSchema: {
      type: "object",
      properties: {
        path: str,
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: { old_string: str, new_string: str, replace_all: { type: "boolean" } },
            required: ["old_string", "new_string"],
            additionalProperties: false,
          },
        },
      },
      required: ["path", "edits"],
      additionalProperties: false,
    },
    effect: "write",
    concurrency: "exclusive",
    idempotent: false,
    async execute(input) {
      const { path: p, edits } = input as { path: string; edits: Edit[] };
      if (edits.length === 0) return { content: "edits must not be empty", isError: true };
      return applyEdits(p, edits);
    },
  };

  const listDirTool: Tool = {
    name: "list_dir",
    description: "List the entries of a directory. Directories end with '/'.",
    inputSchema: { type: "object", properties: { path: str }, required: ["path"], additionalProperties: false },
    effect: "read",
    concurrency: "safe",
    idempotent: true,
    async execute(input) {
      const entries = await readdir(at((input as { path: string }).path), { withFileTypes: true });
      const names = entries.map((e) => e.name + (e.isDirectory() ? "/" : "")).sort();
      return { content: names.length > 0 ? names.join("\n") : "(empty directory)" };
    },
  };

  const globTool: Tool = {
    name: "glob",
    description:
      `Find files by glob pattern (e.g. "src/**/*.ts"), relative to path (default: the working directory). ` +
      `Unlike grep's include, "*.ts" matches only directly under path; use "**/*.ts" for any depth. ` +
      `Skips files ignored by git, .git and node_modules (node_modules is searched when path is inside one). Returns at most ${MAX_GLOB} paths.`,
    inputSchema: {
      type: "object",
      properties: { pattern: str, path: str },
      required: ["pattern"],
      additionalProperties: false,
    },
    effect: "read",
    concurrency: "safe",
    idempotent: true,
    async execute(input, { signal }) {
      const { pattern, path: p = "." } = input as { pattern: string; path?: string };
      const root = at(p);
      const out: string[] = [];
      let more = false;
      const match = await globMatcher(pattern);
      const skip = skipDirs(root);
      const unread: string[] = [];
      const tracked = await gitFiles(root, unread);
      const candidates = tracked
        ? filterAsync(tracked, async (rel) => {
            if (!match(rel)) return false;
            const full = path.join(root, rel);
            // 工作区里删掉了的不算；看不了的（没有权限）说一声
            const info = await stat(full).catch((e: NodeJS.ErrnoException) => void (e.code !== "ENOENT" && unread.push(full)));
            return Boolean(info?.isFile());
          })
        : scanGlob(root, match, signal, unread);
      for await (const rel of candidates) {
        signal.throwIfAborted();
        if (rel.split(/[\\/]/).some((seg) => skip.has(seg))) continue;
        if (out.length >= MAX_GLOB) {
          more = true;
          break;
        }
        out.push(display(cwd, path.join(root, rel)));
      }
      out.sort();
      // 和 grep 的 include 不同，不含 / 的模式只匹配第一层：模型常按 grep 的习惯写
      const missed = more ? "" : incomplete(cwd, unread);
      if (out.length === 0) return { content: (pattern.includes("/") || pattern.startsWith("**") ? "No files matched" : `No files matched. "${pattern}" only matches directly under ${p === "." ? "the working directory" : p}; use "**/${pattern}" to search at any depth.`) + missed };
      return { content: out.join("\n") + missed + (more ? `\n(more than ${MAX_GLOB} matches; narrow the pattern)` : "") };
    },
  };

  return [readFileTool, writeFileTool, editFileTool, multiEditTool, listDirTool, globTool, grepTool(cwd, { rg: opts.rg })];
}

export interface Edit {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

/** 按 edit_file / multi_edit 的规则把 edits 依次应用到 text 上；失败时返回原因。审批预览用它算出修改后的内容 */
export function applyEditsToText(text: string, edits: Edit[], shown: string): string | { text: string } {
  let next = text;
  for (const [i, e] of edits.entries()) {
    const r = replaceIn(next, e, shown);
    if (typeof r === "string") return edits.length > 1 ? `edit ${i + 1} of ${edits.length}: ${r}` : r;
    next = r.text;
  }
  return { text: next };
}

/** 按 UTF-8 解码（BOM 留着）；不是合法的 UTF-8 时 undefined */
export function utf8(buf: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return undefined;
  }
}

/** 不是 UTF-8 的文本只用来显示：按 GB18030（含 GBK）解码，运行时不支持时按 UTF-8 解码、坏的字节显示成 U+FFFD */
function legacyText(buf: Buffer): string {
  try {
    return new TextDecoder("gb18030").decode(buf);
  } catch {
    return buf.toString("utf8");
  }
}

/** 写进文字就打不开了的文件。没有 .dot：Graphviz 的文本文件也用它，而旧的 Word 模板不是合法的 UTF-8，本来就改不了 */
const OFFICE_FILE = /\.(docx|docm|dotx|dotm|xlsx|xlsm|xltx|xltm|pptx|pptm|potx|potm|ppsx|ppsm|doc|xls|xlt|ppt|pps)$/i;
const notText = (shown: string) =>
  `${shown} is an Office file, not a text file: write_file and edit_file would leave a file that Office cannot open. Create or change it with a script that uses a library for this format.`;

const notUtf8 = (shown: string) =>
  `${shown} is not valid UTF-8 (read_file shows it decoded as GB18030). write_file and edit_file only handle UTF-8 and would corrupt it, so they refuse it: ` +
  "change it with a command that keeps its encoding, or ask the user before converting it to UTF-8.";

/** text 里多数换行是 CRLF 时返回 "\r\n"，多数是 LF 时返回 "\n"，一样多或没有换行时返回 fallback */
function eolOf(text: string, fallback: string): string {
  const crlf = text.split("\r\n").length - 1;
  const lf = text.split("\n").length - 1 - crlf;
  return crlf > lf ? "\r\n" : lf > crlf ? "\n" : fallback;
}

/** 原文件主要用 CRLF、新内容只有 LF 时换成 CRLF；原文件有 BOM、新内容没有时补上 */
export function keepStyle(before: string, content: string): string {
  let out = content;
  if (eolOf(before, "\n") === "\r\n" && !out.includes("\r\n")) out = out.replaceAll("\n", "\r\n");
  if (before.startsWith("﻿") && !out.startsWith("﻿")) out = `﻿${out}`;
  return out;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 在 text 上做一次替换；失败时返回原因 */
function replaceIn(text: string, { old_string, new_string, replace_all }: Edit, shown: string): { text: string; count: number } | string {
  if (old_string === new_string) return "old_string and new_string are identical";
  if (old_string === "") return "old_string must not be empty; use write_file to create a file";
  // read_file 不显示换行风格：old_string 里的换行匹配 LF 和 CRLF，CRLF 文件、换行混用的文件都能对上
  const pattern = new RegExp(old_string.split(/\r?\n/).map(escapeRegExp).join("\\r?\\n"), "g");
  const count = text.match(pattern)?.length ?? 0;
  if (count === 0) return `old_string not found in ${shown}${nearMiss(text, old_string)}`;
  if (count > 1 && !replace_all) {
    return `old_string occurs ${count} times in ${shown} (${linesOf(text, pattern, 5)}); add context to make it unique or set replace_all`;
  }
  // new_string 的换行沿用被替换那段的；那段只有一行时沿用整个文件的，单行改成多行也不会混进 LF
  const fileEol = eolOf(text, "\n");
  const to = (matched: string) => (new_string.includes("\r\n") ? new_string : new_string.replaceAll("\n", eolOf(matched, fileEol)));
  // 用函数作替换值，new_string 里的 $& $1 等不会被当成替换模式
  return { text: text.replace(replace_all ? pattern : new RegExp(pattern.source), to), count: replace_all ? count : 1 };
}

/** pattern 前 max 处匹配所在的行号，例如 "lines 3, 17, 40" */
function linesOf(text: string, pattern: RegExp, max: number): string {
  const found: number[] = [];
  let line = 1;
  let from = 0;
  for (const m of text.matchAll(new RegExp(pattern.source, "g"))) {
    for (let i = from; i < m.index; i++) if (text.charCodeAt(i) === 10) line++;
    from = m.index;
    found.push(line);
    if (found.length === max) break;
  }
  return `line${found.length > 1 ? "s" : ""} ${found.join(", ")}${found.length === max ? ", …" : ""}`;
}

/**
 * old_string 找不到时帮模型定位：忽略空白后能匹配到哪几行，或者第一行出现在哪里。
 * 只给提示，不自动按模糊匹配修改：那样可能改错地方
 */
export function nearMiss(text: string, needle: string): string {
  // 最常见的一种：把 read_file 每行开头的行号和制表符一起抄进来了
  const raw = needle.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (raw.length > 0 && raw.every((l) => /^\s*\d+\t/.test(l))) {
    return ". It seems to include read_file's line-number prefixes (the number and tab at the start of each line); they are not part of the file. Remove them and keep the rest exactly";
  }
  const norm = (l: string) => l.trim().replace(/\s+/g, " ");
  const lines = text.split(/\r?\n/).map(norm);
  const want = needle.split(/\r?\n/).map(norm);
  while (want.length > 1 && want.at(-1) === "") want.pop();
  while (want.length > 1 && want[0] === "") want.shift();
  if (want.every((l) => l === "")) return "";
  const hits: number[] = [];
  for (let i = 0; i + want.length <= lines.length && hits.length < 3; i++) {
    if (want.every((l, k) => (k === 0 || k === want.length - 1 ? lines[i + k]!.includes(l) : lines[i + k] === l))) hits.push(i);
  }
  if (hits.length > 0) {
    const where = hits.map((i) => (want.length > 1 ? `${i + 1}-${i + want.length}` : `${i + 1}`)).join(", ");
    return `. It matches line${hits.length > 1 || want.length > 1 ? "s" : ""} ${where} if whitespace is ignored: indentation, tabs or trailing spaces differ. Copy the exact text from read_file`;
  }
  const first = want.find((l) => l !== "")!;
  const at = lines.findIndex((l) => l.includes(first));
  if (at >= 0 && want.length > 1) return `. Its first line "${first.slice(0, 80)}" appears at line ${at + 1}, but the lines after it differ; read that part of the file again`;
  return "";
}

export const statOrUndefined = (full: string) => stat(full).catch(() => undefined);

/**
 * root 在 git 仓库里时，用 git 列出未被忽略的文件（已跟踪的和未跟踪的），路径相对于 root、用正斜杠。
 * 不在仓库里或没有 git 时返回 undefined
 */
async function gitFiles(root: string, unread: string[]): Promise<string[] | undefined> {
  try {
    // LC_ALL：下面要认 git 的警告
    const proc = await spawn(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, env: { ...process.env, LC_ALL: "C" } });
    const [out, err, code] = await Promise.all([readText(proc.stdout), readText(proc.stderr), proc.exited]);
    if (code !== 0) return undefined;
    const closed = [...err.matchAll(/could not open directory '(.+?)\/?':/g)].map((m) => m[1]!);
    if (closed.length > 0) {
      // 警告里的路径相对于仓库根，不是 root；--show-cdup 是从 root 到仓库根的 "../"
      const up = (await run(["git", "rev-parse", "--show-cdup"], { cwd: root })).stdout.trim();
      unread.push(...closed.map((p) => path.resolve(root, up, p)));
    }
    // 合并冲突中的文件会出现多次
    return [...new Set(out.split("\0").filter(Boolean))];
  } catch {
    return undefined;
  }
}

/** 搜索时有目录、文件读不了：接在结果后面的一句，免得模型以为搜全了；都读到了时是空的 */
export function incomplete(cwd: string, unread: readonly string[]): string {
  const all = [...new Set(unread)];
  if (all.length === 0) return "";
  const more = all.length > 3 ? ` and ${all.length - 3} more` : "";
  return `\n(search incomplete: could not read ${all.slice(0, 3).map((p) => display(cwd, p)).join(", ")}${more})`;
}

/** 读不了的目录放进 unread（walk 的在遍历时放） */
export async function listFiles(root: string, signal: AbortSignal, unread: string[]): Promise<Iterable<string> | AsyncIterable<string>> {
  const skip = skipDirs(root);
  const tracked = await gitFiles(root, unread);
  if (!tracked) return walk(root, signal, unread, true, skip);
  return tracked.filter((rel) => !rel.split("/").some((seg) => skip.has(seg))).map((rel) => path.join(root, rel));
}

/** 不在 git 仓库里时的 glob：遍历目录，跳过隐藏文件和目录（和原先 Bun.Glob#scan 的默认行为一致），产出相对路径 */
async function* scanGlob(root: string, match: (rel: string) => boolean, signal: AbortSignal, unread: string[]): AsyncIterable<string> {
  for await (const full of walk(root, signal, unread, true, skipDirs(root))) {
    const rel = path.relative(root, full).split(path.sep).join("/");
    if (rel.split("/").some((seg) => seg.startsWith("."))) continue;
    if (match(rel)) yield rel;
  }
}

async function* filterAsync<T>(items: Iterable<T>, keep: (item: T) => Promise<boolean>): AsyncIterable<T> {
  for (const item of items) if (await keep(item)) yield item;
}

async function* walk(dir: string, signal: AbortSignal, unread: string[], top = true, skip: ReadonlySet<string> = SKIP_DIRS): AsyncIterable<string> {
  signal.throwIfAborted();
  let found;
  try {
    found = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    // 没有权限读的子目录（Windows 上的系统目录）跳过并记下，不让整个搜索失败；要找的目录本身读不了照样报错
    const code = (err as NodeJS.ErrnoException).code;
    if (top || (code !== "EPERM" && code !== "EACCES")) throw err;
    unread.push(dir);
    return;
  }
  // readdir 的顺序随文件系统而定（APFS 不排序），按名字排好，结果在各平台一致
  const entries = found.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!skip.has(e.name)) yield* walk(full, signal, unread, false, skip);
    } else if (e.isFile()) {
      yield full;
    }
  }
}
