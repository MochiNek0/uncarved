// 后台命令自己结束之后告诉模型：正在跑的一轮里并进去（下一次请求就看到），空闲时开始新的一轮，模型不用轮询。
// 不开始一轮、只留一句说明（prompts@1.note，下一次请求时带上）的情形：用户中断了、出错了、到步数上限停下了，
// 连续唤醒到了上限，前端不能提问（-p 跑完就退出，--serve 的调用方没有等着这一轮），配置关掉了。

import type { Block, UserInput } from "uncarved";
import { type SessionContext, type UI, withPurpose } from "@uncarved/jade-api";
import type { Prompts } from "../prompts/types.ts";
import type { Ended } from "./shell.ts";

/** 用户没说话时最多连续唤醒几次：被唤醒的一轮可能又放一个后台命令，不设上限会一直转下去 */
export const MAX_WAKES = 10;
/** 一条通知里最多带多少个字符的输出，更长的只带末尾这么多 */
export const NOTICE_CHARS = 2000;
/** 命令结束后等这么久再通知：差不多同时结束的几个合成一条，模型正好在读的也不用再说一遍 */
const SETTLE_MS = 200;

export interface WakeOptions {
  enabled: boolean;
  max: number;
  /** 通知里怎么称呼这条命令 */
  title(command: string): string;
}

export interface Waker {
  /** 后台命令自己结束了 */
  ended(bg: Ended): void;
  dispose(): void;
}

export function waker(ctx: SessionContext, opts: WakeOptions): Waker {
  const ui = () => ctx.service<UI>("ui@1");
  let waiting: Ended[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** 用户上次说话之后唤醒过几次 */
  let wakes = 0;
  /** 用户中断了，或者步数上限停下了：用户再说话之前不唤醒（停下之后 jade/budget 还会发一轮总结，它结束了也一样） */
  let halted = false;
  /** 上一轮没有正常结束（出错、模型拒绝）：重试成功了就不算 */
  let failed = false;

  ctx.kernel.hook({
    kind: "observe",
    point: "event",
    fn: (e) => {
      if (e.type === "input.received") {
        const input = e.data as UserInput;
        if (input.kind === "retry") halted = false;
        if (input.kind !== "message" || !input.content.some((b) => b.origin.by === "user")) return;
        halted = false;
        wakes = 0;
      } else if (e.type === "turn.ended") {
        const { reason } = e.data as { reason: string };
        if (reason === "aborted" || reason === "stopped") halted = true;
        failed = reason === "error" || reason === "refusal";
      }
    },
  });

  const flush = () => {
    timer = undefined;
    // 等的这一会儿里模型自己读到了结果的，不用再说
    const list = waiting.filter((bg) => !bg.seen());
    waiting = [];
    if (list.length === 0 || ctx.signal.aborted) return;
    const phase = ctx.session.phase();
    const idle = phase === "idle" || phase === "new";
    const allowed = opts.enabled && ui()?.interactive === true && !halted && !(idle && failed);
    const capped = allowed && idle && wakes >= opts.max;
    const level = list.every((bg) => bg.exitCode === 0) ? "info" : "warning";
    const what = list.map((bg) => `Background shell ${bg.id} (${opts.title(bg.command)}) ${bg.expired ? "was stopped because it ran too long" : `exited with code ${bg.exitCode}`}`);
    if (!allowed || capped) {
      const why = capped ? `; not continuing by itself after ${opts.max} times in a row. Send a message to continue` : "";
      ui()?.notify(`${what.join("; ")}${why}`, capped ? "warning" : level);
      for (const w of what) ctx.service<Prompts>("prompts@1")?.note(ctx.session.id, `${w}. Read its remaining output with bash_output.`);
      return;
    }
    if (idle) wakes++;
    ui()?.notify(`${what.join("; ")}${idle ? "; the agent continues with the result" : ""}`, level);
    const origin = { by: "plugin", id: ctx.plugin } as const;
    const content = list.flatMap((bg, i): Block[] => {
      const { text, more } = bg.take(NOTICE_CHARS);
      const said = !text ? "It produced no new output." : more ? "The end of its output follows; read all of it with bash_output if you need more." : "Its output since you last read it follows.";
      return [
        { kind: "text", text: `[Note from jade] ${what[i]}. ${said}`, origin, trust: "trusted" },
        // 命令的输出和工具结果一样不可信
        ...(text ? [{ kind: "text", text: `<output>\n${text}\n</output>`, origin, trust: "untrusted" } as const] : []),
      ];
    }).map((b) => withPurpose(b, "continuation"));
    // join：正在跑就并进这一轮。不等它：空闲时要等整轮跑完；出错时前端从 turn.ended 显示原因
    ctx.session.send({ kind: "message", content }, { join: true }).catch(() => {});
  };

  return {
    ended(bg) {
      waiting.push(bg);
      timer ??= setTimeout(flush, SETTLE_MS);
    },
    dispose() {
      clearTimeout(timer);
      waiting = [];
    },
  };
}
