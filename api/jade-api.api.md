# @uncarved/jade-api 的公开接口

由 `node scripts/public-api.mjs --update` 生成，不要手改。入口：`.`、`./rpc`、`./web`。

## index.d.ts

```ts
import type { Block, ChildRef, LocalHookSpec, LogEvent, Provider, RemoteHookSpec, RuntimeNotice, SessionRef, State, Tool, ToolInfo, UserInput } from "uncarved";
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
    /** 兼容的插件 API 版本，只接受 ^ 范围，如 "^2" */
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
    /**
     * 浏览器页的静态元数据：声明后首屏不加载 client.js，打开对应页面时再按需加载。
     * 所以只给只登记 `page` 的插件用：在首屏就要出现的插槽（composer、status、overview、view、panel、block……）里登记东西的插件
     * 不要声明它，否则那些控件要等用户打开这一页才出现（jade/models、jade/modes 因此不声明）
     */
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
    /** 写之前还要读另一个文件，路径在输入的这个字段里（例如 "source"）：审批除了看写到哪，也像 read_file 那样看能不能读它 */
    reads?: string;
    /** 每次执行的内容都不同、一条"总是允许"的规则说不清放行了什么（例如 try_plugin 跑插件的代码）：审批每次单独判断，不给"总是允许" */
    askEachTime?: boolean;
}
/**
 * 给用户看的文字：普通字符串，或者带语义样式的片段，可以嵌套成数组（[dim("·"), " ", name]）。
 * 插件只说"这段是次要的、这段是错误"，怎么画由前端决定：终端界面画成颜色，-p 和别的前端可以只取文字。
 * 字符串里仍可以带 ANSI 颜色（旧的写法），终端界面照常显示，其他前端会去掉
 */
export type Text = string | Span | readonly Text[];
/** 给用户看的错误原因：经过膜的错误（name 是 PluginError）包着插件的名字，取它的 cause（原来在 @uncarved/jade-api/frontend） */
export declare function errorText(e: unknown): string;
/** Text 里的文字，去掉样式和 ANSI 颜色：只能显示纯文字的地方（聊天渠道、日志）用它 */
export declare function plainText(text: Text | undefined): string;
/**
 * 发给模型的系统提示词里的一段。`model.requested` 只记 `requestHash`，所以核心在每个会话里挂一个排在最后的
 * `model.before` hook，把发出的系统提示词记进日志（`derived.recorded`，键 `SYSTEM_KEY`，整值是全部段落，
 * 和上次记的不一样时才记）。它排在那次的 `model.requested` 之前；对话项、轨迹都从日志读，用 `SystemTracker` 跟着它
 */
export interface SystemSection {
    /** 加这一段的插件（`origin.id`），工具加的是工具名，其余是 origin.by */
    plugin: string;
    /** 来自哪个文件（插件给的 `origin.source.path`） */
    source?: string;
    text: string;
    trusted: boolean;
    stable: boolean;
}
/** 日志里记系统提示词的键（核心的命名空间） */
export declare const SYSTEM_KEY = "jade/core/system";
/**
 * 按日志顺序跟着系统提示词：`derived.recorded` 交给 recorded，紧接着的 `model.requested` 调 take 取走；
 * 取到的带上之前那份（第一次没有）
 */
export declare class SystemTracker {
    #private;
    /** derived.recorded：是系统提示词的就记下 */
    recorded(key: string, value: unknown): void;
    /** model.requested：这次请求前新记的系统提示词，没有时 undefined */
    take(): {
        sections: SystemSection[];
        previous?: SystemSection[];
    } | undefined;
}
/**
 * 插件替用户发的消息（`session.send`、`ui.startSession`）是做什么的。别的插件按它判断该怎么对待，不用认是哪个插件发的：
 * - "request"：用户事先要求过的事，现在该做了（到点的定时任务）。自动审查把它当作用户的要求，所以只有用户确实定过这件事时才标
 * - "continuation"：正在做的事有了新情况，接着做（后台命令结束了）。不算新的输入，步数上限不重新计
 */
export type MessagePurpose = "request" | "continuation";
/** 给插件发的消息里的一块标上用途 */
export declare function withPurpose<T extends Block>(block: T, purpose: MessagePurpose): T;
/** 这一块的用途；没标的、不是插件放的（来源是用户、模型、工具）是 undefined。信任级别不看，要当真的调用方自己看 `trust` */
export declare function purposeOf(block: Block): MessagePurpose | undefined;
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
/** 读会话日志（history）的选项 */
export interface HistoryOptions {
    /**
     * false：单独存放的图片、PDF 的内容不读，那里的 data 是空字符串。只数用量、找文字的不需要它们，截图多的会话可以少读几百 MB。
     * 旧版 jade、换掉的日志存储（store@1）不认，照样给完整的内容
     */
    media?: boolean;
    /**
     * 只要这些类型的事件（例如 ["input.received", "model.responded"]）。自带的存储不解析别的行，在很多日志里找东西时快得多；
     * 换掉的存储不认时由核心筛，结果一样。旧版 jade 不认，照样给全部
     */
    types?: readonly string[];
    /**
     * jade@1.history 平时读不了日志时当作空的；true 时 reject。
     * 按"没有日志提到它"来删东西的插件要用它：读不了和没提到是两回事
     */
    strict?: boolean;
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
     * 提前结束模型正在写的这条回复：已经写出来的文字算作完整的回复，写到一半的思考和工具调用丢掉（没有执行过）。
     * 这期间收到了用户的消息（join）时同一轮接着回答它，没有时这一轮正常结束。例如通话里用户插了话，不用等它写完。
     * 没有在请求模型时（空闲、在执行工具、等审批）什么都不做，返回 false；不停正在执行的工具，也不管子会话。
     * 结束的这次请求没有用量。项目层插件不能用。可选：旧版 jade 没有，调用前先检测
     */
    endReply?(): boolean;
    /**
     * 会话现在的状态（阶段、消息、还没做完的工具调用、derived），和前端的 Session.state 相同。
     * 是深度冻结的，之后的事件不会改到已经拿到的这份；不拷贝历史，可以随时取。要改就自己拷贝（structuredClone）
     * session() 执行期间还没有（会话在全部插件加入之后才建），那时调用会抛错：在 hook、工具、afterTurn、subscribe 的回调里用
     */
    state(): State;
    /** 会话现在的阶段，和 state().phase 相同；什么时候能调用同 state() */
    phase(): State["phase"];
    /**
     * 这个会话日志里的全部事件（从存储读，只读；恢复的会话包括恢复之前的）。给要从头重算、或迁移旧会话数据的插件用，
     * 不用自己去读 $JADE_HOME/sessions 下的文件、依赖日志的存放格式。session() 里也能调用。
     * 可选：旧版 jade 没有，调用前先检测
     */
    history?(options?: HistoryOptions): Promise<LogEvent[]>;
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
    /** 会话现在的状态，深度冻结，同 SessionControl.state */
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
    history(options?: HistoryOptions): Promise<LogEvent[]>;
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
     * from、to：只要 seq 在这之间的（都包括在内），范围外的不解析，也不读它们的图片；旧版 jade 不认，照样给全部。
     * 只有核心交给前端的会话管理器有
     */
    history?(session: string, from?: number, to?: number, options?: HistoryOptions): Promise<LogEvent[]>;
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
     * 只允许前端插件（声明了 `frontend`、非项目层）调用；只放行 `plugin` 自己提供（`provides`）且非项目层的服务，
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
    history?(session: string, from?: number, options?: HistoryOptions): Promise<LogEvent[]>;
    /**
     * 全部会话的日志：会话 ID 和版本号，日志变了版本号就变（统计全部会话的插件按它增量读，版本没变的不用再读，
     * 变了的用 `history(session, from)` 只读新的部分）。日志存储（store@1）列不出来时是 undefined。
     * 项目层插件不能用（reject）
     */
    logs?(): Promise<{
        session: string;
        version: string;
    }[] | undefined>;
    /**
     * 核心要删会话日志之前（清理过期的、用户删会话）调用 fn，等它做完再删：从日志里统计东西的插件在这里把还没数的数完，
     * 删了就再也读不到。只说要删了，不说删哪些；之后也可能一个都没删。fn 出错或太久没做完时照样删；这时要退出 jade 的话不多等，后台的清理留到下次。
     * 返回取消登记的函数，调用方的作用域关闭时自动取消。项目层插件不能用（抛错）。可选：旧版 jade 没有，调用前先检测
     */
    beforeDelete?(fn: () => void | Promise<void>): () => void;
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
    /**
     * 在后台新开一个会话，把 input 作为第一条消息发进去，返回它的 id；不换掉用户正在看的会话，用户可以随时打开它。
     * 这一轮结束时（不管成没成，出的错显示在那个会话里）调用 onEnd。给自己到点做事、不该插进用户的对话的插件用（jade/schedule）。
     * 给了 resume 时接着用那个会话：开着的排在它正在跑的一轮之后，没开的在后台恢复；它已经不在了（删掉、过期清理了）时新开一个，返回的 id 就不同。
     * 开不了时 reject（前端还没连上、resume 正被别的 jade 开着也是），input 没有发出去。同一时间只有一个会话的前端（终端）没有这个方法。项目层插件不能用
     */
    startSession?(input: UserInput, onEnd?: () => void, opts?: {
        resume?: string;
    }): Promise<string>;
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
    /** 参数不能序列化时抛出，连接不受影响 */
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

## web.d.ts

```ts
import type { Text } from "./index.ts";
/** 一个改了的文件：卡片里的文件列表、桌面版"这一轮改了哪些文件" */
export interface FileChange {
    path: string;
    status: "added" | "modified" | "deleted";
    added: number;
    removed: number;
}
/**
 * 卡片里的一块（docs/design/desktop.md 4.3）：宿主的画法，renderers@1 的渲染器、`WebContext.renderBlock` 用的都是它。外壳只认这几种，每种有固定的画法；
 * 不认识的 type 先问浏览器的 block 插槽，都没有再当 text 画，所以以后加种类不用改协议。路径用工作目录里的相对路径（正斜杠），其余用绝对路径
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
 * 插槽：会话标题栏（工具栏）右边的按钮或自定义控件，打开着会话时才有；管整个会话、不是往输入框里写东西的放这里（jade/voice 的朗读、通话用它）
 * @experimental 冻结前形状可能调整
 */
export interface WebToolbarAction {
    id: string;
    title: WebText;
    icon?: string;
    order?: number;
    /** 返回 false 时隐藏按钮 */
    when?(ctx: WebContext): boolean;
    /** 按钮模式：点一下执行；和 render 二选一 */
    run?(ctx: WebContext): void | Promise<void>;
    /** 自定义控件模式（会变样子的开关、弹出菜单）；给了 render 时按它画 */
    render?(el: HTMLElement, ctx: WebContext): WebCleanup;
}
/**
 * 插槽：右栏的 tab 种类（jade/undo 的 diff 审阅用它）。
 * `openPanel(id, args)` 打开时 render 的第三个参数是 args（要能 JSON 序列化）；同一种 tab 已经开着时：给了 args 就换成新的 args 重新挂载，不给只是切过去（照旧用原来的 args）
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
    /**
     * 这种 tab 能看哪些文件：扩展名，小写、不带点（jade/documents 的 Office 文件用它）。在右栏打开这样的文件时，宿主把它画在文件预览里，
     * 代替内置的预览；args 是 `WebFilePreview`，文件名、刷新、"用默认程序打开"仍由宿主画。文件可能变了时重新挂载。
     * 没有文件画不了，所以不列在右栏的"+"菜单和空白页上
     */
    files?: readonly string[];
    render(el: HTMLElement, ctx: WebContext, args?: unknown): WebCleanup;
}
/** 有 `files` 的 tab 种类画文件预览时收到的 args */
export interface WebFilePreview {
    /** 上下文的工作区里的相对路径（正斜杠）；工作区之外的文件是绝对路径 */
    path: string;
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
/** 插槽：输入框底部操作栏（`.input-actions`）里或输入框上方的按钮、自定义控件（jade/models 的模型选择器、jade/modes 的权限模式菜单用它） */
export interface WebComposerAction {
    id: string;
    title: WebText;
    icon?: string;
    order?: number;
    /**
     * 放在操作栏左侧（附件/模式旁，默认）还是右侧（模型选择器旁）。
     * "above"：操作栏上面自己占一行（要给 render），没画东西时不占地方；正在进行的事用它（jade/voice 录音时的波形和听到的字）。
     * "top"：输入框外面、紧挨着它的上方，靠左排成一行，没画东西时不占地方；整个会话的选择用它（jade/roles 的模式）
     */
    align?: "left" | "right" | "above" | "top";
    /** 由这个控件替代的斜杠命令名（输入框 "/" 补全里不列，打出来照样能用；同 WebPage.commands） */
    commands?: readonly string[];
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
    /** 同一侧按它排；靠右的小于 0 时排在插件的文字段（ctx.status，例如花费）前面，否则在后面 */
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
     * 参数和返回值必须能 JSON 序列化。
     * `start: false`：那个工作区的 jade 没在运行（也没在起）时不为这次调用起它，直接 reject（概览页这类随时会挂载的卡片用，
     * 不把闲置时结束了的 jade 又拉起来）；默认会起
     */
    call<T = unknown>(service: string, method: string, args?: readonly unknown[], opts?: {
        cwd?: string;
        start?: boolean;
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
    /**
     * 在当前显示的输入框的光标处插入一段文字，不发送；还没开会话（选了文件夹、空着的输入框）时也行。没有输入框时什么都不做。
     * 知道是哪个会话时用服务端的 `ctx.input`：它不怕这时候换了会话。旧版界面没有这个方法
     */
    insertDraft?(text: string): void;
    /**
     * 在 `cwd`（或当前工作区）打开新会话，把一段文字写进输入框，不发送：用户改完自己发。
     * 那里空白的输入框里已经写了字时，接在后面另起一行。text 是空的时只开新会话，写了的字带过去。旧版界面没有这个方法
     */
    newDraft?(text: string, opts?: {
        cwd?: string;
    }): void;
    /**
     * 用户在任何窗口里按住一个键（不只是界面自己的窗口）：按住一小会儿后 "down"，松开 "up"；
     * 按着时又按了别的键（那是快捷键）是 "cancel"。能用的键由宿主定死，别的键插件看不到。
     * 只有桌面版有，现在只有 Windows 的右 Ctrl；没有时没有这个方法。插槽卸载时自动取消
     */
    onHoldKey?(key: "ControlRight", fn: (state: "down" | "up" | "cancel") => void): WebDisposer;
    /**
     * 在所有窗口上面、屏幕底部显示一行字，不抢焦点、点得穿、不出现在截图里；undefined 收起。
     * 给用户正在别的窗口里时看的；同时只有一行，后来的盖掉前面的。只有桌面版有
     */
    screenNote?(text: string | undefined): void;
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
     * "返回"回到上下文的会话。给了 `cwd` 时，没开着的 id 当作那个文件夹里以前的会话恢复；否则别的不做。
     * 旧版界面不认 `cwd`
     */
    openSession(id: string, opts?: {
        cwd?: string;
    }): void;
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
