// 发给模型的系统提示词：日志不记它（model.requested 只有 requestHash），jade/desktop 的 session() 在 model.before 里记下最后一次请求的，
// 前端在 model.requested 到时取出，和上次发给外壳的不一样就发一个 system 对话项（desktop.md 4.2）。

import type { SystemSegment } from "uncarved";

/** 对话项里的一段：哪个插件加的、来自哪个文件 */
export interface SystemSection {
  plugin: string;
  source?: string;
  text: string;
  trusted: boolean;
  stable: boolean;
}

export class SystemPrompts {
  readonly #last = new Map<string, SystemSection[]>();

  /** model.before：记下这个会话这次请求的系统提示词 */
  capture(session: string, system: readonly SystemSegment[]): void {
    this.#last.set(
      session,
      system.map((s) => {
        const o = s.origin;
        const plugin = o.by === "plugin" ? o.id : o.by === "tool" ? o.name : o.by;
        const source = o.by === "plugin" ? o.source?.path : undefined;
        return { plugin, ...(source ? { source } : {}), text: s.text, trusted: s.trust === "trusted", stable: s.stability === "stable" };
      }),
    );
  }

  /** 取出并忘掉（每次请求取一次） */
  take(session: string): SystemSection[] | undefined {
    const s = this.#last.get(session);
    this.#last.delete(session);
    return s;
  }

  forget(session: string): void {
    this.#last.delete(session);
  }
}
