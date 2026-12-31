// jade/voice：语音输入和朗读（docs/design/my-skydive.md 第 4 步）。
// 浏览器一半（client.ts）录音、朗读；这一半把录音交给 speech@1，识别出来的字放进那个会话的输入框，由用户看过再发。
// 通话（call）：麦克风一直开着，说完一句就由界面发出去，回复一边写一边一句句给出去念；挂断前模型知道自己的话会念出来。
// 发出去以后和打的字没有区别：审批、日志、插话、喊停都是原来那条路，所以别的插件不知道、也不用知道话是说的。

import { definePlugin } from "@uncarved/jade-api";
import type { Block, Message, UserInput } from "uncarved";
import type { Listening, SpeechService } from "../speech/types.ts";
import { installNatural, naturalInstalled, naturalMB, NaturalVoice } from "./natural.ts";
import { Sentences } from "./sentences.ts";
import type { Voice, VoiceEvent } from "./types.ts";

/** 一次最多这么长（秒）；client.ts 到 10 分钟就自己停，这里多留一点 */
const MAX_SECONDS = 660;
/** 同时最多录几段：每段一个识别进程，几百 MB 内存。几个窗口各录一段够用 */
const MAX_RECORDINGS = 4;
/** 这么久没有新的声音：页面关了、断了，不等了 */
const QUIET_MS = 30_000;
/** 第一段声音最多等这么久：录音在问用户能不能用麦克风之前就开了（趁这时候加载模型），用户可能过一会才回答 */
const FIRST_MS = 5 * 60_000;

/** 通话时停多久算说完一句（秒），配置 pause 能改。194 条真人录音里，停 0.8 秒就发会切断 9 条，1 秒切断 1 条（my-skydive.md 第 6 步） */
const PAUSE = 1;
const pauseOf = (v: unknown) => {
  const n = Number(v ?? PAUSE);
  return Number.isFinite(n) ? Math.min(5, Math.max(0.4, n)) : PAUSE;
};
/** 只是出声想词，不是一句话。"嗯"可能是在答应，不算 */
const FILLER = /^(?:呃+|额+|u+[hm]+|e+r+m*)$/iu;

const IN_CALL = `The user is talking with you in a voice call. Their messages are speech turned into text; what you write is read aloud to them, sentence by sentence, while you write it.
- Before your first tool call in a turn, say in one short sentence what you are about to do. During longer work, say a short sentence when you find something that matters, change direction or finish a part; do not narrate every tool call.
- Talk the way people do in a conversation: usually one to three short sentences, the point first. No headings, lists, tables or emoji. Say file names and results in words; do not read out paths, code or long numbers.
- They can cut in while you talk. Then they have not heard the rest of what you wrote: go on from what they say, and repeat only what still matters. If you were still writing, your message ends where it was cut, and a tool call you had not finished writing was not run.
- Code blocks are shown on the screen and not read aloud. Use one only when the user needs to see it, and say that it is on the screen.
- Words may have been heard wrongly, English names and technical terms most of all: work out what was meant from the sound and the context. If something that is hard to undo depends on an unclear word, ask first.
- A message can begin with a few words of your own that the microphone picked up from the speakers. Leave them out and answer the rest.`;

/** 在通话的会话 → 那次通话的编号 */
const calls = new Map<string, string>();
/** 挂断（编号）；录音归进程级那一半管 */
let hangUp: (id: string) => void = () => {};

interface Draft {
  text(): string;
  insert(text: string): void;
}
/** 打开着、有输入框的会话。模块每个进程只加载一次，进程级和会话级共用 */
const drafts = new Map<string, Draft>();
/** 打开着的会话 */
const sessions = new Set<string>();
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

const on = (v: unknown) => v !== false && v !== "false";

export default definePlugin({
  async process(ctx) {
    const speech = () => ctx.service<SpeechService>("speech@1");
    const need = () => {
      const s = speech();
      if (!s) throw new Error("speech recognition comes from the jade/speech plugin, which is not on");
      return s;
    };
    const recordings = new Map<string, { it: Listening; text: string; left: number; quiet: ReturnType<typeof setTimeout>; session?: string }>();
    let last = 0;
    const take = (id: string) => {
      const r = recordings.get(id);
      recordings.delete(id);
      clearTimeout(r?.quiet);
      if (r?.session !== undefined && calls.get(r.session) === id) calls.delete(r.session);
      return r?.it;
    };
    const cancel = (id: string) => {
      const call = recordings.get(id)?.session !== undefined;
      const it = take(id);
      // 挂断的让识别进程留着，马上再打不用重新加载
      if (call && !ctx.signal.aborted) void it?.finish(ctx.signal).catch(() => {});
      else it?.close();
    };
    hangUp = cancel;
    const after = (id: string, ms: number) => {
      const t = setTimeout(() => cancel(id), ms);
      t.unref?.();
      return t;
    };
    await ctx.effect(() => () => {
      for (const id of [...recordings.keys()]) cancel(id);
    });
    const room = () => {
      if (recordings.size >= MAX_RECORDINGS) throw new Error("too many recordings are going on at once; stop one of them first");
    };
    const voice = new NaturalVoice(ctx.home);
    await ctx.effect(() => () => voice.close());
    /** 正在下载自然的声音；几个窗口都点了只下一次 */
    let fetching: Promise<void> | undefined;
    let fetched = 0;
    ctx.provide("voice@1", (caller) => ({
      state() {
        const s = speech()?.state();
        return { supported: s?.supported ?? false, installed: s?.installed ?? false, downloadMB: s?.downloadMB ?? 0, hold: on(ctx.config.hold), interrupt: on(ctx.config.interrupt), ...(s?.installing !== undefined ? { installing: s.installing } : {}), natural: { installed: naturalInstalled(ctx.home), downloadMB: naturalMB, ...(fetching ? { installing: fetched } : {}) } };
      },
      install: async () => need().install(ctx.signal, (_line, percent) => percent !== undefined && emit({ kind: "install", percent })),
      installNatural() {
        if (!fetching) fetched = 0;
        return (fetching ??= installNatural(ctx.home, ctx.signal, (percent) => {
          if (percent === fetched) return;
          fetched = percent;
          emit({ kind: "install-natural", percent });
        }).finally(() => (fetching = undefined)));
      },
      speak: async (text) => Buffer.from(await voice.speak(text)).toString("base64"),
      listen(rate) {
        room();
        const id = String(++last);
        const it = need().listen(rate, (text) => {
          const r = recordings.get(id);
          if (r) r.text = text;
        });
        recordings.set(id, { it, text: "", left: rate * 2 * MAX_SECONDS, quiet: after(id, FIRST_MS) });
        return id;
      },
      call(rate, session) {
        room();
        if (!sessions.has(session)) throw new Error("that session is not open");
        // 别的窗口在和它通话：换到这边
        const before = calls.get(session);
        if (before !== undefined) cancel(before);
        const id = String(++last);
        const it = need().listen(
          rate,
          (text, start) => {
            const r = recordings.get(id);
            if (!r) return;
            if (text && !r.text) emit({ kind: "hearing", id, ...(start !== undefined ? { start } : {}) });
            r.text = text;
          },
          pauseOf(ctx.config.pause),
          (said, start, end) => {
            const r = recordings.get(id);
            if (!r) return;
            r.text = "";
            const text = said.trim();
            if (text && !FILLER.test(text.replace(/[\p{P}\s]/gu, ""))) emit({ kind: "said", id, text, ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}) });
          },
        );
        recordings.set(id, { it, text: "", left: Infinity, quiet: after(id, FIRST_MS), session });
        calls.set(session, id);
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
        // 包一层：同一个函数订了两次时各退各的
        const mine = (e: VoiceEvent) => fn(e);
        const off = () => void listeners.delete(mine);
        listeners.add(mine);
        caller.onDispose(off);
        return off;
      },
    }) satisfies Voice);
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
    await ctx.effect(() => {
      sessions.add(id);
      return () => {
        sessions.delete(id);
        // 会话关了通话也结束，不然识别进程一直开着
        const call = calls.get(id);
        if (call !== undefined) hangUp(call);
      };
    });
    // 通话中途说法不变，只在开始和挂断后各让提示缓存失效一次
    ctx.kernel.hook({
      kind: "transform",
      point: "context.build",
      fn: (request) => (calls.has(id) ? { ...request, system: [...request.system, { text: IN_CALL, stability: "volatile", origin: { by: "plugin", id: ctx.plugin }, trust: "trusted" }] } : undefined),
    });
    let writing = new Sentences();
    /** 这次回复已经一点点来过字了 */
    let streamed = false;
    /** 用户又说了话：正在写的这条回复余下的不念，等下一次请求模型 */
    let cut = false;
    const say = (texts: readonly string[]) => {
      if (calls.has(id) && !cut) for (const text of texts) emit({ kind: "say", session: id, text });
    };
    const off = ctx.session.subscribe((n) => {
      if (n.type === "delta" && n.delta.kind === "text") {
        streamed = true;
        say(writing.push(n.delta.text));
      }
      if (n.type === "awaiting" && calls.has(id)) emit({ kind: "waiting", session: id });
      if (n.type !== "event") return;
      const e = n.event;
      if (e.type === "model.requested") {
        writing = new Sentences();
        streamed = false;
        cut = false;
      }
      if (e.type === "model.responded") {
        const { content } = e.data as { content: readonly Block[] };
        // 不一点点给字的模型：整段来了再分
        if (!streamed) for (const b of content) if (b.kind === "text") say(writing.push(`${b.text}\n`));
        say(writing.end());
      }
      if (e.type === "input.received") {
        cut = true;
        emit({ kind: "input", session: id });
        // 用户插了话：正在写的不写完了，马上回答他。后台的事发来的消息不算；在执行的工具不停
        const input = e.data as UserInput;
        if (calls.has(id) && input.kind === "message" && input.content.some((b) => b.origin.by === "user")) ctx.session.endReply?.();
      }
      if (e.type !== "turn.ended" || (e.data as { reason?: string }).reason !== "end") return;
      const text = lastReply(ctx.session.state().messages);
      if (text) emit({ kind: "reply", session: id, text });
    });
    await ctx.effect(() => off);
  },
});
