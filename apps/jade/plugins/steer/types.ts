// steer@1（jade/steer）的服务类型；只有类型，没有运行时值。

/**
 * steer@1：在一轮的中途对模型说话。项目层插件不能替用户说话，push、take 对它们抛错。
 * 过时：一轮中途的话现在直接是内核里的用户消息，前端用 Session.send 的 join。jade/steer 的 push 转给它，
 * pending、take 总是空的，subscribe 不再触发
 */
export interface Steer {
  /**
   * 用户在一轮中途说的一句话：下一次请求模型时附在最后一条消息（刚执行完的工具的结果）后面，并记进日志。
   * 会话里没有正在跑的一轮（或没有这个会话）时返回 false，调用方照常发消息。
   * 这一轮没有再请求模型就结束时，话还留着：调用方在一轮结束后用 take 取回，当作普通消息发出去
   */
  push(session: string, text: string): boolean;
  /** 还没交给模型的话，按先后 */
  pending(session: string): string[];
  /** 取回还没交给模型的话（一轮结束后发出去，或者用户想改） */
  take(session: string): string[];
  /** pending 变了（交给了模型、被取回、新加了一句）时调用，返回取消订阅；调用方的作用域关闭时自动取消 */
  subscribe(fn: () => void): () => void;
}
