// 轨迹里"系统提示词"那一步的来源：model.requested 只有 requestHash，发出的系统提示词由 jade/desktop 在 model.before 里
// 记进日志（derived.recorded，键 SYSTEM_KEY，整值是全部段落，和上次不一样时才记）。这里按日志顺序跟着它。
// 格式是 jade/desktop 的（plugins/desktop/system.ts）；停用 jade/desktop 时日志里没有它，轨迹里也就没有这一步。

/** 一段：哪个插件加的、来自哪个文件 */
export interface SystemSection {
  plugin: string;
  source?: string;
  text: string;
  trusted: boolean;
  stable: boolean;
}

/** jade/desktop 记系统提示词用的键 */
export const SYSTEM_KEY = "jade/desktop/system";

/** derived.recorded 记下新的，紧接着的 model.requested 取走；取到的带上之前那份（第一次没有） */
export class SystemTracker {
  #last: SystemSection[] | undefined;
  #pending: { sections: SystemSection[]; previous?: SystemSection[] } | undefined;

  recorded(key: string, value: unknown): void {
    if (key !== SYSTEM_KEY || !Array.isArray(value)) return;
    const sections = value as SystemSection[];
    this.#pending = { sections, ...(this.#last ? { previous: this.#last } : {}) };
    this.#last = sections;
  }

  take(): { sections: SystemSection[]; previous?: SystemSection[] } | undefined {
    const p = this.#pending;
    this.#pending = undefined;
    return p;
  }
}
