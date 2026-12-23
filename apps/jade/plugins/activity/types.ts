// activity@1（jade/activity）的服务类型；只有类型，没有运行时值。

/** 全部会话每天的活跃度：几个指标各自按日期（本机时区的 YYYY-MM-DD）分组 */
export interface ActivityData {
  /** 人工消息数（不含插件的自动续写、提醒，含一轮中途说的话） */
  messages: Record<string, number>;
  /** 正常完成的轮次 */
  turns: Record<string, number>;
  /** 中断或报错的轮次 */
  interrupted: Record<string, number>;
  /** 输入加输出的 Token 数（inputTokens 含缓存命中和写入的部分） */
  tokens: Record<string, number>;
  /** 货币 → 日期 → 金额；不同货币不换算。没有单价的模型只计 Token，不计费用 */
  costs: Record<string, Record<string, number>>;
}

/** activity@1：概览页的方块图经 plugin/call 取 */
export interface Activity {
  /** 从全部会话的日志数（jade@1.logs、history）；没变的日志用缓存，不再读。日志已经删掉的会话也算在内（删之前存下的数字） */
  summary(): Promise<ActivityData>;
}
