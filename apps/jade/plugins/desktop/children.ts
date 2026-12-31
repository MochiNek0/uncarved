// 正开着的子会话（子 Agent）：jade/desktop 的 session() 在子会话里也执行，在这里记下它的父会话、开它的那次调用和订阅，
// 前端据此给父会话里的工具项加上 child、跟着被 session/watch 的子会话发通知。子会话结束就从这里去掉，
// 之后它的对话只能从日志读（SessionManager.history）。

import type { RuntimeNotice } from "uncarved";

export interface LiveChild {
  /** 父会话 */
  parent: string;
  /** 父会话里开它的那次调用的决定所在的事件（SessionRef.eventId） */
  eventId: string;
  subscribe(fn: (n: RuntimeNotice) => void): () => void;
}

export class Children {
  readonly #live = new Map<string, LiveChild>();
  /** 前端设：子会话开了、结束了 */
  onOpen: ((id: string, child: LiveChild) => void) | undefined;
  onClose: ((id: string) => void) | undefined;

  /** 子会话开了；返回它结束时调用的函数 */
  open(id: string, child: LiveChild): () => void {
    this.#live.set(id, child);
    this.onOpen?.(id, child);
    return () => {
      if (this.#live.get(id) !== child) return;
      this.#live.delete(id);
      this.onClose?.(id);
    };
  }

  /** 一个会话正开着的子会话 */
  of(parent: string): [string, LiveChild][] {
    return [...this.#live].filter(([, c]) => c.parent === parent);
  }

  get(id: string): LiveChild | undefined {
    return this.#live.get(id);
  }
}
