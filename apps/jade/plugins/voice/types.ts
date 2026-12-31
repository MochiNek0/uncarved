// voice@1（jade/voice）的服务类型；只有类型，没有运行时值。插件自己的浏览器一半经 plugin/call 用。

export interface VoiceState {
  /** 能不能听写：有 speech@1，而且这台电脑支持 */
  supported: boolean;
  installed: boolean;
  downloadMB: number;
  /** 按住说话开着没有（配置 hold: false 关） */
  hold: boolean;
  /** 通话时一开口就打断 jade（配置 interrupt: false 关）；界面那边没有回声消除、用系统的声音念时仍然要点一下 */
  interrupt: boolean;
  /** 正在下载：下了百分之几 */
  installing?: number;
  /** 自然的声音（中英文，另外下载）；没装时用系统的声音 */
  natural: { installed: boolean; downloadMB: number; installing?: number };
}

export type VoiceEvent =
  /** 一轮正常结束，模型最后说的话（markdown） */
  | { kind: "reply"; session: string; text: string }
  /** 用户又说了话：正在念的停下 */
  | { kind: "input"; session: string }
  /** 通话里用户说完了一句（call 的编号）。由界面发出去，和打的字走一样的路 */
  | { kind: "said"; id: string; text: string; start?: number; end?: number }
  /** 通话里开始听到一句话（call 的编号），在 hear 给出它的字之前。start、end 都是第几秒，从 call 以后给的第一个采样算起；识别程序不知道时没有 */
  | { kind: "hearing"; id: string; start?: number }
  /** 在通话的会话：回复刚写好的一句（markdown），马上可以念。用户又说了话以后，正在写的那条回复余下的不给 */
  | { kind: "say"; session: string; text: string }
  /** 在通话的会话停下来等用户批准一个操作 */
  | { kind: "waiting"; session: string }
  /** 下载识别程序的进度 */
  | { kind: "install"; percent: number }
  /** 下载自然的声音的进度 */
  | { kind: "install-natural"; percent: number };

export interface Voice {
  state(): VoiceState;
  /** 下载识别程序，进度经 subscribe */
  install(): Promise<void>;
  /** 下载自然的声音，进度经 subscribe。许可只准非商业用途，先告诉用户 */
  installNatural(): Promise<void>;
  /** 用自然的声音念一句中文或英文（最多 240 字）：24 kHz、单声道、16 位小端的 PCM，base64。没装、念不了时抛错 */
  speak(text: string): Promise<string>;
  /** 开始录音了，rate 是采样率；返回这一次的编号。一边录一边用 hear 给声音，说完 finish，不要了 cancel */
  listen(rate: number): string;
  /** 接着的一段录音：单声道、16 位小端的 PCM，base64。返回到现在听到的字（还会变，以 finish 的为准），还没听出来时是空的 */
  hear(id: string, pcm: string): string;
  /**
   * 说完了：变成文字，放进 session 的输入框，不发送。
   * inserted 是 false：没听到话，那个会话已经关了，或者 session 是 null（还没开会话，由界面那边放）
   */
  finish(id: string, session: string | null): Promise<{ text: string; inserted: boolean }>;
  /** 不要了；通话的挂断 */
  cancel(id: string): void;
  /**
   * 和 session 通话：开始一直听，用 hear 给声音（不说话时也要给），说完一句收到 said，直到 cancel；30 秒没有声音来也算挂断。
   * 通话时这个会话的模型知道自己的话会念出来，回复一句一句地经 say 给出
   */
  call(rate: number, session: string): string;
  subscribe(fn: (e: VoiceEvent) => void): () => void;
}
