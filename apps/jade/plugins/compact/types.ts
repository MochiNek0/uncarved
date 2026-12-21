// compact@1（jade/compact）的服务类型；只有类型，没有运行时值。

/** compact@1 */
export interface Compact {
  /** 历史超过这么多 token 时自动压缩（界面显示用） */
  threshold(): number;
  /** 记进 derived 用来保存压缩结果的键（例如 "jade/compact"），供其他插件识别压缩事件而不硬编码插件 id */
  readonly derivedKey?: string;
}
