// speech@1（jade/speech）的服务类型；只有类型，没有运行时值。

/** 一段话：离录音开始的秒数和文字 */
export interface Speech {
  start: number;
  end: number;
  text: string;
}

/** transcribe 的结果：说的话，以及底下是不是垫着音乐（是的话先分出了人声再找段落） */
export interface Heard {
  speech: Speech[];
  music: boolean;
  /** 段落太多时没有转写的段数 */
  dropped?: number;
}

export interface SpeechState {
  /** 这台电脑能不能用（现在只有 Windows） */
  supported: boolean;
  /** 程序和模型都在了；没有时要先 install */
  installed: boolean;
  /** 要下载多少 MB */
  downloadMB: number;
  /** 装在哪个文件夹 */
  dir: string;
}

/** speech@1：在本机把语音转成文字，不联网（install 除外）。谁在说、从哪录的它不管 */
export interface SpeechService {
  state(): SpeechState;
  /** 下载程序和模型，say 收到给人看的进度；已经装好时什么都不做。同时来的几次合成一次，跟着第一次的 signal 停 */
  install(signal: AbortSignal, say: (line: string) => void): Promise<void>;
  /** 转写一个 wav 文件，每句带时间；底下垫着音乐时先分出人声（电脑正在放的声音用它）。没装时 reject */
  transcribe(wav: string, signal: AbortSignal): Promise<Heard>;
  /** 听写：对着麦克风说的一段话（16 kHz 单声道、16 位小端的 PCM）变成一段文字，没听到话时是空的。没装时 reject */
  dictate(pcm: Uint8Array, signal: AbortSignal): Promise<string>;
}
