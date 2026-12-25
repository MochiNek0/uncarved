// voice@1（jade/voice）的服务类型；只有类型，没有运行时值。插件自己的浏览器一半经 plugin/call 用。

export interface VoiceState {
  /** 能不能听写：有 speech@1，而且这台电脑支持 */
  supported: boolean;
  installed: boolean;
  downloadMB: number;
  /** 按住说话开着没有（配置 hold: false 关） */
  hold: boolean;
  /** 正在下载：下了百分之几 */
  installing?: number;
}

export type VoiceEvent =
  /** 一轮正常结束，模型最后说的话（markdown） */
  | { kind: "reply"; session: string; text: string }
  /** 用户又说了话：正在念的停下 */
  | { kind: "input"; session: string }
  /** 下载识别程序的进度 */
  | { kind: "install"; percent: number };

export interface Voice {
  state(): VoiceState;
  /** 下载识别程序，进度经 subscribe */
  install(): Promise<void>;
  /** 开始录音了，rate 是采样率；返回这一次的编号。一边录一边用 hear 给声音，说完 finish，不要了 cancel */
  listen(rate: number): string;
  /** 接着的一段录音：单声道、16 位小端的 PCM，base64。返回到现在听到的字（还会变，以 finish 的为准），还没听出来时是空的 */
  hear(id: string, pcm: string): string;
  /**
   * 说完了：变成文字，放进 session 的输入框，不发送。
   * inserted 是 false：没听到话，那个会话已经关了，或者 session 是 null（还没开会话，由界面那边放）
   */
  finish(id: string, session: string | null): Promise<{ text: string; inserted: boolean }>;
  cancel(id: string): void;
  subscribe(fn: (e: VoiceEvent) => void): () => void;
}
