// sessions@1（jade/sessions）的服务类型；只有类型，没有运行时值。

export interface SessionSummary {
  id: string;
  cwd: string;
  /** 标题：用户起的名字，否则模型起的，否则第一条消息的开头 */
  title: string;
  /** 标题是谁起的：user 是用户改的名字，model 是模型总结的；没有时是第一条消息的开头 */
  titledBy?: "user" | "model";
  /** 最近一次使用的时间（ISO） */
  at: string;
}

/** 找到的会话；by、snippet 是对上的那句话是谁说的、它的一段（只有标题对上时没有） */
export interface SessionHit extends SessionSummary {
  by?: "user" | "model";
  snippet?: string;
}

/** sessions@1 */
export interface SessionIndex {
  /** cwd 里的会话，最近用过的在前（jade --continue 取第一个） */
  list(cwd: string): Promise<SessionSummary[]>;
  /** 全部目录的会话，按目录分组：最近用过的目录在前，每组里最近用过的会话在前（桌面版的侧栏） */
  all?(): Promise<{ cwd: string; sessions: SessionSummary[] }[]>;
  /**
   * 在全部目录的会话里找：标题、用户的消息、模型的回复（不分大小写；空白分开的几个词都要出现），最近用过的在前，
   * 最多 limit 个（默认 50）。query 是空的时没有结果
   */
  search?(query: string, limit?: number): Promise<SessionHit[]>;
  /**
   * 给会话改名，不改它最近使用的时间。空字符串去掉用户起的名字，回到模型起的或第一条消息的开头。
   * 还没进索引的会话（没发过消息）也可以，发了第一条消息后生效。
   * by: "model" 是插件让模型总结的标题（jade/titles）：排在用户起的名字后面，用户起过名字时不写；空的不算
   */
  rename?(id: string, title: string, opts?: { by?: "user" | "model" }): Promise<void>;
  /** 某个会话的标题变了（改名、模型起了名字）时调用，返回取消订阅 */
  subscribe?(fn: (id: string) => void): () => void;
}
