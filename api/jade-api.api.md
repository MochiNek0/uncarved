# @uncarved/jade-api 的公开接口

由 `node scripts/public-api.mjs --update` 生成，不要手改。入口：`.`、`./services`、`./frontend`、`./rpc`、`./diff`、`./usage`、`./web`。

## diff.d.ts

```ts
/**
 * @deprecated 已迁到 `jade/undo`（`undo@1.patch`）和 `jade/fs` 各自内部（web.md 第 7 节）。
 * 本子路径为 1.x 兼容保留，将在 2.0 删除。
 */
export type DiffLine = {
    kind: " " | "-" | "+";
    text: string; /** 旧文件里的行号（删除、相同） */
    old?: number; /** 新文件里的行号（新增、相同） */
    new?: number;
};
/** 两段文本的逐行差异，包括相同的行 */
export declare function diffLines(before: string, after: string): DiffLine[];
/** 有改动的行加上前后 context 行；相隔不远的改动合成一段 */
export declare function hunks(lines: DiffLine[], context?: number): DiffLine[][];
export interface DiffStats {
    added: number;
    removed: number;
}
export declare function diffStats(lines: DiffLine[]): DiffStats;
/** unified diff 的各段（"@@ -a,b +c,d @@" 开头，不带 ---/+++ 文件头）：桌面版卡片里的 diff 块 */
export declare function unifiedPatch(lines: DiffLine[], maxLines?: number): string;
```

## frontend.d.ts

```ts
import type { Session, SessionManager, Text, UI } from "./index.ts";
import type { Commands, CommandSituation, Steer, Withdraw } from "./services.ts";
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
    print(text: Text, opts?: {
        details?: Text;
    }): void;
    /** 命令还在跑时的临时显示（CommandContext.progress）；undefined 去掉。没有时命令拿不到 progress */
    progress?(text: Text | undefined): void;
    /** 输入框：放回排队的消息要用它。没有输入框时排队的消息只能清掉 */
    draft?: {
        text(): string;
        set(text: string): void;
    };
    /**
     * 一次发给会话的工作（一条消息、继续没做完的工作……）开始和结束。failed 是它抛的错（没抛时没有）：
     * 前端已经在对话里显示过原因（例如 turn.ended 带着错误）时不必再显示
     */
    turn?: {
        start(): void;
        end(failed?: {
            error: unknown;
        }): void;
    };
}
export interface InputOptions {
    commands: Commands;
    /** 过时，不再使用：运行中提交的消息经 Session.send 的 join 并进正在跑的一轮 */
    steer?: Steer;
    /** 中断时模型还没回复的消息撤回（jade/withdraw） */
    withdraw?: Withdraw;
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
    own?: {
        names: readonly string[];
        run(name: string, args: string): void | Promise<void>;
    };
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
/** 经过膜的错误包着插件的名字；给用户看的是原因 */
export declare function errorText(e: unknown): string;
/** 输入是命令时返回命令名。第一个词里还有 / 的是路径（/c/Users/…、/usr/bin/x），当普通消息发给模型 */
export declare const commandName: (text: string) => string | undefined;
export declare class InputController {
    #private;
    constructor(options: InputOptions);
    /** 有输入（消息、命令、打开会话）正在执行 */
    get running(): boolean;
    /**
     * 最近一次中断交给了 jade/withdraw 的那一轮：会话和这一轮结束时的消息数（当时的消息加上收件箱里等着并进去的）。
     * 模型还没回复就中断了的消息会被撤回，前端据此不提示重新请求（turn-failed 的命令）
     */
    get withdrawing(): {
        session: string;
        messages: number;
    } | undefined;
    /** 独占输入执行 fn（例如打开会话、继续日志里没做完的工作）：期间提交的消息排队，fn 结束后接着执行它们 */
    occupy(fn: () => Promise<void>): Promise<void>;
    /** 执行一次发给会话的工作：出的错交给 InputView.turn 显示，不抛出 */
    guard(fn: () => Promise<void>): Promise<void>;
    /**
     * 用户提交了一行（终端里按回车）。images 是和这条消息一起发的图片；带图片的是命令时抛错
     */
    submit(text: string, images?: readonly ImageInput[]): Submitted;
    /**
     * 用户要中断（终端里的 esc）：中止正在跑的命令和这一轮，模型还没回复的消息交给 jade/withdraw 撤回。
     * 排队的消息照样会发；SECOND_INTERRUPT_MS 内再中断一次，把它们放回输入框（没有输入框时清掉）。
     * 没有输入在执行、会话却在跑一轮（插件在空闲时发起的）时只中止那一轮
     */
    interrupt(): void;
    /** 排队的消息不再自动发送，放回输入框（在已经输入的内容前面，一条一行；图片放不回去，丢掉）；没有可放回的返回 false */
    takeBack(): boolean;
    /**
     * 前端要退出：不再执行排队的输入，中止正在跑的这一轮和命令，最多等 STOP_WAIT_MS 让它们停下
     * （停不下来时不一直等：退出不能被它卡住）。之后 submit 不再执行任何东西
     */
    stop(): Promise<void>;
}
export { createPathRanker, mentionAt, mentionDir, mentionText } from "./mentions.ts";
/**
 * 某种情况下可以向用户提起的命令（Command.suggest）：名字和说明，按名字排。前端不认识命令的名字，只按情况问注册表（原则 1）。
 * 注册表的提供者被隔离时当作没有
 */
export declare function suggested(commands: Pick<Commands, "list">, situation: CommandSituation): {
    name: string;
    text: string;
}[];
/** 同 suggested，写成一句话，例如 "/clear (start a new session) or /resume (continue an earlier session)"；没有时 undefined */
export declare function suggestion(commands: Pick<Commands, "list">, situation: CommandSituation): string | undefined;
```

## index.d.ts

```ts
import type { ChildRef, LocalHookSpec, LogEvent, Provider, RemoteHookSpec, RuntimeNotice, SessionRef, State, Tool, ToolInfo, UserInput } from "uncarved";
export type { ChildRef, LocalHookSpec, LogEvent, Provider, RemoteHookSpec, RuntimeNotice, SessionRef, State, Tool, ToolInfo, UserInput } from "uncarved";
/** 来源层级，后面的层级更高（3.3） */
export type PluginLayer = "bundled" | "user" | "project";
/** 浏览器插件页的静态清单：声明后前端先按清单渲染导航项，点进该页时才按需加载 client.js */
export interface ClientPageManifest {
    id: string;
    where?: "sidebar" | "settings";
    /** 静态标题，或按语言码映射（如 { en: "Models", zh: "模型" }） */
    title: string | Record<string, string>;
    icon?: string;
    order?: number;
    commands?: string[];
}
/** 插件激活时机：默认 eager；session 在首次打开会话时激活；on-demand 在被显式调用（如 plugin/call）时激活 */
export type PluginActivation = "eager" | "session" | "on-demand";
/** plugin.json：不执行插件代码就能读到的一切（原则 4） */
export interface Manifest {
    id: string;
    version: string;
    /** 兼容的插件 API 版本，只接受 ^ 范围，如 "^1" */
    api: string;
    /** 进程内插件的入口模块，相对插件目录 */
    entry?: string;
    /** 进程外插件的启动方式（第 6 节），和 entry 二选一 */
    runtime?: {
        command: string;
        args?: string[];
    };
    /** 浏览器里跑的 ES 模块（相对插件目录），由 jade/webui 加载（web.md 第 6 节）；项目层插件不加载 */
    client?: string;
    /** 浏览器页的静态元数据：声明后首屏不加载 client.js，打开对应页面时再按需加载 */
    clientPages?: ClientPageManifest[];
    /**
     * 浏览器一侧（插件自己的 client、宿主界面）经 plugin/call / jade@1.call 能调用的方法，按服务列出：
     * { "models@1": ["options", "choose"] }。服务必须在 provides 里；没列出的方法一律拒绝（web.md 6.3）
     */
    exposes?: Record<string, string[]>;
    /** 提供的服务，形如 "commands@1" */
    provides?: string[];
    /** 必需的服务：缺任何一项就不激活 */
    requires?: string[];
    /** 可选的服务：缺了照样激活，ctx.service 返回 undefined */
    optional?: string[];
    /** 代替的插件 id（3.3） */
    replaces?: string[];
    /** 激活时机（默认 eager） */
    activation?: PluginActivation;
    /** 这是一个前端（3.4）：default 为默认前端，flag 为选中它的命令行开关，sessions: false 表示该前端自身不开会话（宿主跳过无关插件激活） */
    frontend?: {
        name: string;
        default?: boolean;
        flag?: string;
        sessions?: boolean;
    };
    /** 配置项（第 8 节）：键 → 默认值、说明；project 为 true 的键项目层的 .jade/config.json 也能设 */
    config?: Record<string, ConfigKey>;
}
export interface ConfigKey {
    default?: unknown;
    description?: string;
    /** 项目层可以设置这个键。项目层插件自己的键不用标 */
    project?: boolean;
}
/** 发现的一个插件 */
export interface PluginSource {
    manifest: Manifest;
    /** 插件目录的绝对路径 */
    dir: string;
    layer: PluginLayer;
}
/** 清理函数，作用域关闭时逆序执行 */
export type Disposer = () => void | Promise<void>;
/** 一个插件的密钥（第 8 节）：按插件 id 隔离，插件只能读写自己的那一份 */
export interface Secrets {
    /** 读一个密钥；没有时 undefined */
    get(key: string): Promise<string | undefined>;
    /** 写一个密钥；value 为 undefined 时删除它 */
    set(key: string, value: string | undefined): Promise<void>;
}
/**
 * 工具的附加说明，注册工具时随工具给出（ctx.kernel.tool）。别的插件按它判断一个工具做什么，不认工具名：
 * 换掉提供文件工具的插件（比如换成 apply_patch），/undo、检查、压缩照样认得出哪些调用改了文件。
 * 值是输入里的字段名
 */
export interface ToolMeta {
    /** 写一个文件，路径在输入的这个字段里（例如 "path"）：/undo 写之前记下文件，检查、压缩据此知道改了哪些文件 */
    writes?: string;
    /** 执行一条 shell 命令，命令在输入的这个字段里（例如 "command"）：审批按命令判断，/undo 在第一条命令之前给工作区拍快照 */
    shell?: string;
}
/**
 * 给用户看的文字：普通字符串，或者带语义样式的片段，可以嵌套成数组（[dim("·"), " ", name]）。
 * 插件只说"这段是次要的、这段是错误"，怎么画由前端决定：终端界面画成颜色，-p 和别的前端可以只取文字。
 * 字符串里仍可以带 ANSI 颜色（旧的写法），终端界面照常显示，其他前端会去掉
 */
export type Text = string | Span | readonly Text[];
/** Text 里的文字，去掉样式和 ANSI 颜色：只能显示纯文字的地方（聊天渠道、日志）用它 */
export declare function plainText(text: Text | undefined): string;
/** 一段带样式的文字 */
export interface Span {
    text: string;
    style: TextStyle | readonly TextStyle[];
}
/**
 * dim 次要的；bold 强调；ok 成功；warn 警告；error 错误；accent 醒目的另一种（例如标题、名字）；
 * code 命令、路径一类的字面内容；added、removed 差异里加的、删的行
 */
export type TextStyle = "dim" | "bold" | "ok" | "warn" | "error" | "accent" | "code" | "added" | "removed";
/**
 * 状态栏上插件的一段。只给文字时是普通的一段：灰色，窄的时候比较早去掉。
 * tone：语义上的颜色，前端自己决定怎么画（ok 绿、warn 黄、error 红、accent 醒目的另一种颜色）；
 * keep：窄的时候也不去掉（例如当前模式），这时放不下就换成 short
 */
export interface StatusSegment {
    text: string;
    short?: string;
    tone?: "ok" | "warn" | "error" | "accent";
    keep?: boolean;
    /**
     * 语义角色（可选）：前端据此对同类状态做专属展示或折叠顺序，而不按插件 id 硬编码。
     * 常见值：`"mode"`（权限模式，桌面/Web 已有独立控件时可隐藏）、`"compact"`（压缩阈值）、`"cost"`（花费，配合 short 本地化显示）
     */
    role?: string;
}
/** 会话里的一个工具：内核看到的信息，加上注册时给的 meta */
export type SessionTool = ToolInfo & {
    meta?: ToolMeta;
};
/** 进程级和会话级 ctx 共有的部分 */
export interface ScopeContext {
    /** 本插件的 id */
    readonly plugin: string;
    /** 作用域关闭时中止 */
    readonly signal: AbortSignal;
    /** 工作目录 */
    readonly cwd: string;
    /** $JADE_HOME */
    readonly home: string;
    /** 本插件的配置：清单里的默认值 < 用户 config.json < 项目 .jade/config.json，按键合并（第 8 节） */
    readonly config: Readonly<Record<string, unknown>>;
    /** 本插件的密钥：按插件 id 分隔存储，和作用域同生共死（第 8 节） */
    readonly secrets: Secrets;
    /** 取一个声明在 requires 里的服务，没有声明或没有提供者时抛错 */
    require<T extends object>(service: string): T;
    /** 取一个声明在 requires 或 optional 里的服务，没有提供者时返回 undefined */
    service<T extends object>(service: string): T | undefined;
    /** 启动一项后台资源，返回的清理函数在作用域关闭时执行 */
    effect(start: () => Disposer | void | Promise<Disposer | void>): Promise<void>;
    /**
     * 告诉用户一个问题（警告，不是错误）：前端起来之后显示成通知，之前打到 stderr；消息前面加上本插件的 id。
     * 例如注册表遇到重名时跳过后来的那一项并报告，而不是抛错让调用方整个激活失败
     */
    report(message: string): void;
}
/** 服务的调用方，交给按调用方创建的服务实例（ProcessContext.provide） */
export interface Caller {
    /** 调用方插件的 id；核心自己调用时为 "jade" */
    readonly plugin: string;
    /** 调用方插件的层级；核心自己调用时为 "core"。项目层插件给的东西（例如提示词）应当当作不可信 */
    readonly layer: PluginLayer | "core";
    /**
     * 调用方是插件在某个会话里的作用域（session() 里取的服务）时，那个会话的 id；process() 里取的、核心自己调用的没有。
     * 进程级的注册表用它把调用方加的东西只给那个会话（例如 prompts@1.add 的段落只进那个会话的系统提示词）
     */
    readonly session?: string;
    /** 调用方的作用域关闭时中止 */
    readonly signal: AbortSignal;
    /** 调用方的作用域关闭时执行，以提供者的身份执行。注册表用它撤销调用方注册的东西 */
    onDispose(d: Disposer): void;
}
export interface ProcessContext extends ScopeContext {
    /**
     * 提供一个声明在 provides 里的服务。
     * 传对象：所有调用方共用；传函数：每个调用方作用域调用一次，得到这个调用方专用的实例。
     * 注册表应当用函数形式，在 caller.onDispose 里撤销调用方注册的东西，这样调用方关闭、
     * 激活失败或被隔离时，它的注册自动撤销（4.1）
     */
    provide(service: string, impl: object | ((caller: Caller) => object)): void;
}
/** 插件在会话里能做的事（4.3） */
export interface SessionControl {
    readonly id: string;
    /** 本轮完全结束（turn.ended 已落盘、没有在途工具）后执行一次；会话空闲时尽快执行。在 session() 里登记的等会话建好（state() 可用）之后执行 */
    afterTurn(fn: () => void | Promise<void>): void;
    /**
     * 发起一轮。正在跑时排到当前这一轮之后，这一轮跑完时 resolve。
     * 不要在 hook 或工具里 await 它：它要等当前这一轮结束，而当前这一轮在等你。项目层插件不能用（第 7 节）。
     * session() 里也可以调用：排着队，等会话建好（全部插件加入之后）再开始，所以不要在 session() 里 await 它；会话没能打开时 reject。
     *
     * `kind: "approval"` 是对等待人工审批的调用的回答，属于正在跑的这一轮，不排队：内核停下来等审批时交给它，
     * 内核接着跑到再次停下（下一个审批，或这一轮结束）时 resolve。没有在跑的一轮、或没有这个待批的调用时 reject。
     *
     * `join`：见 SendOptions。只有替用户说话的插件（例如 jade/steer 转交前端的话）才该用
     */
    send(input: UserInput, options?: SendOptions): Promise<void>;
    /**
     * 中止正在跑的这一轮（例如用户在别处喊停）；空闲时什么都不做。项目层插件不能用。
     * 在子会话里调用时顶层会话这一轮也中止：用户要停的是整件事
     */
    abort(reason?: string): void;
    /**
     * 会话现在的状态（阶段、消息、还没做完的工具调用、derived）的一份拷贝，和前端的 Session.state 相同。
     * session() 执行期间还没有（会话在全部插件加入之后才建），那时调用会抛错：在 hook、工具、afterTurn、subscribe 的回调里用
     */
    state(): State;
    /** 会话现在的阶段，和 state().phase 相同，但不拷贝整段历史；什么时候能调用同 state() */
    phase(): State["phase"];
    /**
     * 这个会话日志里的全部事件（从存储读，只读；恢复的会话包括恢复之前的）。给要从头重算、或迁移旧会话数据的插件用，
     * 不用自己去读 $JADE_HOME/sessions 下的文件、依赖日志的存放格式。session() 里也能调用。
     * 可选：旧版 jade 没有，调用前先检测
     */
    history?(): Promise<LogEvent[]>;
    /**
     * 订阅运行时的通知（写进日志的事件、流式增量、工具进度、停下来等人工审批的 awaiting），和前端的 Session.subscribe 相同；
     * 返回取消订阅，作用域关闭时自动取消。可以在 session() 里订阅。回调要马上返回：它在内核运行的中途被调用。
     * 例如审批插件用 awaiting 知道有调用在等回答，包括恢复一个上次停在等审批的会话时
     */
    subscribe(fn: (n: RuntimeNotice) => void): () => void;
    /** 这个会话里叫这个名字的工具；没有时 undefined（例如历史里的调用来自一个现在没加载的插件） */
    tool(name: string): SessionTool | undefined;
    /** 子会话的父会话（打开它的那次工具调用）；顶层会话没有。插件可以据此在子会话里少做一些事（例如不预测用户的下一条消息） */
    readonly parent?: SessionRef;
    /** 第几层子会话：顶层会话是 0 */
    readonly depth: number;
    /**
     * 本会话用的模型名（SpawnOptions.model，没给时沿用父会话的）；没有时用 models@1 的当前模型。
     * 插件要知道子会话真正在用哪个模型（告诉模型它是谁、按它的上下文窗口算）时看这个，再用 models@1 的 describe 查
     */
    readonly model?: string;
    /** 本会话还能不能开子会话（层数上限，见 spawn）。不能时开子会话的工具就不必注册了 */
    readonly canSpawn: boolean;
    /**
     * 开一个子会话（子 Agent）：一个真正的会话，日志存盘、记着父会话，所有插件照常加入（审批、/undo、hook、检查都生效）。
     * 只在本会话的工具执行期间用：opts.parent 是那次调用的 ToolContext.parent。子会话不会成为当前会话，
     * 本会话离开（/clear、/resume、退出）时一并结束。层数、同时数量有上限（$JADE_HOME/config.json 的 "jade/core"：
     * maxDepth 默认 1，maxActive 默认 8）：超过层数时抛错；超过数量时，顶层会话开的等前面的结束（opts.signal 中止时不再等，reject），
     * 子会话开的直接抛错（它自己占着名额，等下去可能谁都等不到）。项目层插件不能用
     */
    spawn(opts: SpawnOptions): Promise<ChildSession>;
}
/** ctx.session.spawn 的参数 */
export interface SpawnOptions {
    /** 打开子会话的工具调用：ToolContext.parent，必须属于本会话 */
    parent: SessionRef;
    /** 给用户看的名字，例如任务的描述；子会话弹出对话框时标在标题前面 */
    label?: string;
    /** 子会话里保留哪些工具：返回 true 的保留，不给时保留全部。被去掉的工具对子会话的模型不存在 */
    tools?: (tool: SessionTool) => boolean;
    /** 子会话用的模型；不给时和本会话相同 */
    provider?: Provider;
    /**
     * provider 用的模型名（models@1 的 complete 能用的那种），记在子会话的 SessionControl.model 上，让子会话里的插件知道它用的是哪个模型。
     * 不给时：没给 provider 就沿用本会话的，给了 provider 就当作不知道（插件按 models@1 的当前模型算）
     */
    model?: string;
    /** 给子会话的系统提示词（它的角色和任务的做法），放在核心的委派说明之后、其他插件给的之前 */
    system?: string;
    /** 中止时不再等同时数量的名额（例如这次工具调用的 ToolContext.signal） */
    signal?: AbortSignal;
}
/** 子会话：打开它的插件拿着，用完 close */
export interface ChildSession {
    readonly id: string;
    /** 同 Session.send：这一轮跑完时 resolve */
    send(input: UserInput): Promise<void>;
    readonly state: State;
    subscribe(fn: (n: RuntimeNotice) => void): () => void;
    /** 中止正在跑的这一轮 */
    abort(reason?: string): void;
    /** 结束子会话（写 session.ended），返回给父会话的工具结果用的引用（ToolResult.child）。可以重复调用 */
    close(): Promise<ChildRef>;
}
export interface SessionContext extends ScopeContext {
    readonly session: SessionControl;
    /**
     * 状态栏上这个插件的一段（一行）；undefined 去掉。前端没有状态栏时是 undefined。
     * 状态栏同时显示几个插件的段落时按调用先后排列（4.3）
     */
    readonly status?: (text: string | StatusSegment | undefined) => void;
    /**
     * 输入框上方这个插件的一块，可以多行（例如任务清单），一直显示到换掉或去掉；undefined 去掉。
     * 前端没有这个位置时是 undefined。几个插件都有时按调用先后排列
     */
    readonly panel?: (text: Text | undefined) => void;
    /** 输入框里的草稿：读、追加、整段替换、灰色提示；只有终端界面有 */
    readonly input?: Draft;
    /** 交给内核的部分 */
    readonly kernel: {
        /**
         * 注册工具，返回撤销。session() 里注册的会话一开始就有；session() 返回之后注册、撤销的从下一轮起生效
         * （核心在两轮之间按新的工具表重挂会话，对话不受影响，只是下一次请求的提示缓存失效）。
         * 和已有工具重名时抛错。作用域关闭时它的工具随之去掉
         */
        tool(tool: Tool & {
            meta?: ToolMeta;
        }): () => void;
        /**
         * 进程内的 hook，或进程外插件的 RemoteHookSpec（字段裁剪、超时由内核保证）。
         * 只能在 session() 执行期间注册：关卡和顺序在会话开始时确定
         */
        hook(hook: LocalHookSpec | RemoteHookSpec): void;
    };
}
/** 输入框（4.3）：只在前端有输入框时给插件 */
export interface Draft {
    /** 现在输入框里的文字 */
    text(): string;
    /** 在光标处插入一段文字 */
    insert(text: string): void;
    /** 换掉整段文字，光标移到末尾 */
    set(text: string): void;
    /** 输入框空着时显示的灰色提示，Tab 或 → 接受；undefined 去掉 */
    hint(text: string | undefined): void;
}
/** Session.send、SessionControl.send 的选项 */
export interface SendOptions {
    /**
     * 一条消息（`kind: "message"`）在一轮正在跑时并进这一轮（uncarved 宪法 4.4：先进内核的收件箱，
     * 在下一批工具结果之后交给模型；模型正要结束时接着这一轮），而不是排到这一轮之后。
     * 并进去了的话，消息落盘就 resolve；没有在跑的一轮时和不带它一样。用户在模型工作时说的话用它
     */
    join?: boolean;
}
/** 前端拿到的会话 */
export interface Session {
    readonly id: string;
    readonly state: State;
    /**
     * 发一条输入；正在跑时排队。这一轮跑完时 resolve（之后的 afterTurn 不等）。内核停下来等人工审批时这一轮还没完。
     * `kind: "approval"`（审批的回答）不排队，交给正在等的这一轮。`join` 见 SendOptions
     */
    send(input: UserInput, options?: SendOptions): Promise<void>;
    /** 排队的输入和 afterTurn 全部处理完时 resolve */
    idle(): Promise<void>;
    /** 继续日志里没做完的工作（崩溃、重启后） */
    recover(): Promise<void>;
    /** 中止正在跑的这一轮，包括停下来等人工审批的时候 */
    abort(reason?: unknown): void;
    subscribe(fn: (n: RuntimeNotice) => void): () => void;
    /** 日志里的全部事件（恢复会话时前端用它重新显示对话） */
    history(): Promise<LogEvent[]>;
    /** 这个会话里叫这个名字的工具，同 SessionControl.tool */
    tool(name: string): SessionTool | undefined;
}
export interface OpenOptions {
    /** 恢复这个会话；不写就新建 */
    resume?: string;
    /**
     * 从一个会话复制出一个新会话：新会话的日志是原会话 seq 小于 before 的那些事件，原会话不动（例如回退到某条消息之前）。
     * before 要是一条消息输入（input.received）的 seq，复制出的会话才停在两轮之间。和 resume 不能同时用
     */
    fork?: {
        session: string;
        before: number;
    };
}
/** 会话管理器：新建、恢复、切换（4.2） */
export interface SessionManager {
    readonly current: Session | undefined;
    /** 新建或恢复一个会话，成功后它成为当前会话，旧会话离开（仍可恢复）。失败时旧会话不受影响 */
    open(opts?: OpenOptions): Promise<Session>;
    /**
     * 当前会话离开（仍可恢复）。
     * start 开的会话也在这时离开
     */
    close(): Promise<void>;
    /**
     * 新建或恢复一个会话，和当前会话、其他 start 开的会话同时存在：不成为当前会话，不换掉谁。
     * 给一个进程同时跑多个会话的前端用（例如无头的 jade/serve）。用完调用它的 close（离开，仍可恢复）。
     * 只有核心交给前端的会话管理器有；前端转交给命令等的包装可以没有
     */
    start?(opts?: OpenOptions): Promise<StartedSession>;
    /**
     * 读一个会话的日志，只读，不打开它（例如桌面版显示子 Agent 的对话，包括已经结束的）；没有这个会话时是空的。
     * 只有核心交给前端的会话管理器有
     */
    history?(session: string): Promise<LogEvent[]>;
    /**
     * 删掉这些会话（日志，连同它们的子 Agent 的会话），删了就恢复不了；返回删掉的会话 ID。
     * 开着的（这个进程里、别的 jade 里）不删，不在返回值里。只有核心交给前端的会话管理器有
     */
    delete?(sessions: readonly string[]): Promise<string[]>;
    /** delete 现在能不能用（会话存在插件给的存储里时不能，调了会报错）；没有这个方法时看 delete 在不在 */
    canDelete?(): boolean;
}
/** start 开的会话 */
export interface StartedSession extends Session {
    /** 离开（仍可恢复）：中止正在跑的工作，关闭插件的会话作用域。重复调用返回同一个 Promise */
    close(): Promise<void>;
}
/** frontend@1：核心启动后把控制权交给它，返回进程的退出码 */
export interface Frontend {
    /**
     * `safe` 为 true 表示这个进程是 `jade --safe` 起的：只有自带插件。前端再起子进程（例如 jade/webui 起 jade --desktop）时
     * 要把 `--safe` 传下去，否则子进程会加载用户层、项目层的插件
     */
    run(opts: {
        argv: readonly string[];
        sessions: SessionManager;
        signal: AbortSignal;
        safe?: boolean;
    }): Promise<number | void>;
}
/**
 * cli@1：插件注册的 `jade <子命令>`，由核心提供（不是插件，见 3.4）。
 * 命令行的第一个参数是注册过的名字时，核心启动宿主后把剩下的参数交给它，不进前端。
 * 核心自己的子命令（plugins、update、help……）不能注册
 */
export interface Cli {
    /** 注册一条子命令，返回撤销函数。名字不合法或保留时抛错；已被占用时跳过并报告（同 commands@1） */
    register(command: CliCommand): () => void;
}
export interface CliCommand {
    /** jade <name> …：小写字母、数字和 - */
    name: string;
    /**
     * argv 是 name 之后的参数。返回的文字打印到 stdout，退出码 0；
     * 用法错误或失败时抛错，核心把消息打印到 stderr，退出码 2。log 写到 stderr（进度之类）
     */
    run(argv: readonly string[], ctx: {
        log(text: string): void;
        signal: AbortSignal;
    }): string | void | Promise<string | void>;
}
/**
 * jade@1：核心自己的诊断信息，由核心提供（不是插件，见 3.4）。只读；`/plugins` 用它，
 * 和救援 CLI `jade plugins list` 看的是同一份状态
 */
export interface Jade {
    /** 这次启动里每个插件的状态和原因，包括读不出清单的目录 */
    plugins(): PluginStatus[];
    /** 服务名 → 提供者 id（含核心自己的 jade@1） */
    services(): {
        service: string;
        provider: string;
    }[];
    /**
     * 经膜调用一个插件自己提供的服务（web.md 6.3 的 `plugin/call`）。
     * 只允许前端插件（带 `client`、非项目层）调用；只放行 `plugin` 自己提供（`provides`）且非项目层的服务，
     * `shell@1`/`approval@1`/`frontend@1`/`ui@1`/`provider@1` 不放行；方法必须在目标插件清单的
     * `exposes[service]` 白名单里，且是服务对象自身的函数属性（拒绝原型方法和 getter）
     */
    call?(plugin: string, service: string, method: string, args?: readonly unknown[]): Promise<unknown>;
    /**
     * 订阅一个插件自己提供的服务推送的事件（decoupling.md 4.2 的 `plugin/event`）。检查同 `call`，方法固定是
     * `subscribe`，也要在 `exposes[service]` 里：服务的 `subscribe(fn)` 每调用一次 `fn(data)`，`listener` 收到同一个 `data`
     * （要能 JSON 序列化才能送到浏览器）。返回取消订阅的函数；调用方的作用域关闭时也自动取消
     */
    subscribe?(plugin: string, service: string, listener: (data: unknown) => void): Promise<() => void>;
    /**
     * 读一个会话的日志，只读，不打开它（decoupling.md 4.2：jade/trace 的轨迹、jade/undo 的 diff 审阅用它读别的会话，
     * 包括已经结束的子 Agent 会话）。`from` 给了时只要 seq 不小于它的事件（增量读）。没有这个会话时是空的。
     * 项目层插件不能用（reject）；读得到全部会话，用的插件自己负责不把内容送到不该去的地方
     */
    history?(session: string, from?: number): Promise<LogEvent[]>;
}
/** 一个插件在这次启动里的状态（和 PluginState 一致，这里不 import 宿主） */
export interface PluginStatus {
    id?: string;
    version?: string;
    layer: PluginLayer;
    dir: string;
    state: "active" | "disabled" | "duplicate" | "incompatible" | "replaced" | "conflict" | "skipped" | "broken" | "failed" | "untrusted" | "quarantined";
    reason?: string;
    /** 清单里声明的浏览器模块（相对插件目录） */
    client?: string;
    /** 清单里声明的浏览器页元数据（支持首屏不加载 client.js） */
    clientPages?: ClientPageManifest[];
    /** 清单里声明代替的插件 id（浏览器插槽同层裁决用） */
    replaces?: string[];
}
/**
 * trust@1：用户确认过的东西（项目里的检查命令、MCP 服务……），由核心提供（不是插件，见 3.4）。
 * hash 由调用方算（把要确认的内容都算进去，内容一变就要重新确认）；按插件分开存，别的插件的确认查不到。
 * 存在 $JADE_HOME/state/confirmed.json
 */
export interface Trust {
    /** 用户确认过这一项 */
    has(hash: string): Promise<boolean>;
    /** 记下用户确认了这一项；where 是给人看的位置（目录、文件） */
    add(hash: string, where: string): Promise<void>;
}
/**
 * sources@1：核心自己的下载器，由核心提供（不是插件，见 3.4）。`jade plugins add` 用的就是它；
 * 插件要从 git、npm 或本地目录装东西（例如 jade/skills 装 skill）时用同一份，不用自己再写一遍。
 * 只下载，不执行下载下来的任何代码，也不装依赖
 */
export interface Sources {
    /** 识别一个来源的写法（本地目录、npm 包、git 仓库，见 5.4）；相对路径按 cwd 解析。不下载 */
    parse(text: string, cwd: string): Promise<PluginSourceSpec>;
    /** 把来源下载到 staging 目录，返回 staging 里来源的根目录；git 来源同时返回提交。清理 staging 是调用方的事 */
    fetch(source: PluginSourceSpec, staging: string, log?: (text: string) => void): Promise<{
        root: string;
        commit?: string;
    }>;
    /** 目录内容的哈希（不算 node_modules、.git 和 lock 文件）：记下来，以后判断装好的东西有没有被手动改过 */
    hash(dir: string): Promise<string>;
}
export type SourceKind = "git" | "npm" | "local";
/** 识别出来的一个来源（Sources.parse） */
export interface PluginSourceSpec {
    kind: SourceKind;
    /** git：仓库地址；npm：交给包管理器的写法；local：绝对路径 */
    location: string;
    /** git 的分支、tag 或提交 */
    ref?: string;
    /** 用户写的原文，记进安装记录 */
    spec: string;
}
export type UpdateChannel = "stable" | "prerelease";
export interface UpdateAttempt {
    version: string;
    at: number;
    ok: boolean;
}
/** 更新日志和最近一次完成的安装记录；路径由核心提供，前端不读任意文件 */
export interface UpdateStatus {
    busy: boolean;
    checkedAt?: number;
    attempt?: UpdateAttempt;
    logPath: string;
}
export interface UpdateLog extends UpdateStatus {
    lines: string[];
    truncated: boolean;
}
/**
 * update@1：jade 本身的版本和升级，由核心提供（不是插件，见 3.4）。和 `jade update` 是同一套代码；
 * 启动时要不要查、查到了怎么告诉用户是插件的事（jade/update）
 */
export interface Updater {
    /** 正在运行的 jade 的版本 */
    readonly version: string;
    /** jade 是怎么装的；dev 是仓库里的开发版或 npm link，不能自动升级 */
    readonly install: Install["kind"];
    /** 有比当前更新的版本时返回它的版本号。默认每 6 小时最多查一次；force 立即联网检查，失败时抛错 */
    newer(force?: boolean, channel?: UpdateChannel): Promise<string | undefined>;
    /** 用户有没有用环境变量关掉自动升级（JADE_AUTO_UPDATE、JADE_UPDATE_CHECK） */
    autoEnabled(): boolean;
    /** 在后台把 jade 升级到指定的确切版本，下次启动生效；force 跳过最近失败版本的自动重试冷却 */
    upgrade(latest: string, force?: boolean): Promise<AutoUpdateResult>;
    /** 安装锁、这个通道（默认 stable）的上次检查时间和最近一次完成记录 */
    status(channel?: UpdateChannel): Promise<UpdateStatus>;
    /** 安全读取更新日志末尾；不接收调用方给出的路径 */
    log(lines?: number): Promise<UpdateLog>;
}
export type Install = {
    kind: "npm" | "bun" | "pnpm" | "yarn";
    dir: string;
} | {
    kind: "dev";
    dir: string;
};
export type AutoUpdateResult = 
/** 装好了，下次启动生效 */
{
    status: "installed";
}
/** 别的 jade 正在升级，或者这个版本不久前刚失败过：这次不试 */
 | {
    status: "skipped";
    why: "busy" | "failed-recently" | "unsupported" | "installed";
} | {
    status: "failed";
    log: string;
};
/** ui@1：前端提供的和用户打交道的方式。每个前端都提供它，形状由 jade 定义 */
export interface UI {
    /** 能不能向用户提问。不能时 select 总是返回 undefined */
    readonly interactive: boolean;
    /** 告诉用户一件事 */
    notify(message: string, level?: "info" | "warning" | "error"): void;
    /**
     * 告诉用户一件之后还会变的事（例如重试的倒计时、第几次重试），返回原地改写它的句柄。
     * 前端现在做不到（纯文本输出、界面还没起来）时返回 undefined，调用方改用 notify。不能改写的前端没有这个方法
     */
    notice?(message: string, level?: "info" | "warning" | "error"): Notice | undefined;
    /** 请用户从选项里选一个，返回选中项的 value；不能提问、用户取消或 signal 中止时返回 undefined */
    select<T extends string>(request: SelectRequest<T>, signal?: AbortSignal): Promise<T | undefined>;
    /** 请用户输入一行；不能提问、用户取消或 signal 中止时返回 undefined */
    input(request: InputRequest, signal?: AbortSignal): Promise<string | undefined>;
    /**
     * 一次问用户几个问题（ask_user）：前端把它们放在一起显示，每个问题选一个选项或者自己写回答，最后一起交。
     * 返回每个问题的回答（选项的 label 或用户写的文字）；用户跳过、不能提问或 signal 中止时返回 undefined。
     * 做不到放在一起问的前端没有这个方法，调用方改用 select、input 一个个问
     */
    ask?(request: AskRequest, signal?: AbortSignal): Promise<string[] | undefined>;
    /**
     * 把文字放进用户的系统剪贴板；交给终端了返回 true，这个前端现在做不到返回 false。
     * 没有剪贴板的前端（例如 -p）没有这个方法
     */
    copy?(text: string): boolean;
    /**
     * 把终端让出来给另一个程序用（例如 $EDITOR）：前端停止画界面、不再读键盘，把终端恢复成普通状态，然后执行 fn；
     * fn 结束（或抛错）后前端重新接管、重画界面，返回 fn 的结果。期间会话照常运行，输出在重新接管后显示。
     * 在 fn 里启动的程序用 stdio: "inherit"。不占着终端的前端没有这个方法
     */
    suspend?<T>(fn: () => T | Promise<T>): Promise<T>;
    /**
     * 某个插件在一个会话里的界面（4.3）：状态栏上它的一段、输入框。
     * 核心为每个加入会话的插件调用一次；不能显示时返回 undefined。插件的作用域关闭时核心调用 dispose
     */
    session?(request: SessionRequest): SessionUI | undefined;
    /**
     * 登记一件在后台进行的事（子 Agent、后台命令）：前端在状态栏上显示还有几件在运行，
     * 用户能打开列表看每一件的输出、停掉它。返回更新它的句柄，用完调用 dispose。不能显示的前端没有这个方法
     */
    job?(request: JobRequest): Job;
    /**
     * 屏幕要被截图、操作时（use_computer）把前端自己的窗口排除在截图之外：resolve 时它已经不出现在截图里了（或者前端做不到、没开这个设置），
     * 调用返回的函数恢复。几个调用方同时要时都恢复了才恢复。屏幕上没有自己窗口的前端（终端）没有这个方法
     */
    conceal?(): Promise<() => void>;
}
/** UI.job 的参数 */
export interface JobRequest {
    /** 属于哪个会话：前端只列出正在显示的那个会话的 */
    session: string;
    /** 种类，状态栏按它计数，例如 "agent"、"shell" */
    kind: string;
    /** 列表里的一行，例如子 Agent 的标签、命令的第一行 */
    title: string;
    /** 用户要停掉它时调用；没有时不能停 */
    stop?(): void;
}
/** UI.job 登记的一件事 */
export interface Job {
    /**
     * 追加输出；前端只留末尾一段。detail 是挂在这段最后一行上的完整内容（例如工具的全部输出），
     * 前端默认收起，用户点那一行展开
     */
    append(text: Text, detail?: Text): void;
    /** 一行状态，例如正在做什么、退出码；done 为 true 时不再算作在运行（仍在列表里，直到 dispose） */
    status(text: string, done?: boolean): void;
    /** 从列表里去掉 */
    dispose(): void;
}
/** UI.notice 显示的一条提示 */
export interface Notice {
    /** 把这条提示改成新的内容和级别 */
    update(message: string, level?: "info" | "warning" | "error"): void;
}
/** UI.session 的参数：会话 id 和调用它的插件 */
export interface SessionRequest {
    session: string;
    plugin: string;
}
/** 一个插件在一个会话里的界面；每个插件一份，所以状态栏的段落不用 key */
export interface SessionUI {
    /** 状态栏上这个插件的一段（一行）；undefined 去掉 */
    status(text: string | StatusSegment | undefined): void;
    /** 输入框上方这个插件的一块（可以多行）；undefined 去掉。没有这个位置的前端没有 */
    panel?(text: Text | undefined): void;
    /** 输入框；没有输入框的前端（例如 -p）没有 */
    readonly draft?: Draft;
    /** 去掉这个插件在这个会话里留下的一切（状态栏的段落、输入框上方的一块、输入框的提示） */
    dispose(): void;
}
export interface InputRequest {
    title: string;
    initial?: string;
    placeholder?: string;
    /** 输入的内容不显示（密钥） */
    mask?: boolean;
}
export interface SelectRequest<T extends string> {
    title: string;
    /** 选项上方的详细内容，例如要执行的命令、要改的文件 */
    detail?: Text;
    /**
     * group：分组的标题，相邻的、group 相同的选项显示在同一个标题下；不认识分组的前端忽略它。
     * current：现在用着的那一项，前端醒目地标出来，打开时选中它
     */
    options: {
        label: string;
        value: T; /** 选项后面的灰色说明 */
        hint?: string;
        group?: string;
        current?: boolean;
    }[];
}
/** UI.ask 的参数 */
export interface AskRequest {
    questions: AskQuestion[];
    /** 谁在问，例如子 Agent 的标签；前端标在问题上方 */
    from?: string;
}
export interface AskQuestion {
    /** 完整的问题 */
    question: string;
    /** 很短的标签（几个字），几个问题时当作它的标题；没有时前端用序号 */
    header?: string;
    /** 建议的回答；用户也可以不选、自己写 */
    options: {
        label: string; /** 选它意味着什么 */
        description?: string;
    }[];
}
export interface PluginModule {
    /** 进程级：提供服务、向其他插件的注册服务注册东西。只做注册，不在这里直接启动后台资源 */
    process?(ctx: ProcessContext): void | Promise<void>;
    /** 会话级：每个会话调用一次，注册工具和内核 hook。会话关闭（换会话、退出）时作用域关闭 */
    session?(ctx: SessionContext): void | Promise<void>;
}
export declare function definePlugin<T extends PluginModule>(module: T): T;
```

## mentions.d.ts

```ts
/**
 * @deprecated 已随界面迁到 `apps/jade/webui/src/mentions.ts` 和 `apps/jade/plugins/tui/mentions.ts`（web.md 第 7 节）。
 * `@uncarved/jade-api/frontend` 的重导出为 1.x 兼容保留，将在 2.0 删除。
 */
/** 光标正在输入的补全：触发字符、它的下标和已经输入的部分；不在补全里时返回 undefined。triggers 是登记了的触发字符 */
export declare function mentionAt(value: string, cursor: number, triggers: readonly string[]): {
    trigger: string;
    start: number;
    query: string;
} | undefined;
/**
 * 输入的是 ../、./、~/、/ 或盘符开头的路径时，最后一个 / 之前的部分（含 /，反斜杠换成 /）：候选改成现列这个目录下一层。
 * 预先列好的候选只有工作目录里的相对路径，这些路径在里面找不到。其他情况返回 undefined
 */
export declare function mentionDir(query: string): string | undefined;
/** 补全后的文本：触发字符加候选，含空白的加引号 */
export declare const mentionText: (trigger: string, p: string) => string;
/**
 * 给候选路径排序的函数：文件名以 query 开头的最前，其次文件名包含、路径包含，
 * 最后是按顺序出现 query 每个字符的模糊匹配；同一档里短的在前。
 * 它记着上一次的结果（这个包不带模块级的状态，所以缓存在返回的函数里）：每个输入框用自己的一个
 */
export declare function createPathRanker(): (paths: string[], query: string, limit: number) => string[];
```

## rpc.d.ts

```ts
export interface RpcError {
    code: number;
    message: string;
    data?: unknown;
}
/**
 * 收到的请求或通知的处理函数。signal 在对方发来 $/cancel 或连接关闭时中止。
 * 抛出的错误带着整数 code（例如 RpcFailure）时用它作为错误码，否则是 -32000
 */
export type RpcHandler = (method: string, params: unknown, signal: AbortSignal) => unknown;
export interface RpcOptions {
    /** 对方发来 $/cancel 时，交给处理函数的 signal 的中止原因里的说法，例如 "cancelled by the plugin" */
    cancelled?: string;
}
/** 处理函数抛出它，对方收到的错误就带着这个错误码 */
export declare class RpcFailure extends Error {
    readonly code: number;
    readonly data: unknown;
    constructor(code: number, message: string, data?: unknown);
}
export declare class Rpc {
    #private;
    /** 对方发来的不是协议消息的行 */
    onGarbage: ((line: string) => void) | undefined;
    constructor(write: (line: string) => void, handle: RpcHandler, options?: RpcOptions);
    /** 喂进对方发来的文本（已按 UTF-8 解码） */
    feed(chunk: string): void;
    /** 发请求；signal 中止时发 $/cancel，并以 signal.reason 拒绝 */
    request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown>;
    notify(method: string, params: unknown): void;
    /** 连接断了：在途的请求全部以 reason 拒绝，对方的请求全部中止 */
    close(reason: Error): void;
}
/** 对方返回的错误 */
export declare class RemoteError extends Error {
    readonly code: number;
    readonly data: unknown;
    constructor(e: RpcError);
}
```

## services.d.ts

```ts
/**
 * @deprecated 已拆到各内置插件自己的 `types.ts`（web.md 第 7 节）：请改为
 * `import type { ... } from "@uncarved/jade/plugins/<plugin>/types"`。
 * 本子路径为 1.x 兼容保留（不再新增字段），将在 2.0 删除。
 */
import type { Block, ContentSource, GatedToolCall, ModelRequest, ModelResponse, Tool } from "uncarved";
import type { SelectRequest, SessionManager, Text, UI } from "./index.ts";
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
     * 前端在这些情况下可以向用户提起这条命令，值是一句说明（2026-12-16 加）。前端只认识情况，不认识命令的名字（原则 1），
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
export type CommandResult = Text | {
    prompt: string;
} | void | undefined;
/** 前端执行命令时给的上下文 */
export interface CommandContext {
    /** 用户中断（esc）或退出时中止 */
    signal: AbortSignal;
    ui: UI;
    /** 当前会话、新建、恢复（/clear、/resume 用它） */
    sessions: SessionManager;
    /** 在对话里显示一段文字（Text：可以带语义样式）。details：折叠起来的完整内容，终端界面里点击或 ctrl+o 展开，其他前端可以不显示 */
    print(text: Text, opts?: {
        details?: Text;
    }): void;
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
    /** 注册一条命令，返回撤销函数。名字不合法时抛错；已被占用时先注册的留下，这一条跳过并报告给用户（返回的撤销函数什么也不做） */
    register(command: Command): () => void;
    /** 按名字找（不分大小写） */
    get(name: string): CommandEntry | undefined;
    /** 全部命令，按名字排序 */
    list(): {
        name: string;
        args?: string;
        description?: string;
        instant?: boolean;
        prefix?: string;
        prefixHint?: string;
        suggest?: Command["suggest"];
        plugin: string;
    }[];
    /** 用这个简写字符的命令 */
    byPrefix(prefix: string): CommandEntry | undefined;
}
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
    list(): {
        completion: Completion;
        plugin: string;
    }[];
}
export interface Key {
    /** 见 KEY_SPEC，不分大小写 */
    key: string;
    /** /help 里显示 */
    description?: string;
    /** 按下时调用；出错时前端显示警告。上一次还没执行完时再按，会再调用一次 */
    run(ctx: {
        key: string;
        signal: AbortSignal;
    }): void | Promise<void>;
}
export interface Keys {
    /** 注册一个键，返回撤销函数。键不合法或是保留键时抛错；已被占用时跳过并报告（同 Commands.register） */
    register(key: Key): () => void;
    /** 前端按下一个自己不用的键时查找；找到了由前端执行 run，出错时显示警告 */
    get(key: string): {
        key: Key;
        plugin: string;
    } | undefined;
    list(): {
        key: string;
        description?: string;
        plugin: string;
    }[];
}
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
    progress?(update: unknown, call: {
        toolUseId: string;
        summary(tool: string, input: unknown): string;
    }): Text | undefined;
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
    result?(r: {
        toolUseId: string;
        input: unknown;
        text: string;
        isError: boolean;
        before?: unknown;
    }): {
        line?: Text | null;
        details?: Text;
        card?: CardBlock[];
    } | null | undefined;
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
    render(data: unknown): {
        line: Text;
        details?: Text;
        card?: CardBlock[];
    } | undefined;
}
/** 一个改了的文件：卡片里的文件列表、桌面版"这一轮改了哪些文件" */
export interface FileChange {
    path: string;
    status: "added" | "modified" | "deleted";
    added: number;
    removed: number;
}
/**
 * 桌面版卡片里的一块（docs/design/desktop.md 4.3）。外壳只认这几种，每种有固定的画法；
 * 不认识的 type 当 text 画，所以以后加种类不用改协议。路径用工作目录里的相对路径（正斜杠），其余用绝对路径
 */
export type CardBlock = 
/** 带样式的文字，退路 */
{
    type: "text";
    text: Text;
} | {
    type: "markdown";
    text: string;
}
/** 代码：高亮、行号从 startLine 开始（默认 1） */
 | {
    type: "code";
    lang?: string;
    path?: string;
    text: string;
    startLine?: number;
}
/** unified diff 的各段（"@@ … @@" 开头，不带 ---/+++ 文件头） */
 | {
    type: "diff";
    path: string;
    added: number;
    removed: number;
    patch: string;
}
/** 命令的输出，等宽显示；ANSI 颜色由 jade 这一侧去掉 */
 | {
    type: "terminal";
    command?: string;
    output: string;
    exitCode?: number;
}
/** ref 是缩略图的 data URL（最长边 256 px） */
 | {
    type: "image";
    ref: string;
    width?: number;
    height?: number;
    alt?: string;
} | {
    type: "files";
    files: FileChange[];
} | {
    type: "table";
    columns: string[];
    rows: Text[][];
}
/**
 * 用户对一组问题的回答（ask_user）：桌面版画成用户那一边的气泡，问题淡色、回答在下面；没有 answer 的是跳过了。
 * text 是同样内容的纯文字，不认识这一种的前端画它
 */
 | {
    type: "answers";
    text: string;
    answers: {
        question: string;
        header?: string;
        answer?: string;
    }[];
};
export interface Renderers {
    /** 为一个工具登记显示方式，返回撤销函数。同一个工具已有登记时跳过并报告（同 Commands.register） */
    tool(renderer: ToolRenderer): () => void;
    /** 为自己的一种事件登记显示方式，返回撤销函数 */
    event(renderer: EventRenderer): () => void;
    /** 前端查找 */
    forTool(tool: string): {
        renderer: ToolRenderer;
        plugin: string;
    } | undefined;
    /** 前端按完整的事件类型（"<插件 id>/<event>"）查找 */
    forEvent(type: string): {
        renderer: EventRenderer;
        plugin: string;
    } | undefined;
}
/** models@1 的 catalog() 里的一个服务 */
export interface ModelGroup {
    /** 服务的名字：用户起的，否则类型和主机名（/model 里分组的标题） */
    name: string;
    models: {
        name: string;
        current?: true;
        efforts?: string[];
        effort?: string;
        defaultEffort?: string;
    }[];
}
/** models@1 的 services() 里一个保存过的服务（桌面版设置里的"模型"页）；密钥不给出，只说有没有 */
export interface ModelService {
    /** 服务的类型、地址、密钥没变时不变；改了之后是新的 id */
    id: string;
    /** 用户起的名字 */
    name?: string;
    /** 分组的标题：name，否则类型和主机名（同 ModelGroup.name） */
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
    name?: string;
    kind: ModelService["kind"];
    baseURL?: string;
    /** 不给时沿用保存过的密钥；空字符串删掉 */
    apiKey?: string;
    /** price 不给时沿用保存过的单价，null 删掉 */
    models: (Omit<ModelServiceModel, "current" | "price"> & {
        price?: ModelPrice | null;
    })[];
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
        /** 每次回复的输出上限（JADE_MAX_TOKENS，含 .env 里的）；不设或写错时没有，用服务的默认值 */
        maxTokens?: number;
        /** 设了的思考力度（JADE_EFFORT）；没设时没有 */
        effort?: string;
    } | undefined;
    /**
     * 完成一次请求，带重试和限速。默认用当前配置的模型（限速和会话共用），给了 session 时用那个会话用的模型（一轮进行中是这一轮在用的，和 current(session) 一样）；
     * model 是 /model 保存过的模型名（$JADE_HOME/models.json），用它和它自己的设置；
     * 没保存过时当作当前服务上的模型名（list() 里的那些），用这个服务的默认设置
     */
    complete(request: ModelRequest, options: {
        signal: AbortSignal;
        onDelta?: (delta: import("uncarved").Delta) => void;
        model?: string;
        /** 没给 model 时用这个会话（会话 id）用的模型 */
        session?: string;
        /** 请求开始等待时调用：在限速里排队、等前面的请求结束，或者失败后等着重试。可能马上就接着 onSend */
        onWait?: () => void;
        /** 请求真正发出时调用（每次重试都调一次）：调用方的超时可以从这里算起，不算排队和等重试的时间 */
        onSend?: () => void;
        /** 失败后最多重试几次，不设时用默认的（9 次）；0 表示失败了直接报错，不重试也不提示重试 */
        retries?: number;
    }): Promise<ModelResponse>;
    /**
     * complete 的 model 用这个名字时实际是什么样的模型（和 current() 同样的信息）；找不到时 undefined。
     * 按 complete 选模型的规则：/model 保存过的优先，其次是当前服务上的这个名字
     */
    describe?(model: string): ReturnType<Models["current"]>;
    /** 服务提供的模型列表；不支持或出错时为空 */
    list(): Promise<string[]>;
    /** 给这个名字的模型填过的单价在 at 这一刻是多少（当前服务上的优先）；没填时 undefined */
    price?(model: string, at: Date): Price | undefined;
    /** /model 保存过的模型名（complete 的 model 能用的那些），最近用过的在前 */
    saved?(): Promise<string[]>;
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
     * 保存一个服务（新加或者改），返回它的 id。改的是正在用的服务时 .env 跟着改（模型删掉了就换成它的第一个）；
     * 还没配置任何模型时换成它的第一个模型。内容不对时抛出，什么都不改
     */
    saveService?(edit: ModelServiceEdit): Promise<string>;
    /** 删掉一个保存过的服务和它的密钥；正在用的服务不能删 */
    deleteService?(id: string): Promise<void>;
    /** 问服务要它的模型列表（密钥不给时用 id 那个服务保存过的）；取不到时抛出原因 */
    fetchModelList?(service: Pick<ModelServiceEdit, "id" | "kind" | "baseURL" | "apiKey">): Promise<string[]>;
    /** 同 fetchModelList，每个模型带上服务在列表里写了的上下文窗口、输出上限（1.14） */
    listService?(service: Pick<ModelServiceEdit, "id" | "kind" | "baseURL" | "apiKey">): Promise<FetchedModel[]>;
    /** 配置换了（/model）、某个会话换了模型时调用，返回取消订阅。前端用它更新状态栏（按会话重新取 current） */
    subscribe?(fn: () => void): () => void;
}
/** jade/approval 的权限模式 */
export type ApprovalMode = "ask" | "auto" | "plan" | "readonly" | "yolo";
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
}
/** 审批的回答：允许一次、本会话里总是允许、在这个工作目录里以后都允许、拒绝 */
export type Answer = "once" | "always" | "forever" | "deny";
export type Approver = (request: SelectRequest<Answer>, signal: AbortSignal) => Promise<Answer | undefined>;
/** modes@1 */
export interface Modes {
    current(): string;
    list(): {
        name: string;
        description: string;
    }[];
    /** 换模式，从下一个工具调用起生效 */
    set(mode: string): void;
    /** 换到轮换顺序里的下一个 */
    cycle(): string;
    /** 模式变化时调用，返回取消订阅的函数；调用方关闭时自动取消 */
    subscribe(fn: (mode: string) => void): () => void;
}
/** prompts@1 */
export interface Prompts {
    /**
     * 往系统提示词里加一段，排在主体、环境信息和指令文件之后，返回撤销函数；调用方的作用域关闭时自动撤销。
     * 在 session() 里取的 prompts@1 加的段落只进那个会话的系统提示词，process() 里取的进所有会话的：
     * 同时开着的会话（主会话和子 Agent）互不影响，一个会话关闭不会改掉别的会话的提示词（否则提示缓存从系统提示词起全部失效）。
     * stable（默认 true）的段落排在 volatile 的前面：会变的段落放在后面，前面的才能命中提示缓存。
     * 项目层插件加的段落标为不可信；untrusted 为 true 时也标为不可信（内容来自外部，例如 MCP 服务的说明、仓库里的 skill）
     */
    add(section: {
        text: string;
        stable?: boolean;
        untrusted?: boolean;
    }): () => void;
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
}
/** 一份指令文件（Prompts.instructions） */
export interface PromptInstructions {
    /** 带标题的全文，可以直接作为系统提示词的一段 */
    text: string;
    trust: "trusted" | "untrusted";
    /** 出处：配置层、路径、内容哈希 */
    source: ContentSource;
}
/** compact@1 */
export interface Compact {
    /** 历史超过这么多 token 时自动压缩（界面显示用） */
    threshold(): number;
}
/** 每百万 token 的单价；cacheRead、cacheWrite 没有时按 input 算 */
export interface Price {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    /** 货币代码，例如 "USD"、"CNY"；没有时是 "USD" */
    currency?: string;
}
/** cost@1 */
export interface Cost {
    /**
     * 这个模型在 at（默认现在）的单价：先看 models@1.price（/model 里给模型填的，可以分时段），
     * 再看配置里的（名字完全相同的，否则最长的前缀）；都没有时 undefined
     */
    price(model: string, at?: Date): Price | undefined;
}
export interface SessionSummary {
    id: string;
    cwd: string;
    /** 标题：用户起的名字，否则模型起的，否则第一条消息的开头 */
    title: string;
    /** 标题是谁起的（1.14）：user 是用户改的名字，model 是模型总结的；没有时是第一条消息的开头 */
    titledBy?: "user" | "model";
    /** 最近一次使用的时间（ISO） */
    at: string;
}
/** sessions@1 */
export interface SessionIndex {
    /** cwd 里的会话，最近用过的在前（jade --continue 取第一个） */
    list(cwd: string): Promise<SessionSummary[]>;
    /** 全部目录的会话，按目录分组：最近用过的目录在前，每组里最近用过的会话在前（桌面版的侧栏） */
    all?(): Promise<{
        cwd: string;
        sessions: SessionSummary[];
    }[]>;
    /**
     * 给会话改名（1.14），不改它最近使用的时间。空字符串去掉用户起的名字，回到模型起的或第一条消息的开头。
     * 还没进索引的会话（没发过消息）也可以，发了第一条消息后生效。
     * by: "model" 是插件让模型总结的标题（jade/titles）：排在用户起的名字后面，用户起过名字时不写；空的不算
     */
    rename?(id: string, title: string, opts?: {
        by?: "user" | "model";
    }): Promise<void>;
    /** 某个会话的标题变了（改名、模型起了名字）时调用，返回取消订阅（1.14） */
    subscribe?(fn: (id: string) => void): () => void;
}
export interface RunResult {
    /** 超时被杀掉时为 null */
    code: number | null;
    /** stdout 和 stderr 合在一起，超长时保留首尾 */
    output: string;
    timedOut: boolean;
}
/** onOutput：输出一到就调用（stdout、stderr 各自按到达的顺序，一次可能是半行或好几行） */
export type RunCommand = (command: string, opts: {
    cwd?: string;
    timeoutMs: number;
    signal?: AbortSignal;
    onOutput?: (text: string) => void;
}) => Promise<RunResult>;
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
    read(data: Uint8Array, opts: {
        pages?: string;
        name: string;
        origin: Block["origin"];
        model?: string;
        session?: string;
        signal?: AbortSignal;
    }): Promise<{
        content: Block[] | string;
        isError?: boolean;
    }>;
    /** 页数、标题、开头 previewChars 个字符的文字（最多看前 20 页）；读不了时返回原因。signal 停了时抛出 */
    overview(data: Uint8Array, previewChars?: number, signal?: AbortSignal): Promise<{
        pages: number;
        title?: string;
        preview: string;
    } | string>;
}
/** undo@1：替用户改工作区的操作（例如 /sh 执行的命令）也能用 /undo 撤销 */
export interface Undo {
    /**
     * 执行 fn，前后各给工作区拍一张快照，记成会话 session 里单独的一步：/undo 撤销它改了的文件（比它之后的先撤销）。
     * label 在对话框和结果里显示，例如 "$ npm install"。拍不了快照时（不在 git 仓库里、配置关掉了）只执行 fn
     */
    track<T>(session: string, label: string, fn: () => Promise<T>): Promise<T>;
    /**
     * 这些工具调用（一轮里的全部调用，子 Agent 的改动算在开它的那次调用里）改了的文件，路径是工作目录里的相对路径（正斜杠）。
     * 写文件的工具按它们执行前后的内容算；shell 命令改的按这一轮的工作区快照算（只在 git 仓库里有）。
     * snapshot：这一轮拍到了工作区快照，命令改的文件在 files 里；没有时命令改的不在里面
     */
    changes?(session: string, toolUseIds: readonly string[]): Promise<{
        files: FileChange[];
        snapshot: boolean;
    }>;
    /** changes 给出的一个文件（file 是那里的 path）这一轮开始前和结束后的内容；null 是不存在。不是这一轮改的文件时 undefined */
    diff?(session: string, toolUseIds: readonly string[], file: string): Promise<{
        before: string | null;
        after: string | null;
    } | undefined>;
    /**
     * 一次写文件的工具调用（会话 session 里的 toolUseId）写的文件（工作目录里的相对路径，正斜杠）和它写之前、之后的内容；null 是不存在。
     * 不是写文件的调用、没有快照、没改内容或算不出写之后的内容时 undefined。桌面版给恢复的会话里写文件的卡片补 diff
     */
    written?(session: string, toolUseId: string): Promise<{
        path: string;
        before: string | null;
        after: string | null;
    } | undefined>;
}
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
    register(tool: Tool, opts?: {
        when?: () => boolean;
    }): () => void;
    /**
     * 现在登记着的工具，同名的取最后登记的。使用方自己筛选、自己把关：这些工具在它的 Agent 里执行时没有主会话的关卡守着，
     * 工具声明的 effect 说明它会不会改东西。例如 jade/task：只读工具读工作目录之外的路径、带 url 参数时问用户，
     * 其他工具（bash）只执行 approval@1 认定为只读的调用
     */
    list(): Tool[];
}
/**
 * 插件的设置在界面上的一项（桌面版设置里的"插件"页照着画，不认识具体插件）。key 在一个插件里唯一；
 * disabled 是改不了的原因（例如这台机器不支持、被环境变量盖住）
 */
export type SettingField = {
    kind: "toggle";
    key: string;
    label: string;
    hint?: string;
    value: boolean;
    disabled?: string;
} | {
    kind: "choice";
    key: string;
    label: string;
    hint?: string;
    value: string;
    options: {
        label: string;
        value: string;
        hint?: string;
    }[];
    disabled?: string;
}
/** secret：值不给出（value 是空的），saved 说有没有存着 */
 | {
    kind: "text";
    key: string;
    label: string;
    hint?: string;
    value: string;
    placeholder?: string;
    secret?: true;
    saved?: boolean;
    disabled?: string;
}
/** 一个按钮，按了调 run */
 | {
    kind: "action";
    key: string;
    label: string;
    hint?: string;
    button: string;
    disabled?: string;
}
/** 一段说明 */
 | {
    kind: "note";
    text: string;
    tone?: "ok" | "warn" | "error";
};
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
    run?(key: string, opts: {
        signal: AbortSignal;
        progress(line: string): void;
    }): Promise<string | void>;
}
/** settings@1：插件登记自己的设置，前端照着画。一个插件一份，再登记换掉旧的；调用方关闭时自动撤销 */
export interface Settings {
    register(panel: SettingsPanel): () => void;
    /** 登记了的，按插件 id 排 */
    list(): {
        plugin: string;
        panel: SettingsPanel;
    }[];
}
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
    create(task: {
        prompt: string;
        cron: string;
        title?: string;
        recurring?: boolean;
        cwd: string;
    }): Promise<ScheduledTask>;
    /** 删除时返回 undefined。恢复和改 cron 从现在起重新算下一次 */
    edit(id: string, action: ScheduleAction, patch?: {
        title?: string;
        prompt?: string;
        cron?: string;
        recurring?: boolean;
    }): Promise<ScheduledTask | undefined>;
    /** cron 从现在起的下几次触发时间（ISO，最多 count 次，默认 3）；cron 写错时抛错 */
    preview(cron: string, count?: number): string[];
    /** 立即运行一个任务时发给会话的消息（和到点时发的一样）；不移动下一次 */
    message(id: string): Promise<string>;
}
/**
 * steer@1：在一轮的中途对模型说话。项目层插件不能替用户说话，push、take 对它们抛错。
 * 过时：一轮中途的话现在直接是内核里的用户消息，前端用 Session.send 的 join。jade/steer 的 push 转给它，
 * pending、take 总是空的，subscribe 不再触发；留到 jade-api 的下一个主版本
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
/** withdraw@1：用户中断一轮时，模型还没有回复的那条消息撤回。项目层插件不能替用户撤回，arm 对它们抛错 */
export interface Withdraw {
    /**
     * 用户要中断这个会话正在跑的一轮（前端在中止之前调用）：这一轮以 aborted 结束、模型还没有回复时，
     * 撤回这条消息（记进日志，之后不再交给模型），文字放回输入框。会话里没有正在跑的一轮（或没有这个会话）时返回 false
     */
    arm(session: string): boolean;
}
```

## usage.d.ts

```ts
/**
 * @deprecated 已迁到 `jade/cost`（`cost@1` 服务提供 `usageIn`、`usagesIn`、`costOf`、`currencyOf`、`money`，web.md 第 7 节）。
 * 本子路径为 1.x 兼容保留，将在 2.0 删除。
 */
import type { Usage } from "uncarved";
import type { Price } from "./services.ts";
/** 插件自己发的请求（压缩、审查）在日志里没有模型名：按当前模型定价。子 Agent 的用量带 byModel 时按各自的模型 */
export declare const PLUGIN_REQUEST = "";
/** 只取 Usage 的四个数字字段（有限、非负）；一个都没有时 undefined */
export declare function usageOf(value: unknown): Usage | undefined;
/** 日志里的一个事件（只看用得到的字段，读原始 jsonl 行时也能用） */
export interface UsageSource {
    type?: string;
    origin?: {
        by?: string;
        model?: string;
    };
    data?: unknown;
}
/**
 * 一个事件带来的用量（合计）和它的模型：model.responded 是模型的回复；插件发的事件 data.usage 是插件自己的请求，
 * 模型是 PLUGIN_REQUEST。别的事件、不带用量的 undefined。只数 token 时用它；算钱用 usagesIn
 */
export declare function usageIn(e: UsageSource): {
    model: string;
    usage: Usage;
} | undefined;
/**
 * 算钱用：一个事件的用量按模型分开。插件的事件除了合计 data.usage，还可以带 data.byModel（模型名 → 用量，
 * 例如子 Agent 用的是另一个模型）：各自按自己的模型；合计里 byModel 没分到的部分（旧的、写错的）还是 PLUGIN_REQUEST。
 * 没有 byModel 时同 usageIn
 */
export declare function usagesIn(e: UsageSource): {
    model: string;
    usage: Usage;
}[];
/**
 * 子 Agent 一路上的用量：合计和按模型分的（model 是 PLUGIN_REQUEST 时不知道是哪个）。
 * 记进父会话的事件写 { usage: total, byModel }，usagesIn 据此按各自的模型算钱
 */
export declare function usageTally(): {
    total: Required<Usage>;
    byModel: Record<string, Usage>;
    add(model: string, u: Usage | undefined): void;
};
/** 两份用量相加（没有的字段当 0，结果只留出现过的字段） */
export declare function addUsage(to: Usage, u: Usage): Usage;
/** 一份用量按单价是多少钱（单价是每百万 token）。inputTokens 含缓存命中和写入的部分（Usage 的约定） */
export declare function costOf(u: Usage, p: Price): number;
/** 单价的货币：大写，没有时 USD */
export declare const currencyOf: (p: Price) => string;
/** 货币 → 金额写成一句："$0.12 + ¥0.80"，没有符号的货币写成 "0.12 EUR"；很小但不为零的留四位。负数、不是数的不写 */
export declare function money(amounts: Record<string, number>): string;
```

## web.d.ts

```ts
/** 清理函数，卸载或撤销时调用 */
export type WebCleanup = void | (() => void);
/** 撤销一次插槽登记 */
export type WebDisposer = () => void;
/** 界面文字：静态字符串，或按当前语言（"en"、"zh" 等）返回字符串 */
export type WebText = string | ((locale: string) => string);
/** 插槽：设置里或侧栏里的一整页 */
export interface WebPage {
    id: string;
    /** 放在哪：sidebar（侧栏"新会话"下面，占中间区域，默认）或 settings（设置窗口里的一个标签页） */
    where?: "sidebar" | "settings";
    title: WebText;
    /** 图标名（宿主内置图标，例如 "schedule"、"puzzle"） */
    icon?: string;
    /** 排序，小的在前（默认 0） */
    order?: number;
    /** 由这一页替代的斜杠命令名（输入框 "/" 补全里不列，打出来照样能用） */
    commands?: readonly string[];
    render(el: HTMLElement, ctx: WebContext): WebCleanup;
}
/**
 * 插槽：侧栏里的一节
 * @experimental 尚无内置插件验证，冻结前形状可能调整
 */
export interface WebSidebarSection {
    id: string;
    title?: WebText;
    order?: number;
    render(el: HTMLElement, ctx: WebContext): WebCleanup;
}
/**
 * 插槽：会话标题栏（工具栏）上的按钮
 * @experimental 尚无内置插件验证，冻结前形状可能调整
 */
export interface WebToolbarAction {
    id: string;
    title: WebText;
    icon?: string;
    order?: number;
    /** 返回 false 时隐藏按钮 */
    when?(ctx: WebContext): boolean;
    run(ctx: WebContext): void | Promise<void>;
}
/**
 * 插槽：右栏的 tab 种类（jade/undo 的 diff 审阅用它）。
 * `openPanel(id, args)` 打开时 render 的第三个参数是 args（要能 JSON 序列化）；同一种 tab 已经开着时换成新的 args 重新挂载
 */
export interface WebPanelKind {
    id: string;
    title: WebText;
    /** 右栏空白页入口卡片的一行说明；不给时不列在空白页上（只经 openPanel 或 turnChanges 打开） */
    description?: WebText;
    icon?: string;
    order?: number;
    /**
     * 这种 tab 看一轮改了的文件（diff 审阅）：用户在对话里点一轮改了的某个文件时，宿主打开它，args 是 `WebTurnChanges`。
     * 只跟着那个会话：换到别的会话时不显示。没有这样的 tab 种类时，点改了的文件是在右栏预览它
     */
    turnChanges?: boolean;
    render(el: HTMLElement, ctx: WebContext, args?: unknown): WebCleanup;
}
/** `turnChanges` 的 tab 打开时收到的 args */
export interface WebTurnChanges {
    session: string;
    /** 对话里 turn 项的 id */
    turn: string;
    /** 选中的文件（工作目录里的相对路径，正斜杠） */
    path: string;
    /** 这一轮改了的文件，同 turn 项的 changes */
    changes: {
        path: string;
        status: "added" | "deleted" | "modified";
        added: number;
        removed: number;
    }[];
}
/**
 * 插槽：卡片块的画法。优先于宿主内置块画法（code、diff、markdown、terminal 等）匹配，
 * 既可为新 CardBlock.type 提供渲染，也可覆盖内置块；不认识且无插件接管时退回按 text 画
 * @experimental 尚无内置插件验证，冻结前形状可能调整
 */
export interface WebBlockRenderer {
    /** 要画的 CardBlock.type */
    type: string;
    render(el: HTMLElement, block: Record<string, unknown>, ctx: WebContext): WebCleanup;
}
/** 插槽：输入框底部操作栏（`.input-actions`）里的按钮或自定义控件（jade/models 的模型选择器、jade/modes 的权限模式菜单用它） */
export interface WebComposerAction {
    id: string;
    title: WebText;
    icon?: string;
    order?: number;
    /** 放在操作栏左侧（附件/模式旁，默认）还是右侧（模型选择器旁） */
    align?: "left" | "right";
    /** 返回 false 时隐藏 */
    when?(ctx: WebContext): boolean;
    /** 按钮模式：点一下执行；和 render 二选一 */
    run?(ctx: WebContext): void | Promise<void>;
    /** 自定义控件模式（如开关、弹出菜单）；给了 render 时按它画 */
    render?(el: HTMLElement, ctx: WebContext): WebCleanup;
}
/**
 * 插槽：底部状态栏里的自定义组件（jade/cost 的用量段用它）。终端界面也要显示的纯文字状态仍请用服务端 `ctx.status`。
 *
 * 状态栏一行放不下时一段段收起来、放进 ⋯ 菜单：render 画的元素里带 `data-status-part="名字"` 的可以收，
 * `data-status-order` 是收的先后（小的先收，默认 100；宿主自己的压缩 10、分支 20、花费 40，别的插件的文字段 100）。
 * 收起时宿主给元素加 `status-hidden` 类，⋯ 菜单里的文字是元素的 textContent，`t-warn` 等类当作语气。没标的元素不收
 */
export interface WebStatusItem {
    id: string;
    order?: number;
    /** 放在左侧（分支/后台任务旁）还是右侧（默认，用量/状态段旁） */
    align?: "left" | "right";
    /** 由这一段替代的斜杠命令名（输入框 "/" 补全里不列，打出来照样能用；同 WebPage.commands） */
    commands?: readonly string[];
    render(el: HTMLElement, ctx: WebContext): WebCleanup;
}
/**
 * 插槽：概览页（未选中工作区时的首页）上的卡片（jade/activity 的活跃度方块图用它），按 order 排在宿主的文件夹卡片前面。
 * 宿主画卡片的边框；render 收到的元素是纵向排列、间距同宿主卡片的容器，没给 title 时插件自己画标题行（类 `overview-card-head`）
 */
export interface WebOverviewCard {
    id: string;
    title?: WebText;
    order?: number;
    render(el: HTMLElement, ctx: WebContext): WebCleanup;
}
/**
 * 插槽：会话的另一种看法（jade/trace 的"轨迹"用它）。标题栏里"对话"后面多一个标签，选中时代替对话占满会话的区域，
 * 输入框收起。render 收到的上下文的 `session` 固定是这个会话（子 Agent 的会话也是）；换了会话重新挂载
 */
export interface WebSessionView {
    id: string;
    title: WebText;
    /** 标签上的提示 */
    description?: WebText;
    /** 排序，小的在前（默认 0） */
    order?: number;
    render(el: HTMLElement, ctx: WebContext): WebCleanup;
}
/** 传给 `messageAction` 的消息只读快照 */
export interface WebMessageInfo {
    readonly id: string;
    readonly role: "user" | "assistant";
    readonly text: string;
}
/**
 * 插槽：对话里每条用户或助手消息上的快捷操作按钮
 * @experimental 尚无内置插件验证，冻结前形状可能调整
 */
export interface WebMessageAction {
    id: string;
    title: WebText;
    icon?: string;
    order?: number;
    /** 出现在哪种消息上（默认 "assistant"） */
    role?: "user" | "assistant" | "both";
    /** 返回 false 时在这条消息上隐藏 */
    when?(message: WebMessageInfo, ctx: WebContext): boolean;
    run(message: WebMessageInfo, ctx: WebContext): void | Promise<void>;
}
/**
 * 插槽：主题。只收 CSS 变量的值，不收任意 CSS，免得盖住或冒充审批对话框
 * @experimental 尚无内置插件验证，冻结前形状可能调整
 */
export interface WebTheme {
    id: string;
    label: WebText;
    /** 浅色还是暗色（决定 color-scheme 和未覆盖的变量底色） */
    scheme: "light" | "dark";
    /** CSS 自定义属性，键必须以 "--" 开头 */
    vars: Readonly<Record<string, string>>;
}
/**
 * 插槽：界面文案和翻译
 * @experimental 尚无内置插件验证，冻结前形状可能调整
 */
export interface WebStrings {
    /** 语言代码，例如 "en"、"zh"、"ja" */
    locale: string;
    /** 新增语言在设置里的显示名（用那种语言自己的写法，例如 "日本語"） */
    label?: string;
    messages: Readonly<Record<string, string>>;
}
/** 传给 render / run / when 的运行时上下文 */
export interface WebContext {
    /** 本插件的 id */
    readonly plugin: string;
    /** 当前界面语言（例如 "en"、"zh"） */
    readonly locale: string;
    /** 交给 Intl 的 BCP 47 语言标签（例如 "en-US"、"zh-CN"） */
    readonly intlLocale: string;
    /** 侧栏列出的文件夹路径（按侧栏顺序） */
    readonly folders: readonly string[];
    /** 当前选中或正在看的工作区路径；在概览页时为 undefined */
    readonly cwd: string | undefined;
    /** 当前打开的会话 id；没有时为 undefined */
    readonly session: string | undefined;
    /**
     * 经协议的 `plugin/call` 调用本插件自己在服务端提供的服务（只在 plugin.json 的 `provides` 里的服务被放行，调用照常过膜）。
     * 参数和返回值必须能 JSON 序列化
     */
    call<T = unknown>(service: string, method: string, args?: readonly unknown[], opts?: {
        cwd?: string;
    }): Promise<T>;
    /**
     * 订阅本插件自己的服务推送的事件（协议的 `plugin/subscribe` / `plugin/event`）：服务要有 `subscribe(fn)`，
     * 并在 plugin.json 的 `exposes[service]` 里列出 `"subscribe"`。服务每调用一次 `fn(data)`，这里的 `fn` 收到同一个 `data`
     * （不能 JSON 序列化时是 undefined）。跟着上下文的工作区走：换了工作区、工作区的 jade 重启后自动重订；
     * 工作区的 jade 还没起时不会为此起它。返回取消订阅函数，插槽卸载时也自动取消
     */
    on<T = unknown>(service: string, fn: (data: T | undefined) => void): WebDisposer;
    /**
     * 在 `anchor` 旁边弹出宿主风格的下拉面板（和模型、权限模式菜单同一套样式），点外面或按 Esc 收起。
     * `anchor` 会加上 `menu` 类（定位用），面板是它的子元素 `.menu-pop`；`render` 往面板里画，`close` 收起。
     * `onEscape` 返回 true 时 Esc 只交给它（例如从下一层回到上一层），面板不收起。返回的函数也收起面板
     */
    menu(anchor: HTMLElement, render: (el: HTMLElement, close: () => void) => WebCleanup, opts?: {
        align?: "left" | "right";
        up?: boolean;
        class?: string;
        onEscape?: () => boolean;
        onClose?: () => void;
    }): WebDisposer;
    /**
     * 向会话发送一条消息。
     * `newSession: true` 时在 `cwd`（或当前工作区）打开新会话并发送；否则发给当前会话
     */
    send(text: string, opts?: {
        cwd?: string;
        newSession?: boolean;
    }): Promise<void>;
    /** 显示一条提示 */
    toast(message: string, level?: "info" | "warning" | "error"): void;
    /** 打开一个已登记的页：侧栏页占中间区域，设置页（`where: "settings"`）在设置窗口里打开；传 undefined 关掉当前侧栏页 */
    openPage(id: string | undefined): void;
    /** 在当前工作区的右栏打开一个已登记的 tab 种类；args 交给它的 render（见 WebPanelKind） */
    openPanel(id: string, args?: unknown): void;
    /**
     * 用宿主的画法把一个卡片块（CardBlock：diff、code、markdown……）画进 el，返回卸载函数。
     * `diff` 块认 opts：split（左右并排）、wrap（长行换行）、head（文件名那一行，默认有）
     */
    renderBlock(el: HTMLElement, block: {
        type: string;
        [key: string]: unknown;
    }, opts?: {
        split?: boolean;
        wrap?: boolean;
        head?: boolean;
    }): WebDisposer;
    /** 用系统的默认程序打开上下文工作区里的一个文件（path 是相对路径）；宿主做不到时没有这个方法 */
    openWithDefault?(path: string): Promise<void>;
    /**
     * 看一个会话：开着的切过去；上下文的会话里开的子 Agent 会话（例如轨迹里一次 task 调用的 child）打开它只读的对话，
     * "返回"回到上下文的会话。别的不做
     */
    openSession(id: string): void;
    /** 按当前语言查 `strings` 插槽登记的文案；找不到时用 fallback 或 key */
    t(key: string, fallback?: string): string;
    /** 创建宿主风格的内置图标 DOM 元素 */
    icon(name: string, opts?: {
        size?: number;
        spin?: boolean;
    }): HTMLElement;
    /**
     * 重启 jade，让新装的版本生效（jade/update 的"更新"页用）。重启的范围由宿主定，见 `restarts`；
     * 有回复或后台任务在跑时先问用户。用户取消或没有重启成时返回 false。重启后插槽随工作区重连重新挂上
     */
    restart(): Promise<boolean>;
    /**
     * `restart()` 重启什么："app" 是桌面版，连 jade --web 一起重启（窗口重新加载，所有工作区都重启）；
     * "workspace" 只重启上下文的工作区的 jade（浏览器里打开的 jade --web 本身要用户自己重启）
     */
    readonly restarts: "app" | "workspace";
    /** 订阅上下文变化（文件夹、当前工作区、当前会话、语言、文案变化时触发）；返回取消订阅函数 */
    subscribe(fn: () => void): WebDisposer;
}
/** 传给插件浏览器入口 `export default function (web: WebAPI)` 的注册表 */
export interface WebAPI {
    readonly plugin: string;
    page(spec: WebPage): WebDisposer;
    /** @experimental 尚无内置插件验证，冻结前形状可能调整 */
    sidebar(spec: WebSidebarSection): WebDisposer;
    /** @experimental 尚无内置插件验证，冻结前形状可能调整 */
    toolbar(spec: WebToolbarAction): WebDisposer;
    panel(spec: WebPanelKind): WebDisposer;
    /** @experimental 尚无内置插件验证，冻结前形状可能调整 */
    block(spec: WebBlockRenderer): WebDisposer;
    /** @experimental 尚无内置插件验证，冻结前形状可能调整 */
    theme(spec: WebTheme): WebDisposer;
    /** @experimental 尚无内置插件验证，冻结前形状可能调整 */
    strings(spec: WebStrings): WebDisposer;
    composer(spec: WebComposerAction): WebDisposer;
    status(spec: WebStatusItem): WebDisposer;
    overview(spec: WebOverviewCard): WebDisposer;
    view(spec: WebSessionView): WebDisposer;
    /** @experimental 尚无内置插件验证，冻结前形状可能调整 */
    messageAction(spec: WebMessageAction): WebDisposer;
}
/** 插件浏览器入口模块默认导出的函数签名 */
export type WebPlugin = (web: WebAPI) => void | Promise<void>;
```
