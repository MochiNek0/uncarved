// 识别本身：装好的 sherpa-onnx（Node 原生组件）和模型。只在 worker.ts 的进程里用：加载、识别都会占住线程，用完整个进程退掉，内存一起还。
//
// 主要的模型是 X-ASR（中英文，自带标点）。选它的实测在 docs/design/my-skydive.md 第 4 步。
//
// 电脑正在放的声音（transcribe）：带货视频底下几乎都垫着背景音乐。X-ASR 垫着音乐也认得准，但切段落的 silero VAD 把音乐也当成在说话，
// 几句并成一段；所以每段再按标点切成句子，时间用字的时间（text.ts 的 sentences）。以前的模型要先用 spleeter 分出人声，现在不用了。
// 对着麦克风说的（Live）边说边识别：停下时只剩最后几秒没识别，说多久都一样快。

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { ADDON_FILE, ASR, ASR_DIR, SENSE_MODEL, SENSE_TOKENS, VAD_MODEL } from "./files.ts";
import { joinTexts, plain, sentences, type Raw } from "./text.ts";
import type { Heard } from "./types.ts";
import { bpeVocab, WORDS } from "./words.ts";

const RATE = 16000;
/** 切段识别时每段前后多留的秒数：VAD 的边界卡得紧，留一点免得吞掉头尾的字 */
const PAD = 0.2;
/** 最多识别这么多段 */
const MAX_SEGMENTS = 80;
/**
 * VAD 停顿多久算一段结束（秒）。默认的 0.5 在垫着音乐时常常断不开。
 * 0.3 连逗号处的停顿也断开，再用 mergeSegments 把间隔不到 JOIN_GAP、合起来不超过 JOIN_MAX 秒的拼回去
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

/** words.ts 里的词加多少分 */
const WORD_SCORE = 1.5;
/** 判断是哪种语言时最多听这么多秒 */
const LANG_SECONDS = 10;

/** 通话时一直没人说话，隔这么多秒把攒的声音丢掉 */
const IDLE_SECONDS = 30;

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
  #sense: Handle | undefined;

  constructor(dir: string, threads = THREADS) {
    this.#dir = dir;
    this.#threads = threads;
    this.addon = createRequire(import.meta.url)(this.#file(ADDON_FILE)) as Addon;
  }

  #file(name: string) {
    return path.join(this.#dir, ...name.split("/"));
  }

  /** 先把听写要的模型加载好 */
  load(): void {
    this.#recognizer();
  }

  /** 偏向 words.ts 里的词；写不进去时照样识别，只是不偏向 */
  #words(): { recognizer: object; model: object } {
    const vocab = this.#file(`${ASR_DIR}/bpe.vocab`);
    const words = this.#file(`${ASR_DIR}/words.txt`);
    try {
      if (!existsSync(vocab)) replace(vocab, bpeVocab(readFileSync(this.#file(ASR.bpe))));
      const list = `${WORDS.join("\n")}\n`;
      if (!existsSync(words) || readFileSync(words, "utf8") !== list) replace(words, list);
    } catch {
      return { recognizer: {}, model: {} };
    }
    return { recognizer: { decodingMethod: "modified_beam_search", maxActivePaths: 4, hotwordsFile: words, hotwordsScore: WORD_SCORE }, model: { modelingUnit: "cjkchar+bpe", bpeVocab: vocab } };
  }
  #recognizer(): Handle {
    if (this.#asr) return this.#asr;
    const words = this.#words();
    return (this.#asr = this.addon.createOfflineRecognizer({
      featConfig: { sampleRate: RATE, featureDim: 80 },
      modelConfig: {
        transducer: { encoder: this.#file(ASR.encoder), decoder: this.#file(ASR.decoder), joiner: this.#file(ASR.joiner) },
        tokens: this.#file(ASR.tokens),
        numThreads: this.#threads,
        provider: "cpu",
        debug: 0,
        // 不写明的话，识别程序会先把编码器整个打开一遍来看是哪种模型：加载要 3.7 s，写明了 1.9 s
        modelType: "transducer",
        ...words.model,
      },
      ...words.recognizer,
    }));
  }
  /** 日、韩、粤语用的；没装时是 undefined */
  #senseVoice(): Handle | undefined {
    if (this.#sense || !existsSync(this.#file(SENSE_MODEL)) || !existsSync(this.#file(SENSE_TOKENS))) return this.#sense;
    return (this.#sense = this.addon.createOfflineRecognizer({
      featConfig: { sampleRate: RATE, featureDim: 80 },
      modelConfig: { senseVoice: { model: this.#file(SENSE_MODEL), useInverseTextNormalization: 1, language: "" }, tokens: this.#file(SENSE_TOKENS), numThreads: this.#threads, provider: "cpu", debug: 0 },
    }));
  }

  recognize(samples: Float32Array, asr = this.#recognizer()): Raw {
    const stream = this.addon.createOfflineStream(asr);
    this.addon.acceptWaveformOffline(stream, { samples, sampleRate: RATE });
    this.addon.decodeOfflineStream(asr, stream);
    return JSON.parse(this.addon.getOfflineStreamResultAsJson(stream)) as Raw;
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

  /** 说的是日、韩、粤语时，认这些的识别程序：听最长的那段。没装时不分 */
  #other(sound: Float32Array, segs: readonly Segment[]): Handle | undefined {
    const long = segs.reduce<Segment | undefined>((a, s) => (a && a.end - a.start >= s.end - s.start ? a : s), undefined);
    const sense = long && this.#senseVoice();
    if (!sense) return undefined;
    const { lang } = this.recognize(slice(sound, long.start, Math.min(long.end, long.start + LANG_SECONDS)), sense);
    return /ja|ko|yue/.test(String(lang)) ? sense : undefined;
  }

  /** 转写一段 16 kHz 单声道的声音，秒数从头算起 */
  transcribe(sound: Float32Array): Heard {
    const segs = mergeSegments(this.segmenter(20).push(sound, true));
    const other = this.#other(sound, segs);
    const dropped = Math.max(0, segs.length - MAX_SEGMENTS);
    const speech = segs.slice(0, MAX_SEGMENTS).flatMap((s) => {
      const start = Math.max(0, s.start - PAD);
      const raw = this.recognize(slice(sound, start, s.end + PAD), other);
      if (!other) return sentences(raw, start, s.end + PAD);
      const text = plain(raw);
      return text ? [{ ...s, text }] : [];
    });
    return { speech, ...(dropped ? { dropped } : {}) };
  }
}

/** 整个换掉一个文件：几个进程可能同时在写、在读 */
function replace(file: string, text: string): void {
  const tmp = `${file}.${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

const slice = (sound: Float32Array, from: number, to: number) => sound.slice(Math.max(0, Math.floor(from * RATE)), Math.min(sound.length, Math.ceil(to * RATE)));

/** 边录边识别的一段听写 */
export class Live {
  readonly #engine: Engine;
  #segments: Segmenter;
  readonly #resampler: Handle | undefined;
  /** 录到现在的全部声音（16 kHz），后面有空位 */
  #sound = new Float32Array(RATE * 60);
  #length = 0;
  #pending: Segment | undefined;
  /** 上一次识别到第几秒 */
  #done = 0;
  /** 正在说、还没断开的那一段大约从第几秒开始 */
  #onset: number | undefined;
  /** 最后一段说到第几秒；还没说过话时没有 */
  #last: number | undefined;
  #texts: string[] = [];
  /** 丢掉的声音一共多少秒：#sound 的开头在整次录音里的位置 */
  #base = 0;
  /** 这一句从第几秒开始（#sound 里的） */
  #start: number | undefined;

  constructor(engine: Engine, rate: number) {
    this.#engine = engine;
    this.#segments = engine.segmenter(MAX_SPEECH);
    this.#resampler = rate === RATE ? undefined : engine.addon.createLinearResampler(rate, RATE);
  }

  /** 16 位的单声道 */
  write(pcm: Int16Array): void {
    this.#push(Float32Array.from(pcm, (v) => v / 32768), false);
  }

  /** 正在说的这句是整次录音的第几秒开始的；还没说话时没有 */
  get start(): number | undefined {
    return this.#start === undefined ? undefined : this.#base + this.#start;
  }

  /** 到现在听到的字，给说话的人看：没断开的那一段也先认一遍，之后可能会变。没有新的话时是 undefined */
  partial(): string | undefined {
    const from = this.#pending?.start ?? this.#onset;
    if (from === undefined) return undefined;
    const tail = plain(this.#engine.recognize(slice(this.#sound.subarray(0, this.#length), Math.max(this.#done, from - PAD), this.#length / RATE)));
    return joinTexts([...this.#texts, tail]);
  }

  /**
   * 一直开着麦克风时（通话）：最后一段说完以后停了 pause 秒就算说完了一句，返回它和它在整次录音里的位置，接着听下一句。
   * 还在说、停得不够久、停了但什么都没认出来时是 undefined
   */
  said(pause: number): { text: string; start: number; end: number } | undefined {
    const now = this.#length / RATE;
    if (this.#onset !== undefined || (this.#last === undefined ? now < IDLE_SECONDS : now - this.#last < pause)) return undefined;
    this.#recognize();
    const text = joinTexts(this.#texts);
    const end = this.#base + (this.#last ?? now);
    const start = this.start ?? end;
    // 从头来，不然声音越攒越多。最后一小段带过去：可能刚好又开口，还没听出来
    const tail = this.#sound.slice(Math.max(0, this.#length - RATE / 2), this.#length);
    this.#segments = this.#engine.segmenter(MAX_SPEECH);
    this.#sound = new Float32Array(RATE * 60);
    this.#base += (this.#length - tail.length) / RATE;
    this.#length = this.#done = 0;
    this.#start = undefined;
    this.#last = undefined;
    this.#texts = [];
    this.#take(tail, false);
    return text ? { text, start, end } : undefined;
  }

  finish(): string {
    this.#push(new Float32Array(0), true);
    this.#recognize();
    return joinTexts(this.#texts);
  }

  #push(samples: Float32Array, last: boolean): void {
    this.#take(this.#resampler ? this.#engine.addon.resampleLinear(this.#resampler, samples, last ? 1 : 0) : samples, last);
  }

  /** x 是 16 kHz 的 */
  #take(x: Float32Array, last: boolean): void {
    if (this.#length + x.length > this.#sound.length) {
      const more = new Float32Array(Math.max(this.#sound.length * 2, this.#length + x.length));
      more.set(this.#sound.subarray(0, this.#length));
      this.#sound = more;
    }
    this.#sound.set(x, this.#length);
    this.#length += x.length;
    for (const s of this.#segments.push(x, last)) {
      this.#onset = undefined;
      this.#last = s.end;
      this.#start ??= s.start;
      this.#add(s);
    }
    // 听出有人在说时已经说了一小会儿；说得太长被断开的接着算
    if (this.#segments.speaking()) {
      this.#onset ??= Math.max(this.#pending?.end ?? this.#done, this.#length / RATE - 0.7);
      this.#start ??= this.#onset;
    } else this.#onset = undefined;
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
    const text = plain(this.#engine.recognize(slice(this.#sound.subarray(0, this.#length), Math.max(this.#done, s.start - PAD), s.end + PAD / 2)));
    this.#done = s.end + PAD / 2;
    if (text) this.#texts.push(text);
  }
}
