# uncarved 的公开接口

由 `node scripts/public-api.mjs --update` 生成，不要手改。入口：`.`。

## hooks.d.ts

```ts
import { type RemoteHookSpec } from "./remote.ts";
import type { Awaitable, LogEvent, GatedToolCall, Message, ModelRequest, ModelResponse, State, ToolCall, ToolOutcome } from "./types.ts";
export interface TransformPayloads {
    "context.project": Message[];
    "context.build": ModelRequest;
    "model.before": ModelRequest;
    "tool.before": ToolCall;
    "tool.after": ToolOutcome;
}
export interface GatePayloads {
    /** 最终参数和被调用工具的声明（effect、schema 等），供权限插件判断（4.4） */
    "tool.gate": GatedToolCall;
    "turn.continue": State;
}
export interface ObservePayloads {
    "session.start": State;
    "session.end": State;
    "model.after": ModelResponse;
    event: LogEvent;
}
export type TransformPoint = keyof TransformPayloads;
export type GatePoint = keyof GatePayloads;
export type ObservePoint = keyof ObservePayloads;
export type GateDecision = "deny" | "ask" | "allow" | "abstain";
export interface GateResult {
    decision: GateDecision;
    /** 拒绝时交给模型看的说明，由插件提供（I-1） */
    reason?: string;
}
export interface HookContext {
    sessionId: string;
    signal: AbortSignal;
    /** derived.recorded 累积的派生数据快照 */
    derived: Readonly<Record<string, unknown>>;
    /** 把插件产生的派生数据写入日志（derived.recorded），resolve 之后才能使用它（I-5） */
    record(key: string, value: unknown): Promise<void>;
    /** 写入插件自定义事件，类型会加上 `<plugin-id>/` 前缀（3.2） */
    emit(type: string, data: unknown): Promise<void>;
}
/** 为某个插件生成它的 hook 上下文 */
export type HookContextFor = (plugin: string) => HookContext;
interface HookCommon {
    order?: number;
    timeoutMs?: number;
}
/** 进程内 hook */
export type LocalHookSpec = {
    [P in TransformPoint]: HookCommon & {
        kind: "transform";
        point: P;
        /** 出错或超时时跳过，而不是让本轮失败 */
        optional?: boolean;
        fn: (value: TransformPayloads[P], ctx: HookContext) => Awaitable<TransformPayloads[P] | void>;
    };
}[TransformPoint] | {
    [P in GatePoint]: HookCommon & {
        kind: "gate";
        point: P;
        fn: (payload: GatePayloads[P], ctx: HookContext) => Awaitable<GateResult>;
    };
}[GatePoint] | {
    [P in ObservePoint]: HookCommon & {
        kind: "observe";
        point: P;
        fn: (payload: ObservePayloads[P], ctx: HookContext) => Awaitable<void>;
    };
}[ObservePoint];
export type HookSpec = LocalHookSpec | RemoteHookSpec;
/** 配置层级，后面的覆盖前面的（5.3） */
export declare const LAYERS: readonly ["builtin", "distro", "user", "project", "session"];
export type Layer = (typeof LAYERS)[number];
export declare const DEFAULT_HOOK_TIMEOUT_MS = 30000;
export declare class HookTimeout extends Error {
    constructor();
}
export declare class HookFailure extends Error {
    readonly plugin: string;
    readonly point: string;
    constructor(plugin: string, point: string, cause: unknown);
}
/** hook 已返回或已超时之后才调用 record/emit（5.1） */
export declare class HookExpired extends Error {
    constructor();
}
export interface HookErrorInfo {
    plugin: string;
    point: string;
    error: unknown;
}
interface Registered {
    plugin: string;
    layer: Layer;
    index: number;
    spec: LocalHookSpec;
}
export declare class HookBus {
    #private;
    constructor(onError: (info: HookErrorInfo) => void);
    /** 进程外 hook 须先通过 checkRemoteHook（见 checkCompat），这里转成等价的进程内 hook */
    add(plugin: string, layer: Layer, spec: HookSpec): void;
    /** 某个扩展点上的实际执行顺序（5.3） */
    ordered(point: string): Registered[];
    transform<P extends TransformPoint>(point: P, value: TransformPayloads[P], ctx: HookContextFor, 
    /** 对每个 hook 的输出做检查，抛错视同该 hook 出错 */
    check?: (value: TransformPayloads[P]) => void): Promise<TransformPayloads[P]>;
    /** 全部执行后合并：deny > ask > allow > abstain；出错、超时或返回值不合法视为 deny */
    gate<P extends GatePoint>(point: P, payload: GatePayloads[P], ctx: HookContextFor): Promise<GateResult & {
        by?: string;
    }>;
    /**
     * 并发执行，调用方不必等待，错误只记录。未完成的 observe 由 idle() 等待；
     * 返回的 Promise 在这一次分发的 hook 都结束时完成（不会失败），只想等这一个事件的调用方用它。
     * 运行时直接交出状态和日志事件本身：这里把它们冻结，所有 hook 共享同一份，谁也改不了（I-5）
     */
    observe<P extends ObservePoint>(point: P, payload: ObservePayloads[P], ctx: HookContextFor): Promise<void>;
    get busy(): boolean;
    /** 等待当前所有 observe 结束（每个都受超时约束） */
    idle(): Promise<void>;
}
export {};
```

## index.d.ts

```ts
export * from "./types.ts";
export * from "./step.ts";
export * from "./store.ts";
export * from "./plugin.ts";
export * from "./runtime.ts";
export * from "./provider.ts";
export { DEFAULT_HOOK_TIMEOUT_MS, HookExpired, HookFailure, HookTimeout, LAYERS } from "./hooks.ts";
export type { GateDecision, GatePayloads, GatePoint, GateResult, HookContext, HookContextFor, HookErrorInfo, HookSpec, Layer, LocalHookSpec, ObservePayloads, ObservePoint, TransformPayloads, TransformPoint, } from "./hooks.ts";
export { MAX_HOOK_TIMEOUT_MS, RemoteHookError } from "./remote.ts";
export type { ExtensionPoint, RemoteHookSpec } from "./remote.ts";
export { asProjectPlugin, hashDir, importProjectModule, loadProjectPlugin, loadProjectPluginFactory, MemoryTrustStore, requireTrust, subsetPlugin, UntrustedPlugin } from "./trust.ts";
export type { ConfirmTrust, ProjectModule, TrustGrant, TrustOptions, TrustRecord, TrustStore } from "./trust.ts";
```

## plugin.d.ts

```ts
import type { HookSpec, Layer } from "./hooks.ts";
import type { PluginManifestEntry, ResumePolicy, Tool } from "./types.ts";
/** 与 package.json 的 version 保持一致，插件用 semver 的 ^ 范围声明兼容的内核版本 */
export declare const KERNEL_VERSION = "0.2.2";
/** 内核提供的能力：每个扩展点一项（`<种类>:<扩展点>`），外加插件写入日志的能力 */
export declare const CAPABILITIES: ReadonlySet<string>;
export interface Plugin {
    id: string;
    version: string;
    /** 兼容的内核版本范围，只支持 ^ 范围，形如 "^0.2"、"^1"、"^1.2.0" */
    kernel: string;
    /** 需要的内核能力，见 CAPABILITIES */
    needs?: string[];
    /** 恢复会话时本插件发生变化的处理策略，覆盖默认处理（4.6） */
    resume?: ResumePolicy;
    layer?: Layer;
    tools?: Tool[];
    hooks?: HookSpec[];
}
/** definePlugin 的输入：kernel、needs 可以省略 */
export type PluginDraft = Omit<Plugin, "kernel" | "needs"> & {
    kernel?: string;
    needs?: string[];
};
/**
 * 补上样板字段：kernel 缺省为当前内核的 ^ 范围（如 "^0.2"），needs 加上 hooks 用到的扩展点。
 * log:record、log:emit 在调用时才用到，推不出来，用到时仍要写在 needs 里。其余字段（包括宿主自定义的字段）原样保留
 */
export declare function definePlugin<T extends PluginDraft>(draft: T): T & Plugin;
export declare class PluginIncompatible extends Error {
    readonly plugin: string;
    constructor(plugin: string, detail: string);
}
export declare function checkCompat(p: Plugin): void;
/**
 * 比较已接受的清单与当前插件，得出恢复策略，取最严格的一个（4.6 第 2 款）。
 * 补丁/小版本 continue，主版本 ask，新增 ask，删除 ask；插件声明的 resume 只覆盖它自己的变化。
 * 被删除的插件已不在场，无法声明策略，因此删除永远不会自动继续。
 */
export declare function resumePolicy(accepted: PluginManifestEntry[], current: Plugin[]): ResumePolicy;
```

## provider.d.ts

```ts
/**
 * 模型调用失败。由 provider 判断能否重试，包装 Provider（重试、降级）据此决定，不用解析错误文案
 */
export declare class ProviderError extends Error {
    readonly retryable: boolean;
    /** 上游 HTTP 状态码 */
    readonly status?: number;
    /** 上游给出的建议等待时间 */
    readonly retryAfterMs?: number;
    constructor(message: string, opts: {
        retryable: boolean;
        status?: number;
        retryAfterMs?: number;
        cause?: unknown;
    });
}
```

## remote.d.ts

```ts
import type { HookContext, LocalHookSpec } from "./hooks.ts";
export type ExtensionPoint = LocalHookSpec["point"];
export interface RemoteHookSpec {
    kind: "transform" | "gate" | "observe";
    point: ExtensionPoint;
    remote: true;
    /** 发送给插件的顶层字段；另可列出 "derived"（派生数据快照） */
    reads: string[];
    /** 插件可以修改的顶层字段，只有 transform 可以非空 */
    writes: string[];
    /** 必填，有限正数，不能关闭（5.5 第 3 款） */
    timeoutMs: number;
    order?: number;
    /** 由传输层实现：把裁剪后的字段发给插件，返回插件的回复 */
    call(payload: Record<string, unknown>, ctx: HookContext): Promise<unknown>;
}
export declare class RemoteHookError extends Error {
    constructor(detail: string);
}
export declare function isRemote(spec: object): spec is RemoteHookSpec;
/**
 * hook 超时的上限：48 小时。超时不得关闭（5.1、5.5 第 3 款），而一个大得离谱的数（例如 1e15）和关闭没有区别
 * （定时器最多 2^31-1 毫秒，约 24.8 天，再大的数会被截到这里）。人工确认类的关卡最长等一天左右（例如 jade/budget 的 24 小时加 1 分钟），
 * 48 小时给它们留出余量
 */
export declare const MAX_HOOK_TIMEOUT_MS: number;
/** 超时设置的检查（5.1）：不给时用默认值；给了必须是正的有限数，且不超过 MAX_HOOK_TIMEOUT_MS */
export declare function checkTimeout(point: string, timeoutMs: number | undefined): string | undefined;
/** 注册前检查，返回问题描述；没有问题返回 undefined */
export declare function checkRemoteHook(spec: RemoteHookSpec): string | undefined;
/** 转成等价的进程内 hook：只发送声明的字段，只接受声明的修改 */
export declare function toLocalHook(spec: RemoteHookSpec): LocalHookSpec;
```

## runtime.d.ts

```ts
import { type HookErrorInfo } from "./hooks.ts";
import { type Plugin } from "./plugin.ts";
import { type LogStore } from "./store.ts";
import type { Delta, LogEvent, Provider, SessionRef, State, UserInput } from "./types.ts";
export type RuntimeNotice = {
    type: "event";
    event: LogEvent;
} | {
    type: "delta";
    delta: Delta;
}
/** 工具通过 ctx.progress 推送的进度，不记入日志 */
 | {
    type: "tool-progress";
    toolUseId: string;
    name: string;
    update: unknown;
} | {
    type: "awaiting";
    toolUseIds: string[];
}
/** event-loop：event observe 引发的写入超过上限（链太深或总数太多），之后的事件不再分发给 event observe */
 | {
    type: "warning";
    code: "cache-order" | "event-loop";
} | {
    type: "hook-error";
    info: HookErrorInfo;
};
export interface RuntimeOptions {
    store: LogStore;
    provider: Provider;
    plugins?: Plugin[];
    now?: () => string;
    newId?: () => string;
}
export declare class RuntimeBusy extends Error {
    constructor();
}
/** 插件清单变化尚未被接受，会话暂停（4.6） */
export declare class PluginsHeld extends Error {
    readonly resolution: "ask" | "abort";
    constructor(resolution: "ask" | "abort");
}
/** 投影中带模型来源的块与日志中的任何模型块都不一致（I-6） */
export declare class ModelOutputModified extends Error {
    constructor();
}
/** 本实例已经 detach，要继续这个会话请用 Runtime.resume（4.2） */
export declare class SessionDetached extends Error {
    constructor();
}
/** tool.before 只能修改参数，不能修改 toolUseId 和 name（4.4） */
export declare class ToolCallModified extends Error {
    constructor(field: string);
}
/** hook 产出的内容块或系统段没有标明来源、信任级别（I-8、5.4），或者工具结果冒充模型输出 */
export declare class UnattributedContent extends Error {
    constructor(what: string);
}
export declare class UnresolvedRef extends Error {
    constructor(detail: string);
}
export declare class Runtime {
    #private;
    private constructor();
    static create(opts: RuntimeOptions & {
        sessionId?: string;
        parent?: SessionRef;
    }): Promise<Runtime>;
    /**
     * 只凭日志重建状态。插件清单与日志记录不同时写入 plugins.changed（4.6）。
     * 调用 recover() 才会继续执行未完成的工作
     */
    static resume(opts: RuntimeOptions & {
        sessionId: string;
    }): Promise<Runtime>;
    /**
     * 现在的状态，深度冻结：之后的事件产生新的状态，不会改到已经拿到的这份；要改就自己拷贝。
     * 和交给 hook 的是同一份，不拷贝历史；冻结跳过已冻结的部分，每次只走新增的
     */
    get state(): State;
    /** 当前阶段，同 state.phase */
    get phase(): State["phase"];
    get lastSeq(): number;
    /** 一项派生数据的拷贝，可以改；只读时用 state.derived */
    derived(key: string): unknown;
    /** 某个扩展点上 hook 的实际执行顺序（5.3） */
    hookOrder(point: string): string[];
    subscribe(fn: (n: RuntimeNotice) => void): () => void;
    abort(reason?: unknown): void;
    /**
     * 交给会话一条输入。空闲时开始一轮，这一轮结束后返回。
     * 一轮正在驱动时只接受用户消息：记进日志（进收件箱，由 step 决定并入的位置，4.4）后就返回，不另起驱动；
     * 别的输入这时抛 RuntimeBusy；这一轮已经结束、驱动还在收尾时，用户消息也抛 RuntimeBusy（没有写进日志，稍后重发就开始新的一轮）
     */
    send(input: UserInput): Promise<void>;
    /** 崩溃或重启后，继续执行日志里尚未完成的工作（4.5） */
    recover(): Promise<void>;
    /**
     * 结束没有在驱动的那一轮：等待人工审批的，或者恢复后不打算 recover() 的。写入 turn.ended（aborted），
     * 没有结果的工具调用记为错误。正在驱动时用 abort()；没有未完成的一轮时什么都不做（4.4）
     */
    endTurn(reason?: unknown): Promise<void>;
    /**
     * 结束会话。session.end 的 observe 在 session.ended 之前执行并等待完成，
     * 因此仍可写入；session.ended 之后日志不再接受任何事件（5.1）
     */
    close(): Promise<void>;
    /**
     * 宿主进程离开会话，会话保持可恢复：写入 session.detached，等它触发的 observe 及其写入完成。
     * 之后本实例不再可用（4.2）
     */
    detach(): Promise<void>;
    /** 宿主写入派生数据（derived.recorded），插件可以从 ctx.derived 读到，恢复后仍在（4.8） */
    record(key: string, value: unknown): Promise<void>;
    /** 宿主写入自定义事件，类型必须带命名空间 `<ns>/<type>`（3.2、4.8） */
    emit(type: string, data: unknown): Promise<void>;
}
```

## step.d.ts

```ts
import type { Effect, LogEvent, Phase, State } from "./types.ts";
export interface StepResult {
    state: State;
    effects: Effect[];
}
export declare class InvalidTransition extends Error {
    readonly eventType: string;
    readonly phase: Phase;
    constructor(eventType: string, phase: Phase, detail?: string);
}
export declare function initialState(sessionId: string): State;
export declare function step(s: State, e: LogEvent): StepResult;
/** 只凭日志重建状态（I-5） */
export declare function rebuild(sessionId: string, events: Iterable<LogEvent>): State;
```

## store.d.ts

```ts
import type { LogEvent } from "./types.ts";
export interface LogStore {
    /** resolve 即代表已持久化 */
    append(sessionId: string, events: LogEvent[]): Promise<void>;
    /**
     * options.media 为 false：调用方不看图片、文档的内容，单独存放它们的实现可以不读、给空的 data；不认识这个选项的照常全部给出
     */
    read(sessionId: string, fromSeq?: number, options?: {
        media?: boolean;
    }): AsyncIterable<LogEvent>;
}
export declare class MemoryLogStore implements LogStore {
    #private;
    append(sessionId: string, events: LogEvent[]): Promise<void>;
    read(sessionId: string, fromSeq?: number): AsyncIterable<LogEvent>;
}
export declare function readAll(store: LogStore, sessionId: string): Promise<LogEvent[]>;
```

## trust.d.ts

```ts
import type { HookSpec } from "./hooks.ts";
import type { Plugin } from "./plugin.ts";
import type { Tool } from "./types.ts";
export interface TrustRecord {
    /** 插件目录内容的哈希，见 hashDir */
    hash: string;
    /** 确认时的目录，仅供展示 */
    path: string;
    at: string;
}
export interface TrustStore {
    has(hash: string): Promise<boolean>;
    add(record: TrustRecord): Promise<void>;
}
export declare class MemoryTrustStore implements TrustStore {
    #private;
    has(hash: string): Promise<boolean>;
    add(record: TrustRecord): Promise<void>;
}
/** 向用户请求确认。由发行版提供界面，内核不提供默认实现 */
export type ConfirmTrust = (request: {
    path: string;
    hash: string;
    files: string[];
}) => Promise<boolean>;
export declare class UntrustedPlugin extends Error {
    readonly path: string;
    constructor(path: string, detail: string);
}
export declare function isConfirmed(p: Plugin): boolean;
/** requireTrust 的结果，只能由它创建，只能使用一次 */
export interface TrustGrant {
    readonly hash: string;
    readonly path: string;
}
export interface TrustOptions {
    trust: TrustStore;
    confirm: ConfirmTrust;
    now?: () => string;
}
/** 查确认记录，没有就请求确认并保存；拒绝时抛出 UntrustedPlugin。必须在执行任何项目层代码之前调用 */
export declare function requireTrust(request: {
    path: string;
    hash: string;
    files: string[];
}, opts: TrustOptions): Promise<TrustGrant>;
/**
 * 插件的一个子集：只留下 keep 选中的工具和 hook，其余字段不变。例如宿主只把第三方插件的工具级 hook 交给子 Agent。
 * 只能去掉、不能加入，所以已确认的项目层插件的子集仍然算已确认（运行的仍是确认过的代码）
 */
export declare function subsetPlugin(plugin: Plugin, keep: {
    tools?: (t: Tool) => boolean;
    hooks?: (h: HookSpec) => boolean;
}): Plugin;
/** 凭确认结果把插件标记为项目层，Runtime 只接受这样标记过的项目层插件 */
export declare function asProjectPlugin(plugin: Plugin, grant: TrustGrant): Plugin;
/**
 * 加载项目层插件：先对整个目录计算哈希，未确认过的内容先请求确认，通过后才 import。
 * 入口模块的默认导出是 Plugin，或者返回 Plugin 的工厂函数（用 context 调用一次）。加载后 layer 固定为 "project"。
 */
export declare function loadProjectPlugin(dir: string, opts: TrustOptions & {
    entry?: string;
    context?: unknown;
}): Promise<Plugin>;
/**
 * 同 loadProjectPlugin，但返回一个工厂：宿主可以多次创建插件实例（例如每个会话一套），
 * 每次都传入自己的 context。确认只发生一次，工厂创建的每个实例都算作已确认的项目层插件。
 * 默认导出是 Plugin 对象时，工厂每次返回它的一份浅拷贝
 */
export declare function loadProjectPluginFactory(dir: string, opts: TrustOptions & {
    entry?: string;
}): Promise<(context?: unknown) => Promise<Plugin>>;
/** importProjectModule 的结果 */
export interface ProjectModule {
    /** 入口模块的命名空间对象 */
    module: unknown;
    /**
     * 把由这份代码创建的插件标记为已确认的项目层插件（layer 固定为 "project"），返回标记后的浅拷贝。
     * 可以多次调用，例如宿主每个会话用这份代码创建一个插件。只能交给 Runtime 由这个模块创建的插件
     */
    mark(plugin: Plugin): Plugin;
}
/**
 * 确认并导入一个项目层插件目录的入口模块，模块的形状由宿主决定（7.1）。
 * 依次：对整个目录计算哈希、检查入口在目录内、检查 import 不出目录、未确认过的内容请求确认、
 * 等过确认的再核对一次哈希（早已确认过的不再算）、导入。任何一步不通过都抛 UntrustedPlugin，且不执行插件的任何代码。
 * 只想加载默认导出内核插件的模块时，用 loadProjectPlugin / loadProjectPluginFactory
 */
export declare function importProjectModule(dir: string, opts: TrustOptions & {
    entry?: string;
}): Promise<ProjectModule>;
/**
 * 目录内容哈希：按相对路径排序，依次计入 路径、长度、内容。
 * 符号链接可能指向目录之外，一律拒绝。例外是 node_modules/.bin 下包管理器生成的命令链接：
 * 不计入哈希，但也只能指向目录之内，否则代码可以经它们加载没有哈希过的文件
 */
export declare function hashDir(root: string): Promise<{
    hash: string;
    files: string[];
}>;
```

## types.d.ts

```ts
import type { Layer } from "./hooks.ts";
export type Awaitable<T> = T | Promise<T>;
export type Origin = {
    by: "user";
} | {
    by: "model";
    provider: string;
    model: string;
} | {
    by: "tool";
    name: string;
} | {
    by: "plugin";
    id: string;
    source?: ContentSource;
} | {
    by: "runtime";
}
/** 宿主程序（发行版的 CLI、服务端等）通过 Runtime.record / Runtime.emit 写入（4.8） */
 | {
    by: "host";
};
/** 插件从配置层加载的内容（例如提示词文件）的出处（7.2） */
export interface ContentSource {
    layer: Layer;
    /** 相对于该配置层根目录的路径 */
    path: string;
    /** 内容的 sha256 */
    hash: string;
}
export type Trust = "trusted" | "untrusted";
interface BlockBase {
    origin: Origin;
    trust: Trust;
    /** 按 providerId 分组的私有数据，内核只透传 */
    ext?: Record<string, unknown>;
}
export type Block = (BlockBase & {
    kind: "text";
    text: string;
}) | (BlockBase & {
    kind: "image";
    source: unknown;
}) | (BlockBase & {
    kind: "document";
    source: unknown;
})
/** 视频：source 和图片一样，{ type: "base64", media_type: "video/mp4", data } 或 { type: "url", url }。只有能看视频的模型收得到，别的发出前换成说明 */
 | (BlockBase & {
    kind: "video";
    source: unknown;
}) | (BlockBase & {
    kind: "thinking";
    text: string;
}) | (BlockBase & {
    kind: "tool_use";
    id: string;
    name: string;
    input: unknown;
}) | (BlockBase & {
    kind: "tool_result";
    toolUseId: string;
    content: Block[];
    isError: boolean;
})
/** 内核不认识的 provider 专有块，内容全部在 ext 里 */
 | (BlockBase & {
    kind: "opaque";
});
export type ToolUseBlock = Extract<Block, {
    kind: "tool_use";
}>;
export interface Message {
    role: "user" | "assistant";
    content: Block[];
}
export interface PluginManifestEntry {
    id: string;
    version: string;
}
export interface SessionRef {
    sessionId: string;
    eventId: string;
}
export interface ChildRef {
    sessionId: string;
    seq: number;
}
export type UserInput = {
    kind: "message";
    content: Block[];
} | {
    kind: "approval";
    toolUseId: string;
    approved: boolean;
    reason?: string;
}
/**
 * 上一轮在模型回复之前就失败了（例如请求报错）：不追加新内容，用现有的消息重新请求模型。
 * 否则用户只能再发一条消息，历史里会留下连续几条"继续"。只能在最后一条消息是 user 时使用
 */
 | {
    kind: "retry";
}
/**
 * 对插件清单变化的确认（4.6）。只记录结果，不执行任何工作：批准后调用 recover() 继续未完成的工作。
 * 拒绝后只能换回可接受的插件清单
 */
 | {
    kind: "plugins";
    approved: boolean;
};
/** 恢复会话时插件变化的处理策略，严格程度 abort > ask > continue（4.6） */
export type ResumePolicy = "continue" | "ask" | "abort";
export type StopReason = "end" | "tool_use" | "max_tokens" | "refusal" | "pause" | "other";
/** aborted：被 Runtime.abort() 中断（4.4） */
export type TurnEndReason = "end" | "max_tokens" | "refusal" | "stopped" | "aborted" | "error";
/** 各 provider 统一的口径 */
export interface Usage {
    /** 输入总量，包括命中缓存和写入缓存的部分 */
    inputTokens?: number;
    outputTokens?: number;
    /** inputTokens 中命中缓存的部分 */
    cacheReadTokens?: number;
    /** inputTokens 中写入缓存的部分 */
    cacheWriteTokens?: number;
}
export type Decision = "allow" | "deny" | "ask";
export interface EventDataMap {
    "session.started": {
        plugins: PluginManifestEntry[];
        parent?: SessionRef;
    };
    "plugins.changed": {
        plugins: PluginManifestEntry[];
        resolution: ResumePolicy;
    };
    "input.received": UserInput;
    "model.requested": {
        requestHash: string;
    };
    "model.responded": {
        content: Block[];
        stopReason: StopReason;
        usage?: Usage;
    };
    "tool.decided": {
        toolUseId: string;
        decision: Decision;
        /** 经过 tool.before 改写后、实际要执行的参数 */
        input: unknown;
        reason?: string;
        decidedBy?: string;
    };
    "tool.interrupted": {
        toolUseId: string;
    };
    "tool.completed": {
        toolUseId: string;
        content: Block[];
        isError: boolean;
        child?: ChildRef;
    };
    "derived.recorded": {
        key: string;
        value: unknown;
    };
    "turn.ended": {
        reason: TurnEndReason;
        error?: string;
    };
    /** 宿主进程离开会话，会话仍可恢复（4.2） */
    "session.detached": Record<string, never>;
    "session.ended": Record<string, never>;
}
export type CoreEventType = keyof EventDataMap;
export interface LogEvent<T extends string = string> {
    v: 1;
    id: string;
    seq: number;
    at: string;
    type: T;
    data: T extends CoreEventType ? EventDataMap[T] : unknown;
    origin: Origin;
}
export type Phase = "new" | "idle" | "model" | "deciding" | "awaiting" | "tools" | "continuing" | "ending" | "ended";
export interface ToolResultRecord {
    content: Block[];
    isError: boolean;
    origin: Origin;
}
export interface PendingCall {
    toolUseId: string;
    name: string;
    input: unknown;
    decision?: Decision;
    reason?: string;
    decidedBy?: string;
    /** 做出最终决定的事件，子会话以它作为 parent 引用（3.4） */
    decidedAt?: string;
    /** 已决定执行，但之后插件清单变了：决定不再可靠，恢复时不自动重跑（4.6 第 3 款） */
    stale?: boolean;
    result?: ToolResultRecord;
}
export interface State {
    sessionId: string;
    lastSeq: number;
    phase: Phase;
    messages: Message[];
    /** 本轮模型提出的工具调用 */
    batch: PendingCall[];
    /**
     * 一轮进行中收到、还没并进 messages 的用户消息，按收到的顺序（4.4）。
     * 在一批工具结果之后、模型暂停之后、模型正常结束时（接着这一轮）、这一轮结束时并入
     */
    inbox: Message[];
    /** 最近一次被接受的插件清单 */
    plugins: PluginManifestEntry[];
    /** 尚未被接受的插件清单变化；存在时会话暂停（4.6） */
    held?: {
        plugins: PluginManifestEntry[];
        resolution: "ask" | "abort";
    };
    parent?: SessionRef;
    ending?: TurnEndReason;
    derived: Record<string, unknown>;
}
export type Effect = {
    type: "CallModel";
} | {
    type: "DecideTools";
    toolUseIds: string[];
} | {
    type: "RunTools";
    toolUseIds: string[];
} | {
    type: "AwaitInput";
    toolUseIds: string[];
} | {
    type: "DecideContinue";
} | {
    type: "EndTurn";
    reason: TurnEndReason;
};
export interface SystemSegment {
    text: string;
    stability: "stable" | "volatile";
    origin: Origin;
    /** 项目层加载的片段应当为 untrusted（7.2） */
    trust: Trust;
}
export interface ToolSpec {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
}
export interface ModelRequest {
    system: SystemSegment[];
    messages: Message[];
    tools: ToolSpec[];
    /** 按 providerId 分组，ext[providerId] 由该 provider 解释，内核只透传（4.7） */
    ext?: Record<string, unknown>;
}
export interface ModelResponse {
    /** 实际产生回复的 provider。包装 Provider 必须把被包装者的值传上来；缺省为 Provider.id（4.7） */
    provider?: string;
    /** 实际产生回复的模型 */
    model: string;
    content: Block[];
    stopReason: StopReason;
    usage?: Usage;
}
/**
 * 流式增量，只推送给订阅者，不记入日志（3.2）。
 * tool_input：工具调用参数的片段（JSON 文本，可能为空串，例如只带着工具名的第一块）。一般不显示，
 * 用来知道模型正在输出、计算输出速度；完整的参数以最终回复里的 tool_use 为准。
 * index：这一段属于回复里的第几块，同一块的增量一样；name：工具名，一般只在那个调用的第一块里给。两个都可以没有，只用来显示。
 * reset：此前推送的本次模型调用的增量全部作废，例如包装 Provider 重试或切换之前（4.7）
 */
export type Delta = {
    kind: "text" | "thinking" | "tool_input";
    text: string;
    index?: number;
    name?: string;
} | {
    kind: "reset";
};
/**
 * 把模型请求翻译成某个模型接口的调用，实现不属于内核（4.7）。
 * 可以包装另一个 Provider 来做路由、重试、限流：包装者必须转发 signal、原样传递 ext；
 * 调用失败时应当抛出 ProviderError
 */
export interface Provider {
    id: string;
    complete(request: ModelRequest, options: {
        signal: AbortSignal;
        onDelta?: (delta: Delta) => void;
    }): Promise<ModelResponse>;
}
export interface ToolContext {
    sessionId: string;
    toolUseId: string;
    signal: AbortSignal;
    /** 启动子会话时作为 parent 记录（3.4） */
    parent: SessionRef;
    /** 推送执行进度给订阅者，不记入日志，格式由工具和宿主约定（第六章） */
    progress(update: unknown): void;
}
export interface ToolResult {
    content: Block[] | string;
    isError?: boolean;
    /** 工具启动了子会话时，子会话的 ID 和最终 seq（3.4） */
    child?: ChildRef;
}
/** 工具的声明部分，交给关卡判断（4.4） */
export interface ToolInfo extends ToolSpec {
    effect: "read" | "write" | "external";
    concurrency: "safe" | "exclusive";
    idempotent: boolean;
}
export interface Tool extends ToolInfo {
    execute(input: unknown, ctx: ToolContext): Promise<ToolResult>;
}
export interface ToolCall {
    toolUseId: string;
    name: string;
    input: unknown;
}
/** tool.gate 的输入：最终参数，加上被调用工具的声明 */
export interface GatedToolCall extends ToolCall {
    tool: ToolInfo;
}
export interface ToolOutcome {
    call: ToolCall;
    content: Block[];
    isError: boolean;
}
export {};
```
