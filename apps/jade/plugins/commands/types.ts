// commands@1（jade/commands）的服务类型；只有类型，没有运行时值。

import type { SessionManager, Text, UI } from "@uncarved/jade-api";

export interface Command {
  /** 不带斜杠，字母、数字、- 和 _ */
  name: string;
  description?: string;
  /** 参数提示，例如 "<file>" */
  args?: string;
  /**
   * 不碰会话（只查看、只改插件自己的设置）的命令设为 true：模型工作时也立即执行，不排队。
   * 这种命令返回 { prompt } 无效
   */
  instant?: boolean;
  /**
   * 输入的简写：以这个字符开头的输入当作这条命令，例如 jade/shell 的 /sh 用 "!"，`!git status` 就是 `/sh git status`。
   * 一个不是字母、数字、空白、"/" 的字符；已经被别的命令用了时这条命令照常注册，只是没有简写（并报告）
   */
  prefix?: string;
  /** 输入框里打了简写时显示的说明，例如 "shell command · you run it, not the agent" */
  prefixHint?: string;
  /**
   * 前端在这些情况下可以向用户提起这条命令，值是一句说明。前端只认识情况，不认识命令的名字（原则 1），
   * 例如 jade/sessions 的 /retry 给 { "turn-failed": "request again without adding a message" }。没有命令提起某种情况时前端什么都不提
   */
  suggest?: Partial<Record<CommandSituation, string>>;
  /** 字符串：显示给用户；{ prompt }：作为用户消息发给模型；不返回：什么也不做 */
  run(args: string, ctx: CommandContext): CommandResult | Promise<CommandResult>;
}

/**
 * 前端会向用户提起命令的情况：上一轮失败、可以不加消息重新请求（turn-failed）；没有打开的会话（no-session）；
 * 插件要求这个会话停下、恢复不了（session-held）
 */
export type CommandSituation = "turn-failed" | "no-session" | "session-held";

export type CommandResult = Text | { prompt: string } | void | undefined;

/** 前端执行命令时给的上下文 */
export interface CommandContext {
  /** 用户中断（esc）或退出时中止 */
  signal: AbortSignal;
  ui: UI;
  /** 当前会话、新建、恢复（/clear、/resume 用它） */
  sessions: SessionManager;
  /** 在对话里显示一段文字（Text：可以带语义样式）。details：折叠起来的完整内容，终端界面里点击或 ctrl+o 展开，其他前端可以不显示 */
  print(text: Text, opts?: { details?: Text }): void;
  /**
   * 命令还在跑时临时显示的内容（例如正在执行的程序的输出），可以多行；再调用一次换掉上一次的，undefined 去掉。
   * 显示在对话的最后，只显示末尾几行，命令结束时自动去掉。前端可以不提供
   */
  progress?(text: Text | undefined): void;
}

export interface CommandEntry {
  command: Command;
  /** 注册它的插件 */
  plugin: string;
}

export interface Commands {
  /** 注册一条命令，返回撤销函数。名字不合法时抛错；已被同层（project 层：任何一层）占用时先注册的留下，这一条跳过并报告给用户（返回的撤销函数什么也不做）；高层的覆盖低层，低层的留作备选 */
  register(command: Command): () => void;
  /** 按名字找（不分大小写） */
  get(name: string): CommandEntry | undefined;
  /** 全部命令，按名字排序 */
  list(): { name: string; args?: string; description?: string; instant?: boolean; prefix?: string; prefixHint?: string; suggest?: Command["suggest"]; plugin: string }[];
  /** 用这个简写字符的命令 */
  byPrefix(prefix: string): CommandEntry | undefined;
}
