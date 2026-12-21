// trace@1（jade/trace）的服务类型；只有类型，没有运行时值。

import type { Usage } from "uncarved";

export type StepKind = "input" | "request" | "system" | "thinking" | "text" | "tool" | "event" | "turn" | "session";

export type StepState = "running" | "awaiting" | "done" | "error" | "denied" | "interrupted";

export interface Step {
  /** 请求、事件是 e<seq>；回复里的块是 e<seq>.<序号>；工具调用是 t<toolUseId> */
  id: string;
  /** 开始它的那个事件 */
  seq: number;
  /** 第几轮（从 1 开始）；第一条消息之前的是 0 */
  turn: number;
  kind: StepKind;
  /** 开始、结束的时间（ISO）；还没结束的没有 end */
  at: string;
  end?: string;
  /** 工具名、插件事件的类型、"Request 3" 这样的 */
  title: string;
  /** 一行，最多 PREVIEW 个字符 */
  preview?: string;
  state?: StepState;
  /** 回复里的块、工具调用：是哪次请求（那一步的 id） */
  parent?: string;
  /** 请求：模型、用量、为什么停 */
  model?: string;
  usage?: Usage;
  stopReason?: string;
  /** 工具：谁决定的放行或拒绝，子 Agent 的会话 */
  decidedBy?: string;
  child?: string;
}

/** 一步展开后的内容（trace@1.details） */
export interface StepDetails {
  input?: string;
  output?: string;
}

/** 一个会话的轨迹有了新的或变了的步骤（trace@1.subscribe 推给浏览器） */
export interface TraceUpdate {
  session: string;
  steps: Step[];
}

/** trace@1：会话的轨迹（桌面版"轨迹"视图经 plugin/call、plugin/event 用） */
export interface TraceService {
  /**
   * 一个会话（开着的，或者只读的旧会话、子 Agent 会话）的轨迹，最近的 MAX 步；more：更早的没给。
   * 开着的会话从这次起记着轨迹，之后的变化经 subscribe 推送
   */
  steps(session: string): Promise<{ steps: Step[]; more: boolean }>;
  /** 一步完整的输入、输出；没有这一步时 reject */
  details(session: string, id: string): Promise<StepDetails>;
  /** 记着轨迹的会话有了新的或变了的步骤时调用 fn；返回取消订阅 */
  subscribe(fn: (update: TraceUpdate) => void): () => void;
}
