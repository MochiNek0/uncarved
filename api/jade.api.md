# @uncarved/jade 的公开接口

由 `node scripts/public-api.mjs --update` 生成，不要手改。入口：`./contracts/frontend`、`./contracts/provider`、`./contracts/ui`。

## contracts/frontend.d.ts

```ts
import type { Frontend } from "@uncarved/jade-api";
export default function checkFrontend(frontend: Frontend): Promise<void>;
```

## contracts/provider.d.ts

```ts
import type { Provider } from "uncarved";
export default function checkProvider(provider: Provider): Promise<void>;
```

## contracts/ui.d.ts

```ts
import type { UI } from "@uncarved/jade-api";
export default function checkUI(ui: UI): Promise<void>;
```

## plugins/activity/types.ts

```ts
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
```

## plugins/approval/types.ts

```ts
// approval@1（jade/approval）的服务类型；只有类型，没有运行时值。

import type { GatedToolCall } from "uncarved";
import type { SelectRequest } from "@uncarved/jade-api";

/** jade/approval 的权限模式 */
export type ApprovalMode = "ask" | "auto" | "plan" | "readonly" | "yolo";

/** 审批的回答：允许一次、本会话里总是允许、在这个工作目录里以后都允许、拒绝 */
export type Answer = "once" | "always" | "forever" | "deny";

export type Approver = (request: SelectRequest<Answer>, signal: AbortSignal) => Promise<Answer | undefined>;

/** approval@1 */
export interface Approval {
  mode(): ApprovalMode;
  setMode(mode: ApprovalMode): void;
  /** 读这个目录（绝对路径）里的文件不用问，例如 skill 的目录。返回撤销函数，调用方的作用域关闭时自动撤销。项目层插件不能用 */
  allowRead(dir: string): () => void;
  /** 这个目录（绝对路径）和工作目录同样对待：auto 模式下在里面改文件不用问，例如会话的临时目录。返回撤销函数，调用方的作用域关闭时自动撤销。项目层插件不能用 */
  allowWrite(dir: string): () => void;
  /**
   * 登记一个审批渠道（例如聊天机器人）：要问用户时，问题同时交给终端和所有渠道，先回答的算数，
   * 其余的经 signal 收到中止。渠道返回 undefined、不认识的值或出错，算它不回答，不算拒绝；
   * 终端里取消照旧算拒绝。有渠道时，不能提问的前端（-p）也会问。返回撤销函数，调用方的作用域关闭时自动撤销。
   * request.detail 是 Text（可能带样式片段），只能显示纯文字的渠道用 plainText(request.detail)。
   * 项目层插件不能用
   */
  addApprover(approver: Approver): () => void;
  /**
   * 这个调用（例如子 Agent 的）在会话 session 里能不能不问就执行。只读工具：按该会话"总是允许"的规则、
   * allowRead/allowWrite 登记的目录和 yolo 模式判断。其他工具（bash）：只读模式下也放行的才算（工作目录里的只读命令），
   * yolo 模式和"总是允许"的规则都不放宽。会话不存在时为 false
   */
  allows(session: string, call: GatedToolCall): boolean;
  /**
   * 会话 session（例如只读的子 Agent）只能做不改东西的事：allows 不放行的非只读调用，auto 模式下由审查按"只读"的标准判断，
   * 其他模式和审查关掉时拒绝。返回撤销函数。
   * 可选：approval@1 的提供者没有实现它时，调用方自己守只读（例如 jade/task 只放行 allows 认定为只读的调用）
   */
  readOnly?(session: string): () => void;
  /**
   * 登记用户在某个工具调用（例如 ask_user）里给出的回答，供 auto 模式的审查作为用户意图参考。
   * 项目层插件不能调用（不能冒充用户回答来放宽审查）
   */
  recordAnswer?(session: string, toolUseId: string, answers: readonly string[]): void;
}
```

## plugins/commands/types.ts

```ts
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
```

## plugins/compact/types.ts

```ts
// compact@1（jade/compact）的服务类型；只有类型，没有运行时值。

/** compact@1 */
export interface Compact {
  /** 历史超过这么多 token 时自动压缩（界面显示用） */
  threshold(): number;
  /** 记进 derived 用来保存压缩结果的键（例如 "jade/compact"），供其他插件识别压缩事件而不硬编码插件 id */
  readonly derivedKey?: string;
}
```

## plugins/completions/types.ts

```ts
// completions@1（jade/completions）的服务类型；只有类型，没有运行时值。

/**
 * 输入框里的补全：打了触发字符（例如 "@"）之后列出候选，选中的插进输入框。
 * 前端只管列、排序和插入；候选是什么、发送时拿它做什么归注册的插件（例如 jade/mentions 发送时附上文件内容）
 */
export interface Completion {
  /** 一个字符，在行首或空白之后打出来时开始补全 */
  trigger: string;
  /** 输入框的占位提示里怎么说，例如 "files"（显示成 "@ files"） */
  label: string;
  /** 候选菜单下面的说明，例如 "the file's content is sent with the message" */
  hint?: string;
  /**
   * 候选，像路径一样用 / 分层，目录以 / 结尾；每次开始输入一个新的触发字符时取一次。
   * 输入的是 ../、./、~/、/ 或盘符开头的路径时传入 dir（最后一个 / 之前的部分，含 /，用正斜杠），dir 变了再取一次：
   * 这时只要给出这个目录下一层的条目，以 dir 开头（例如 dir 是 "../" 时给 "../src/"、"../README.md"）
   */
  candidates(dir?: string): Promise<string[]>;
}

export interface Completions {
  /** 登记一种补全，返回撤销函数。触发字符不是一个字符时抛错；已经被别的插件用了时跳过并报告（同 Commands.register） */
  register(completion: Completion): () => void;
  list(): { completion: Completion; plugin: string }[];
}
```

## plugins/cost/types.ts

```ts
// cost@1（jade/cost）的服务类型；只有类型，没有运行时值。

import type { Usage } from "uncarved";

/** 每百万 token 的单价；cacheRead、cacheWrite 没有时按 input 算 */
export interface Price {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** 货币代码，例如 "USD"、"CNY"；没有时是 "USD" */
  currency?: string;
}

/** 日志里的一个事件（只看用得到的字段，读原始 jsonl 行时也能用） */
export interface UsageSource {
  type?: string;
  origin?: { by?: string; model?: string };
  data?: unknown;
}

/** 一个会话的用量（状态栏的上下文、速度、缓存命中率、累计输入输出）；没有的部分还不知道 */
export interface SessionUsage {
  /** 最近一次回复的输入加输出：下一次请求的大致起点 */
  context?: number;
  /** 会话用的模型的上下文窗口（token）；不知道时没有 */
  limit?: number;
  /** 输出速度（token/s）；live 是回复还在输出、按字数估的 */
  speed?: { tps: number; live?: true };
  /** 缓存命中率（0–1）：last 是上一次请求的，avg 是当前模型在本会话里累计的 */
  cache?: { last: number; avg: number };
  /** 本会话累计的输入和输出（含插件请求、子 Agent 和压缩） */
  spent?: { input: number; output: number };
}

/** cost@1.subscribe 推送的一次变化：哪个会话，变了的那几项 */
export type SessionUsageEvent = SessionUsage & { session: string };

/** cost@1 */
export interface Cost {
  /**
   * 这个模型在 at（默认现在）的单价：先看 models@1.price（/model 里给模型填的，可以分时段），
   * 再看配置里的（名字完全相同的，否则最长的前缀）；都没有时 undefined
   */
  price(model: string, at?: Date): Price | undefined;
  /** 一个事件带来的用量合计和它的模型；只数 token 时用它 */
  usageIn?(e: UsageSource): { model: string; usage: Usage } | undefined;
  /** 算钱用：一个事件的用量按模型分开（含子 Agent 的 byModel） */
  usagesIn?(e: UsageSource): { model: string; usage: Usage }[];
  /** 一份用量按单价是多少钱（单价是每百万 token） */
  costOf?(u: Usage, p: Price): number;
  /** 单价的货币：大写，没有时 USD */
  currencyOf?(p: Price): string;
  /** 货币 → 金额写成一句："$0.12 + ¥0.80" */
  money?(amounts: Record<string, number>): string;
  /**
   * 一个会话（含子 Agent 的会话）现在的用量。这个进程里没开过的会话（例如重启后看一个结束了的子 Agent）先返回 undefined，
   * 同时从它的日志算一次（jade@1.history），算好经 subscribe 推出来
   */
  usage?(session: string): SessionUsage | undefined;
  /** 用量变了时调用（回复输出中大约每 500 ms 一次）；返回取消订阅。浏览器一半经 plugin/event 收到同样的内容 */
  subscribe?(fn: (e: SessionUsageEvent) => void): () => void;
}
```

## plugins/documents/types.ts

```ts
// documents@1（jade/documents）的服务类型；只有类型，没有运行时值。

/** 看不了的原因：none 是没有能用的程序，failed 是文件的问题（message 说明） */
export interface PagesError {
  code: "none" | "failed";
  message: string;
  /** code 是 none 时：能替用户下载 LibreOffice，要下载、要占多少 MB；installing 是正在下载，百分之几 */
  download?: { downloadMB: number; diskMB: number; installing?: number };
}

export type Pages =
  | {
      /** 文件没变时一样 */
      stamp: string;
      /** 排版的程序，例如 "WPS Office"；PDF 不用排版，是空的 */
      engine: string;
      /** 总页数 */
      pages: number;
      /** 从第 first 页起每页一张 PNG（data URL）；first 超出总页数时为空 */
      images: string[];
    }
  /** 文件还是给的 stamp 那时的样子 */
  | { unchanged: true }
  | { error: PagesError };

/** percent：下了百分之几；done：结束了，没成时有 error */
export type DownloadEvent = { percent: number } | { done: true; error?: string };

/** documents@1：看 Office 文件和 PDF 的页面，右栏的预览用它 */
export interface Documents {
  /**
   * 第 first 到 last 页（从 1 开始，一次最多 8 页）的图。path 是工作目录里的相对路径，或者绝对路径；只读。
   * 给了 stamp 而文件没变时只回 unchanged。文件的问题在 error 里，不 reject
   */
  pages(path: string, first: number, last: number, stamp?: string): Promise<Pages>;
  /**
   * 开始下载 LibreOffice 给 jade 用（用户点了才叫），不等它下完：jade 退出前要等没回复的请求，等着就来不及清理了。
   * 进度和结果经 subscribe；已经装好时回 installed: true，没有事件
   */
  install(): Promise<{ installed: boolean }>;
  /** 下载的进度和结果。返回取消订阅的函数 */
  subscribe(fn: (e: DownloadEvent) => void): () => void;
}
```

## plugins/fs/types.ts

```ts
// pdf@1（jade/fs）的服务类型；只有类型，没有运行时值。

import type { Block } from "uncarved";

/**
 * pdf@1：按页读 PDF，和 read_file 读 PDF 是同一套。模型能直接读 PDF 时（models@1 的 pdf）把要读的页拆成一个小 PDF，
 * 作为 document 块；不能读时在本地取出这些页的文字
 */
export interface Pdf {
  /** 能读的文件大小上限（字节） */
  readonly maxBytes: number;
  /**
   * 读 pages 页（"3"、"1-10"；不给时页数少就全读，否则读前几页）。name 是给模型看的文件名或路径。
   * model 是会话自己配的模型（ctx.session.model）：按它判断能不能直接读 PDF，不给时看会话 session 用的模型，都不给时看新会话的默认模型。
   * 页码不对、有密码、文件坏了时 isError
   */
  read(data: Uint8Array, opts: { pages?: string; name: string; origin: Block["origin"]; model?: string; session?: string; signal?: AbortSignal }): Promise<{ content: Block[] | string; isError?: boolean }>;
  /** 页数、标题、开头 previewChars 个字符的文字（最多看前 20 页）；读不了时返回原因。signal 停了时抛出 */
  overview(data: Uint8Array, previewChars?: number, signal?: AbortSignal): Promise<{ pages: number; title?: string; preview: string } | string>;
}
```

## plugins/keys/types.ts

```ts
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
```

## plugins/models/types.ts

```ts
// models@1（jade/models）的服务类型；只有类型，没有运行时值。

import type { Delta, ModelRequest, ModelResponse } from "uncarved";
import type { Price } from "../cost/types.ts";

/** models@1 的 catalog() 里的一个服务 */
export interface ModelGroup {
  /** 服务的显示名，没有时是它的 ID（/model 里分组的标题） */
  name: string;
  models: { name: string; current?: true; efforts?: string[]; effort?: string; defaultEffort?: string }[];
}

/** models@1.options() 返回的当前模型、保存过的模型名和按服务分组的列表 */
export interface ModelOptions {
  current?: string;
  /**
   * 给了会话、而它记着的模型已经不在保存的模型里时，那个模型的名字（这时没有 current）：
   * 它的请求会失败，前端提示换一个，不拿默认顶替
   */
  missing?: string;
  saved: string[];
  groups?: ModelGroup[];
}

/** models@1 的 services() 里一个保存过的服务（桌面版设置里的"模型"页）；密钥不给出，只说有没有 */
export interface ModelService {
  /** 新加时用户给的 ID（小写字母、数字和连字符），不重复，之后不变；密钥存成 <大写的 ID>_API_KEY */
  id: string;
  /** 显示名 */
  name?: string;
  /** 分组的标题：name，否则 id（同 ModelGroup.name） */
  label: string;
  kind: "openai-compat" | "openai" | "anthropic";
  baseURL?: string;
  hasKey: boolean;
  /** 正在用的模型在这个服务上 */
  current: boolean;
  models: ModelServiceModel[];
}

/** 服务下的一个模型和它在设置页里能改的几项；token 数是写在配置里的样子（"128K"），没设时没有 */
export interface ModelServiceModel {
  name: string;
  current?: true;
  contextWindow?: string;
  maxTokens?: string;
  /** 能不能看图片；没设时没有（按服务的默认） */
  vision?: boolean;
  /** 能不能直接看视频（JADE_VIDEO）；没设时没有（不能） */
  video?: boolean;
  /** 用户填的单价；没填时没有 */
  price?: ModelPrice;
}

/** 服务的模型列表里的一个模型；上下文窗口、输出上限只在服务的列表写了时有（不是每个服务都写） */
export interface FetchedModel {
  name: string;
  contextWindow?: number;
  maxTokens?: number;
}

/** saveService 的参数：id 是要改的服务，没有时新加一个 */
export interface ModelServiceEdit {
  id?: string;
  /** 新加的服务的 ID，必须给，之后不能改：改服务时不用给，给了别的会抛出 */
  newId?: string;
  name?: string;
  kind: ModelService["kind"];
  baseURL?: string;
  /** 不给时沿用保存过的密钥；空字符串删掉 */
  apiKey?: string;
  /** price 不给时沿用保存过的单价，null 删掉 */
  models: (Omit<ModelServiceModel, "current" | "price"> & { price?: ModelPrice | null })[];
}

/** 每百万 token 的单价的几项；规则里没写的项用基础价 */
export interface PriceRates {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** 一天里的一段 HH:MM：from 算在内、to 不算；from 比 to 晚时跨零点 */
export interface PriceTimeRange {
  from?: string;
  to?: string;
}

/** 按时间的单价（峰谷价、周末价、限时折扣）：从上往下第一条符合的算数 */
export interface PriceRule extends PriceRates {
  /** 星期几，0 是周日 */
  days?: number[];
  times?: PriceTimeRange[];
  /** 起止日期 YYYY-MM-DD，两头都算在内 */
  since?: string;
  until?: string;
  /** IANA 时区或 UTC+8 这种写法；没有时用本机时区 */
  tz?: string;
  /** 基础价的倍数（50% 是 0.5）；有它时不看逐项的价格 */
  scale?: number;
}

/** 模型的单价（存在 models.json 那个模型上）：每百万 token；cacheRead、cacheWrite 没有时按 input 算 */
export interface ModelPrice {
  currency: "USD" | "CNY";
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  rules?: PriceRule[];
}

/** models@1 */
export interface Models {
  /**
   * 当前配置的服务和模型；没有配置时 undefined。via 是给人看的服务说明，例如 "the Anthropic API"。
   * 每个会话用自己的模型（建会话时的默认，子会话沿用父会话的，在会话里换过的就是换的那个）：给了 session（会话 id）时是那个会话用的，
   * 它用的模型已经删掉时 undefined；不给时是新会话的默认。一轮进行中是这一轮在用的模型：一轮里换模型从下一轮起生效，
   * 这一轮结束时 subscribe 的回调会被调用
   */
  current(session?: string): {
    kind: string;
    model: string;
    via: string;
    /** 上下文窗口（token） */
    contextWindow: number;
    /** 模型能不能看图片（JADE_VISION；不设时按服务推断） */
    vision: boolean;
    /** 模型能不能直接读 PDF（JADE_PDF；不设时只有 Anthropic 官方地址算能读）。不能读时工具在本地把 PDF 转成文字 */
    pdf?: boolean;
    /** 模型能不能直接看视频（JADE_VIDEO，只对 OpenAI 兼容服务有效；不设时不能）。不能看时工具在本地抽帧 */
    video?: boolean;
    /** 每次回复的输出上限（JADE_MAX_TOKENS）；不设或写错时没有，用服务的默认值 */
    maxTokens?: number;
    /** 设了的思考力度（JADE_EFFORT）；没设时没有 */
    effort?: string;
  } | undefined;
  /**
   * 完成一次请求，带重试和限速。默认用当前配置的模型（限速和会话共用），给了 session 时用那个会话用的模型（一轮进行中是这一轮在用的，和 current(session) 一样）；
   * model 是 /model 保存过的模型名（$JADE_HOME/models.json），用它和它自己的设置；
   * 没保存过时当作当前服务上的模型名（list() 里的那些），用这个服务的默认设置
   */
  complete(
    request: ModelRequest,
    options: {
      signal: AbortSignal;
      onDelta?: (delta: Delta) => void;
      model?: string;
      /** 没给 model 时用这个会话（会话 id）用的模型 */
      session?: string;
      /** 请求开始等待时调用：在限速里排队、等前面的请求结束，或者失败后等着重试。可能马上就接着 onSend */
      onWait?: () => void;
      /** 请求真正发出时调用（每次重试都调一次）：调用方的超时可以从这里算起，不算排队和等重试的时间 */
      onSend?: () => void;
      /** 失败后最多重试几次，不设时用默认的（9 次）；0 表示失败了直接报错，不重试也不提示重试 */
      retries?: number;
    },
  ): Promise<ModelResponse>;
  /**
   * complete 的 model 用这个名字时实际是什么样的模型（和 current() 同样的信息）；找不到时 undefined。
   * 按 complete 选模型的规则：/model 保存过的优先，其次是当前服务上的这个名字
   */
  describe?(model: string): ReturnType<Models["current"]>;
  /**
   * 给这一个请求设思考力度，返回改好的请求（不改传进来的）：怎么写进各家的请求体由这里管，调用方不用知道。
   * effort 是 off（不思考）或 low、medium、high、xhigh、max；别的值、服务没有对应的写法时（现在只有 Anthropic 格式的有）不起作用。
   * unlessSet：用户给那个模型设过思考力度（JADE_EFFORT）、关了 thinking（JADE_THINKING=off）时照用户的，原样返回；
   * 看的是 model（同 complete 的 model），没给时是 session 这个会话用的模型
   */
  withEffort?(request: ModelRequest, effort: string, options?: { unlessSet?: boolean; model?: string; session?: string }): ModelRequest;
  /** 服务提供的模型列表；不支持或出错时为空 */
  list(): Promise<string[]>;
  /** 给这个名字的模型填过的单价在 at 这一刻是多少（当前服务上的优先）；没填时 undefined */
  price?(model: string, at: Date): Price | undefined;
  /** /model 保存过的模型名（complete 的 model 能用的那些），最近用过的在前 */
  saved?(): Promise<string[]>;
  /**
   * 一次返回当前模型名、保存过的模型名和按服务分组的列表（给前端模型选择器和模型页用）；
   * 只读本地文件，不联网
   */
  options?(session?: string): Promise<ModelOptions>;
  /**
   * 保存过的模型按服务分组（和 /model 的主菜单一样），正在用的那个 current（给了 session 时是那个会话用的，否则是新会话的默认）；
   * 当前的模型没保存过时也在它的服务里。efforts 是这个模型能设的思考力度（服务不支持时没有），effort 是设了的那个，没设时用 defaultEffort
   */
  catalog?(session?: string): Promise<ModelGroup[]>;
  /**
   * 换成 group 里叫 name 的保存过的模型，作为新会话的默认；给了 session 时那个会话也改用它（一轮进行中换的，从下一轮起），别的会话不变。
   * 没有这个模型或配置用不了时抛出
   */
  choose?(group: string, name: string, session?: string): Promise<void>;
  /** 设 group 里 name 这个模型的思考力度，undefined 回到默认；不支持或者值不对时抛出 */
  setEffort?(group: string, name: string, effort: string | undefined): Promise<void>;
  /** 保存过的服务，按名字排；正在用的模型还没保存时先记下它 */
  services?(): Promise<ModelService[]>;
  /**
   * 保存一个服务（新加或者改），返回它的 id。改的是正在用的服务时当前的模型跟着改（模型删掉了就换成它的第一个）；
   * 还没配置任何模型时换成它的第一个模型。内容不对时抛出，什么都不改
   */
  saveService?(edit: ModelServiceEdit): Promise<string>;
  /** 删掉一个保存过的服务和它的密钥；正在用的服务不能删 */
  deleteService?(id: string): Promise<void>;
  /** 问服务要它的模型列表（密钥不给时用 id 那个服务保存过的）；取不到时抛出原因 */
  fetchModelList?(service: Pick<ModelServiceEdit, "id" | "kind" | "baseURL" | "apiKey">): Promise<string[]>;
  /** 同 fetchModelList，每个模型带上服务在列表里写了的上下文窗口、输出上限 */
  listService?(service: Pick<ModelServiceEdit, "id" | "kind" | "baseURL" | "apiKey">): Promise<FetchedModel[]>;
  /** 配置换了（/model）、某个会话换了模型时调用，返回取消订阅。前端用它更新状态栏（按会话重新取 current） */
  subscribe?(fn: () => void): () => void;
}
```

## plugins/modes/types.ts

```ts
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
```

## plugins/office/types.ts

```ts
// office@1（jade/office）的服务类型；只有类型，没有运行时值。

/** office@1：把 Word、Excel、PowerPoint 文件（docx、xlsx、pptx 和它们的模板、带宏的版本）读成文字。read_file 和 @ 引用用它 */
export interface Office {
  /** 能读的文件大小上限（字节） */
  readonly maxBytes: number;
  /** 按扩展名看是不是 Office 文件。旧格式（doc、xls、ppt）也算：读的时候说明要先另存 */
  handles(file: string): boolean;
  /**
   * 读成带行号的文字，格式和 read_file 读文本一样，从第 offset 行（从 1 开始）起最多 limit 行。
   * name 是给模型看的文件名或路径。文件坏了、有密码、offset 超出时 isError；signal 停了时抛出
   */
  read(data: Uint8Array, opts: { name: string; offset?: number; limit?: number; signal?: AbortSignal }): Promise<{ content: string; isError?: boolean }>;
}
```

## plugins/plugins/types.ts

```ts
// plugins@1（jade/plugins）的服务类型；只有类型，没有运行时值。

/** 装着的一个插件（用户层或项目层，不含自带的） */
export interface InstalledPlugin {
  /** 交给 update、remove、enable、disable 的名字：插件 id；清单坏了读不出 id 时按目录名推 */
  id: string;
  /** 磁盘上的版本；清单读不出时没有 */
  version?: string;
  layer: "user" | "project";
  dir: string;
  /** 从哪里装的（用户写的来源）；手动放进去的没有 */
  source?: string;
  kind?: "local" | "npm" | "git" | "link";
  /** 下次启动加载它：没有被停用（包括因为连续崩溃自动停用的） */
  enabled: boolean;
  /** 磁盘上的和这次启动加载的不一样：重启 jade 后才生效的改动 */
  change?: "added" | "updated" | "removed" | "enabled" | "disabled";
}

/**
 * 更新一个插件的结果。current：已经是最新；linked：链接来的本地目录，不用更新；unmanaged：手动放进去的，不知道来源；
 * modified：装好后被手动改过，没有动它（force 才覆盖）
 */
export interface PluginUpdate {
  id: string;
  status: "updated" | "current" | "linked" | "unmanaged" | "modified" | "failed";
  from?: string;
  to?: string;
  error?: string;
}

export interface ManageOptions {
  /** 当前工作目录的 .jade/plugins，不写是 $JADE_HOME/plugins */
  project?: boolean;
  signal?: AbortSignal;
  /** 进度（下载、装依赖） */
  log?(line: string): void;
}

/**
 * plugins@1：管理装着的第三方插件，和 `jade plugins …` 是同一套代码。改动都在 jade 重启后生效。
 * 失败时 reject，消息是给人看的原因
 */
export interface Plugins {
  installed(): Promise<InstalledPlugin[]>;
  /** 从本地目录、npm 包或 git 仓库安装；返回给人看的结果 */
  add(source: string, opts?: ManageOptions & { force?: boolean }): Promise<string>;
  /** 按安装来源重新下载；ids 是空的时更新这一层全部。单个插件失败写在它自己的结果里，不 reject */
  update(ids: readonly string[], opts?: ManageOptions & { force?: boolean }): Promise<PluginUpdate[]>;
  remove(id: string, opts?: ManageOptions): Promise<string>;
  enable(id: string): Promise<string>;
  disable(id: string): Promise<string>;
}
```

## plugins/prompts/types.ts

```ts
// prompts@1（jade/prompts）的服务类型；只有类型，没有运行时值。

import type { ContentSource } from "uncarved";

/** 一份指令文件（Prompts.instructions） */
export interface PromptInstructions {
  /** 带标题的全文，可以直接作为系统提示词的一段 */
  text: string;
  trust: "trusted" | "untrusted";
  /** 出处：配置层、路径、内容哈希 */
  source: ContentSource;
}

/** prompts@1 */
export interface Prompts {
  /**
   * 往系统提示词里加一段，排在主体、环境信息和指令文件之后，返回撤销函数；调用方的作用域关闭时自动撤销。
   * 在 session() 里取的 prompts@1 加的段落只进那个会话的系统提示词，process() 里取的进所有会话的：
   * 同时开着的会话（主会话和子 Agent）互不影响，一个会话关闭不会改掉别的会话的提示词（否则提示缓存从系统提示词起全部失效）。
   * stable（默认 true）的段落排在 volatile 的前面：会变的段落放在后面，前面的才能命中提示缓存。
   * tools：说的是这些工具怎么用时给，请求里一个都没有时不放这一段（例如聊天模式、只有几个工具的子 Agent）。
   * 项目层插件加的段落标为不可信；untrusted 为 true 时也标为不可信（内容来自外部，例如 MCP 服务的说明、仓库里的 skill）
   */
  add(section: { text: string; stable?: boolean; untrusted?: boolean; tools?: readonly string[] }): () => void;
  /**
   * 给模型留一句说明：下一次请求模型时以 "[Note from jade] …" 附在那个会话最后一条用户消息后面，并记进日志，
   * 之后的请求、恢复的会话里它都在同一个位置。用在命令里做了模型该知道的事（例如用户撤销了它改的文件）、
   * 又不该替用户发一条消息的时候。不发起新的一轮；会话没有再请求模型就关闭时，说明丢掉。
   * 项目层插件留的说明标为不可信
   */
  note(session: string, text: string): void;
  /**
   * 这个会话的系统提示词里的指令文件（用户的 AGENTS.md / CLAUDE.md、仓库里各级目录的），按放进提示词的顺序。
   * 给自己另起模型对话的插件用（例如子 Agent）：它们的提示词不经过 jade/prompts，要遵守同样的指令就从这里拿。
   * 仓库里的指令是不可信的，放进提示词时要保留 trust 和 source。会话不存在时为空
   */
  instructions?(session: string): PromptInstructions[];
  /**
   * 换掉一个会话的系统提示词的主体（"You are Jade, a coding agent…" 和做事的规矩），返回撤销函数；调用方的作用域关闭时自动撤销。
   * project: false 时也不带项目的信息：环境信息里只剩工作目录、系统和日期，仓库里的指令文件去掉（用户自己的留着）。
   * 一个会话只有一份，后来的盖掉前面的。子会话没有主体，不受影响。项目层插件不能用
   */
  base?(session: string, base: { text: string; project?: boolean }): () => void;
}
```

## plugins/renderers/types.ts

```ts
// renderers@1（jade/renderers）的服务类型；只有类型，没有运行时值。

import type { Text } from "@uncarved/jade-api";
import type { CardBlock } from "@uncarved/jade-api/web";

// 卡片的块是宿主的画法（jade-api/web），renderers@1 只是产出它们的地方
export type { CardBlock, FileChange } from "@uncarved/jade-api/web";

export interface ToolRenderer {
  tool: string;
  /** 调用行 "● 工具名(…)" 括号里的摘要，只显示第一行；默认是 path 参数或参数的 JSON */
  summary?(input: unknown): Text | undefined;
  /** 摘要省略了的参数（例如很长的命令），展开调用行后显示在最前面，可以多行 */
  details?(input: unknown): Text | undefined;
  /** 执行时显示的内容，代替默认的 "工具名(摘要)"：第一行跟在 "● " 后面，其余的行原样显示在下面，不折叠 */
  call?(input: unknown): Text | undefined;
  /**
   * 运行中的进度：工具用 ToolContext.progress 推送的一项换成一行，显示在对话的最后，工具结束时去掉；返回 undefined 不显示。
   * 没有这个函数时，{ text } 形式的进度按输出逐行显示，其他的不显示
   */
  progress?(update: unknown, call: { toolUseId: string; summary(tool: string, input: unknown): string }): Text | undefined;
  /** 请用户批准时显示的预览，可以多行；默认是参数的 JSON */
  preview?(input: unknown): Text | undefined | Promise<Text | undefined>;
  /**
   * auto 模式的审查（jade/approval）除了参数之外还要看的说明，例如参数里只有编号、坐标的工具（computer 的 element: 5）
   * 说明它指的是哪个控件、在哪个窗口。参数本身说得清的工具（命令、路径）不要登记，免得每次审查白花 token
   */
  review?(input: unknown): Text | undefined | Promise<Text | undefined>;
  /** 工具执行之前同步调用（例如记下修改前的文件，好在结果里显示 diff），返回值交给 result 的 before */
  before?(input: unknown): unknown;
  /**
   * 结果：line 接在调用行的 "⎿ " 后面（一行），details 是展开后的内容（可以多行）；
   * 返回 null 时不显示结果；默认显示结果文字的第一行，多出的行折叠起来。
   * card 是桌面版卡片里的内容（见 CardBlock），终端界面不看。只给 card 不给 line 时结果行照默认的显示，
   * 终端界面的展开内容也照默认的；桌面版用 card 代替默认的展开内容（完整的结果文字）。
   * line 是 null 时和返回 null 一样不显示结果，只是桌面版还有 card。
   * 结果里的图片由桌面版自己加在卡片最后（缩略图），渲染器不用管
   */
  result?(r: { toolUseId: string; input: unknown; text: string; isError: boolean; before?: unknown }): { line?: Text | null; details?: Text; card?: CardBlock[] } | null | undefined;
}

/** 插件自己的事件（hook 的 ctx.emit 写入的）怎么显示。只能为自己的事件注册：event 不带 "<插件 id>/" 前缀 */
export interface EventRenderer {
  event: string;
  /**
   * 这种事件记的是用户说的话（例如旧版 jade/steer 记下的、一轮中途说的话）：前端画成用户的消息，轨迹里是 User，
   * 活跃度算作用户的消息；line 是那句话的原文。项目层插件的这个声明不算数（它们不能替用户说话）。
   * 新写的插件用不到它：一轮中途的话现在是内核里的用户消息（Session.send 的 join）
   */
  as?: "user";
  /** line 显示成一行，details 是展开后的内容，card 是桌面版卡片里的内容（同 ToolRenderer.result）；返回 undefined 时不显示 */
  render(data: unknown): { line: Text; details?: Text; card?: CardBlock[] } | undefined;
}

export interface Renderers {
  /** 为一个工具登记显示方式，返回撤销函数。同一个工具已有登记时跳过并报告（同 Commands.register） */
  tool(renderer: ToolRenderer): () => void;
  /** 为自己的一种事件登记显示方式，返回撤销函数 */
  event(renderer: EventRenderer): () => void;
  /** 前端查找 */
  forTool(tool: string): { renderer: ToolRenderer; plugin: string } | undefined;
  /** 前端按完整的事件类型（"<插件 id>/<event>"）查找 */
  forEvent(type: string): { renderer: EventRenderer; plugin: string } | undefined;
}
```

## plugins/roles/types.ts

```ts
// roles@1（jade/roles）的服务类型；只有类型，没有运行时值。
// 界面上叫"模式"：jade 在一个会话里扮演什么角色。权限（ask、auto……）是另一回事，见 modes@1。

/** 文字，或按语言码映射（要有 en） */
export type RoleText = string | ({ en: string } & Record<string, string>);

/** 一个模式：和标准的区别都写在这里，没写的和标准一样 */
export interface Role {
  /** 小写字母、数字、连字符；/role <id>，也记在会话日志里 */
  id: string;
  title: RoleText;
  /** 菜单里的一行说明 */
  description: RoleText;
  /** 换掉系统提示词的主体（"You are Jade, a coding agent…" 和做事的规矩） */
  prompt?: string;
  /** 加在系统提示词后面的一段；和 prompt 可以都有 */
  extra?: string;
  /** false：不带项目的信息（git 状态、目录、仓库里的指令文件）。要和 prompt 一起给 */
  project?: false;
  /** 只留这些工具：别的不列给模型，执行时也拒绝。不给时全部保留 */
  tools?: readonly string[];
  /** 只列这些 skill；[] 是一个都不列。不给时全部 */
  skills?: readonly string[];
  /** 离不开的工具：会话里没有它时不能选，菜单里显示 hint */
  needs?: { tool: string; hint: RoleText };
}

export interface RoleState {
  current: string;
  /** 已经有消息了，不能再换；没有这个会话时也是 true */
  locked: boolean;
  roles: { id: string; title: RoleText; description: RoleText; /** 不能选的原因 */ disabled?: RoleText }[];
}

/** roles@1 */
export interface Roles {
  /**
   * 登记一个模式，返回撤销函数；调用方的作用域关闭时自动撤销。在 process() 里登记。
   * id 不合法时抛错；已经有了时跳过并报告。项目层插件不能用：模式的提示词是可信的
   */
  add(role: Role): () => void;
  /** 这个会话的模式的 id；没选过、没有这个会话、它的插件不在了都是 "standard" */
  current(session: string): string;
  state(session: string): RoleState;
  /** 给一个还没有消息的会话选模式；没有这个会话、已经有消息、不能选时抛错 */
  choose(session: string, id: string): void;
  /** 某个会话的模式变了，或者从此不能再换时调用；返回取消订阅，调用方关闭时自动取消 */
  subscribe(fn: (session: string) => void): () => void;
}
```

## plugins/schedule/types.ts

```ts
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
```

## plugins/sessions/types.ts

```ts
// sessions@1（jade/sessions）的服务类型；只有类型，没有运行时值。

export interface SessionSummary {
  id: string;
  cwd: string;
  /** 标题：用户起的名字，否则模型起的，否则第一条消息的开头 */
  title: string;
  /** 标题是谁起的：user 是用户改的名字，model 是模型总结的；没有时是第一条消息的开头 */
  titledBy?: "user" | "model";
  /** 最近一次使用的时间（ISO） */
  at: string;
}

/** 找到的会话；by、snippet 是对上的那句话是谁说的、它的一段（只有标题对上时没有） */
export interface SessionHit extends SessionSummary {
  by?: "user" | "model";
  snippet?: string;
}

/** sessions@1 */
export interface SessionIndex {
  /** cwd 里的会话，最近用过的在前（jade --continue 取第一个） */
  list(cwd: string): Promise<SessionSummary[]>;
  /** 全部目录的会话，按目录分组：最近用过的目录在前，每组里最近用过的会话在前（桌面版的侧栏） */
  all?(): Promise<{ cwd: string; sessions: SessionSummary[] }[]>;
  /**
   * 在全部目录的会话里找：标题、用户的消息、模型的回复（不分大小写；空白分开的几个词都要出现），最近用过的在前，
   * 最多 limit 个（默认 50）。query 是空的时没有结果
   */
  search?(query: string, limit?: number): Promise<SessionHit[]>;
  /**
   * 给会话改名，不改它最近使用的时间。空字符串去掉用户起的名字，回到模型起的或第一条消息的开头。
   * 还没进索引的会话（没发过消息）也可以，发了第一条消息后生效。
   * by: "model" 是插件让模型总结的标题（jade/titles）：排在用户起的名字后面，用户起过名字时不写；空的不算
   */
  rename?(id: string, title: string, opts?: { by?: "user" | "model" }): Promise<void>;
  /** 某个会话的标题变了（改名、模型起了名字）时调用，返回取消订阅 */
  subscribe?(fn: (id: string) => void): () => void;
}
```

## plugins/settings/types.ts

```ts
// settings@1（jade/settings）的服务类型；只有类型，没有运行时值。

import type { InstalledPlugin, PluginUpdate } from "../plugins/types.ts";

/**
 * 插件的设置在界面上的一项（桌面版设置里的"插件"页照着画，不认识具体插件）。key 在一个插件里唯一；
 * disabled 是改不了的原因（例如这台机器不支持、被环境变量盖住）
 */
export type SettingField =
  | { kind: "toggle"; key: string; label: string; hint?: string; value: boolean; disabled?: string }
  | { kind: "choice"; key: string; label: string; hint?: string; value: string; options: { label: string; value: string; hint?: string }[]; disabled?: string }
  /** secret：值不给出（value 是空的），saved 说有没有存着 */
  | { kind: "text"; key: string; label: string; hint?: string; value: string; placeholder?: string; secret?: true; saved?: boolean; disabled?: string }
  /** 一个按钮，按了调 run */
  | { kind: "action"; key: string; label: string; hint?: string; button: string; disabled?: string }
  /** 一段说明 */
  | { kind: "note"; text: string; tone?: "ok" | "warn" | "error" };

/** 一个插件的设置 */
export interface SettingsPanel {
  /** 标题，例如 "Prompt suggestions" */
  title: string;
  /** 一句话说它做什么 */
  description?: string;
  /** 现在的设置（每次打开设置页时取） */
  fields(): SettingField[] | Promise<SettingField[]>;
  /** 改一项（toggle 是 boolean，choice、text 是 string）：返回给人看的结果；值不对时抛出原因，什么都不改 */
  set(key: string, value: boolean | string): Promise<string | void> | string | void;
  /** 按了 action：progress 报进度；返回给人看的结果，失败时抛出原因 */
  run?(key: string, opts: { signal: AbortSignal; progress(line: string): void }): Promise<string | void>;
}

/** settings@1.plugins() 返回的一个插件的状态和它登记的设置 */
export interface PluginSettingEntry {
  id?: string;
  version?: string;
  layer: "bundled" | "user" | "project";
  dir: string;
  state: string;
  reason?: string;
  settings?: { title: string; description?: string; fields: SettingField[]; actions: boolean; error?: string };
  /** 装着的第三方插件（不是自带的），能更新、停用、删除；plugins@1 没有提供者时没有 */
  installed?: InstalledPlugin;
}

/** 对第三方插件做的事；改动在 jade 重启后生效 */
export type ManageAction =
  | { do: "add"; source: string }
  /** 不给 id 时更新用户层的全部。force：覆盖装好后手动改过的 */
  | { do: "update"; id?: string; project?: boolean; force?: boolean }
  | { do: "remove"; id: string; project?: boolean }
  | { do: "enable" | "disable"; id: string };

export interface ManageResult {
  /** 更新的结果，每个插件一条 */
  updates?: PluginUpdate[];
  /** 做完以后的列表，同 plugins() */
  plugins: PluginSettingEntry[];
}

/** settings@1.set() / run() 返回的结果 */
export interface SettingActionResult {
  message?: string;
  fields: SettingField[];
}

/** settings@1：插件登记自己的设置，前端照着画。一个插件一份，再登记换掉旧的；调用方关闭时自动撤销 */
export interface Settings {
  register(panel: SettingsPanel): () => void;
  /** 登记了的，按插件 id 排 */
  list(): { plugin: string; panel: SettingsPanel }[];
  /** 列出全部插件的状态，登记了设置的带上它的设置面板 */
  plugins?(): Promise<PluginSettingEntry[]>;
  /** 改某个插件的一项设置，返回更新后的字段和可选提示 */
  set?(plugin: string, key: string, value: boolean | string): Promise<SettingActionResult>;
  /** 执行某个插件的 action，返回更新后的字段和可选提示 */
  run?(plugin: string, key: string): Promise<SettingActionResult>;
  /** 正在执行的 action 最近一行进度文字 */
  progress?(plugin: string): string | undefined;
  /** 安装、更新、删除、启用、停用第三方插件（经 plugins@1）；失败时 reject，消息是原因 */
  manage?(action: ManageAction): Promise<ManageResult>;
  /** 正在执行的 manage 最近一行进度文字 */
  manageProgress?(): string | undefined;
}
```

## plugins/shell/types.ts

```ts
// shell@1（jade/shell）的服务类型；只有类型，没有运行时值。

export interface RunResult {
  /** 超时被杀掉时为 null */
  code: number | null;
  /** stdout 和 stderr 合在一起，超长时保留首尾 */
  output: string;
  timedOut: boolean;
}

/** onOutput：输出一到就调用（stdout、stderr 各自按到达的顺序，一次可能是半行或好几行） */
export type RunCommand = (command: string, opts: { cwd?: string; timeoutMs: number; signal?: AbortSignal; onOutput?: (text: string) => void }) => Promise<RunResult>;

/** shell@1 */
export interface Shell {
  /** 实际执行的 shell 程序；这台机器上没有时为 undefined */
  readonly executable: string | undefined;
  /** 找不到 shell 时的说明 */
  readonly unavailable?: string;
  /** 执行一条命令并收集输出；超时或中止时连同子进程一起杀掉 */
  run: RunCommand;
  /** 在 PATH 里找可执行文件（Windows 上按 PATHEXT 补扩展名），找不到返回 undefined */
  which(bin: string): string | undefined;
}
```

## plugins/skills/types.ts

```ts
// skills@1（jade/skills）的服务类型；只有类型，没有运行时值。

/** skills@1：插件带自己的 skill。插件停用时它的 skill 一起消失 */
export interface Skills {
  /**
   * 登记一个放 skill 的目录（绝对路径），里面每个 `<名字>/SKILL.md` 是一个 skill，返回撤销函数；调用方的作用域关闭时自动撤销。
   * 一般在 process() 里 `add(fileURLToPath(new URL("./skills", import.meta.url)))`，所有会话都有；在 session() 里取的服务加的只给那个会话。
   * 优先级最低：用户、项目里同名的 skill 覆盖它；插件之间，用户层的覆盖自带的，项目层的最低。
   * 目录在每次请求模型之前重新读，现在还不存在也行。
   * 项目层插件只能加仓库里的目录，它的 skill 标为不可信；路径不对时抛错
   */
  add(dir: string): () => void;
  /**
   * 一个会话只列这些名字的 skill（不分大小写，[] 是一个都不列），别的对它不存在，从下一次请求模型起生效；返回撤销函数，调用方的作用域关闭时自动撤销。
   * 一个会话只有一份名单，后来的盖掉前面的
   */
  only?(session: string, names: readonly string[]): () => void;
}
```

## plugins/speech/types.ts

```ts
// speech@1（jade/speech）的服务类型；只有类型，没有运行时值。

/** 一段话：离录音开始的秒数和文字 */
export interface Speech {
  start: number;
  end: number;
  text: string;
}

/** transcribe 的结果：说的话，一句一条 */
export interface Heard {
  speech: Speech[];
  /** 段落太多时没有转写的段数 */
  dropped?: number;
}

export interface SpeechState {
  /** 有没有给这个系统的识别程序（Windows、macOS、Linux 的 x64 和 arm64） */
  supported: boolean;
  /** 程序和模型都在了；没有时要先 install */
  installed: boolean;
  /** 还要下载多少 MB */
  downloadMB: number;
  /** 日、韩、粤语（只给 transcribe 用）：装了没有，要下载多少 MB。不分这些的识别程序没有它 */
  languages?: { installed: boolean; downloadMB: number };
  /** 装在哪个文件夹 */
  dir: string;
  /** 正在下载：全部加起来下了百分之几 */
  installing?: number;
}

/** 一次听写：边录边给声音，边识别；说完 finish，不要了 close */
export interface Listening {
  /** 单声道、16 位小端的 PCM，按录的顺序给 */
  write(pcm: Uint8Array): void;
  /** 说完了：一段带标点的文字，没听到话时是空的。只能叫一次 */
  finish(signal: AbortSignal): Promise<string>;
  close(): void;
}

/** 到现在听到的字；start：这句是从第几秒开始说的，从 listen 以后给的第一个采样算起。不知道时没有 */
export type OnText = (text: string, start?: number) => void;
/** 说完的一句，从第几秒说到第几秒 */
export type OnSaid = (text: string, start?: number, end?: number) => void;

/** speech@1：在本机把语音转成文字，不联网（install 除外）。谁在说、从哪录的它不管 */
export interface SpeechService {
  state(): SpeechState;
  /** 下载程序和模型，say 收到给人看的进度和全部加起来的百分比；已经装好时什么都不做。同时来的几次合成一次，跟着第一次的 signal 停。languages：日、韩、粤语的也要 */
  install(signal: AbortSignal, say: (line: string, percent?: number) => void, languages?: boolean): Promise<void>;
  /** 转写一个 wav 文件，每句带时间，底下垫着音乐也行（电脑正在放的声音用它）。中英文；装了 languages 时也认日、韩、粤语。没装时 reject */
  transcribe(wav: string, signal: AbortSignal): Promise<Heard>;
  /**
   * 开始听写对着麦克风说的话（中英文），rate 是采样率（Hz）。马上返回，趁用户说话加载模型；没装时抛错。
   * onText：说着的时候隔一会儿收到一次到现在听到的全部的字，给说话的人看听对了没有；还会变，以 finish 的为准。
   * pause、onSaid：一直开着麦克风、一句一句地听（通话）。说完停了 pause 秒算一句，给 onSaid，onText 从下一句重新开始；
   * 这样听的可以一直开着，finish 只给出还没给过 onSaid 的
   */
  listen(rate: number, onText?: OnText, pause?: number, onSaid?: OnSaid): Listening;
}
```

## plugins/steer/types.ts

```ts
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
```

## plugins/tools/types.ts

```ts
// tools@1（jade/tools）的服务类型；只有类型，没有运行时值。

import type { Tool } from "uncarved";

/**
 * 不推荐再用：开子 Agent 用 ctx.session.spawn（核心开的子会话，工具就是会话里的工具、经过同样的审批）。内置插件不再往这里登记。
 *
 * tools@1：给嵌套 Agent（子 Agent 之类）用的工具的注册表。主会话里的工具对象是各插件私有的，
 * 所以提供工具的插件在这里另登记一套实例，另起 Agent 的插件来取。登记的一方不用知道谁在用
 */
export interface Tools {
  /**
   * 登记一个工具，返回撤销函数；登记者的作用域关闭时自动撤销。工具名已被别的插件登记时跳过并报告（同 Commands.register）。
   * 登记的工具不经过主会话的关卡（审批、hook），所以只登记嵌套 Agent 用得着的：现在登记的都是只读的，
   * 或者由使用方把关的（jade/shell 的 bash）。
   * opts.when：每次 list 时调用，返回 false 时这次不给（例如没有配置搜索服务时的 web_search）
   */
  register(tool: Tool, opts?: { when?: () => boolean }): () => void;
  /**
   * 现在登记着的工具，同名的取最后登记的。使用方自己筛选、自己把关：这些工具在它的 Agent 里执行时没有主会话的关卡守着，
   * 工具声明的 effect 说明它会不会改东西
   */
  list(): Tool[];
}
```

## plugins/trace/types.ts

```ts
// trace@1（jade/trace）的服务类型；只有类型，没有运行时值。

import type { Usage } from "uncarved";

export type StepKind = "input" | "request" | "system" | "thinking" | "text" | "tool" | "event" | "turn" | "session";

export type StepState = "running" | "awaiting" | "done" | "error" | "denied" | "interrupted";

export interface Step {
  /** 请求、事件是 e<seq>；回复里的块是 e<seq>.<序号>；工具调用是 t<toolUseId> */
  id: string;
  /** 开始它的那个事件 */
  seq: number;
  /** 第几轮（从 1 开始）；第一条消息之前的是 0 */
  turn: number;
  kind: StepKind;
  /** 开始、结束的时间（ISO）；还没结束的没有 end */
  at: string;
  end?: string;
  /** 工具名、插件事件的类型、"Request 3" 这样的 */
  title: string;
  /** 一行，最多 PREVIEW 个字符 */
  preview?: string;
  state?: StepState;
  /** 回复里的块、工具调用：是哪次请求（那一步的 id） */
  parent?: string;
  /** 请求：模型、用量、为什么停 */
  model?: string;
  usage?: Usage;
  stopReason?: string;
  /** 工具：谁决定的放行或拒绝，子 Agent 的会话 */
  decidedBy?: string;
  child?: string;
}

/** 一步展开后的内容（trace@1.details） */
export interface StepDetails {
  input?: string;
  output?: string;
}

/** 一个会话的轨迹有了新的或变了的步骤（trace@1.subscribe 推给浏览器） */
export interface TraceUpdate {
  session: string;
  steps: Step[];
}

/** trace@1：会话的轨迹（桌面版"轨迹"视图经 plugin/call、plugin/event 用） */
export interface TraceService {
  /**
   * 一个会话（开着的，或者只读的旧会话、子 Agent 会话）的轨迹，最近的 MAX 步；more：更早的没给。
   * 开着的会话从这次起记着轨迹，之后的变化经 subscribe 推送
   */
  steps(session: string): Promise<{ steps: Step[]; more: boolean }>;
  /** 一步完整的输入、输出；没有这一步时 reject */
  details(session: string, id: string): Promise<StepDetails>;
  /** 记着轨迹的会话有了新的或变了的步骤时调用 fn；返回取消订阅 */
  subscribe(fn: (update: TraceUpdate) => void): () => void;
}
```

## plugins/undo/types.ts

```ts
// undo@1（jade/undo）的服务类型；只有类型，没有运行时值。

import type { FileChange } from "../renderers/types.ts";

/** undo@1：替用户改工作区的操作（例如 /sh 执行的命令）也能用 /undo 撤销 */
/** turnDiff 里的一个文件 */
export interface TurnDiffFile extends FileChange {
  patch?: string;
  binary?: true;
  tooLarge?: true;
}

export interface Undo {
  /**
   * 执行 fn，前后各给工作区拍一张快照，记成会话 session 里单独的一步：/undo 撤销它改了的文件（比它之后的先撤销）。
   * label 在对话框和结果里显示，例如 "$ npm install"。拍不了快照时（不在 git 仓库里、配置关掉了）只执行 fn
   */
  track<T>(session: string, label: string, fn: () => Promise<T>): Promise<T>;
  /**
   * 告诉 /undo 会话 session 有哪些后台命令（endedAt：结束的时间，performance.timeOrigin + performance.now()；没有时还在跑）。
   * 一轮结束之后它们才改的文件撤销不了，/undo 时提醒。返回注销
   */
  background?(session: string, list: () => { id: string; endedAt?: number }[]): () => void;
  /**
   * 这些工具调用（一轮里的全部调用，子 Agent 的改动算在开它的那次调用里）改了的文件，路径是工作目录里的相对路径（正斜杠）。
   * 写文件的工具按它们执行前后的内容算；shell 命令改的按这一轮的工作区快照算（只在 git 仓库里有）。
   * snapshot：这一轮拍到了工作区快照，命令改的文件在 files 里；没有时命令改的不在里面
   */
  changes?(session: string, toolUseIds: readonly string[]): Promise<{ files: FileChange[]; snapshot: boolean }>;
  /** changes 给出的一个文件（file 是那里的 path）这一轮开始前和结束后的内容；null 是不存在。不是这一轮改的文件时 undefined */
  diff?(session: string, toolUseIds: readonly string[], file: string): Promise<{ before: string | null; after: string | null } | undefined>;
  /**
   * 一次写文件的工具调用（会话 session 里的 toolUseId）写的文件（工作目录里的相对路径，正斜杠）和它写之前、之后的内容；null 是不存在。
   * 不是写文件的调用、没有快照、没改内容或算不出写之后的内容时 undefined。桌面版给恢复的会话里写文件的卡片补 diff
   */
  written?(session: string, toolUseId: string): Promise<{ path: string; before: string | null; after: string | null } | undefined>;
  /**
   * 一轮（对话里的 turn 项，id 是 "t<那一轮 turn.ended 的 seq>"）改了的文件和每个文件这一轮的 diff（桌面版的 diff 审阅，经 plugin/call）。
   * path 给了时只要这一个文件。从会话日志找出这一轮的工具调用（经 jade@1.history），再按 changes、diff 算。
   * 二进制文件只有 binary，patch 超过 1 MB 的只有 tooLarge。没有这一轮、这一轮没改文件（或没改 path）时 reject
   */
  turnDiff?(session: string, turn: string, path?: string): Promise<{ files: TurnDiffFile[] }>;
  /** 计算两段文本的增删行数与 unified patch（给桌面版卡片和 diff 审阅用，免得各插件各自复制或依赖 jade-api/diff） */
  patch?(before: string, after: string, maxLines?: number): { added: number; removed: number; patch: string };
}
```

## plugins/update/types.ts

```ts
// updates@1（jade/update）的服务类型；只有类型，没有运行时值。

import type { AutoUpdateResult, Install, UpdateChannel, UpdateLog, UpdateStatus } from "@uncarved/jade-api";

/** updates@1.check() 返回的当前版本、安装方式和手动查到的新版本 */
export interface JadeUpdateCheck {
  version: string;
  install: Install["kind"];
  channel: UpdateChannel;
  latest?: string;
}

/** updates@1.state()：设置里"更新"页要的一切，不联网 */
export interface UpdateState {
  /** 正在运行的 jade */
  version: string;
  install: Install["kind"];
  /** 用户级设置（同插件页的 Jade updates）：自动检查、自动安装、通道 */
  enabled: boolean;
  auto: boolean;
  channel: UpdateChannel;
  /** 这个通道上次检查的时间 */
  checkedAt?: number;
  /** 别的 jade（或后台）正在安装 */
  busy: boolean;
  /** 已经装好、比正在运行的新、重启后生效的版本 */
  installed?: string;
  /** 最近一次安装失败了（日志经 log()） */
  failed?: true;
}

/** updates@1.configure() 能改的设置 */
export type UpdateSetting = { key: "enabled" | "auto"; value: boolean } | { key: "channel"; value: UpdateChannel };

/** updates@1：让前端经 plugin/call 检查、安装 jade 更新并读取更新日志。不给 channel 时用设置里的通道 */
export interface Updates {
  check(channel?: UpdateChannel): Promise<JadeUpdateCheck>;
  install(latest: string): Promise<AutoUpdateResult>;
  status(channel?: UpdateChannel): Promise<UpdateStatus>;
  log(lines?: number): Promise<UpdateLog>;
  state?(): Promise<UpdateState>;
  /** 改一项设置（写进 $JADE_HOME/config.json，所有文件夹共用） */
  configure?(key: UpdateSetting["key"], value: UpdateSetting["value"]): Promise<void>;
}
```

## plugins/voice/types.ts

```ts
// voice@1（jade/voice）的服务类型；只有类型，没有运行时值。插件自己的浏览器一半经 plugin/call 用。

export interface VoiceState {
  /** 能不能听写：有 speech@1，而且这台电脑支持 */
  supported: boolean;
  installed: boolean;
  downloadMB: number;
  /** 按住说话开着没有（配置 hold: false 关） */
  hold: boolean;
  /** 通话时一开口就打断 jade（配置 interrupt: false 关）；界面那边没有回声消除、用系统的声音念时仍然要点一下 */
  interrupt: boolean;
  /** 正在下载：下了百分之几 */
  installing?: number;
  /** 自然的声音（中英文，另外下载）；没装时用系统的声音 */
  natural: { installed: boolean; downloadMB: number; installing?: number };
}

export type VoiceEvent =
  /** 一轮正常结束，模型最后说的话（markdown） */
  | { kind: "reply"; session: string; text: string }
  /** 用户又说了话：正在念的停下 */
  | { kind: "input"; session: string }
  /** 通话里用户说完了一句（call 的编号）。由界面发出去，和打的字走一样的路 */
  | { kind: "said"; id: string; text: string; start?: number; end?: number }
  /** 通话里开始听到一句话（call 的编号），在 hear 给出它的字之前。start、end 都是第几秒，从 call 以后给的第一个采样算起；识别程序不知道时没有 */
  | { kind: "hearing"; id: string; start?: number }
  /** 在通话的会话：回复刚写好的一句（markdown），马上可以念。用户又说了话以后，正在写的那条回复余下的不给 */
  | { kind: "say"; session: string; text: string }
  /** 在通话的会话停下来等用户批准一个操作 */
  | { kind: "waiting"; session: string }
  /** 下载识别程序的进度 */
  | { kind: "install"; percent: number }
  /** 下载自然的声音的进度 */
  | { kind: "install-natural"; percent: number };

export interface Voice {
  state(): VoiceState;
  /** 下载识别程序，进度经 subscribe */
  install(): Promise<void>;
  /** 下载自然的声音，进度经 subscribe。许可只准非商业用途，先告诉用户 */
  installNatural(): Promise<void>;
  /** 用自然的声音念一句中文或英文（最多 240 字）：24 kHz、单声道、16 位小端的 PCM，base64。没装、念不了时抛错 */
  speak(text: string): Promise<string>;
  /** 开始录音了，rate 是采样率；返回这一次的编号。一边录一边用 hear 给声音，说完 finish，不要了 cancel */
  listen(rate: number): string;
  /** 接着的一段录音：单声道、16 位小端的 PCM，base64。返回到现在听到的字（还会变，以 finish 的为准），还没听出来时是空的 */
  hear(id: string, pcm: string): string;
  /**
   * 说完了：变成文字，放进 session 的输入框，不发送。
   * inserted 是 false：没听到话，那个会话已经关了，或者 session 是 null（还没开会话，由界面那边放）
   */
  finish(id: string, session: string | null): Promise<{ text: string; inserted: boolean }>;
  /** 不要了；通话的挂断 */
  cancel(id: string): void;
  /**
   * 和 session 通话：开始一直听，用 hear 给声音（不说话时也要给），说完一句收到 said，直到 cancel；30 秒没有声音来也算挂断。
   * 通话时这个会话的模型知道自己的话会念出来，回复一句一句地经 say 给出
   */
  call(rate: number, session: string): string;
  subscribe(fn: (e: VoiceEvent) => void): () => void;
}
```

## plugins/withdraw/types.ts

```ts
// withdraw@1（jade/withdraw）的服务类型；只有类型，没有运行时值。

/** withdraw@1：用户中断一轮时，模型还没有回复的那条消息撤回。项目层插件不能替用户撤回，arm 对它们抛错 */
export interface Withdraw {
  /**
   * 用户要中断这个会话正在跑的一轮（前端在中止之前调用）：这一轮以 aborted 结束、模型还没有回复时，
   * 撤回这条消息（记进日志，之后不再交给模型），文字放回输入框。会话里没有正在跑的一轮（或没有这个会话）时返回 false
   */
  arm(session: string): boolean;
}
```

## plugins/*/contract

每个导出默认函数 `(service: unknown) => Promise<void>`：`./plugins/activity/contract`、`./plugins/approval/contract`、`./plugins/commands/contract`、`./plugins/compact/contract`、`./plugins/completions/contract`、`./plugins/cost/contract`、`./plugins/documents/contract`、`./plugins/fs/contract`、`./plugins/keys/contract`、`./plugins/models/contract`、`./plugins/modes/contract`、`./plugins/office/contract`、`./plugins/plugins/contract`、`./plugins/prompts/contract`、`./plugins/renderers/contract`、`./plugins/roles/contract`、`./plugins/schedule/contract`、`./plugins/sessions/contract`、`./plugins/settings/contract`、`./plugins/shell/contract`、`./plugins/skills/contract`、`./plugins/speech/contract`、`./plugins/steer/contract`、`./plugins/tools/contract`、`./plugins/trace/contract`、`./plugins/undo/contract`、`./plugins/update/contract`、`./plugins/voice/contract`、`./plugins/withdraw/contract`。
