// commands@1（jade/commands）的服务类型；只有类型，没有运行时值。

import type { Session, SessionManager, Text, UI } from "@uncarved/jade-api";
import type { Withdraw } from "../withdraw/types.ts";

export type { Withdraw };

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
  /**
   * 图形界面里能做同一件事的页的 id（web.page 登记的），例如设置项登记在 settings@1 的插件写 "plugins"（设置里的"插件"页）。
   * 有这一页的界面不在 "/" 列表里列这条命令，打出来照样能用；没有这一页的（终端）照常列。
   * 页是自己插件的，写在那一页的 commands 里也一样
   */
  page?: string;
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

/** Commands.register 的选项 */
export interface RegisterOptions {
  /**
   * 备选（2026-12-21 加）：垫在同层的普通命令下面，不论谁先注册；同层已经有普通的同名命令时不跳过、不报告，
   * 等它撤销后生效。用户自己写的命令（jade/custom-commands 的命令文件）用它，免得 commands/clear.md 抢走 /clear。
   * 两个同层的 fallback 之间照旧先到先得。项目层的不算数
   */
  fallback?: boolean;
}

export interface Commands {
  /** 注册一条命令，返回撤销函数。名字不合法时抛错；已被同层（project 层：任何一层）占用时先注册的留下，这一条跳过并报告给用户（返回的撤销函数什么也不做）；高层的覆盖低层，低层的留作备选 */
  register(command: Command, opts?: RegisterOptions): () => void;
  /** 按名字找（不分大小写） */
  get(name: string): CommandEntry | undefined;
  /** 全部命令，按名字排序 */
  list(): { name: string; args?: string; description?: string; instant?: boolean; prefix?: string; prefixHint?: string; suggest?: Command["suggest"]; page?: string; plugin: string }[];
  /** 用这个简写字符的命令 */
  byPrefix(prefix: string): CommandEntry | undefined;
  /**
   * 前端的输入处理（命令、简写、运行中并进这一轮、排队、中断），每个输入框一个（2026-12-21 从 @uncarved/jade-api/frontend 搬来）。
   * 找命令用这个注册表，中断时的撤回用 withdraw@1（有提供者时）。可选：旧的提供者没有
   */
  input?(setup: InputSetup): Input;
}

// ---------- 输入处理（Commands.input） ----------

/** 前端显示输入处理的结果的地方 */
export interface InputView {
  /** 忙的时候显示的字（Working 发消息、Running 跑命令、Interrupting 正在中断）；undefined 是不忙 */
  busy(label: "Working" | "Running" | "Interrupting" | undefined): void;
  /** 排着队、等正在做的事做完再发的消息（并进正在跑的一轮的不在这里：它们已经在对话里） */
  queued(texts: readonly string[]): void;
  /** 一条输入开始执行时，在对话里显示用户打的字 */
  echo(text: string): void;
  /** 输入处理自己的提示（排队的消息放回去了、命令出错、没有会话……），带 dim、warn、error 样式 */
  log(text: Text): void;
  /** 命令显示的文字（CommandContext.print、命令返回的文字）；details 是折叠起来的完整内容 */
  print(text: Text, opts?: { details?: Text }): void;
  /** 命令还在跑时的临时显示（CommandContext.progress）；undefined 去掉。没有时命令拿不到 progress */
  progress?(text: Text | undefined): void;
  /** 输入框：放回排队的消息要用它。没有输入框时排队的消息只能清掉 */
  draft?: { text(): string; set(text: string): void };
  /**
   * 一次发给会话的工作（一条消息、继续没做完的工作……）开始和结束。failed 是它抛的错（没抛时没有）：
   * 前端已经在对话里显示过原因（例如 turn.ended 带着错误）时不必再显示
   */
  turn?: { start(): void; end(failed?: { error: unknown }): void };
}

export interface InputSetup {
  /** 交给命令的 ui@1（CommandContext.ui） */
  ui: UI;
  /** 交给命令的会话管理器（CommandContext.sessions）：/clear、/resume 用它换会话，前端在里面跟着换显示 */
  sessions: SessionManager;
  /** 输入发给的会话：前端正在显示的那个；没有时提交的消息报错 */
  session(): Session | undefined;
  view: InputView;
  /**
   * 前端自己的命令（例如终端界面的 /help、/tasks）：不进 commands@1，模型工作时也立即执行。
   * exit、quit 不用列：它们总是退出
   */
  own?: { names: readonly string[]; run(name: string, args: string): void | Promise<void> };
  /** 用户要退出（/exit、/quit） */
  exit(): void;
}

/** submit 怎么处理了这一行：joined 是并进了正在跑的一轮 */
export type Submitted = "command" | "joined" | "queued" | "sent";

/** 和消息一起发的图片（粘贴、拖进来的），base64 */
export interface ImageInput {
  data: string;
  mediaType: string;
}

/** Commands.input 返回的输入处理 */
export interface Input {
  /** 有输入（消息、命令、打开会话）正在执行 */
  readonly running: boolean;
  /** 最近一次中断交给了 jade/withdraw 的那一轮：会话和这一轮结束时的消息数。前端据此不提示重新请求 */
  readonly withdrawing: { session: string; messages: number } | undefined;
  /** 独占输入执行 fn（例如打开会话、继续日志里没做完的工作）：期间提交的消息排队，fn 结束后接着执行它们 */
  occupy(fn: () => Promise<void>): Promise<void>;
  /** 执行一次发给会话的工作：出的错交给 InputView.turn 显示，不抛出 */
  guard(fn: () => Promise<void>): Promise<void>;
  /** 用户提交了一行（终端里按回车）。images 是和这条消息一起发的图片；带图片的是命令时抛错 */
  submit(text: string, images?: readonly ImageInput[]): Submitted;
  /** 用户要中断（esc）：中止正在跑的命令和这一轮，模型还没回复的消息交给 jade/withdraw 撤回；短时间内再中断一次把排队的消息放回输入框 */
  interrupt(): void;
  /** 排队的消息不再自动发送，放回输入框（图片放不回去，丢掉）；没有可放回的返回 false */
  takeBack(): boolean;
  /** 前端要退出：不再执行排队的输入，中止正在跑的这一轮和命令，最多等一会儿；之后 submit 不再执行任何东西 */
  stop(): Promise<void>;
}
