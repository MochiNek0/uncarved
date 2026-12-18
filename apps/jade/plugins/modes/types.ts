// modes@1（jade/modes）的服务类型；只有类型，没有运行时值。

/** modes@1 */
export interface Modes {
  current(): string;
  list(): { name: string; description: string }[];
  /** 一次返回当前模式和可选列表（给浏览器一半和前端工具栏用） */
  state?(): { current: string; modes: { name: string; description: string }[] };
  /** 换模式，从下一个工具调用起生效 */
  set(mode: string): void;
  /** 换到轮换顺序里的下一个 */
  cycle(): string;
  /** 模式变化时调用，返回取消订阅的函数；调用方关闭时自动取消 */
  subscribe(fn: (mode: string) => void): () => void;
}
