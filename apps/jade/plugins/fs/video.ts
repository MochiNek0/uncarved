// read_file 读视频：用本机的 ffprobe、ffmpeg（不在 PATH 里时报错说怎么装）。
//
// 模型能直接看视频时（models@1 的 video，JADE_VIDEO）发视频本身：小的 mp4、webm、mov 原样发，
// 太大、给了时间段或别的格式的先压成 720p、每秒 2 帧的 mp4；压完还太大时改发抽的帧。
// 不能看视频的模型（或者给了 frames）发抽的帧：在时间段里平均取 frames 帧，每帧前面一行写着时间，
// 多帧时每帧缩到最长边 FRAME_SIDE，只要一帧时是原来的大小（发出前 jade/models 照常缩到 1568）。
// 两种都带上视频的信息（时长、大小、帧率、有没有声音）和文字字幕（有的话，按时间段截取）。
// 声音不转文字。

import { randomUUID } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Block, Origin } from "uncarved";
import { spawn } from "./sys.ts";

/** 认得的视频扩展名（不含 .ts：那多半是 TypeScript） */
export const VIDEO_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".flv": "video/x-flv",
  ".wmv": "video/x-ms-wmv",
  ".mpg": "video/mpeg",
  ".mpeg": "video/mpeg",
  ".3gp": "video/3gpp",
};
/** 原样能发给模型的格式 */
const SENDABLE = new Set(["video/mp4", "video/webm", "video/quicktime"]);
/** 发给模型的视频最多这么大（文件字节数；base64 后约多三分之一，jade/models 的总量是 20 MB） */
export const MAX_NATIVE_BYTES = 12_000_000;
export const DEFAULT_FRAMES = 12;
export const MAX_FRAMES = 30;
/** 多帧时每帧的最长边 */
const FRAME_SIDE = 640;
/** 同时跑几个 ffmpeg 取帧 */
const PARALLEL = 4;
/** 字幕最多带这么多个字符 */
const MAX_SUBTITLE_CHARS = 6000;
/** 只要一帧时带这一刻前后这么多秒的字幕 */
const SINGLE_SUBTITLE_S = 5;
/** 文字字幕的编码：图像字幕（PGS、DVD）读不出文字 */
const TEXT_SUBTITLES = new Set(["subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"]);

export const FROM_HELP = 'Video only: where to start, in seconds ("90") or as a time ("1:30", "1:02:03.5"). Default: the start.';
export const TO_HELP = 'Video only: where to stop, like from. Default: the end.';
export const FRAMES_HELP = `Video only: how many still frames to take, spread evenly from "from" to "to" (1-${MAX_FRAMES}, default ${DEFAULT_FRAMES}); 1 gives the frame at "from" at full size. With it a model that can watch videos also gets frames instead of the video.`;

export interface VideoOptions {
  from?: string | number;
  to?: string | number;
  frames?: number;
  /** 模型能不能直接看视频 */
  native: boolean;
  /** 显示用的路径 */
  name: string;
  origin: Origin;
  signal?: AbortSignal;
  /** 测试用：别的程序名 */
  ffmpeg?: string;
  ffprobe?: string;
}

export type VideoResult = { content: string | Block[]; isError?: boolean };

interface Probe {
  duration: number;
  width: number;
  height: number;
  fps?: number;
  codec?: string;
  audio: boolean;
  /** 文字字幕的流号和语言 */
  subtitles: { index: number; language?: string }[];
}

const INSTALL =
  "reading a video needs ffmpeg (ffprobe and ffmpeg on PATH), which is not installed. Tell the user; it can be installed with `winget install Gyan.FFmpeg` on Windows, `brew install ffmpeg` on macOS or the system's package manager on Linux";

export async function readVideo(full: string, opts: VideoOptions): Promise<VideoResult> {
  try {
    return await read(full, opts);
  } catch (e) {
    // ffprobe、ffmpeg 哪个不在 PATH 里都说怎么装（只装了 ffprobe 的也有）
    if (e instanceof MissingProgram) return { content: INSTALL, isError: true };
    throw e;
  }
}

/** exec 启动不了程序（不在 PATH 里） */
class MissingProgram extends Error {}

async function read(full: string, opts: VideoOptions): Promise<VideoResult> {
  const ffprobe = opts.ffprobe ?? "ffprobe";
  const ffmpeg = opts.ffmpeg ?? "ffmpeg";
  const r = await exec([ffprobe, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", full], opts.signal);
  if (r.code !== 0) return { content: `ffprobe could not read ${opts.name}: ${r.stderr.trim() || `exit code ${r.code}`}`, isError: true };
  const probe = parseProbe(r.stdout.toString("utf8"));
  if (typeof probe === "string") return { content: `${opts.name}: ${probe}`, isError: true };

  // 有的模型把可选参数都填上（"" 和 0）：当没给
  const range = parseRange(opts.from, opts.to, probe.duration);
  if (typeof range === "string") return { content: range, isError: true };
  const frames = opts.frames === undefined || opts.frames === 0 ? undefined : opts.frames;
  if (frames !== undefined && (!Number.isInteger(frames) || frames < 1 || frames > MAX_FRAMES)) {
    return { content: `frames must be a whole number from 1 to ${MAX_FRAMES}, got ${frames}`, isError: true };
  }
  // 只要一帧时只带那一刻前后的字幕
  const near = frames === 1 ? { ...range, from: Math.max(0, range.from - SINGLE_SUBTITLE_S), to: Math.min(probe.duration, range.from + SINGLE_SUBTITLE_S) } : range;
  const subtitles = await readSubtitles(ffmpeg, full, probe, near, opts.signal);

  if (opts.native && frames === undefined) {
    const video = await nativeVideo(ffmpeg, full, probe, range, opts.signal);
    if (typeof video !== "string") {
      const text = [
        describe(opts.name, probe),
        `${range.whole ? "The whole video" : `The part from ${clock(range.from)} to ${clock(range.to)}`} follows${video.converted ? " (converted to 720p at 2 frames per second to keep it small)" : ""}.`,
        ...subtitles,
        "To see details, read_file again with from and to around a moment, or with frames for still frames (frames: 1 and from for one frame at full size).",
      ].join("\n");
      return { content: [textBlock(text, opts.origin), { kind: "video", source: { type: "base64", media_type: video.mediaType, data: video.data.toString("base64") }, origin: opts.origin, trust: "untrusted" }] };
    }
    // 压完还太大、压不了：改发帧，说一声
    return stills(ffmpeg, full, probe, range, defaultFrames(range), subtitles, { ...opts, note: video });
  }
  return stills(ffmpeg, full, probe, range, frames ?? defaultFrames(range), subtitles, opts);
}

/** 没给 frames 时取几帧：DEFAULT_FRAMES，很短的时间段每秒最多 2 帧 */
function defaultFrames(range: Range): number {
  return Math.min(DEFAULT_FRAMES, Math.max(1, Math.ceil((range.to - range.from) * 2)));
}

/** 抽帧：每帧前面一行写着时间 */
async function stills(ffmpeg: string, full: string, probe: Probe, range: Range, n: number, subtitles: string[], opts: VideoOptions & { note?: string }): Promise<VideoResult> {
  const span = range.to - range.from;
  // 一帧时是 from 那一刻；多帧时把时间段分成 n 份，取每份的中间（最后一帧不会落在结尾之后）
  const times = n === 1 ? [Math.min(range.from, Math.max(0, probe.duration - 0.05))] : Array.from({ length: n }, (_, i) => range.from + (span * (i + 0.5)) / n);
  const size = n === 1 ? undefined : fitSide(probe.width, probe.height, FRAME_SIDE);
  const jpegs = await mapLimit(times, PARALLEL, (t) => frameAt(ffmpeg, full, t, size, opts.signal));
  const got = times.flatMap((t, i) => (jpegs[i] ? [{ t, jpeg: jpegs[i]! }] : []));
  if (got.length === 0) return { content: `ffmpeg could not take any frame from ${opts.name}`, isError: true };
  const head = [
    describe(opts.name, probe),
    ...(opts.note ? [opts.note] : []),
    n === 1
      ? `The frame at ${clock(got[0]!.t)}${size ? "" : `, ${probe.width}x${probe.height}`}:`
      : `${got.length} frames from ${clock(range.from)} to ${clock(range.to)}, about one every ${seconds(span / n)}${size ? `, ${size.width}x${size.height} each` : ""}:`,
  ].join("\n");
  const content: Block[] = [textBlock(head, opts.origin)];
  for (const { t, jpeg } of got) content.push(textBlock(`[${clock(t)}]`, opts.origin), { kind: "image", source: { type: "base64", media_type: "image/jpeg", data: jpeg.toString("base64") }, origin: opts.origin, trust: "untrusted" });
  const tail = [
    ...subtitles,
    n === 1
      ? "For more of the video, read_file again with from and to and frames."
      : `To look closer, read_file again with from and to around a moment and more frames (up to ${MAX_FRAMES}), or frames: 1 with from for one frame at full size.`,
  ];
  content.push(textBlock(tail.join("\n"), opts.origin));
  return { content };
}

/** 发给模型的视频：原样的，或者压过的；不行时返回原因 */
async function nativeVideo(ffmpeg: string, full: string, probe: Probe, range: Range, signal?: AbortSignal): Promise<{ data: Buffer; mediaType: string; converted: boolean } | string> {
  const mediaType = VIDEO_TYPES[path.extname(full).toLowerCase()] ?? "";
  if (range.whole && SENDABLE.has(mediaType) && (await stat(full)).size <= MAX_NATIVE_BYTES) return { data: await readFile(full), mediaType, converted: false };
  const out = path.join(os.tmpdir(), `jade-video-${randomUUID()}.mp4`);
  try {
    const size = fitSide(probe.width, probe.height, 1280, 720);
    const r = await exec(
      [
        ffmpeg, "-v", "error", "-y",
        ...(range.whole ? [] : ["-ss", String(range.from), "-t", String(range.to - range.from)]),
        "-i", full,
        "-vf", `scale=${size.width}:${size.height},fps=2`,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "30", "-pix_fmt", "yuv420p",
        ...(probe.audio ? ["-c:a", "aac", "-b:a", "48k", "-ac", "1"] : ["-an"]),
        "-sn", "-movflags", "+faststart", out,
      ],
      signal,
    );
    if (r.code !== 0) return `(could not convert the video to send it whole: ${r.stderr.trim().split("\n").at(-1) || `exit code ${r.code}`}; sending frames instead)`;
    // 先看大小：压过的长视频也可能有几个 GB
    const bytes = (await stat(out)).size;
    if (bytes > MAX_NATIVE_BYTES) {
      return `(this part is too long to send whole: ${Math.round(bytes / 1e6)} MB after converting, at most ${MAX_NATIVE_BYTES / 1e6} MB; sending frames instead. Use from and to for a shorter part to watch it)`;
    }
    return { data: await readFile(out), mediaType: "video/mp4", converted: true };
  } finally {
    await rm(out, { force: true }).catch(() => {});
  }
}

/** t 秒处的一帧，JPEG；取不到（t 在结尾之后、解码失败）时 undefined */
async function frameAt(ffmpeg: string, full: string, t: number, size: { width: number; height: number } | undefined, signal?: AbortSignal): Promise<Buffer | undefined> {
  const r = await exec(
    [ffmpeg, "-v", "error", "-ss", t.toFixed(3), "-i", full, "-frames:v", "1", ...(size ? ["-vf", `scale=${size.width}:${size.height}`] : []), "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "3", "-"],
    signal,
  );
  return r.code === 0 && r.stdout.length > 0 ? r.stdout : undefined;
}

/** 第一条文字字幕在时间段里的那些，"[0:12] 文字" 一行一条；没有时空 */
async function readSubtitles(ffmpeg: string, full: string, probe: Probe, range: Range, signal?: AbortSignal): Promise<string[]> {
  const track = probe.subtitles[0];
  if (!track) return [];
  const r = await exec([ffmpeg, "-v", "error", "-i", full, "-map", `0:${track.index}`, "-f", "srt", "-"], signal).catch(() => undefined);
  if (!r || r.code !== 0) return [];
  const cues = parseSrt(r.stdout.toString("utf8")).filter((c) => c.end >= range.from && c.start <= range.to);
  if (cues.length === 0) return [];
  const lines: string[] = [];
  let size = 0;
  for (const c of cues) {
    const line = `[${clock(c.start)}] ${c.text}`;
    if (size + line.length > MAX_SUBTITLE_CHARS) {
      lines.push(`(subtitles cut here; read_file with from ${clock(c.start)} for the rest)`);
      break;
    }
    lines.push(line);
    size += line.length + 1;
  }
  return [`Subtitles${track.language ? ` (${track.language})` : ""}:`, ...lines];
}

export function parseSrt(text: string): { start: number; end: number; text: string }[] {
  const out: { start: number; end: number; text: string }[] = [];
  for (const block of text.replace(/\r/g, "").split(/\n\s*\n/)) {
    const lines = block.split("\n").filter((l) => l.trim());
    const at = lines.findIndex((l) => l.includes("-->"));
    if (at < 0) continue;
    const [a, b] = lines[at]!.split("-->").map((s) => parseTime(s.trim().replace(",", ".")));
    if (a === undefined || b === undefined) continue;
    const body = lines
      .slice(at + 1)
      .join(" ")
      .replace(/<[^>]+>|\{[^}]*\}/g, "")
      .trim();
    if (body) out.push({ start: a, end: b, text: body });
  }
  return out;
}

export function parseProbe(json: string): Probe | string {
  let data: { format?: { duration?: string }; streams?: Record<string, unknown>[] };
  try {
    data = JSON.parse(json);
  } catch {
    return "ffprobe gave no readable information";
  }
  const streams = data.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video" && !(s.disposition as { attached_pic?: number } | undefined)?.attached_pic);
  if (!video) return "has no video stream";
  const duration = Number(data.format?.duration ?? video.duration);
  if (!Number.isFinite(duration) || duration <= 0) return "its length is unknown";
  let width = Number(video.width);
  let height = Number(video.height);
  // 手机拍的视频带旋转：ffmpeg 解码时转正，宽高按转正后的算
  const rotation = Math.abs(Number((video.side_data_list as { rotation?: number }[] | undefined)?.find((d) => d.rotation !== undefined)?.rotation ?? (video.tags as { rotate?: string } | undefined)?.rotate ?? 0));
  if (rotation % 180 === 90) [width, height] = [height, width];
  const [num, den] = String(video.avg_frame_rate ?? video.r_frame_rate ?? "").split("/").map(Number);
  const fps = num && den ? num / den : undefined;
  return {
    duration,
    width,
    height,
    ...(fps ? { fps } : {}),
    ...(typeof video.codec_name === "string" ? { codec: video.codec_name } : {}),
    audio: streams.some((s) => s.codec_type === "audio"),
    subtitles: streams
      .filter((s) => s.codec_type === "subtitle" && TEXT_SUBTITLES.has(String(s.codec_name)))
      .map((s) => ({ index: Number(s.index), ...((s.tags as { language?: string } | undefined)?.language ? { language: (s.tags as { language: string }).language } : {}) })),
  };
}

interface Range {
  from: number;
  to: number;
  whole: boolean;
}

export function parseRange(from: string | number | undefined, to: string | number | undefined, duration: number): Range | string {
  const given = (v: string | number | undefined) => v !== undefined && v !== "" && !(typeof v === "string" && !v.trim());
  const a = given(from) ? parseTime(from!) : 0;
  const b = given(to) ? parseTime(to!) : duration;
  if (a === undefined) return `from must be seconds ("90") or a time ("1:30"), got ${JSON.stringify(from)}`;
  if (b === undefined) return `to must be seconds ("90") or a time ("1:30"), got ${JSON.stringify(to)}`;
  if (a >= duration) return `from (${clock(a)}) is at or past the end of the video (${clock(duration)})`;
  const end = Math.min(b, duration);
  if (end <= a) return `to (${clock(b)}) must be after from (${clock(a)})`;
  return { from: a, to: end, whole: a === 0 && end === duration };
}

/** "90"、"1:30"、"1:02:03.5"、90 → 秒；不合法时 undefined */
export function parseTime(v: string | number): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : undefined;
  const parts = v.trim().split(":");
  if (parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return undefined;
  return parts.reduce((sum, p) => sum * 60 + Number(p), 0);
}

/** 秒 → "1:05"、"1:02:03"，不是整秒时带一位小数 */
export function clock(t: number): string {
  const whole = Math.floor(t);
  const tenth = Math.round((t - whole) * 10);
  const s = tenth === 10 ? whole + 1 : whole;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  const frac = tenth > 0 && tenth < 10 ? `.${tenth}` : "";
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}${frac}` : `${m}:${sec}${frac}`;
}

const seconds = (t: number) => (t >= 10 ? `${Math.round(t)} s` : `${t.toFixed(1)} s`);

function describe(name: string, p: Probe): string {
  const bits = [clock(p.duration), `${p.width}x${p.height}`, ...(p.fps ? [`${Math.round(p.fps * 100) / 100} fps`] : []), ...(p.codec ? [p.codec] : []), p.audio ? "with sound (not transcribed)" : "no sound"];
  if (p.subtitles.length) bits.push(`${p.subtitles.length} text subtitle track${p.subtitles.length > 1 ? "s" : ""}`);
  return `${name}: video, ${bits.join(", ")}`;
}

/** 缩到最长边不超过 side（再给了 short 时短边也不超过它），不放大；宽高是偶数（编码器要求） */
function fitSide(width: number, height: number, side: number, short?: number): { width: number; height: number } {
  let scale = Math.min(1, side / Math.max(width, height));
  if (short !== undefined) scale = Math.min(scale, short / Math.min(width, height));
  const even = (n: number) => Math.max(2, Math.round((n * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
}

const textBlock = (text: string, origin: Origin): Block => ({ kind: "text", text, origin, trust: "untrusted" });

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** 跑一个程序，收下 stdout 的字节和 stderr；signal 中止时结束它。程序不存在时 reject（ENOENT） */
async function exec(cmd: string[], signal?: AbortSignal): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  signal?.throwIfAborted();
  const proc = await spawn(cmd).catch((e: unknown) => {
    throw (e as NodeJS.ErrnoException).code === "ENOENT" ? new MissingProgram(`${cmd[0]} is not on PATH`) : e;
  });
  const stop = () => proc.kill();
  signal?.addEventListener("abort", stop, { once: true });
  // 等进程起来的时候就取消了：不会再有 abort 事件
  if (signal?.aborted) stop();
  try {
    const chunks: Uint8Array[] = [];
    let stderr = "";
    const decoder = new TextDecoder();
    await Promise.all([
      (async () => {
        for await (const c of proc.stdout) chunks.push(c);
      })(),
      (async () => {
        for await (const c of proc.stderr) if (stderr.length < 4000) stderr += decoder.decode(c, { stream: true });
      })(),
    ]);
    const code = await proc.exited;
    signal?.throwIfAborted();
    return { code, stdout: Buffer.concat(chunks), stderr };
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}
