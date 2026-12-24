// 把录下的声音转成文字：在本机跑 sherpa-onnx 的 SenseVoice（中、英、日、韩、粤语）。不联网、不花钱，只有转出来的文字交给模型。
// 现在只有 Windows 的程序。视频的声音用 transcribe，对着麦克风说的用 dictate。
//
// 带货视频底下几乎都垫着背景音乐。实测（一段 16 s 的中文口播，垫一首歌的伴奏）：音乐比人声低 6 到 12 dB 时 SenseVoice 照样认得全对，
// 但切句子的 silero VAD 把音乐也当成在说话，整段并成一句，每句话说在第几秒就没了；先用 spleeter 分出人声再识别，
// 句子切对了，字却多错了两处。所以分三步：
//   1. 在原始录音上找说话的段落（sherpa-onnx-vad，零点几秒）；
//   2. 有一段长过 MUSIC_SEGMENT 秒，就当底下有音乐：分出人声（sherpa-onnx-offline-source-separation + spleeter，十几秒的录音一两秒），
//      在人声上重新找段落；
//   3. 按这些段落把原始录音切开，一次交给 sherpa-onnx-offline 逐段识别（模型只加载一次）。
// 听写没有第 2 步：麦克风里就是人声，一口气说得长不等于有音乐。
//
// 程序和模型不随 jade 发布（约 230 MB）：用户输入 /computer speech 时下载到 $JADE_HOME/speech，校验 sha256 后解开，只留用得到的文件；
// 已经有的那一组不再下载。下不动 GitHub 时，可以照 FILES 自己下载，把解开后的文件放进那个目录。

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Heard } from "./types.ts";

const SHERPA = "v2.0.3";
const SHERPA_DIR = `sherpa-onnx-${SHERPA}-win-x64-shared-MT-Release-no-tts`;
const MODEL_DIR = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09";
const SPLEETER_DIR = "sherpa-onnx-spleeter-2stems-fp16";
const BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download";

const VAD_EXE = "sherpa-onnx-vad.exe";
const ASR_EXE = "sherpa-onnx-offline.exe";
const SEPARATE_EXE = "sherpa-onnx-offline-source-separation.exe";

/** 下载的文件：地址、sha256、解开后要留的文件（压缩包里的路径 → 放进 speech 目录的名字） */
export const FILES = [
  {
    url: `${BASE}/${SHERPA}/${SHERPA_DIR}.tar.bz2`,
    sha256: "e1536db1fcd1dde829f3cf26dfdbf60909aee6984983f6cd16b03b1352ac43fc",
    size: 30_850_705,
    keep: {
      [`${SHERPA_DIR}/bin/${VAD_EXE}`]: VAD_EXE,
      [`${SHERPA_DIR}/bin/${ASR_EXE}`]: ASR_EXE,
      [`${SHERPA_DIR}/bin/${SEPARATE_EXE}`]: SEPARATE_EXE,
      [`${SHERPA_DIR}/bin/onnxruntime.dll`]: "onnxruntime.dll",
      [`${SHERPA_DIR}/bin/onnxruntime_providers_shared.dll`]: "onnxruntime_providers_shared.dll",
    },
  },
  {
    url: `${BASE}/asr-models/${MODEL_DIR}.tar.bz2`,
    sha256: "7305f7905bfcf77fa0b39388a313f3da35c68d971661a65475b56fb2162c8e63",
    size: 165_783_878,
    keep: { [`${MODEL_DIR}/model.int8.onnx`]: "model.int8.onnx", [`${MODEL_DIR}/tokens.txt`]: "tokens.txt" },
  },
  {
    url: `${BASE}/asr-models/silero_vad.onnx`,
    sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
    size: 643_854,
    keep: { "": "silero_vad.onnx" },
  },
  {
    url: `${BASE}/source-separation-models/${SPLEETER_DIR}.tar.bz2`,
    sha256: "d54561979bd2e08a51e7dbd99ac36bb47564e089eefd403636dbca93e811bba2",
    size: 35_271_738,
    keep: { [`${SPLEETER_DIR}/vocals.fp16.onnx`]: "vocals.fp16.onnx", [`${SPLEETER_DIR}/accompaniment.fp16.onnx`]: "accompaniment.fp16.onnx" },
  },
] as const;

const NEEDED = FILES.flatMap((f) => Object.values(f.keep));
/** 下载的总大小，给提示用 */
export const DOWNLOAD_MB = Math.round(FILES.reduce((n, f) => n + f.size, 0) / 1e6);

/** 找段落时一段长过这么多秒，就当底下垫着音乐 */
export const MUSIC_SEGMENT = 8;
/** 切段识别时每段前后多留的秒数：VAD 的边界卡得紧，留一点免得吞掉头尾的字 */
const PAD = 0.2;
/** 最多识别这么多段 */
const MAX_SEGMENTS = 80;
/**
 * VAD 停顿多久算一段结束（秒）。默认的 0.5 在分离后的人声上常常断不开：残留的音乐把句子之间的停顿填上了，两句并成一句。
 * 0.3 连逗号处的停顿也断开，再用 mergeSegments 把间隔不到 JOIN_GAP、合起来不超过 JOIN_MAX 秒的拼回一句
 */
const MIN_SILENCE = 0.3;
const JOIN_GAP = 0.45;
const JOIN_MAX = 6;
const RATE = 16000;

export const speechDir = (home: string) => path.join(home, "speech");

/** 程序和模型都在 */
export const speechInstalled = (home: string) => NEEDED.every((f) => existsSync(path.join(speechDir(home), f)));

/** VAD 输出里 "1.126 -- 4.268" 那样的行。导出给测试 */
export function parseSegments(out: string): { start: number; end: number }[] {
  const segs: { start: number; end: number }[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*(\d+(?:\.\d+)?)\s*--\s*(\d+(?:\.\d+)?)\s*$/.exec(line);
    if (m) segs.push({ start: +m[1]!, end: +m[2]!});
  }
  return segs;
}

/** sherpa-onnx-offline 的输出：每个文件一行 JSON，按输入的顺序；SenseVoice 偶尔留下的 <|zh|> 之类的标记去掉。导出给测试 */
export function parseTexts(out: string): string[] {
  const texts: string[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const j = JSON.parse(line) as { text?: unknown };
      texts.push(String(j.text ?? "").replace(/<\|[^|]*\|>/g, "").trim());
    } catch {
      texts.push("");
    }
  }
  return texts;
}

// ---------- wav ----------

/** 读 wav（16 位 PCM 或 32 位 float，几个声道都行），混成单声道、重采样到 16 kHz。导出给测试 */
export function decodeWav(buf: Buffer): Float32Array {
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") throw new Error("not a wav file");
  let fmt: { tag: number; channels: number; rate: number; bits: number } | undefined;
  let data: Buffer | undefined;
  for (let o = 12; o + 8 <= buf.length; ) {
    const id = buf.toString("ascii", o, o + 4);
    const size = buf.readUInt32LE(o + 4);
    const body = buf.subarray(o + 8, Math.min(buf.length, o + 8 + size));
    if (id === "fmt ") {
      let tag = body.readUInt16LE(0);
      // WAVE_FORMAT_EXTENSIBLE：真正的格式在子格式 GUID 的前两个字节
      if (tag === 0xfffe && body.length >= 26) tag = body.readUInt16LE(24);
      fmt = { tag, channels: body.readUInt16LE(2), rate: body.readUInt32LE(4), bits: body.readUInt16LE(14) };
    } else if (id === "data") data = body;
    o += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error("the wav file has no sound data");
  const { tag, channels, rate, bits } = fmt;
  const step = (bits / 8) * channels;
  const frames = Math.floor(data.length / step);
  const mono = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      const o = f * step + c * (bits / 8);
      sum += tag === 3 && bits === 32 ? data.readFloatLE(o) : bits === 16 ? data.readInt16LE(o) / 32768 : bits === 32 ? data.readInt32LE(o) / 2147483648 : 0;
    }
    mono[f] = sum / channels;
  }
  return rate === RATE ? mono : resample(mono, rate);
}

/** 半边多少个过零点：越多越陡，32 足够把 8 kHz 以上压下去 */
const SINC_ZEROS = 16;

/**
 * 重采样到 16 kHz：加 Hann 窗的 sinc 插值，降采样时截止频率跟着降到新的奈奎斯特频率。
 * 只做线性插值时，分离后残留的镲片、高频混进人声的频段，VAD 又把句子连成一片了（实测 -12 dB 的那段，最后两句并成一句）
 */
function resample(x: Float32Array, rate: number): Float32Array {
  const ratio = RATE / rate;
  const cut = Math.min(1, ratio);
  const half = Math.ceil(SINC_ZEROS / cut);
  const out = new Float32Array(Math.floor(x.length * ratio));
  for (let i = 0; i < out.length; i++) {
    const center = i / ratio;
    const k0 = Math.floor(center);
    let sum = 0;
    let norm = 0;
    for (let k = k0 - half + 1; k <= k0 + half; k++) {
      if (k < 0 || k >= x.length) continue;
      const t = (k - center) * cut;
      const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
      const w = 0.5 + 0.5 * Math.cos((Math.PI * (k - center)) / (half + 1));
      const h = sinc * w;
      sum += x[k]! * h;
      norm += h;
    }
    out[i] = norm ? sum / norm : 0;
  }
  return out;
}

/** 16 kHz、16 位的 wav；stereo 时两个声道相同（spleeter 只收立体声）。导出给测试 */
export function encodeWav(samples: Float32Array, stereo = false): Buffer {
  const ch = stereo ? 2 : 1;
  const buf = Buffer.alloc(44 + samples.length * 2 * ch);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + samples.length * 2 * ch, 4);
  buf.write("WAVEfmt ", 8, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(ch, 22);
  buf.writeUInt32LE(RATE, 24);
  buf.writeUInt32LE(RATE * 2 * ch, 28);
  buf.writeUInt16LE(2 * ch, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(samples.length * 2 * ch, 40);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.round(Math.max(-1, Math.min(1, samples[i]!)) * 32767);
    for (let c = 0; c < ch; c++) buf.writeInt16LE(v, 44 + (i * ch + c) * 2);
  }
  return buf;
}

// ---------- 跑程序 ----------

/** 跑 speech 目录里的一个程序，返回 stdout；失败时带上 stderr 的最后一行 */
function run(dir: string, exe: string, args: string[], signal: AbortSignal, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(path.join(dir, exe), args, { cwd: dir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
    p.stderr.on("data", (d: Buffer) => (err = (err + d.toString("utf8")).slice(-4000)));
    const kill = () => p.kill();
    const timer = setTimeout(kill, timeoutMs);
    signal.addEventListener("abort", kill, { once: true });
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", kill);
    };
    p.on("error", (e) => {
      done();
      reject(e);
    });
    p.on("close", (code) => {
      done();
      if (signal.aborted) return reject(signal.reason);
      if (code !== 0) return reject(new Error(`${exe} failed (exit ${code}): ${err.trim().split(/\r?\n/).pop() ?? ""}`));
      // sherpa-onnx-vad 把段落打在 stderr
      resolve(`${out}\n${err}`);
    });
  });
}

/** 一个 16 kHz 单声道 wav 里说话的段落 */
async function findSegments(dir: string, wav: string, tmp: string, signal: AbortSignal) {
  const out = await run(
    dir,
    VAD_EXE,
    [`--silero-vad-model=${path.join(dir, "silero_vad.onnx")}`, `--silero-vad-min-silence-duration=${MIN_SILENCE}`, wav, path.join(tmp, "vad-out.wav")],
    signal,
    30_000,
  );
  return mergeSegments(parseSegments(out));
}

/** 相邻的段落间隔不到 gap 秒、合起来不超过 max 秒时拼成一段（一句话里逗号处的停顿）。导出给测试 */
export function mergeSegments(segs: readonly { start: number; end: number }[], gap = JOIN_GAP, max = JOIN_MAX): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (const s of segs) {
    const last = out.at(-1);
    if (last && s.start - last.end < gap && s.end - last.start <= max) last.end = s.end;
    else out.push({ ...s });
  }
  return out;
}

/**
 * 转写一个 16 kHz 单声道的 wav（见文件开头的三步）；没装时抛错。
 * 返回的秒数从录音开始算
 */
export async function transcribe(home: string, wav: string, signal: AbortSignal): Promise<Heard> {
  // 先看装了没有，再读文件
  checkInstalled(home);
  return recognize(home, decodeWav(await readFile(wav)), signal, true);
}

/** 听写：16 kHz 单声道、16 位小端的 PCM 变成一段文字 */
export async function dictate(home: string, pcm: Uint8Array, signal: AbortSignal): Promise<string> {
  checkInstalled(home);
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const sound = new Float32Array(pcm.byteLength >> 1);
  for (let i = 0; i < sound.length; i++) sound[i] = view.getInt16(i * 2, true) / 32768;
  if (!sound.length) return "";
  return joinTexts((await recognize(home, sound, signal, false)).speech.map((s) => s.text));
}

/** 几句拼成一段：中文、日文之间不加空格，两句之间没有标点时补个逗号（这个模型常常不给标点）；别的语言隔一个空格。导出给测试 */
export function joinTexts(texts: readonly string[]): string {
  const tight = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]/u;
  return texts.reduce((all, t) => {
    if (!all || !t) return all + t;
    if (!tight.test(all.at(-1)!) && !tight.test(t[0]!)) return `${all} ${t}`;
    return /\p{P}$/u.test(all) || /^\p{P}/u.test(t) ? all + t : `${all}，${t}`;
  }, "");
}

function checkInstalled(home: string): void {
  if (!speechInstalled(home)) throw new Error("speech recognition is not installed");
}

/** sound 是 16 kHz 的单声道；separate：段落长得像底下有音乐时先分出人声 */
async function recognize(home: string, sound: Float32Array, signal: AbortSignal, separate: boolean): Promise<Heard> {
  const dir = speechDir(home);
  const tmp = await mkdtemp(path.join(os.tmpdir(), "jade-speech-"));
  try {
    const input = path.join(tmp, "input.wav");
    await writeFile(input, encodeWav(sound));
    let segs = await findSegments(dir, input, tmp, signal);
    const music = separate && segs.some((s) => s.end - s.start > MUSIC_SEGMENT);
    if (music) {
      // 分出人声，在人声上重新找段落；分离失败或人声里找不到段落时用原来的
      try {
        const stereo = path.join(tmp, "stereo.wav");
        await writeFile(stereo, encodeWav(sound, true));
        const vocals = path.join(tmp, "vocals.wav");
        await run(
          dir,
          SEPARATE_EXE,
          [
            `--spleeter-vocals=${path.join(dir, "vocals.fp16.onnx")}`,
            `--spleeter-accompaniment=${path.join(dir, "accompaniment.fp16.onnx")}`,
            "--num-threads=2",
            `--input-wav=${stereo}`,
            `--output-vocals-wav=${vocals}`,
            `--output-accompaniment-wav=${path.join(tmp, "music.wav")}`,
          ],
          signal,
          120_000,
        );
        const voice = path.join(tmp, "voice.wav");
        await writeFile(voice, encodeWav(decodeWav(await readFile(vocals))));
        const again = await findSegments(dir, voice, tmp, signal);
        if (again.length) segs = again;
      } catch (err) {
        signal.throwIfAborted();
        void err;
      }
    }
    const dropped = Math.max(0, segs.length - MAX_SEGMENTS);
    segs = segs.slice(0, MAX_SEGMENTS);
    if (!segs.length) return { speech: [], music };
    // 按段落切开原始录音，一次交给识别程序
    const files: string[] = [];
    for (const [i, s] of segs.entries()) {
      const a = Math.max(0, Math.floor((s.start - PAD) * RATE)), b = Math.min(sound.length, Math.ceil((s.end + PAD) * RATE));
      const f = path.join(tmp, `seg-${i}.wav`);
      await writeFile(f, encodeWav(sound.subarray(a, b)));
      files.push(f);
    }
    const out = await run(
      dir,
      ASR_EXE,
      [`--sense-voice-model=${path.join(dir, "model.int8.onnx")}`, `--tokens=${path.join(dir, "tokens.txt")}`, "--sense-voice-use-itn=true", "--num-threads=2", ...files],
      signal,
      120_000,
    );
    const texts = parseTexts(out);
    // 结果按行序对应段落：条数对不上时不硬配（会把话安到别的时间点上）
    if (texts.length !== segs.length) throw new Error(`speech recognition gave ${texts.length} results for ${segs.length} pieces of speech`);
    const speech = segs.flatMap((s, i) => (texts[i] ? [{ start: s.start, end: s.end, text: texts[i]! }] : []));
    return { speech, music, ...(dropped ? { dropped } : {}) };
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------- 安装 ----------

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

/** Windows 自带的 tar（bsdtar）能解 .tar.bz2；Git Bash 的 GNU tar 不认 C:\ 路径，所以写死 System32 里那个 */
function untar(archive: string, into: string, signal: AbortSignal): Promise<void> {
  const tar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  return new Promise((resolve, reject) => {
    const p = spawn(existsSync(tar) ? tar : "tar", ["-xjf", archive, "-C", into], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"], signal });
    let err = "";
    p.stderr.on("data", (d: Buffer) => (err += d.toString()));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`unpacking ${path.basename(archive)} failed: ${err.trim() || `exit ${code}`}`))));
  });
}

/**
 * 下载、校验、解开，只留 NEEDED 里的文件；文件都已经在的那一组跳过。say 收到给人看的进度（每个文件开始、每 10%）。
 * 先下到 speech 目录里的临时目录，全部成功才搬进去，中途失败不留半套
 */
export async function installSpeech(home: string, signal: AbortSignal, say: (line: string) => void): Promise<void> {
  const dir = speechDir(home);
  await mkdir(dir, { recursive: true });
  const tmp = await mkdtemp(path.join(dir, "download-"));
  const moved: string[] = [];
  try {
    for (const f of FILES) {
      const keep = Object.entries(f.keep) as [string, string][];
      if (keep.every(([, to]) => existsSync(path.join(dir, to)))) continue;
      const name = path.basename(new URL(f.url).pathname);
      const target = path.join(tmp, name);
      say(`Downloading ${name} (${Math.round(f.size / 1e6)} MB)…`);
      let shown = 0;
      const sum = await download(f.url, target, signal, (b) => {
        const pct = Math.floor((b / f.size) * 10) * 10;
        if (pct > shown && pct < 100) say(`  ${(shown = pct)}%`);
      });
      if (sum !== f.sha256) throw new Error(`${name} does not match its checksum (got ${sum}); try again`);
      if (name.endsWith(".tar.bz2")) {
        const out = path.join(tmp, `${name}.d`);
        await mkdir(out);
        await untar(target, out, signal);
        for (const [from, to] of keep) await rename(path.join(out, from), path.join(tmp, to));
        await rm(out, { recursive: true, force: true });
        await rm(target, { force: true });
      } else {
        for (const [, to] of keep) if (path.join(tmp, to) !== target) await rename(target, path.join(tmp, to));
      }
      moved.push(...keep.map(([, to]) => to));
    }
    for (const f of moved) await rename(path.join(tmp, f), path.join(dir, f));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  // 以前的版本留下、现在用不到的程序和模型删掉
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    if (/\.(exe|dll|onnx)$/i.test(f) && !NEEDED.includes(f as (typeof NEEDED)[number])) await rm(path.join(dir, f), { force: true }).catch(() => undefined);
  }
  // 搬完再看一遍：杀毒软件有时会把刚解开的 exe 挪走
  const missing = NEEDED.filter((f) => !existsSync(path.join(dir, f)));
  if (missing.length) throw new Error(`these files are missing after unpacking: ${missing.join(", ")}`);
}

/** 装了的话占多少 MB */
export async function speechSize(home: string): Promise<number> {
  let n = 0;
  for (const f of await readdir(speechDir(home)).catch(() => [] as string[])) n += (await stat(path.join(speechDir(home), f)).catch(() => ({ size: 0 }))).size;
  return Math.round(n / 1e6);
}
