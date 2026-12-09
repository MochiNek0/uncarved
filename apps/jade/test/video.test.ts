// read_file 读视频（plugins/fs/video.ts）：时间、字幕、ffprobe 的解析；装了 ffmpeg 时对着真的视频跑

import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Block, ToolContext } from "uncarved";
import { fsTools } from "../plugins/fs/fs.ts";
import { clock, parseProbe, parseRange, parseSrt, parseTime, readVideo } from "../plugins/fs/video.ts";

describe("video parsing", () => {
  test("times are seconds or h:mm:ss, and are shown as m:ss with tenths", () => {
    expect(parseTime("90")).toBe(90);
    expect(parseTime("1:30")).toBe(90);
    expect(parseTime("1:02:03.5")).toBe(3723.5);
    expect(parseTime(12.5)).toBe(12.5);
    expect(parseTime("1:x")).toBeUndefined();
    expect(parseTime("-3")).toBeUndefined();
    expect(clock(0)).toBe("0:00");
    expect(clock(65.04)).toBe("1:05");
    expect(clock(65.5)).toBe("1:05.5");
    expect(clock(3723)).toBe("1:02:03");
    expect(clock(59.96)).toBe("1:00");
  });

  test("a range defaults to the whole video, stops at the end, and must go forward", () => {
    expect(parseRange(undefined, undefined, 100)).toEqual({ from: 0, to: 100, whole: true });
    // 有的模型把可选参数都填上
    expect(parseRange("", " ", 100)).toEqual({ from: 0, to: 100, whole: true });
    expect(parseRange("1:00", "9:00", 100)).toEqual({ from: 60, to: 100, whole: false });
    expect(parseRange("200", undefined, 100)).toContain("past the end");
    expect(parseRange("50", "40", 100)).toContain("must be after");
    expect(parseRange("soon", undefined, 100)).toContain("from must be");
  });

  test("subtitles keep their text without markup, one cue per entry", () => {
    const srt = "1\r\n00:00:01,000 --> 00:00:03,500\r\n<i>Hello</i>\r\nthere\r\n\r\n2\r\n00:01:00,000 --> 00:01:02,000\r\n{\\an8}第二句\r\n";
    expect(parseSrt(srt)).toEqual([
      { start: 1, end: 3.5, text: "Hello there" },
      { start: 60, end: 62, text: "第二句" },
    ]);
  });

  test("ffprobe's answer: a phone video's size is after rotation, cover art is not the video, picture subtitles are left out", () => {
    const probe = parseProbe(
      JSON.stringify({
        format: { duration: "12.5" },
        streams: [
          { index: 0, codec_type: "video", codec_name: "mjpeg", width: 300, height: 300, disposition: { attached_pic: 1 } },
          { index: 1, codec_type: "video", codec_name: "h264", width: 1920, height: 1080, avg_frame_rate: "30000/1001", side_data_list: [{ rotation: -90 }] },
          { index: 2, codec_type: "audio" },
          { index: 3, codec_type: "subtitle", codec_name: "hdmv_pgs_subtitle" },
          { index: 4, codec_type: "subtitle", codec_name: "subrip", tags: { language: "chi" } },
        ],
      }),
    );
    expect(probe).toEqual({ duration: 12.5, width: 1080, height: 1920, fps: 30000 / 1001, codec: "h264", audio: true, subtitles: [{ index: 4, language: "chi" }] });
    expect(parseProbe(JSON.stringify({ format: { duration: "3" }, streams: [{ codec_type: "audio" }] }))).toBe("has no video stream");
  });
});

// ---------- 真的视频：装了 ffmpeg 时 ----------

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
let dir = "";

const ctx = (): ToolContext => ({ sessionId: "s", toolUseId: "t", signal: new AbortController().signal, parent: { sessionId: "s", eventId: "e" }, progress: () => {} });
const read = async (input: Record<string, unknown>, video = false) => {
  const tool = fsTools(dir, { video: () => video }).find((t) => t.name === "read_file")!;
  const r = await tool.execute({ path: "clip.mp4", ...input }, ctx());
  return { ...r, blocks: typeof r.content === "string" ? [] : (r.content as Block[]), text: typeof r.content === "string" ? r.content : (r.content as Block[]).flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n") };
};
const images = (blocks: Block[]) => blocks.filter((b) => b.kind === "image") as Extract<Block, { kind: "image" }>[];
/** JPEG 的宽高（SOF0/SOF2 段） */
const jpegSize = (b64: string) => {
  const buf = Buffer.from(b64, "base64");
  for (let i = 2; i < buf.length; ) {
    const marker = buf[i + 1]!;
    if (marker === 0xc0 || marker === 0xc2) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return undefined;
};

describe.skipIf(!hasFfmpeg)("reading a real video (ffmpeg)", () => {
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "jade-video-"));
    await writeFile(path.join(dir, "subs.srt"), "1\n00:00:01,000 --> 00:00:02,000\nfirst line\n\n2\n00:00:07,000 --> 00:00:08,000\nlater line\n");
    const made = spawnSync(
      "ffmpeg",
      ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=25:duration=10", "-f", "lavfi", "-i", "sine=duration=10", "-i", "subs.srt", "-map", "0:v", "-map", "1:a", "-map", "2:s", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-c:s", "mov_text", "clip.mp4"],
      { cwd: dir },
    );
    if (made.status !== 0) throw new Error(`could not make the test video: ${made.stderr}`);
  });
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("with ffprobe but no ffmpeg on PATH, the answer says how to install it", async () => {
    const r = await readVideo(path.join(dir, "clip.mp4"), { name: "clip.mp4", native: false, origin: { by: "tool", name: "read_file" }, ffmpeg: "jade-no-such-ffmpeg" });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("winget install Gyan.FFmpeg");
  });

  test("the whole video comes as 12 timed frames, its details and its subtitles", async () => {
    const r = await read({});
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("clip.mp4: video, 0:10, 1280x720, 25 fps, h264, with sound");
    expect(r.text).toContain("12 frames from 0:00 to 0:10");
    expect(r.text).toContain("[0:01] first line");
    expect(images(r.blocks)).toHaveLength(12);
    expect(jpegSize((images(r.blocks)[0]!.source as { data: string }).data)).toEqual({ width: 640, height: 360 });
    // 每帧前面是它的时间
    const i = r.blocks.findIndex((b) => b.kind === "image");
    expect(r.blocks[i - 1]).toMatchObject({ kind: "text", text: "[0:00.4]" });
  });

  test("a part with more frames, one frame at full size, and its subtitles only", async () => {
    const part = await read({ from: "6", to: "0:09", frames: 6 });
    expect(images(part.blocks)).toHaveLength(6);
    expect(part.text).toContain("6 frames from 0:06 to 0:09");
    expect(part.text).toContain("later line");
    expect(part.text).not.toContain("first line");
    const one = await read({ from: 3, frames: 1 });
    expect(images(one.blocks)).toHaveLength(1);
    expect(jpegSize((images(one.blocks)[0]!.source as { data: string }).data)).toEqual({ width: 1280, height: 720 });
    expect(one.text).toContain("The frame at 0:03");
  });

  test("a model that can watch videos gets the file itself, or the part converted, unless it asks for frames", async () => {
    const whole = await read({}, true);
    const video = whole.blocks.find((b) => b.kind === "video") as Extract<Block, { kind: "video" }>;
    expect(video.source).toMatchObject({ type: "base64", media_type: "video/mp4" });
    expect(whole.text).toContain("The whole video follows");
    const part = await read({ from: "2", to: "4" }, true);
    expect(part.text).toContain("from 0:02 to 0:04 follows (converted");
    expect(part.blocks.some((b) => b.kind === "video")).toBe(true);
    const frames = await read({ frames: 3 }, true);
    expect(frames.blocks.some((b) => b.kind === "video")).toBe(false);
    expect(images(frames.blocks)).toHaveLength(3);
  });

  test("bad ranges and frame counts are reported", async () => {
    expect((await read({ from: "20" })).text).toContain("past the end");
    expect((await read({ frames: 99 })).text).toContain("from 1 to 30");
  });
});

test("from, to and frames on a text file are noted and ignored", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "jade-video-text-"));
  try {
    await writeFile(path.join(cwd, "a.txt"), "hello\n");
    const tool = fsTools(cwd).find((t) => t.name === "read_file")!;
    const r = await tool.execute({ path: "a.txt", frames: 3 }, ctx());
    expect(r.content).toBe("1\thello\n(from, to and frames are only for videos and were ignored)");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
