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
  services: { sessions: boolean; steer: boolean; withdraw: boolean; completions: boolean; keys: boolean; modes: boolean; undo?: boolean };
}

export interface ModelInfo {
  kind: string;
  model: string;
  contextWindow?: number;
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

/** 外壳支持的协议版本 */
export const PROTOCOL = 1;
