// schedule@1（jade/schedule）的服务类型；只有类型，没有运行时值。

/** 一个定时任务：到点时在 cwd 里开着的 jade 上运行 prompt */
export interface ScheduledTask {
  id: string;
  title: string;
  prompt: string;
  /** 五字段 cron（分 时 日 月 星期），本机时区 */
  cron: string;
  /** false：触发一次后结束 */
  recurring: boolean;
  cwd: string;
  /** true：每次新开一个会话；false：总是同一个会话（session）。只有一个会话的前端（终端）总是发给当前会话 */
  newSession?: boolean;
  /** 建它的会话；不是在会话里建的没有，newSession 是 false 时第一次运行新开一个，记在这里 */
  session?: string;
  status: "active" | "paused" | "ended";
  /** 下一次触发的时间（ISO）；只有 active 的有 */
  next?: string;
  /** 最近一次投递的时间（ISO） */
  lastRun?: string;
  /** 最近一次投递到的会话 */
  lastSession?: string;
  createdAt: string;
  updatedAt: string;
}

export type ScheduleAction = "update" | "pause" | "resume" | "delete";

/** schedule@1：定时任务的存储（全部目录的），和 /schedule、schedule_* 工具是同一份。改不了时抛出原因 */
export interface Schedules {
  list(): Promise<ScheduledTask[]>;
  /** newSession 不给时是 true */
  create(task: { prompt: string; cron: string; title?: string; recurring?: boolean; newSession?: boolean; cwd: string }): Promise<ScheduledTask>;
  /** 删除时返回 undefined。恢复和改 cron 从现在起重新算下一次 */
  edit(id: string, action: ScheduleAction, patch?: { title?: string; prompt?: string; cron?: string; recurring?: boolean; newSession?: boolean }): Promise<ScheduledTask | undefined>;
  /** cron 从现在起的下几次触发时间（ISO，最多 count 次，默认 3）；cron 写错时抛错 */
  preview(cron: string, count?: number): string[];
  /** 立即运行一个任务时发给会话的消息（和到点时发的一样）；不移动下一次 */
  message(id: string): Promise<string>;
}
