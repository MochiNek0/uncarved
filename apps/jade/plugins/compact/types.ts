// compact@1（jade/compact）的服务类型；只有类型，没有运行时值。

/** compact@1 */
export interface Compact {
  /** 历史超过这么多 token 时自动压缩（界面显示用） */
  threshold(): number;
}
