// voice@1（jade/voice）的服务类型；只有类型，没有运行时值。插件自己的浏览器一半经 plugin/call 用。

export interface VoiceState {
  /** 能不能听写：有 speech@1，而且这台电脑支持 */
  supported: boolean;
  installed: boolean;
  downloadMB: number;
}

export type VoiceEvent =
  /** 一轮正常结束，模型最后说的话（markdown） */
  | { kind: "reply"; session: string; text: string }
  /** 用户又说了话：正在念的停下 */
  | { kind: "input"; session: string }
  /** 下载识别程序的进度 */
  | { kind: "install"; line: string };

export interface Voice {
  state(): VoiceState;
  /** 下载识别程序，进度经 subscribe */
  install(): Promise<void>;
  /**
   * 把录音（16 kHz 单声道、16 位小端的 PCM，base64）变成文字，放进 session 的输入框，不发送。
   * inserted 是 false：没听到话，或者那个会话已经关了
   */
  dictate(session: string, pcm: string): Promise<{ text: string; inserted: boolean }>;
  subscribe(fn: (e: VoiceEvent) => void): () => void;
}
