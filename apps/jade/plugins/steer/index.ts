// jade/steer：在一轮的中途对模型说话。
//
// 现在这件事由内核做（宪法 4.4）：一轮进行中的用户消息进内核的收件箱，在下一批工具结果之后交给模型，
// 前端用 Session.send 的 join。这个插件只剩两件事：
//
// 1. 旧日志：以前一轮中途说的话不是用户输入，而是这里记进 derived 的（消息下标 → 那些话），另记一条 jade/steer/said 给前端显示。
//    恢复这样的会话时仍要在 context.project 里把话附回原来的位置，前端仍要把 said 事件显示成用户的消息（渲染器的 as: "user"）。
//    不再写新的。
// 2. steer@1 留给第三方前端到 jade-api 的下一个主版本：push 转给会话的 send（join），pending、take 总是空的，subscribe 不再触发。

import type { Block, Message } from "uncarved";
import { definePlugin } from "@uncarved/jade-api";
import type { Renderers } from "../renderers/types.ts";
import type { Steer } from "./types.ts";

const ID = "jade/steer";
/** 旧日志的 derived 里：消息的下标 → 附在它后面的话 */
const KEY = `${ID}/said`;
type Said = Record<string, string[]>;

/** 旧日志里附在用户的话前面的说明，恢复时照原样投影 */
export const MARKER = "[The user sent the following while you were working. Take it into account from here on.]";

interface Entry {
  /** 这个会话有没有一轮正在跑 */
  running(): boolean;
  /** 一句话并进正在跑的一轮 */
  join(text: string): void;
}

/** 打开着的会话。模块每个进程只加载一次，进程级和会话级共用 */
const sessions = new Map<string, Entry>();

export default definePlugin({
  process(ctx) {
    ctx.provide("steer@1", (caller): Steer => {
      const user = (method: string) => {
        if (caller.layer === "project") throw new Error(`steer.${method}: project plugins cannot speak for the user`);
      };
      return {
        push(session, text) {
          user("push");
          if (typeof text !== "string" || !text.trim()) throw new Error("steer.push: text must be a non-empty string");
          const s = sessions.get(session);
          if (!s?.running()) return false;
          s.join(text);
          return true;
        },
        pending: () => [],
        take(_session) {
          user("take");
          return [];
        },
        subscribe(fn) {
          if (typeof fn !== "function") throw new Error("steer.subscribe: fn must be a function");
          return () => {};
        },
      };
    });

    // 旧日志里的 said 事件：用户说的话，前端和用户发的消息一个样子，在原来的位置
    ctx.service<Renderers>("renderers@1")?.event({
      event: "said",
      as: "user",
      render(data) {
        const text = (data as { text?: unknown } | null)?.text;
        if (typeof text !== "string") return undefined;
        return { line: text };
      },
    });
  },

  async session(ctx) {
    const id = ctx.session.id;
    const entry: Entry = {
      running() {
        try {
          const phase = ctx.session.phase();
          return phase !== "new" && phase !== "idle" && phase !== "ended";
        } catch {
          // 会话还没建好，或者已经关了
          return false;
        }
      },
      join(text) {
        // 不等：调用方可能就在这一轮里（例如工具执行中）
        const content: Block[] = [{ kind: "text", text, origin: { by: "user" }, trust: "trusted" }];
        void ctx.session.send({ kind: "message", content }, { join: true }).catch((e) => ctx.report(`could not pass on what was said mid-turn: ${e instanceof Error ? e.message : String(e)}`));
      },
    };
    sessions.set(id, entry);
    await ctx.effect(() => () => {
      if (sessions.get(id) === entry) sessions.delete(id);
    });

    // 旧日志：derived 里记着的话附回它们原来的位置。新会话里没有这一项，什么都不做
    ctx.kernel.hook({
      kind: "transform",
      point: "context.project",
      // 排在压缩之类改动消息列表的 hook 前面：下标按日志里的消息算
      order: -39,
      fn: (messages, hook) => {
        const said = hook.derived[KEY] as Said | undefined;
        if (!said) return messages;
        return messages.map((m, i): Message => {
          const texts = said[i];
          if (!texts?.length || m.role !== "user") return m;
          const blocks: Block[] = [
            { kind: "text", text: MARKER, origin: { by: "plugin", id: ID }, trust: "trusted" },
            ...texts.map((text): Block => ({ kind: "text", text, origin: { by: "user" }, trust: "trusted" })),
          ];
          return { ...m, content: [...m.content, ...blocks] };
        });
      },
    });
  },
});
