// 识别本身：装好的 sherpa-onnx（Node 原生组件）和模型。只在 worker.ts 的进程里用：加载、识别都会占住线程，用完整个进程退掉，内存一起还。
//
// 电脑正在放的声音（transcribe）：带货视频底下几乎都垫着背景音乐。实测（一段 16 s 的中文口播，垫一首歌的伴奏）：
// 音乐比人声低 6 到 12 dB 时 SenseVoice 照样认得全对，但切句子的 silero VAD 把音乐也当成在说话，整段并成一句，
// 每句话说在第几秒就没了；先用 spleeter 分出人声再识别，句子切对了，字却多错了两处。所以分三步：
//   1. 在原始录音上找说话的段落；
//   2. 有一段长过 MUSIC_SEGMENT 秒，就当底下有音乐：分出人声，在人声上重新找段落；
//   3. 按这些段落把原始录音切开，逐段识别。
// 对着麦克风说的（Live）没有第 2 步，而且边说边识别：停下时只剩最后几秒没识别，说多久都一样快。

import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { ADDON_FILE, ASR_MODEL, PUNCT_MODEL, TOKENS, VAD_MODEL, VOCALS, ACCOMPANIMENT } from "./files.ts";
import { joinTexts, plain, punctuate, withPauses, type Raw } from "./text.ts";
import type { Heard } from "./types.ts";
import { decodeWav, encodeWav } from "./wav.ts";

const RATE = 16000;
/** 找段落时一段长过这么多秒，就当底下垫着音乐 */
const MUSIC_SEGMENT = 8;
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
/** 边说边识别：攒够这么多秒识别一次（太短的缺上下文，容易认错），一次不超过 LIVE_MAX 秒 */
const LIVE_MIN = 6;
const LIVE_MAX = 15;
/** 说个不停时 VAD 到这么长就找个小停顿断开（秒） */
const MAX_SPEECH = 12;
/** 听写时人在等着：给一半的核，最多 4 个（再多不更快） */
const THREADS = Math.max(1, Math.min(4, os.availableParallelism() >> 1));

/** VAD 一次看这么多个采样 */
const WINDOW = 512;

type Handle = object;
/** 用到的那些原生函数（sherpa-onnx-node 的 addon，没有带类型） */
interface Addon {
  createOfflineRecognizer(config: object): Handle;
  createOfflineStream(recognizer: Handle): Handle;
  acceptWaveformOffline(stream: Handle, sound: { samples: Float32Array; sampleRate: number }): void;
  decodeOfflineStream(recognizer: Handle, stream: Handle): void;
  getOfflineStreamResultAsJson(stream: Handle): string;
  createVoiceActivityDetector(config: object, seconds: number): Handle;
  voiceActivityDetectorAcceptWaveform(vad: Handle, samples: Float32Array): void;
  voiceActivityDetectorIsEmpty(vad: Handle): boolean;
  /** 这会儿有人在说话 */
  voiceActivityDetectorIsDetected(vad: Handle): boolean;
  /** 最后一个参数是 false：复制出来，不共用原生的内存 */
  voiceActivityDetectorFront(vad: Handle, external: boolean): { start: number; samples: Float32Array };
  voiceActivityDetectorPop(vad: Handle): void;
  voiceActivityDetectorFlush(vad: Handle): void;
  createOfflinePunctuation(config: object): Handle;
  offlinePunctuationAddPunct(punctuation: Handle, text: string): string;
  createOfflineSourceSeparation(config: object): Handle;
  offlineSourceSeparationProcess(separation: Handle, sound: { samples: Float32Array[]; sampleRate: number }): { sampleRate: number; stems: Float32Array[][] };
  createLinearResampler(from: number, to: number): Handle;
  resampleLinear(resampler: Handle, samples: Float32Array, flush: number): Float32Array;
}

/** 找段落：声音一段段给，last 是最后一次 */
interface Segmenter {
  push(samples: Float32Array, last?: boolean): Segment[];
  /** 一段话说了开头、还没断开 */
  speaking(): boolean;
}

export interface Segment {
  /** 秒 */
  start: number;
  end: number;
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

/** 一套加载好的组件；模型用到才加载 */
export class Engine {
  readonly addon: Addon;
  readonly #dir: string;
  readonly #threads: number;
  #asr: Handle | undefined;
  #punct: Handle | undefined;

  constructor(dir: string, threads = THREADS) {
    this.#dir = dir;
    this.#threads = threads;
    this.addon = createRequire(import.meta.url)(this.#file(ADDON_FILE)) as Addon;
  }

  #file(name: string) {
    return path.join(this.#dir, ...name.split("/"));
  }

  /** 先把听写要的模型都加载好 */
  load(): void {
    this.#recognizer();
    this.#punctuation();
  }

  #recognizer(): Handle {
    return (this.#asr ??= this.addon.createOfflineRecognizer({
      featConfig: { sampleRate: RATE, featureDim: 80 },
      modelConfig: { senseVoice: { model: this.#file(ASR_MODEL), useInverseTextNormalization: 1, language: "" }, tokens: this.#file(TOKENS), numThreads: this.#threads, provider: "cpu", debug: 0 },
    }));
  }
  #punctuation(): Handle {
    return (this.#punct ??= this.addon.createOfflinePunctuation({ model: { ctTransformer: this.#file(PUNCT_MODEL), numThreads: 2, provider: "cpu", debug: 0 } }));
  }

  recognize(samples: Float32Array): Raw {
    const asr = this.#recognizer();
    const stream = this.addon.createOfflineStream(asr);
    this.addon.acceptWaveformOffline(stream, { samples, sampleRate: RATE });
    this.addon.decodeOfflineStream(asr, stream);
    return JSON.parse(this.addon.getOfflineStreamResultAsJson(stream)) as Raw;
  }

  punctuate(text: string): string {
    return punctuate(text, (t) => this.addon.offlinePunctuationAddPunct(this.#punctuation(), t));
  }

  /**
   * 找说话的段落：声音一段段给，返回这时断好的。一次只喂它 WINDOW 个：它每次调用只判断一回"有没有人在说"，
   * 一次给一秒时一秒以内的停顿全看不见，几句并成一句，开头的字还会丢（实测）
   */
  segmenter(maxSpeech: number): Segmenter {
    const { addon } = this;
    const silero = { model: this.#file(VAD_MODEL), threshold: 0.5, minSilenceDuration: MIN_SILENCE, minSpeechDuration: 0.25, windowSize: WINDOW, maxSpeechDuration: maxSpeech };
    const vad = addon.createVoiceActivityDetector({ sileroVad: silero, sampleRate: RATE, numThreads: 1, provider: "cpu", debug: 0 }, 60);
    let rest = new Float32Array(0);
    const push = (samples: Float32Array, last = false) => {
      const x = new Float32Array(rest.length + samples.length);
      x.set(rest);
      x.set(samples, rest.length);
      const out: Segment[] = [];
      const drain = () => {
        for (; !addon.voiceActivityDetectorIsEmpty(vad); addon.voiceActivityDetectorPop(vad)) {
          const s = addon.voiceActivityDetectorFront(vad, false);
          out.push({ start: s.start / RATE, end: (s.start + s.samples.length) / RATE });
        }
      };
      let i = 0;
      for (; i + WINDOW <= x.length; i += WINDOW) {
        addon.voiceActivityDetectorAcceptWaveform(vad, x.slice(i, i + WINDOW));
        drain();
      }
      rest = x.slice(i);
      if (last) {
        if (rest.length) addon.voiceActivityDetectorAcceptWaveform(vad, rest);
        addon.voiceActivityDetectorFlush(vad);
        drain();
      }
      return out;
    };
    return { push, speaking: () => addon.voiceActivityDetectorIsDetected(vad) };
  }

  #segments(sound: Float32Array): Segment[] {
    return mergeSegments(this.segmenter(20).push(sound, true));
  }

  #vocals(sound: Float32Array): Float32Array {
    const separation = this.addon.createOfflineSourceSeparation({ model: { spleeter: { vocals: this.#file(VOCALS), accompaniment: this.#file(ACCOMPANIMENT) }, numThreads: this.#threads, provider: "cpu", debug: 0 } });
    const out = this.addon.offlineSourceSeparationProcess(separation, { samples: [sound, sound], sampleRate: RATE });
    // 44.1 kHz 的一个声道：经 wav 那条路重采样
    return decodeWav(encodeWav(out.stems[0]![0]!, false, out.sampleRate));
  }

  /** 转写一段 16 kHz 单声道的声音（见文件开头的三步），秒数从头算起 */
  transcribe(sound: Float32Array): Heard {
    let segs = this.#segments(sound);
    const music = segs.some((s) => s.end - s.start > MUSIC_SEGMENT);
    if (music) {
      // 分离失败或人声里找不到段落时用原来的
      try {
        const again = this.#segments(this.#vocals(sound));
        if (again.length) segs = again;
      } catch (err) {
        void err;
      }
    }
    const dropped = Math.max(0, segs.length - MAX_SEGMENTS);
    const speech = segs.slice(0, MAX_SEGMENTS).flatMap((s) => {
      const text = plain(this.recognize(slice(sound, s.start - PAD, s.end + PAD)));
      return text ? [{ start: s.start, end: s.end, text: this.punctuate(text) }] : [];
    });
    return { speech, music, ...(dropped ? { dropped } : {}) };
  }
}

const slice = (sound: Float32Array, from: number, to: number) => sound.slice(Math.max(0, Math.floor(from * RATE)), Math.min(sound.length, Math.ceil(to * RATE)));

/** 边录边识别的一段听写 */
export class Live {
  readonly #engine: Engine;
  readonly #segments: Segmenter;
  readonly #resampler: Handle | undefined;
  /** 录到现在的全部声音（16 kHz），后面有空位 */
  #sound = new Float32Array(RATE * 60);
  #length = 0;
  #pending: Segment | undefined;
  /** 上一次识别到第几秒 */
  #done = 0;
  /** 正在说、还没断开的那一段大约从第几秒开始 */
  #onset: number | undefined;
  readonly #texts: string[] = [];

  constructor(engine: Engine, rate: number) {
    this.#engine = engine;
    this.#segments = engine.segmenter(MAX_SPEECH);
    this.#resampler = rate === RATE ? undefined : engine.addon.createLinearResampler(rate, RATE);
  }

  /** 16 位的单声道 */
  write(pcm: Int16Array): void {
    this.#push(Float32Array.from(pcm, (v) => v / 32768), false);
  }

  /** 到现在听到的字，给说话的人看：没断开的那一段也先认一遍，之后可能会变。没有新的话时是 undefined */
  partial(): string | undefined {
    const from = this.#pending?.start ?? this.#onset;
    if (from === undefined) return undefined;
    const tail = withPauses(this.#engine.recognize(slice(this.#sound.subarray(0, this.#length), Math.max(this.#done, from - PAD), this.#length / RATE)));
    return joinTexts([...this.#texts, tail]);
  }

  finish(): string {
    this.#push(new Float32Array(0), true);
    this.#recognize();
    return this.#engine.punctuate(joinTexts(this.#texts));
  }

  #push(samples: Float32Array, last: boolean): void {
    const x = this.#resampler ? this.#engine.addon.resampleLinear(this.#resampler, samples, last ? 1 : 0) : samples;
    if (this.#length + x.length > this.#sound.length) {
      const more = new Float32Array(Math.max(this.#sound.length * 2, this.#length + x.length));
      more.set(this.#sound.subarray(0, this.#length));
      this.#sound = more;
    }
    this.#sound.set(x, this.#length);
    this.#length += x.length;
    for (const s of this.#segments.push(x, last)) {
      this.#onset = undefined;
      this.#add(s);
    }
    // 听出有人在说时已经说了一小会儿；说得太长被断开的接着算
    if (this.#segments.speaking()) this.#onset ??= Math.max(this.#pending?.end ?? this.#done, this.#length / RATE - 0.7);
    else this.#onset = undefined;
  }

  #add(s: Segment): void {
    if (this.#pending && s.end - this.#pending.start > LIVE_MAX) this.#recognize();
    if (this.#pending) this.#pending.end = s.end;
    else this.#pending = { ...s };
    if (this.#pending.end - this.#pending.start >= LIVE_MIN) this.#recognize();
  }

  #recognize(): void {
    const s = this.#pending;
    if (!s) return;
    this.#pending = undefined;
    // 前面不碰上一次识别过的；后面只多留 0.1 秒，下一段可能紧接着
    const text = withPauses(this.#engine.recognize(slice(this.#sound.subarray(0, this.#length), Math.max(this.#done, s.start - PAD), s.end + PAD / 2)));
    this.#done = s.end + PAD / 2;
    if (text) this.#texts.push(text);
  }
}
