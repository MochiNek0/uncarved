// schedule@1（jade/schedule）的服务类型；只有类型，没有运行时值。

/** 一个定时任务：到点时把 prompt 发给在 cwd 里开着的 jade 的当前会话 */
export interface ScheduledTask {
  id: string;
  title: string;
  prompt: string;
  /** 五字段 cron（分 时 日 月 星期），本机时区 */
  cron: string;
  /** false：触发一次后结束 */
  recurring: boolean;
  cwd: string;
  status: "active" | "paused" | "ended";
  /** 下一次触发的时间（ISO）；只有 active 的有 */
  next?: string;
  /** 最近一次投递的时间（ISO） */
  lastRun?: string;
  createdAt: string;
  updatedAt: string;
}

export type ScheduleAction = "update" | "pause" | "resume" | "delete";

/** schedule@1：定时任务的存储（全部目录的），和 /schedule、schedule_* 工具是同一份。改不了时抛出原因 */
export interface Schedules {
  list(): Promise<ScheduledTask[]>;
  create(task: { prompt: string; cron: string; title?: string; recurring?: boolean; cwd: string }): Promise<ScheduledTask>;
  /** 删除时返回 undefined。恢复和改 cron 从现在起重新算下一次 */
  edit(id: string, action: ScheduleAction, patch?: { title?: string; prompt?: string; cron?: string; recurring?: boolean }): Promise<ScheduledTask | undefined>;
  /** cron 从现在起的下几次触发时间（ISO，最多 count 次，默认 3）；cron 写错时抛错 */
  preview(cron: string, count?: number): string[];
  /** 立即运行一个任务时发给会话的消息（和到点时发的一样）；不移动下一次 */
  message(id: string): Promise<string>;
}
