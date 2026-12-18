// jade --desktop 的协议里外壳用到的数据形状（docs/design/desktop.md 第 4 节）。
// Text、卡片的块、FileChange 直接用 jade-api 的类型；Item 照 jade/desktop 的 items.ts 写一份（它不在 jade-api 里）。

import type { AutoUpdateResult, Install, StatusSegment, Text, UpdateChannel, UpdateLog, UpdateStatus } from "@uncarved/jade-api";
import type { ModelGroup, ModelOptions, ModelPrice, ModelService, PriceRule } from "../../plugins/models/types.ts";
import type { CardBlock, FileChange } from "../../plugins/renderers/types.ts";
import type { SessionSummary } from "../../plugins/sessions/types.ts";
import type { JadeUpdateCheck } from "../../plugins/update/types.ts";
import type { Usage } from "uncarved";

export type { AutoUpdateResult, CardBlock, FileChange, Install, JadeUpdateCheck, ModelGroup, ModelOptions, ModelPrice, ModelService, PriceRule, SessionSummary, StatusSegment, Text, UpdateChannel, UpdateLog, UpdateStatus, Usage };

export type ToolState = "running" | "awaiting" | "done" | "error" | "denied" | "interrupted";

export type Item =
  | { kind: "user"; id: string; seq: number; text: string; card?: CardBlock[]; more?: boolean }
  | { kind: "assistant"; id: string; seq: number; text: string }
  | { kind: "thinking"; id: string; seq: number; text: string }
  | { kind: "tool"; id: string; seq: number; toolUseId: string; name: string; call: Text; state: ToolState; result?: Text; card?: CardBlock[]; child?: string; more?: boolean }
  | { kind: "event"; id: string; seq: number; plugin: string; line: Text; card?: CardBlock[]; more?: boolean; as?: "user" }
  | { kind: "print"; id: string; after: number; text: Text; more?: boolean }
  | { kind: "system"; id: string; after: number; sections: SystemSection[]; changed?: true }
  | { kind: "turn"; id: string; seq: number; reason: string; error?: string; usage?: Usage; changes?: FileChange[]; untracked?: true; ms?: number };

/** 系统提示词的一段（system 项） */
export interface SystemSection {
  plugin: string;
  source?: string;
  text: string;
  trusted: boolean;
  stable: boolean;
}

export interface InitializeResult {
  protocol: number;
  jade: string;
  cwd: string;
  home: string;
  branch?: string;
  model?: ModelInfo;
  mode?: string;
  /** 活跃服务到提供它的插件 id 的映射（给 plugin/call 找替换了内置插件的提供者用） */
  providers?: Record<string, string>;
  services: { sessions: boolean; steer: boolean; withdraw: boolean; completions: boolean; keys: boolean; modes: boolean; undo?: boolean; delete?: boolean; rename?: boolean; models?: boolean; activity?: boolean; plugins?: boolean; update?: boolean; pluginCall?: boolean };
}

export interface ModelInfo {
  kind: string;
  model: string;
  contextWindow?: number;
  /** 设了的思考力度；没设时没有（用服务的默认值） */
  effort?: string;
}

export interface Opened {
  session: string;
  title?: string;
  /** 这个会话用的模型（恢复的会话是它原来用的），可能和 initialize 的默认不同 */
  model?: ModelInfo;
  messages: number;
  held?: { plugins: unknown; resolution: string };
}

export interface SelectParams {
  session?: string;
  title: string;
  detail?: Text;
  options: { label: string; value: string; hint?: string; group?: string; current?: boolean }[];
}

/** ui/ask：jade 的 ask_user 一次问的几个问题；回答 { answers: string[] }（每个问题一个），跳过时不带 answers */
export interface AskParams {
  session?: string;
  /** 谁在问（子 Agent 的标签） */
  from?: string;
  questions: { question: string; header?: string; options: { label: string; description?: string }[] }[];
}

export interface InputParams {
  session?: string;
  title: string;
  initial?: string;
  placeholder?: string;
  mask?: boolean;
}

/** 轨迹的一步（session/trace、trace 通知；jade/desktop 的 trace.ts） */
export interface Step {
  id: string;
  seq: number;
  turn: number;
  kind: "input" | "request" | "system" | "thinking" | "text" | "tool" | "event" | "turn" | "session";
  at: string;
  end?: string;
  title: string;
  preview?: string;
  state?: "running" | "awaiting" | "done" | "error" | "denied" | "interrupted";
  parent?: string;
  model?: string;
  usage?: Usage;
  stopReason?: string;
  decidedBy?: string;
  child?: string;
}

/** trace/details */
export interface StepDetails {
  input?: string;
  output?: string;
}

/** 外壳支持的协议版本 */
export const PROTOCOL = 1;
