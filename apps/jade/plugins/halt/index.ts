// jade/halt：jade 正在做事时，用户发来的整条消息就是"停"，马上中止这一轮，不等模型读到它（docs/design/my-skydive.md 第 1 步）。
//
// 只看会话的事件：话是终端、桌面版还是别的插件送进来的都一样，正在做的是什么也不用知道。
// 只认整条消息："停止服务器"、"stop the server" 是要做的事，照常交给模型。空闲时没有东西可停，也照常交给模型。
// 这句话已经在日志里，中止后并进消息（宪法 4.4）：模型下一轮看得到用户喊过停。

import type { Block, UserInput } from "uncarved";
import { definePlugin } from "@uncarved/jade-api";

const WORDS = [
  "停", "停下", "停下来", "停一下", "停止", "快停", "别动", "别动了", "别做了", "别点了", "住手", "取消", "打住",
  "stop", "stop it", "stop that", "stop now", "halt", "cancel", "abort", "freeze",
];

/** 比较用：不分大小写、全角半角，去掉标点和多余的空白 */
const normal = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}]+/gu, " ").replace(/\s+/g, " ").trim();

/** 前后的客气话和语气词，不影响意思 */
const LEAD = /^(?:(?:please|hey|okay|ok|jade)(?![a-z0-9])|快|请|先|喂)\s*/;
const TRAIL = /\s*(?:(?<![a-z0-9])(?:please|jade|now)|吧|啊|呀|了)$/;

/** 整条消息是不是在喊停；extra 是配置里加的词 */
export function isStop(text: string, extra: readonly string[] = []): boolean {
  const words = new Set([...WORDS, ...extra].map(normal).filter(Boolean));
  let s = normal(text);
  // 很长的不会是喊停，不用细看
  if (s.length > 60) return false;
  // 一次去掉一个，先去前面的："hey jade stop"、"快停停停吧"
  while (s) {
    if (words.has(s)) return true;
    // "停停停"、"stop stop"、"停，停"
    const again = /^(.+?)(?:\s*\1)+$/u.exec(s)?.[1];
    if (again !== undefined && words.has(again.trim())) return true;
    const next = s.replace(LEAD, "");
    const bare = next === s ? s.replace(TRAIL, "") : next;
    if (bare === s) return false;
    s = bare;
  }
  return false;
}

/** 用户自己写的字；带着图片或别的东西的不是喊停 */
function saidByUser(content: readonly Block[]): string | undefined {
  const texts = content.map((b) => (b.kind === "text" && b.origin.by === "user" ? b.text : undefined));
  return texts.length > 0 && texts.every((t) => t !== undefined) ? texts.join("\n") : undefined;
}

export default definePlugin({
  session(ctx) {
    // 子会话跟着顶层会话停
    if (ctx.session.parent) return;
    const raw = ctx.config.words;
    const extra = Array.isArray(raw) ? raw.filter((w): w is string => typeof w === "string") : [];
    /** 有一轮正在跑：这时收到的消息是并进这一轮的（宪法 4.4） */
    let open = false;
    /**
     * 恢复的会话接着跑上次没跑完的一轮时，没有开始它的那条消息，open 还是 false。看刚收到的消息去了哪里：
     * 并进一轮的在收件箱里（刚要结束时已经并入，phase 是 continuing），开始一轮的不是
     */
    const joined = () => {
      const s = ctx.session.state();
      return s.inbox.length > 0 || s.phase === "continuing";
    };
    ctx.kernel.hook({
      kind: "observe",
      point: "event",
      fn: (e) => {
        if (e.type === "turn.ended") open = false;
        if (e.type !== "input.received") return;
        const input = e.data as UserInput;
        if (input.kind !== "message" && input.kind !== "retry") return;
        const running = open;
        open = true;
        if (input.kind !== "message") return;
        const text = saidByUser(input.content);
        if (text !== undefined && isStop(text, extra) && (running || joined())) ctx.session.abort("the user said stop");
      },
    });
  },
});
