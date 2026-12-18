// jade --desktop 的协议里外壳用到的数据形状（docs/design/desktop.md 第 4 节）。
// Text、卡片的块、FileChange 直接用 jade-api 的类型；Item 照 jade/desktop 的 items.ts 写一份（它不在 jade-api 里）。

import type { AutoUpdateResult, Install, StatusSegment, Text, UpdateChannel, UpdateLog, UpdateStatus } from "@uncarved/jade-api";
import type { ModelPrice, PriceRule } from "../../plugins/models/types.ts";
import type { CardBlock, FileChange } from "../../plugins/renderers/types.ts";
import type { SessionSummary } from "../../plugins/sessions/types.ts";
import type { SettingField } from "../../plugins/settings/types.ts";
import type { Usage } from "uncarved";

export type { AutoUpdateResult, CardBlock, FileChange, Install, ModelPrice, PriceRule, SessionSummary, SettingField, StatusSegment, Text, UpdateChannel, UpdateLog, UpdateStatus, Usage };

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
  services: { sessions: boolean; steer: boolean; withdraw: boolean; completions: boolean; keys: boolean; modes: boolean; undo?: boolean; delete?: boolean; rename?: boolean; models?: boolean; activity?: boolean; plugins?: boolean; update?: boolean; pluginCall?: boolean };
}

/** update/check：当前 Jade、安装方式和手动查到的新版本 */
export interface JadeUpdateCheck {
  version: string;
  install: Install["kind"];
  channel: UpdateChannel;
  latest?: string;
}

/** plugins/list 里的一个插件：登记了设置的带着 settings */
export interface PluginInfo {
  id?: string;
  version?: string;
  layer: "bundled" | "user" | "project";
  dir: string;
  state: string;
  reason?: string;
  settings?: { title: string; description?: string; fields: SettingField[]; actions: boolean; error?: string };
}

/** model/services 里一个保存过的服务（设置里的"模型"页）；密钥不给出，只有 hasKey */
export interface ModelService {
  id: string;
  name?: string;
  label: string;
  kind: ServiceKind;
  baseURL?: string;
  hasKey: boolean;
  current: boolean;
  models: ServiceModel[];
}

export type ServiceKind = "openai-compat" | "openai" | "anthropic";

export interface ServiceModel {
  name: string;
  current?: true;
  contextWindow?: string;
  maxTokens?: string;
  vision?: boolean;
  /** 能直接看视频（JADE_VIDEO，只对 OpenAI 兼容服务有效） */
  video?: boolean;
  price?: ModelPrice;
}

/** model/fetch 里服务在列表里写了的一个模型的上下文窗口、输出上限（token 数） */
export interface ModelLimit {
  contextWindow?: number;
  maxTokens?: number;
}

/** model/save 的 service：apiKey 不给时沿用保存过的，空字符串删掉 */
export interface ServiceEdit {
  id?: string;
  name?: string;
  kind: ServiceKind;
  baseURL?: string;
  apiKey?: string;
  /** price 不给时沿用保存过的，null 删掉 */
  models: (Omit<ServiceModel, "current" | "price"> & { price?: ModelPrice | null })[];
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

/** model/options 的 groups：保存过的模型按服务分组（models@1 的 catalog） */
export interface ModelGroup {
  name: string;
  models: { name: string; current?: true; efforts?: string[]; effort?: string; defaultEffort?: string }[];
}

export interface ModelOptions {
  current?: string;
  saved: string[];
  groups?: ModelGroup[];
}

/** 外壳支持的协议版本 */
export const PROTOCOL = 1;
