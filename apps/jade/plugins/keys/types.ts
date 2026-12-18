// keys@1（jade/keys）的服务类型；只有类型，没有运行时值。

export interface Key {
  /** 见 KEY_SPEC，不分大小写 */
  key: string;
  /** /help 里显示 */
  description?: string;
  /** 按下时调用；出错时前端显示警告。上一次还没执行完时再按，会再调用一次 */
  run(ctx: { key: string; signal: AbortSignal }): void | Promise<void>;
}

export interface Keys {
  /** 注册一个键，返回撤销函数。键不合法或是保留键时抛错；已被占用时跳过并报告（同 Commands.register） */
  register(key: Key): () => void;
  /** 前端按下一个自己不用的键时查找；找到了由前端执行 run，出错时显示警告 */
  get(key: string): { key: Key; plugin: string } | undefined;
  list(): { key: string; description?: string; plugin: string }[];
}
