// jade --desktop 的协议里外壳用到的数据形状（docs/design/desktop.md 第 4 节）。
// Text、卡片的块、FileChange 直接用 jade-api 的类型；Item、SessionSummary 是协议里的形状，照 jade/desktop 写一份：
// 界面不 import 插件（test/boundaries.test.ts），协议的形状由 PROTOCOL 管着。

import type { StatusSegment, Text, UpdateChannel } from "@uncarved/jade-api";
import type { CardBlock, FileChange } from "@uncarved/jade-api/web";
import type { Usage } from "uncarved";

/** workspaces/list 里的一个会话（jade/sessions 的 SessionSummary） */
export interface SessionSummary {
  id: string;
  cwd: string;
  /** 标题：用户起的名字，否则模型起的，否则第一条消息的开头 */
  title: string;
  /** 标题是谁起的：user 是用户改的名字，model 是模型总结的；没有时是第一条消息的开头 */
  titledBy?: "user" | "model";
  /** 最近一次使用的时间（ISO） */
  at: string;
}

export type { CardBlock, FileChange, StatusSegment, Text, UpdateChannel, Usage };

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

/**
 * 正在生成的回复里的一段：和对话项一样画，正式的到了原地换上（store.ts 的 settleLive）。
 * done：后面又有新的一段了，这一段不会再长；chars：工具的参数已经写了多少字符
 */
export type Live = Extract<Item, { kind: "assistant" | "thinking" | "tool" }> & { live: true; part?: number; done?: boolean; chars?: number };
export const liveOf = (i: Item): Live | undefined => ("live" in i ? (i as Live) : undefined);

/** 重连时带着已有的项的摘要（known），没变的只回这个 */
export type Same = { id: string; same: true };

/** known 里一项的摘要：照抄 plugins/desktop/protocol.ts 的 digest（界面不 import 插件，test/protocol.test.ts 比对） */
export function digest(item: unknown): string {
  const s = JSON.stringify(item);
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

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
  /** 活跃服务到提供它的插件 id 的映射（给 plugin/call 找替换了内置插件的提供者用） */
  providers?: Record<string, string>;
  /** jade --web 加的：这个 jade 进程的编号（plugins/webui/hub.ts） */
  hub?: string;
  services: { sessions: boolean; steer: boolean; withdraw: boolean; completions: boolean; keys: boolean; undo?: boolean; delete?: boolean; rename?: boolean; models?: boolean; plugins?: boolean; pluginCall?: boolean; pluginEvents?: boolean };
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

/** 外壳支持的协议版本 */
export const PROTOCOL = 3;
