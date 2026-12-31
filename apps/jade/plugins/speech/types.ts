// speech@1（jade/speech）的服务类型；只有类型，没有运行时值。

/** 一段话：离录音开始的秒数和文字 */
export interface Speech {
  start: number;
  end: number;
  text: string;
}

/** transcribe 的结果：说的话，一句一条 */
export interface Heard {
  speech: Speech[];
  /** 段落太多时没有转写的段数 */
  dropped?: number;
}

export interface SpeechState {
  /** 有没有给这个系统的识别程序（Windows、macOS、Linux 的 x64 和 arm64） */
  supported: boolean;
  /** 程序和模型都在了；没有时要先 install */
  installed: boolean;
  /** 还要下载多少 MB */
  downloadMB: number;
  /** 日、韩、粤语（只给 transcribe 用）：装了没有，要下载多少 MB。不分这些的识别程序没有它 */
  languages?: { installed: boolean; downloadMB: number };
  /** 装在哪个文件夹 */
  dir: string;
  /** 正在下载：全部加起来下了百分之几 */
  installing?: number;
}

/** 一次听写：边录边给声音，边识别；说完 finish，不要了 close */
export interface Listening {
  /** 单声道、16 位小端的 PCM，按录的顺序给 */
  write(pcm: Uint8Array): void;
  /** 说完了：一段带标点的文字，没听到话时是空的。只能叫一次 */
  finish(signal: AbortSignal): Promise<string>;
  close(): void;
}

/** 到现在听到的字；start：这句是从第几秒开始说的，从 listen 以后给的第一个采样算起。不知道时没有 */
export type OnText = (text: string, start?: number) => void;
/** 说完的一句，从第几秒说到第几秒 */
export type OnSaid = (text: string, start?: number, end?: number) => void;

/** speech@1：在本机把语音转成文字，不联网（install 除外）。谁在说、从哪录的它不管 */
export interface SpeechService {
  state(): SpeechState;
  /** 下载程序和模型，say 收到给人看的进度和全部加起来的百分比；已经装好时什么都不做。同时来的几次合成一次，跟着第一次的 signal 停。languages：日、韩、粤语的也要 */
  install(signal: AbortSignal, say: (line: string, percent?: number) => void, languages?: boolean): Promise<void>;
  /** 转写一个 wav 文件，每句带时间，底下垫着音乐也行（电脑正在放的声音用它）。中英文；装了 languages 时也认日、韩、粤语。没装时 reject */
  transcribe(wav: string, signal: AbortSignal): Promise<Heard>;
  /**
   * 开始听写对着麦克风说的话（中英文），rate 是采样率（Hz）。马上返回，趁用户说话加载模型；没装时抛错。
   * onText：说着的时候隔一会儿收到一次到现在听到的全部的字，给说话的人看听对了没有；还会变，以 finish 的为准。
   * pause、onSaid：一直开着麦克风、一句一句地听（通话）。说完停了 pause 秒算一句，给 onSaid，onText 从下一句重新开始；
   * 这样听的可以一直开着，finish 只给出还没给过 onSaid 的
   */
  listen(rate: number, onText?: OnText, pause?: number, onSaid?: OnSaid): Listening;
}
