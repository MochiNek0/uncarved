// jade/voice：语音输入和朗读（docs/design/my-skydive.md 第 4 步）。
// 浏览器一半（client.ts）录音、朗读；这一半把录音交给 speech@1，识别出来的字放进那个会话的输入框，由用户看过再发。
// 发出去以后和打的字没有区别：审批、日志、插话、喊停都是原来那条路，所以别的插件不知道、也不用知道话是说的。

import { definePlugin } from "@uncarved/jade-api";
import type { Message } from "uncarved";
import type { Listening, SpeechService } from "../speech/types.ts";
import type { Voice, VoiceEvent } from "./types.ts";

/** 一次最多这么长（秒）；client.ts 到 10 分钟就自己停，这里多留一点 */
const MAX_SECONDS = 660;
/** 同时最多录几段：每段一个识别进程，几百 MB 内存。几个窗口各录一段够用 */
const MAX_RECORDINGS = 4;
/** 这么久没有新的声音：页面关了、断了，不等了 */
const QUIET_MS = 30_000;
/** 第一段声音最多等这么久：录音在问用户能不能用麦克风之前就开了（趁这时候加载模型），用户可能过一会才回答 */
const FIRST_MS = 5 * 60_000;

interface Draft {
  text(): string;
  insert(text: string): void;
}
/** 打开着、有输入框的会话。模块每个进程只加载一次，进程级和会话级共用 */
const drafts = new Map<string, Draft>();
const listeners = new Set<(e: VoiceEvent) => void>();
const emit = (e: VoiceEvent) => {
  for (const fn of [...listeners]) {
    try {
      fn(e);
    } catch {
      // 一个出错不连累别的
    }
  }
};

/** 模型最后一条不调用工具的回复里的话；没有时是空的。导出给测试 */
export function lastReply(messages: readonly Message[]): string {
  const m = messages.at(-1);
  if (m?.role !== "assistant" || m.content.some((b) => b.kind === "tool_use")) return "";
  return m.content.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n").trim();
}

export default definePlugin({
  async process(ctx) {
    const speech = () => ctx.service<SpeechService>("speech@1");
    const need = () => {
      const s = speech();
      if (!s) throw new Error("speech recognition comes from the jade/speech plugin, which is not on");
      return s;
    };
    const recordings = new Map<string, { it: Listening; text: string; left: number; quiet: ReturnType<typeof setTimeout> }>();
    let last = 0;
    const take = (id: string) => {
      const r = recordings.get(id);
      recordings.delete(id);
      clearTimeout(r?.quiet);
      return r?.it;
    };
    const cancel = (id: string) => take(id)?.close();
    const after = (id: string, ms: number) => {
      const t = setTimeout(() => cancel(id), ms);
      t.unref?.();
      return t;
    };
    await ctx.effect(() => () => {
      for (const id of [...recordings.keys()]) cancel(id);
    });
    ctx.provide("voice@1", {
      state() {
        const s = speech()?.state();
        return { supported: s?.supported ?? false, installed: s?.installed ?? false, downloadMB: s?.downloadMB ?? 0, hold: ctx.config.hold !== false && ctx.config.hold !== "false", ...(s?.installing !== undefined ? { installing: s.installing } : {}) };
      },
      install: async () => need().install(ctx.signal, (_line, percent) => percent !== undefined && emit({ kind: "install", percent })),
      listen(rate) {
        if (recordings.size >= MAX_RECORDINGS) throw new Error("too many recordings are going on at once; stop one of them first");
        const id = String(++last);
        const it = need().listen(rate, (text) => {
          const r = recordings.get(id);
          if (r) r.text = text;
        });
        recordings.set(id, { it, text: "", left: rate * 2 * MAX_SECONDS, quiet: after(id, FIRST_MS) });
        return id;
      },
      hear(id, pcm) {
        const r = recordings.get(id);
        if (!r) throw new Error("that recording is over");
        if (typeof pcm !== "string") throw new Error("hear needs a piece of the recording");
        const bytes = Buffer.from(pcm, "base64");
        r.left -= bytes.length;
        if (r.left < 0) {
          cancel(id);
          throw new Error(`the recording is longer than ${MAX_SECONDS} s`);
        }
        clearTimeout(r.quiet);
        r.quiet = after(id, QUIET_MS);
        r.it.write(bytes);
        return r.text;
      },
      cancel,
      async finish(id, session) {
        const it = take(id);
        if (!it) throw new Error("that recording is over");
        const text = (await it.finish(ctx.signal)).trim();
        const draft = session === null ? undefined : drafts.get(session);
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
