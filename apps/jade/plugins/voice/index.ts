// jade/voice：语音输入和朗读（docs/design/my-skydive.md 第 4 步）。
// 浏览器一半（client.ts）录音、朗读；这一半把录音交给 speech@1，识别出来的字放进那个会话的输入框，由用户看过再发。
// 发出去以后和打的字没有区别：审批、日志、插话、喊停都是原来那条路，所以别的插件不知道、也不用知道话是说的。

import { definePlugin } from "@uncarved/jade-api";
import type { Message } from "uncarved";
import type { SpeechService } from "../speech/types.ts";
import type { Voice, VoiceEvent } from "./types.ts";

/** 一次最多这么长（秒）；client.ts 到 2 分钟就自己停，这里多留一点 */
const MAX_SECONDS = 150;
const MAX_BASE64 = Math.ceil((MAX_SECONDS * 32_000) / 3) * 4;

interface Draft {
  text(): string;
  insert(text: string): void;
}
/** 打开着、有输入框的会话。模块每个进程只加载一次，进程级和会话级共用 */
const drafts = new Map<string, Draft>();
const listeners = new Set<(e: VoiceEvent) => void>();
const emit = (e: VoiceEvent) => {
  for (const fn of [...listeners]) fn(e);
};

/** 模型最后一条不调用工具的回复里的话；没有时是空的。导出给测试 */
export function lastReply(messages: readonly Message[]): string {
  const m = messages.at(-1);
  if (m?.role !== "assistant" || m.content.some((b) => b.kind === "tool_use")) return "";
  return m.content.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n").trim();
}

export default definePlugin({
  process(ctx) {
    const speech = () => ctx.service<SpeechService>("speech@1");
    const need = () => {
      const s = speech();
      if (!s) throw new Error("speech recognition comes from the jade/speech plugin, which is not on");
      return s;
    };
    ctx.provide("voice@1", {
      state() {
        const s = speech()?.state();
        return { supported: s?.supported ?? false, installed: s?.installed ?? false, downloadMB: s?.downloadMB ?? 0 };
      },
      install: async () => need().install(ctx.signal, (line) => emit({ kind: "install", line })),
      async dictate(session, pcm) {
        if (typeof session !== "string" || typeof pcm !== "string") throw new Error("dictate needs a session and a recording");
        if (pcm.length > MAX_BASE64) throw new Error(`the recording is longer than ${MAX_SECONDS} s`);
        const text = (await need().dictate(Buffer.from(pcm, "base64"), ctx.signal)).trim();
        const draft = drafts.get(session);
        if (!text || !draft) return { text, inserted: false };
        // 接在英文、数字后面时隔一个空格
        const gap = /[\p{Script=Latin}\d.,!?]$/u.test(draft.text()) && /^[\p{Script=Latin}\d]/u.test(text) ? " " : "";
        draft.insert(gap + text);
        return { text, inserted: true };
      },
      subscribe(fn) {
        if (typeof fn !== "function") throw new Error("subscribe listener must be a function");
        listeners.add(fn);
        return () => void listeners.delete(fn);
      },
    } satisfies Voice);
  },
  async session(ctx) {
    // 子会话没有自己的输入框，它的报告由主会话转述
    if (ctx.session.parent) return;
    const { id } = ctx.session;
    const draft = ctx.input;
    if (draft) {
      await ctx.effect(() => {
        drafts.set(id, draft);
        return () => {
          if (drafts.get(id) === draft) drafts.delete(id);
        };
      });
    }
    const off = ctx.session.subscribe((n) => {
      if (n.type !== "event") return;
      const e = n.event;
      if (e.type === "input.received") emit({ kind: "input", session: id });
      if (e.type !== "turn.ended" || (e.data as { reason?: string }).reason !== "end") return;
      const text = lastReply(ctx.session.state().messages);
      if (text) emit({ kind: "reply", session: id, text });
    });
    await ctx.effect(() => off);
  },
});
