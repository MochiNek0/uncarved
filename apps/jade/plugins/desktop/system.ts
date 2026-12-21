// 发给模型的系统提示词：model.requested 只有 requestHash，所以 jade/desktop 的 session() 在 model.before 里（排在最后）
// 把它写进日志（derived.recorded，键 SYSTEM_KEY），和上次记的不一样时才写。对话里的 system 项、轨迹里的系统提示词一步
// 都从日志来，重启、恢复会话后仍在（desktop.md 4.2）。

import type { SystemSegment } from "uncarved";

/** 对话项里的一段：哪个插件加的、来自哪个文件 */
export interface SystemSection {
  plugin: string;
  source?: string;
  text: string;
  trusted: boolean;
  stable: boolean;
}

/** 日志里记系统提示词的键（整值替换：每次是全部段落） */
export const SYSTEM_KEY = "jade/desktop/system";

export function toSections(system: readonly SystemSegment[]): SystemSection[] {
  return system.map((s) => {
    const o = s.origin;
    const plugin = o.by === "plugin" ? o.id : o.by === "tool" ? o.name : o.by;
    const source = o.by === "plugin" ? o.source?.path : undefined;
    return { plugin, ...(source ? { source } : {}), text: s.text, trusted: s.trust === "trusted", stable: s.stability === "stable" };
  });
}

/**
 * 按日志顺序跟着系统提示词：derived.recorded 记下新的，紧接着的 model.requested 取走；
 * 取到的带上之前那份（第一次没有）。对话项（items.ts）用；jade/trace 有一份同样的（plugins/trace/system.ts）
 */
export class SystemTracker {
  #last: SystemSection[] | undefined;
  #pending: { sections: SystemSection[]; previous?: SystemSection[] } | undefined;

  /** derived.recorded：是系统提示词的就记下 */
  recorded(key: string, value: unknown): void {
    if (key !== SYSTEM_KEY || !Array.isArray(value)) return;
    const sections = value as SystemSection[];
    this.#pending = { sections, ...(this.#last ? { previous: this.#last } : {}) };
    this.#last = sections;
  }

  /** model.requested：这次请求前新记的系统提示词，没有时 undefined */
  take(): { sections: SystemSection[]; previous?: SystemSection[] } | undefined {
    const p = this.#pending;
    this.#pending = undefined;
    return p;
  }
}
