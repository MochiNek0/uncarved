// jade --desktop 的协议里外壳用到的数据形状（docs/design/desktop.md 第 4 节）。
// Text、卡片的块、FileChange 直接用 jade-api 的类型；Item 照 jade/desktop 的 items.ts 写一份（它不在 jade-api 里）。

import type { StatusSegment, Text } from "@uncarved/jade-api";
import type { CardBlock, FileChange, SessionSummary } from "@uncarved/jade-api/services";
import type { Usage } from "uncarved";

export type { CardBlock, FileChange, SessionSummary, StatusSegment, Text, Usage };

export type ToolState = "running" | "awaiting" | "done" | "error" | "denied" | "interrupted";

export type Item =
  | { kind: "user"; id: string; seq: number; text: string; card?: CardBlock[]; more?: boolean }
  | { kind: "assistant"; id: string; seq: number; text: string }
  | { kind: "thinking"; id: string; seq: number; text: string }
  | { kind: "tool"; id: string; seq: number; toolUseId: string; name: string; call: Text; state: ToolState; result?: Text; card?: CardBlock[]; child?: string; more?: boolean }
  | { kind: "event"; id: string; seq: number; plugin: string; line: Text; card?: CardBlock[]; more?: boolean }
  | { kind: "print"; id: string; after: number; text: Text; more?: boolean }
  | { kind: "turn"; id: string; seq: number; reason: string; error?: string; usage?: Usage; changes?: FileChange[]; untracked?: true };

export interface InitializeResult {
  protocol: number;
  jade: string;
  cwd: string;
  home: string;
  branch?: string;
  model?: ModelInfo;
  mode?: string;
  services: { sessions: boolean; steer: boolean; withdraw: boolean; completions: boolean; keys: boolean; modes: boolean; undo?: boolean; delete?: boolean };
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
  messages: number;
  held?: { plugins: unknown; resolution: string };
}

export interface SelectParams {
  session?: string;
  title: string;
  detail?: Text;
  options: { label: string; value: string; hint?: string; group?: string; current?: boolean }[];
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
  kind: "input" | "request" | "thinking" | "text" | "tool" | "event" | "turn" | "session";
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

/** model/options 的 groups：保存过的模型按服务分组（models@1 的 catalog） */
export interface ModelGroup {
  name: string;
  models: { name: string; current?: true; efforts?: string[]; effort?: string; defaultEffort?: string }[];
}

export interface ModelOptions {
  current?: string;
  saved: string[];
  available: string[];
  groups?: ModelGroup[];
}

/** 外壳支持的协议版本 */
export const PROTOCOL = 1;
