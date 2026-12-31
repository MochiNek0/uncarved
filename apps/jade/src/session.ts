// 会话：uncarved Runtime 的创建、恢复、切换（4.2），会话级作用域，afterTurn / send（4.3），兜底关卡（第 7 节）。

import { mkdir, open as openFile, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { JsonlLogStore } from "@uncarved/store-jsonl";
import {
  checkCompat,
  readAll,
  rebuild,
  definePlugin as kernelPlugin,
  InvalidTransition,
  Runtime,
  RuntimeBusy,
  type GateResult,
  type Layer,
  type LocalHookSpec,
  type LogEvent,
  type LogStore,
  type Plugin,
  type Provider,
  type RemoteHookSpec,
  type RuntimeNotice,
  type SessionRef,
  type State,
  type SystemSegment,
  type Tool,
  type UserInput,
} from "uncarved";
import {
  API_VERSION,
  PluginError,
  ServiceUnavailable,
  StaleContext,
  SYSTEM_KEY,
  type OpenOptions,
  type PluginModule,
  type PluginSource,
  type Secrets,
  type SendOptions,
  type ChildSession,
  type HistoryOptions,
  type Session,
  type SessionContext,
  type SessionManager,
  type StartedSession,
  type SessionTool,
  type SessionUI,
  type SpawnOptions,
  type StatusSegment,
  type SystemSection,
  type Text,
  type ToolMeta,
  type UI,
} from "./api.ts";
import { ambient, DISPOSE_TIMEOUT_MS, invoke, runEffect, Scope, type Owner } from "./membrane.ts";
import { endable, type EndableProvider } from "./reply.ts";
import { scopedSecrets } from "./secrets.ts";

/** 核心自己交给内核的插件：兜底关卡 */
export const CORE_PLUGIN_ID = "jade/core";

/** 兜底关卡拒绝时给模型看的话 */
export const NO_APPROVAL_REASON =
  "No permission plugin is active in this session, so only read-only tools may run. Ask the user to enable an approval plugin.";

/** 有插件要人工审批、但没有审批插件来问时，这一轮结束的原因 */
export const NO_APPROVER_ERROR = "A plugin asked for the user's approval, but no approval plugin is active in this session to ask.";

/** 会话管理器向宿主要的东西 */
export interface SessionHost {
  home: string;
  cwd: string;
  config(source: PluginSource): Readonly<Record<string, unknown>>;
  /** 当前激活的插件，按激活顺序 */
  active(): { source: PluginSource; module: PluginModule; owner: Owner; mark?: (p: Plugin) => Plugin }[];
  /** 宿主开始关闭了：不再打开会话 */
  closing?(): boolean;
  /** 在加入会话前激活延迟到会话阶段的插件 */
  prepareSession?(): Promise<void>;
  /** 以 owner 的身份取服务；核心自己取时 owner 是核心 */
  service<T extends object>(name: string, caller: Owner): T | undefined;
  /** 服务的提供者 id */
  provider(name: string): string | undefined;
  /** 核心自己的配置：用户 config.json 里的 "jade/core"（项目层的配置不能放宽这些上限） */
  coreConfig(): Readonly<Record<string, unknown>>;
  /** 一个插件的密钥（第 8 节）；会话 ctx 和进程 ctx 共享同一份 */
  secrets(plugin: string): Secrets;
  core: Owner;
  /** 插件的会话作用域：宿主隔离插件时一并关闭 */
  track(plugin: string, scope: Scope): void;
  untrack(plugin: string, scope: Scope): void;
  fault(plugin: string, reason: string): void;
  report(message: string): void;
  /** 在 plugin.json 里声明了 frontend 的插件（包括没激活的）：它们换了不算会话的插件变化，恢复时核心自己批准 */
  frontends?(): ReadonlySet<string>;
}

const KERNEL_LAYER: Record<PluginSource["layer"], Layer> = { bundled: "distro", user: "user", project: "project" };

/**
 * 日志里至少这么长的 base64（截图、粘贴的图片、PDF）存成 sessions/blobs 下的文件，行里只留文件名。
 * 截图多的会话原来全以 base64 写在 jsonl 里，日志大部分是图片；读出的事件不变（I-5）
 */
const BLOB_MIN_CHARS = 4096;

/** 会话日志默认保留多少天：用户 config.json 的 "jade/core".keepSessionDays，0 不清理 */
export const DEFAULT_KEEP_SESSION_DAYS = 30;
/** 两次清理之间至少隔多久（清理要读一遍全部日志），记在 state/sessions-pruned 的修改时间上 */
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
/** 删日志之前最多等插件（jade@1.beforeDelete）多久：一个卡住的插件不能让清理、退出一直等 */
const BEFORE_DELETE_MS = 30_000;
/** 后台清理时要退出了：再等插件这么久，等不到这次就不删，下次启动再清理。用户不该为清理等着退出 */
const BEFORE_DELETE_CLOSING_MS = 2000;

interface Part {
  source: PluginSource;
  owner: Owner;
  gates: number;
  /** 现在的工具（已包装成以插件身份执行）。session() 返回之后注册、撤销的也改在这里，下一项工作开始前重挂 Runtime 生效 */
  tools: Tool[];
  /** 按现在的工具表生成交给内核的插件。插件被隔离后不再交出工具；id、版本不变，所以重挂不算插件变化 */
  kernel(): Plugin;
}

/** 子会话：谁开的、开它时要的东西（SpawnOptions） */
interface Child {
  session: LiveSession;
  ref: SessionRef;
  /** 开它的插件 */
  by: string;
  label?: string;
  tools?: (t: SessionTool) => boolean;
  system?: string;
  /** 子会话用的模型名（SpawnOptions.model） */
  model?: string;
}

/** 核心放在子会话系统提示词最前面的委派说明（设计稿 live-tools-and-child-sessions 7.3） */
export const DELEGATION =
  "You are a sub-agent: another agent delegated a task to you. You cannot see its conversation, so the task you are given is all you know about it. " +
  "Nobody reads your intermediate messages; when you are done, reply with a self-contained report of what you did and found, including anything you could not do.";

/** 子会话的层数、同时数量的默认上限（7.2） */
export const DEFAULT_MAX_DEPTH = 1;
export const DEFAULT_MAX_ACTIVE = 8;
/** 离开会话时最多等它停下多久（毫秒）。不理会中止信号的工具、插件不能让关闭一直卡住 */
export const DEFAULT_CLOSE_TIMEOUT_MS = 10_000;

/**
 * store@1 的契约：内核的 LogStore，加一个可选的 release（宿主离开会话时调用），存储可以丢掉为它缓存的状态，
 * 之后再写也必须照常工作。这是 jade 和存储之间的约定，不属于内核（宪法 4.3）
 */
export type HostStore = LogStore & {
  /** options 是可选支持的：不认的存储照样给完整的内容 */
  read(sessionId: string, fromSeq?: number, options?: HistoryOptions): AsyncIterable<LogEvent>;
  release?(sessionId: string): void | Promise<void>;
  /** 全部会话的日志：ID 和版本号（日志变了版本号就变）。可选：没有它时 jade@1.logs 返回 undefined */
  list?(): Promise<{ sessionId: string; version: string }[]>;
};

async function readLog(store: HostStore, session: string, options?: HistoryOptions): Promise<LogEvent[]> {
  const out: LogEvent[] = [];
  for await (const e of store.read(session, undefined, options)) if (wanted(e, options)) out.push(e);
  return out;
}

/** 换掉的存储（store@1）可以不认 types：核心再筛一遍 */
const wanted = (e: LogEvent, options?: HistoryOptions) => !options?.types || options.types.includes(e.type);

type Job = { run: () => Promise<void>; resolve: () => void; reject: (e: unknown) => void };

interface Turn {
  stop?: { reason: unknown };
  wake?: () => void;
}

class LiveSession implements Session {
  readonly id: string;
  readonly parts: Part[] = [];
  rt!: Runtime;
  /** 排队的工作：一条输入，或者恢复（recover）。一次只跑一项，Runtime 同一时间只接受一个调用 */
  #queue: Job[] = [];
  /** 正在跑的那一项工作 */
  #job: Job | undefined;
  /** 现在的 Runtime 写日志经过的围栏。放弃一个 Runtime（abandon）时关上它的围栏，下一个 Runtime 用新的 */
  #fence: Fence = { writing: new Set() };
  #after: { fn: () => void | Promise<void>; owner: Owner }[] = [];
  #pump: Promise<void> | undefined;
  /** 离开时的原因；有了以后不再接受输入 */
  #left: Error | undefined;
  #report: (m: string) => void;
  /** 正在跑的这一轮（包括停下来等人工审批的时候）：stop 是要它结束的原因，wake 叫醒等审批的循环 */
  #turn: Turn | undefined;
  /** 交进来、还没交给内核的审批回答 */
  #answers: { input: UserInput; resolve: () => void; reject: (e: unknown) => void }[] = [];
  /** 审批插件是不是守着这个会话（第 7 节）：不是的话没有人会回答审批 */
  #attended: () => boolean;
  /** 插件订阅的运行时通知（ctx.session.subscribe） */
  #watchers = new Set<{ fn: (n: RuntimeNotice) => void; owner: Owner }>();
  /** 前端和核心订阅的运行时通知（Session.subscribe）。由会话自己持有、从当前的 Runtime 转发，重挂时不丢 */
  #listeners = new Set<(n: RuntimeNotice) => void>();
  #unsubscribe: (() => void) | undefined;
  /** Runtime 建好了（attach 之后）：session() 里登记的 afterTurn 等到这时才执行，那时 state() 才有 */
  #attached = false;
  /** 工具表变了，下一项工作开始前要重挂 Runtime */
  #stale = false;
  /** 重挂时旧实例已经 detach、新实例没建成：下次重挂不再 detach，离开时也不用 */
  #loose = false;
  #provider!: Provider;
  /** 交给 Runtime 的：能提前结束正在写的回复。只属于本会话，子会话用的是原来的 provider */
  #endable: EndableProvider | undefined;
  #plugins!: () => Plugin[];

  readonly #store: HostStore;
  /** 子会话的信息；顶层会话没有 */
  readonly child: Child | undefined;
  /** 第几层：顶层会话是 0 */
  depth = 0;
  /** 本会话开的、还没结束的子会话 */
  readonly children = new Set<LiveSession>();
  /** 子会话结束（Sessions.#end）的结果；结束时调用 onEnd（让出同时数量的名额） */
  ended: Promise<{ sessionId: string; seq: number }> | undefined;
  onEnd: (() => void) | undefined;

  constructor(id: string, store: HostStore, report: (m: string) => void, attended: () => boolean, child?: Child) {
    this.id = id;
    this.#store = store;
    this.#report = report;
    this.#attended = attended;
    this.child = child;
    if (child) this.depth = child.session.depth + 1;
  }

  /** 存储本身：读日志、开子会话、release 用。建 Runtime 用 runtimeStore() */
  get store(): HostStore {
    return this.#store;
  }

  /** 给现在要建的 Runtime 用的存储：这个 Runtime 被放弃以后，它的写入一律被拒 */
  runtimeStore(): LogStore {
    return fenced(this.#store, this.#fence);
  }

  get provider(): Provider {
    return this.#provider;
  }

  /** 给 Runtime 用的 provider，见 reply.ts */
  wrap(provider: Provider): Provider {
    return (this.#endable = endable(provider, () => {
      for (const m of this.rt.state.messages.toReversed()) {
        const by = m.content.find((b) => b.origin.by === "model")?.origin;
        if (by?.by === "model") return by;
      }
      return this.child?.model ? { model: this.child.model } : undefined;
    }));
  }

  endReply(): boolean {
    return this.#endable?.end() ?? false;
  }

  get left(): boolean {
    return this.#left !== undefined;
  }

  /** 子会话只保留开它的插件要的工具（SpawnOptions.tools） */
  keeps(t: Tool): boolean {
    const keep = this.child?.tools;
    if (!keep) return true;
    try {
      return keep(sessionTool(t)) === true;
    } catch {
      return false;
    }
  }

  history(options?: HistoryOptions): Promise<LogEvent[]> {
    return readLog(this.#store, this.id, options);
  }

  tool(name: string): SessionTool | undefined {
    for (const p of this.parts) {
      if (p.owner.scope.closed) continue;
      const t = p.tools.find((x) => x.name === name);
      if (!t || !this.keeps(t)) continue;
      return sessionTool(t);
    }
    return undefined;
  }

  get state(): State {
    return this.rt.state;
  }

  send(input: UserInput, options?: SendOptions): Promise<void> {
    // 对插件变化的确认不开始一轮（内核只记录结果）
    if (input.kind === "plugins") return this.#enqueue(() => this.rt.send(input));
    if (input.kind === "message" && options?.join) return this.#join(input);
    if (input.kind !== "approval") return this.#enqueue(() => this.#drive(() => this.rt.send(input)));
    // 审批的回答属于正在跑的这一轮，不排到它后面
    if (this.#left) return Promise.reject(this.#left);
    const turn = this.#turn;
    if (!turn) return Promise.reject(new Error(`session ${this.id}: no turn is waiting for approval`));
    return new Promise((resolve, reject) => {
      this.#answers.push({ input, resolve, reject });
      turn.wake?.();
    });
  }

  /**
   * 一条消息并进正在跑的一轮（宪法 4.4）：落盘就返回。没有在跑的一轮时和普通的 send 一样排队。
   * 停在等审批时内核没有在驱动，交给 #drive 的循环去送（和审批的回答同一条路），不和它的 endTurn、send 撞上
   */
  #join(input: UserInput): Promise<void> {
    if (this.#left) return Promise.reject(this.#left);
    const turn = this.#turn;
    const phase = this.#attached ? this.rt.phase : "new";
    const later = () => this.#enqueue(() => this.#drive(() => this.rt.send(input)));
    // 内核已经回到空闲（这一轮刚结束，afterTurn 还在跑）：直接 send 会在队列之外开始一轮
    if (!turn || phase === "new" || phase === "idle" || phase === "ended") return later();
    if (phase === "awaiting") {
      return new Promise((resolve, reject) => {
        this.#answers.push({ input, resolve, reject });
        turn.wake?.();
      });
    }
    // 内核在驱动这一轮：只记进日志，不另起驱动。刚好碰上它在开始或收尾（RuntimeBusy）时排到后面
    return this.rt.send(input).catch((e) => {
      if (e instanceof RuntimeBusy) return later();
      throw e;
    });
  }

  /**
   * 跑完一轮。内核停在等待人工审批（awaiting）时这一轮还没完：在这里等审批的回答交给内核，直到这一轮结束。
   * 等的时候被中止，或者没有审批插件来问，就结束这一轮（内核的 endTurn）
   */
  async #drive(start: () => Promise<void>): Promise<void> {
    const turn: Turn = {};
    this.#turn = turn;
    try {
      await start();
      while (this.rt.phase === "awaiting") {
        // 并进来的消息先交给内核（进收件箱），再看要不要停：和其他时候一轮中途说的话一样，
        // 中断时并进消息、jade/withdraw 能撤回，而不是这一轮结束后又作为新的一轮发出去
        for (let i = 0; i < this.#answers.length; ) {
          const a = this.#answers[i]!;
          if (a.input.kind !== "message") {
            i++;
            continue;
          }
          this.#answers.splice(i, 1);
          await this.rt.send(a.input).then(a.resolve, a.reject);
        }
        const stop = turn.stop ?? (this.#attended() ? undefined : { reason: new Error(NO_APPROVER_ERROR) });
        if (stop) {
          const reason = stop.reason ?? new Error("aborted");
          await this.rt.endTurn(reason);
          throw reason;
        }
        const next = this.#answers.shift();
        if (!next) {
          await new Promise<void>((wake) => (turn.wake = wake));
          turn.wake = undefined;
          continue;
        }
        try {
          await this.rt.send(next.input);
          next.resolve();
        } catch (e) {
          // 内核不认的回答（没有这个待批的调用）：只是这个回答作废，这一轮照常等
          if (e instanceof InvalidTransition && this.rt.phase === "awaiting") {
            next.reject(e);
            continue;
          }
          next.resolve();
          throw e;
        }
      }
    } finally {
      this.#turn = undefined;
      for (const a of this.#answers.splice(0)) {
        // 等审批时并进来、还没送到的消息不丢：排到后面，作为下一轮发
        if (a.input.kind === "message") void this.#enqueue(() => this.#drive(() => this.rt.send(a.input))).then(a.resolve, a.reject);
        else a.reject(new Error(`session ${this.id}: the turn ended before this approval was used`));
      }
    }
  }

  #enqueue(run: () => Promise<void>): Promise<void> {
    if (this.#left) return Promise.reject(this.#left);
    return new Promise((resolve, reject) => {
      this.#queue.push({ run, resolve, reject });
      // session() 执行期间（Runtime 还没建）排进来的等 attach 再开始
      if (this.#attached) this.#kick();
    });
  }

  afterTurn(fn: () => void | Promise<void>, owner: Owner): void {
    if (this.#left) return;
    this.#after.push({ fn, owner });
    if (this.#attached) this.#kick();
  }

  /** 离开会话：还没开始的输入全部拒绝、afterTurn 不再执行，再中止正在跑的一轮。之后的 send 直接拒绝 */
  leave(): void {
    this.#left ??= new Error(`session ${this.id} was closed before this input ran`);
    for (const job of this.#queue.splice(0)) job.reject(this.#left);
    this.#after.length = 0;
    this.abort(this.#left);
  }

  async idle(): Promise<void> {
    while (this.#pump) await this.#pump;
  }

  /**
   * 离开后等不到它停下（工具、插件不理会中止信号）：不再等这个 Runtime 了。它还卡在那里，之后它写日志一律被拒，
   * 迟到的结果写不进去；它的通知不再转发。正在等这项工作的调用方立即得到 reason。
   * 然后按日志恢复一个新的 Runtime 接手（和进程在这里退出后再恢复一样），由它写收尾的事件（detach、close）
   */
  async abandon(reason: Error): Promise<void> {
    const old = this.#fence;
    old.gone = reason;
    this.#fence = { writing: new Set() };
    this.#job?.reject(reason);
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    // 关围栏之前已经开始的写入（例如同一批里别的工具刚好完成）先写完，接手的才开始写：同一时间只有一个写入者（宪法 4.3）
    await Promise.allSettled(old.writing);
    this.#use(await Runtime.resume({ store: this.runtimeStore(), provider: this.wrap(this.#provider), plugins: this.#plugins(), sessionId: this.id }));
    this.#loose = false;
  }

  /**
   * 和输入排同一个队：恢复可能要跑完一整轮，这期间插件发来的输入排在它后面，而不是撞上 RuntimeBusy。
   * 上次停在等待人工审批的（进程被杀、崩溃）：内核再发一次 awaiting 通知，审批插件据此重新问（ctx.session.subscribe），
   * 这一轮接着等回答；没有审批插件守着时和平时一样直接结束
   */
  recover(): Promise<void> {
    return this.#enqueue(() => this.#drive(() => this.rt.recover()));
  }

  /** 插件订阅运行时通知，返回取消订阅。Runtime 建好之前就可以订阅（session() 里） */
  watch(fn: (n: RuntimeNotice) => void, owner: Owner): () => void {
    const w = { fn, owner };
    this.#watchers.add(w);
    return () => void this.#watchers.delete(w);
  }

  /** Runtime 建好之后调用一次。provider、plugins 留着给重挂用：plugins 每次按现在的工具表生成内核插件 */
  attach(rt: Runtime, provider: Provider, plugins: () => Plugin[]): void {
    this.#provider = provider;
    this.#plugins = plugins;
    this.#use(rt);
    this.#attached = true;
    if (this.#queue.length > 0 || this.#after.length > 0) this.#kick();
  }

  /** 换上一个 Runtime：通知从它转给订阅者。插件的回调以插件身份执行；出错只报告 */
  #use(rt: Runtime): void {
    this.#unsubscribe?.();
    this.rt = rt;
    this.#unsubscribe = rt.subscribe((n) => {
      for (const fn of this.#listeners) {
        try {
          fn(n);
        } catch {
          // 和内核一样：订阅者的错误不影响运行
        }
      }
      for (const w of this.#watchers) {
        if (w.owner.scope.closed) continue;
        try {
          invoke(w.owner, "session.subscribe", () => w.fn(n));
        } catch (e) {
          this.#report(e instanceof Error ? e.message : String(e));
        }
      }
    });
  }

  /** 工具表变了（会话中途注册、撤销工具，插件被隔离）：下一项工作开始前重挂。几次改动合并成一次 */
  invalidate(): void {
    if (this.#attached && !this.#left) this.#stale = true;
  }

  /**
   * 重挂：detach 旧实例，按现在的工具表 resume 同一个会话（设计稿 live-tools-and-child-sessions 3.2）。
   * 只在两项工作之间执行，内核这时不在跑。插件清单（id、版本）不变，内核不写 plugins.changed。
   * 失败时这项工作失败，下一项工作再试
   */
  async #remount(): Promise<void> {
    this.#stale = false;
    if (this.rt.phase === "ended") return;
    try {
      if (!this.#loose) {
        await this.rt.detach();
        this.#loose = true;
      }
      const rt = await Runtime.resume({ store: this.runtimeStore(), provider: this.wrap(this.#provider), plugins: this.#plugins(), sessionId: this.id });
      this.#loose = false;
      this.#use(rt);
    } catch (e) {
      this.#stale = true;
      throw new Error(`session ${this.id}: could not update its tools: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 结束会话（session.ended），子会话用完时。重挂到一半（旧实例已经 detach）时先恢复一个实例来写 */
  async close(): Promise<void> {
    if (this.#loose) {
      this.#use(await Runtime.resume({ store: this.runtimeStore(), provider: this.wrap(this.#provider), plugins: this.#plugins(), sessionId: this.id }));
      this.#loose = false;
    }
    if (this.rt.phase !== "ended") await this.rt.close();
  }

  /** 宿主离开会话时 detach；重挂到一半（旧实例已经 detach）时不用再写 */
  async detach(): Promise<void> {
    if (!this.#loose) await this.rt.detach();
  }

  abort(reason?: unknown): void {
    // Runtime 还没建（session() 执行期间、打开失败时）：没有在跑的
    this.rt?.abort(reason);
    // 停在等待人工审批时内核没有在跑，信号结束不了这一轮
    if (this.#turn) {
      this.#turn.stop = { reason };
      this.#turn.wake?.();
    }
  }

  subscribe(fn: (n: RuntimeNotice) => void): () => void {
    this.#listeners.add(fn);
    return () => void this.#listeners.delete(fn);
  }

  #kick(): void {
    this.#pump ??= this.#run().finally(() => {
      this.#pump = undefined;
      // #run 决定退出到这里之间排进来的输入：那时 #pump 还在，send 没有启动新的处理
      if (this.#queue.length > 0 || this.#after.length > 0) this.#kick();
    });
  }

  /** 一次处理一项排队的工作；每轮之后执行 afterTurn，它们可能又排进新的输入 */
  async #run(): Promise<void> {
    await null; // 让调用方先拿到 send 的 Promise
    for (;;) {
      const job = this.#queue.shift();
      this.#job = job;
      if (job) {
        try {
          if (this.#stale) {
            await this.#remount();
            // 重挂期间离开了会话：中止落在旧实例上，这项工作不再开始
            if (this.#left) throw this.#left;
          }
          await job.run();
          job.resolve();
        } catch (e) {
          job.reject(e);
        } finally {
          this.#job = undefined;
        }
      }
      if (this.#after.length > 0) await this.#runAfter();
      else if (!job) return;
    }
  }

  async #runAfter(): Promise<void> {
    const batch = this.#after.splice(0);
    for (const { fn, owner } of batch) {
      if (owner.scope.closed) continue;
      try {
        await invoke(owner, "afterTurn", fn);
      } catch (e) {
        this.#report(e instanceof Error ? e.message : String(e));
      }
    }
  }
}

export class Sessions implements SessionManager {
  readonly #host: SessionHost;
  #current: LiveSession | undefined;
  /** start 开的会话和交出去的句柄 */
  #started = new Map<LiveSession, StartedSession>();
  /** start 开的、正在离开的会话：小写的 id → 离开完 */
  #leaving = new Map<string, Promise<void>>();
  #store: HostStore | undefined;
  /** 这个进程开着的会话（包括正在打开的）：清理时不删 */
  #live = new Set<string>();
  /**
   * 还没拿到锁、还没进 #live 的会话（#build 里取存储之前就登记）：第一次取存储会在后台开始清理，
   * 清理在等锁期间看到的要恢复的会话不能删
   */
  #opening = new Set<string>();
  /** 后台在清理过期的日志：离开时等它结束 */
  #pruning: Promise<void> | undefined;
  /** 后台的清理不再等插件（离开时调用） */
  #quitPruning: () => void = () => {};
  /** 删日志之前要调用的（jade@1.beforeDelete） */
  #beforeDelete = new Set<() => Promise<void>>();
  /** 换会话串行进行 */
  #switching: Promise<unknown> = Promise.resolve();
  /** 正在运行的子会话数，和等着开的 */
  #running = 0;
  #waiting: (() => void)[] = [];
  /** 子会话的对话框排成一队，一次一个（7.4） */
  #dialogs: Promise<unknown> = Promise.resolve();
  /** 这个进程持有的会话锁（state/locks/<id>）和持有它的会话数 */
  #locks = new Map<string, number>();

  constructor(host: SessionHost) {
    this.#host = host;
  }

  get current(): Session | undefined {
    return this.#current;
  }

  /**
   * 新建或恢复一个会话，成功后它成为当前会话，旧会话离开（detach，仍可恢复）。
   * 是一个事务：任何一步失败，新会话的作用域全部撤销，旧会话不受影响（4.2）。
   * 单个插件的 session() 失败不算：这个插件不参加本会话，会话照常打开
   */
  open(opts: OpenOptions = {}): Promise<Session> {
    const run = this.#switching.then(() => this.#open(opts));
    this.#switching = run.catch(() => {});
    return run;
  }

  /** 当前会话离开（detach，仍可恢复）；start 开的会话一并离开。和 open、start 排同一个队：离开到一半时不会又开出一个来 */
  close(): Promise<void> {
    const run = this.#switching.then(() => this.#close());
    this.#switching = run.catch(() => {});
    return run;
  }

  async #close(): Promise<void> {
    if (this.#pruning) {
      const timer = setTimeout(() => this.#quitPruning(), BEFORE_DELETE_CLOSING_MS);
      await this.#pruning;
      clearTimeout(timer);
    }
    const old = this.#current;
    this.#current = undefined;
    if (old) await this.#leave(old);
    for (const h of [...this.#started.values()]) await h.close();
  }

  /** 和当前会话并存的会话（无头前端同时跑多个会话）：不成为当前会话，各自 close */
  start(opts: OpenOptions = {}): Promise<StartedSession> {
    const run = this.#switching.then(() => this.#start(opts));
    this.#switching = run.catch(() => {});
    return run;
  }

  async #start(opts: OpenOptions): Promise<StartedSession> {
    await this.#ready(opts.resume);
    // 同一个会话的日志不能同时挂两个 Runtime
    if (opts.resume !== undefined && (this.#isCurrent(opts.resume) || this.#isStarted(opts.resume))) {
      throw new Error(`session ${opts.resume} is already open`);
    }
    const s = await this.#build(opts);
    let closing: Promise<void> | undefined;
    const handle: StartedSession = {
      id: s.id,
      get state() {
        return s.state;
      },
      send: (input, options) => s.send(input, options),
      idle: () => s.idle(),
      recover: () => s.recover(),
      abort: (reason) => s.abort(reason),
      subscribe: (fn) => s.subscribe(fn),
      history: (options) => s.history(options),
      tool: (name) => s.tool(name),
      // 离开完（detach）才从 #started 去掉：离开期间再 start / open 同一个会话要等它离开完，不能两个 Runtime 同时写一份日志
      close: () => {
        if (closing) return closing;
        const key = s.id.toLowerCase();
        closing = this.#leave(s).finally(() => {
          this.#started.delete(s);
          if (this.#leaving.get(key) === closing) this.#leaving.delete(key);
        });
        this.#leaving.set(key, closing);
        return closing;
      },
    };
    this.#started.set(s, handle);
    return handle;
  }

  /** 一个会话的日志，只读，不打开它（前端显示子 Agent 的对话、jade@1.history）；没有这个会话时是空的。from、to：只要 seq 在这之间的（都包括在内），读到 to 就停 */
  async history(session: string, from?: number, to = Infinity, options?: HistoryOptions): Promise<LogEvent[]> {
    const store = this.#host.service<HostStore>("store@1", this.#host.core) ?? (this.#store ??= this.#defaultStore());
    try {
      if (from === undefined && to === Infinity) return await readLog(store, session, options);
      const out: LogEvent[] = [];
      for await (const e of store.read(session, from, options)) {
        if (e.seq <= to && wanted(e, options)) out.push(e);
        if (e.seq >= to) break;
      }
      return out;
    } catch (e) {
      if (options?.strict) throw e;
      return [];
    }
  }

  /** 全部会话的日志和版本号（jade@1.logs）；存储列不出来时 undefined */
  async logs(): Promise<{ session: string; version: string }[] | undefined> {
    const store = this.#host.service<HostStore>("store@1", this.#host.core) ?? (this.#store ??= this.#defaultStore());
    if (typeof store.list !== "function") return undefined;
    const all = await store.list();
    return all.map((l) => ({ session: String(l.sessionId), version: String(l.version) }));
  }

  /** 删日志之前调用 fn 并等它做完（jade@1.beforeDelete）；返回取消登记 */
  beforeDelete(fn: () => Promise<void>): () => void {
    const entry = () => fn();
    this.#beforeDelete.add(entry);
    return () => void this.#beforeDelete.delete(entry);
  }

  /** 要删日志了：让登记过的插件先读完。出错、超时的只报告，照样删。quit 结束时不再等，返回 false */
  async #announceDelete(quit?: Promise<void>): Promise<boolean> {
    let done = true;
    const gone = quit?.then(() => void (done = false));
    await Promise.all(
      [...this.#beforeDelete].map(async (fn) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`a plugin did not finish within ${BEFORE_DELETE_MS / 1000}s before session logs were deleted`)), BEFORE_DELETE_MS);
        });
        try {
          await Promise.race([fn(), late, ...(gone ? [gone] : [])]);
        } catch (e) {
          this.#host.report(e instanceof Error ? e.message : String(e));
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    return done;
  }

  /** delete 能不能用：会话存在插件给的存储（store@1）里时不能 */
  canDelete(): boolean {
    return !this.#host.service<HostStore>("store@1", this.#host.core);
  }

  /**
   * 删掉这些会话的日志，连同和它们互相引用的子 Agent 的会话（JsonlLogStore.delete）；返回删掉的会话 ID。
   * 这个进程里开着的、别的 jade 拿着会话锁的那一组不删（不在返回值里）。只有核心自己的日志存储能删
   */
  async delete(sessions: readonly string[]): Promise<string[]> {
    if (!this.canDelete()) throw new Error("the session store in use cannot delete sessions");
    const store = (this.#store ??= this.#defaultStore()) as JsonlLogStore;
    // 等后台的清理做完：两边同时删同一批文件没有意义
    await this.#pruning;
    await this.#announceDelete();
    return store.delete(sessions, { keep: await this.#openAnywhere() });
  }

  /** 哪些会话现在开着，不能删：这个进程的，和别的 jade 进程拿着锁的 */
  async #openAnywhere(): Promise<(id: string) => boolean> {
    const dir = path.dirname(this.#lockFile("x"));
    const elsewhere = new Set<string>();
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      // 别的进程拿着的，和刚建好还没写进程号的（正在被打开）都算开着
      if ((await lockHolder(path.join(dir, name))) !== "stale") elsewhere.add(name.toLowerCase());
    }
    // 这几个集合里都是小写的 ID，存储给的是日志文件名里的原样
    return (id) => {
      const key = id.toLowerCase();
      return this.#live.has(key) || this.#opening.has(key) || this.#locks.has(key) || elsewhere.has(key);
    };
  }

  /** 日志文件名不分大小写，比较 ID 也不分 */
  #isStarted(id: string): boolean {
    return [...this.#started.keys()].some((s) => s.id.toLowerCase() === id.toLowerCase());
  }

  #isCurrent(id: string): boolean {
    return this.#current?.id.toLowerCase() === id.toLowerCase();
  }

  /** 宿主在关闭时不再开会话；要恢复的会话是 start 开的、正在离开：等它离开完 */
  async #ready(id: string | undefined): Promise<void> {
    if (this.#host.closing?.()) throw new Error("jade is closing");
    if (id !== undefined) await this.#leaving.get(id.toLowerCase())?.catch(() => {});
  }

  async #open(opts: OpenOptions): Promise<Session> {
    await this.#ready(opts.resume);
    // 同一个会话的日志不能同时挂两个 Runtime：start 开着的不能再成为当前会话
    if (opts.resume !== undefined && this.#isStarted(opts.resume)) throw new Error(`session ${opts.resume} is already open`);
    // 恢复的就是当前会话：先离开再打开。照平时的顺序，旧的离开时写的 session.detached 会让新的之后每次写入都被存储拒绝。
    // 这时打开失败的话没有当前会话了（它仍可恢复），所以最可能的原因（没有模型）先看
    if (opts.resume !== undefined && !opts.fork && this.#isCurrent(opts.resume) && this.#host.service("provider@1", this.#host.core)) {
      const old = this.#current!;
      this.#current = undefined;
      await this.#leave(old);
    }
    const s = await this.#build(opts);
    // 提交：新会话成为当前会话，然后旧会话离开
    const old = this.#current;
    this.#current = s;
    if (old) await this.#leave(old);
    return s;
  }

  /** 建好一个会话（全部插件加入、Runtime 建好）。任何一步失败，新会话的作用域全部撤销 */
  async #build(opts: OpenOptions): Promise<LiveSession> {
    const host = this.#host;
    const provider = host.service<Provider>("provider@1", host.core);
    if (!provider) throw new ServiceUnavailable("provider@1", "(none): no active plugin provides a model");
    if (opts.fork && opts.resume !== undefined) throw new Error("sessions.open: resume and fork cannot be used together");
    const id = opts.resume ?? crypto.randomUUID();
    const key = id.toLowerCase();
    this.#opening.add(key);
    let store: HostStore;
    try {
      store = host.service<HostStore>("store@1", host.core) ?? (this.#store ??= this.#defaultStore());
      // 别的 jade 进程开着这个会话时不能再开：两个进程写同一份日志，后写的那个会被存储拒绝，它的会话就断了
      await this.#lock(id);
      this.#live.add(key);
    } finally {
      this.#opening.delete(key);
    }
    const s: LiveSession = new LiveSession(id, store, host.report, () => this.#guarded(s));
    let rt: Runtime;
    const core = this.#corePlugin(s);
    const kernelPlugins = () => [core, ...s.parts.map((p) => p.kernel())];
    try {
      // 复制出的会话：先写好日志，再和恢复一样打开。打开失败时留下的日志没人引用，不影响原会话
      if (opts.fork) await copyLog(store, opts.fork.session, opts.fork.before, s.id);
      // 子会话（日志里有 parent）不能单独打开：开它的插件给的工具范围、系统提示词、模型只在那时的内存里，
      // 单独打开它就成了带着全部工具、没有委派说明的顶层会话（I-5）。它的日志只读（history），父会话恢复后需要时开新的子会话
      if (opts.resume !== undefined || opts.fork) {
        s.depth = await depthOf(store, s.id);
        if (s.depth > 0) throw new Error(`session ${opts.resume ?? opts.fork!.session} is a sub-agent's session and cannot be opened on its own; its log can still be read`);
      }
      await host.prepareSession?.();
      await this.#joinAll(s);
      const plugins = kernelPlugins();
      rt = opts.resume !== undefined || opts.fork
        ? await Runtime.resume({ store: s.runtimeStore(), provider: s.wrap(provider), plugins, sessionId: s.id })
        : await Runtime.create({ store: s.runtimeStore(), provider: s.wrap(provider), plugins, sessionId: s.id });
      if (frontendsOnly(rt.state, host.frontends?.(), plugins)) await rt.send({ kind: "plugins", approved: true });
    } catch (e) {
      // session() 里排进来的输入不会再执行了
      s.leave();
      await this.#closeParts(s);
      this.#live.delete(s.id.toLowerCase());
      await this.#unlock(id);
      throw e;
    }
    s.attach(rt, provider, kernelPlugins);
    s.subscribe((n) => {
      if (n.type === "hook-error") host.report(`plugin ${n.info.plugin} failed at ${n.info.point}: ${n.info.error instanceof Error ? n.info.error.message : String(n.info.error)}`);
    });
    return s;
  }

  /** 核心自己的日志存储（$JADE_HOME/sessions）；第一次用时在后台清理过期的日志 */
  #defaultStore(): JsonlLogStore {
    const store = new JsonlLogStore(path.join(this.#host.home, "sessions"), { blobMinChars: BLOB_MIN_CHARS });
    this.#pruning = this.#prune(store).catch((e) => this.#host.report(`cleaning up old sessions failed: ${e instanceof Error ? e.message : String(e)}`));
    return store;
  }

  /** 删掉 keepSessionDays 天没用过的会话和离开了的空会话，一天最多一次 */
  async #prune(store: JsonlLogStore): Promise<void> {
    const v = this.#host.coreConfig().keepSessionDays;
    const days = typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : DEFAULT_KEEP_SESSION_DAYS;
    if (days === 0) return;
    const mark = path.join(this.#host.home, "state", "sessions-pruned");
    const last = await stat(mark).then((s) => s.mtimeMs, () => 0);
    if (Date.now() - last < PRUNE_EVERY_MS) return;
    // 先记下时间：同时启动的另一个进程不再重复清理
    await mkdir(path.dirname(mark), { recursive: true });
    await writeFile(mark, "");
    const quit = new Promise<void>((resolve) => (this.#quitPruning = resolve));
    if (!(await this.#announceDelete(quit))) {
      // 插件没读完就要退出了：不删，也不算清理过
      await rm(mark, { force: true });
      return;
    }
    await store.prune({ before: Date.now() - days * 24 * 60 * 60 * 1000, keep: await this.#openAnywhere() });
  }

  /** 子会话的上限（7.2）和离开会话时最多等多久：用户 config.json 的 "jade/core" */
  #limits(): { maxDepth: number; maxActive: number; closeTimeoutMs: number } {
    const c = this.#host.coreConfig();
    const n = (v: unknown, d: number, min: number) => (typeof v === "number" && Number.isInteger(v) && v >= min ? v : d);
    return {
      maxDepth: n(c.maxDepth, DEFAULT_MAX_DEPTH, 0),
      maxActive: n(c.maxActive, DEFAULT_MAX_ACTIVE, 1),
      closeTimeoutMs: n(c.closeTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS, 0),
    };
  }

  /**
   * 等离开的会话停下，最多 closeTimeoutMs。等不到就放弃它的 Runtime、换一个接手（LiveSession.abandon），返回原因。
   * 还没结果的工具多半不理会中止信号（宪法 I-9）：归到提供它的插件，记一次故障（5.4 的连续故障计数）。
   * 和插件加入会话失败一样只记故障、不隔离：一条命令卡住不该让整个插件在这个进程里停掉
   */
  async #stopped(s: LiveSession): Promise<Error | undefined> {
    const { closeTimeoutMs: ms } = this.#limits();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopped = await Promise.race([
      s.idle().then(() => true),
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms))),
    ]);
    clearTimeout(timer);
    if (stopped) return undefined;
    const names = s.rt?.phase === "tools" ? [...new Set(s.rt.state.batch.filter((c) => c.decision === "allow" && !c.result).map((c) => c.name))] : [];
    const blamed = names.map((name) => ({ name, plugin: s.parts.find((p) => p.tools.some((t) => t.name === name))?.source.manifest.id }));
    const who = blamed.length > 0 ? blamed.map((b) => `tool ${b.name}${b.plugin ? ` of plugin ${b.plugin}` : ""}`).join(", ") : "a tool or plugin";
    const why = `session ${s.id} did not stop within ${ms} ms of being closed (${who} ignored the abort signal); stopped waiting for it, it can be resumed later`;
    this.#host.report(why);
    for (const b of blamed) if (b.plugin) this.#host.fault(b.plugin, `tool ${b.name} did not stop within ${ms} ms when its session was closed`);
    const reason = new Error(why);
    try {
      await s.abandon(reason);
    } catch (e) {
      this.#host.report(`session ${s.id}: could not take it over after it did not stop: ${e instanceof Error ? e.message : String(e)}`);
    }
    return reason;
  }

  /** 开子会话（ctx.session.spawn）：所有插件照常加入，Runtime.create 带 parent。不会成为当前会话 */
  async #spawn(parent: LiveSession, opts: SpawnOptions, by: string): Promise<ChildSession> {
    if (!opts || typeof opts !== "object" || opts.parent?.sessionId !== parent.id || typeof opts.parent.eventId !== "string") {
      throw new Error(`plugin ${by}: spawn needs parent: the ToolContext.parent of a tool call in this session`);
    }
    if (parent.left) throw new Error(`session ${parent.id} was closed`);
    const { maxDepth, maxActive } = this.#limits();
    if (parent.depth + 1 > maxDepth) {
      throw new Error(
        maxDepth === 0
          ? `sub-agents are turned off ("jade/core": { "maxDepth": 0 } in config.json)`
          : `sub-agents can be nested at most ${maxDepth} level${maxDepth > 1 ? "s" : ""} deep; this session is already at level ${parent.depth} (raise "jade/core": { "maxDepth" } in config.json)`,
      );
    }
    const signal = opts.signal instanceof AbortSignal ? opts.signal : undefined;
    // 同时数量的上限：顶层会话开的等前面的结束；子会话开的直接报错，它自己占着名额，等下去可能谁都等不到
    while (this.#running >= maxActive) {
      if (parent.depth > 0) throw new Error(`${maxActive} sub-agents are already running; a sub-agent cannot wait for a slot (raise "jade/core": { "maxActive" } in config.json)`);
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", stop);
          resolve();
        };
        const stop = () => {
          const i = this.#waiting.indexOf(wake);
          if (i >= 0) this.#waiting.splice(i, 1);
          reject(signal!.reason);
        };
        if (signal?.aborted) return stop();
        signal?.addEventListener("abort", stop, { once: true });
        this.#waiting.push(wake);
      });
    }
    if (signal?.aborted) {
      // 被叫醒时已经中止：名额让给下一个等着的
      this.#waiting.shift()?.();
      throw signal.reason;
    }
    this.#running++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#running--;
      this.#waiting.shift()?.();
    };
    if (parent.left) {
      release();
      throw new Error(`session ${parent.id} was closed`);
    }
    const host = this.#host;
    const provider = opts.provider ?? parent.provider;
    // 换了 provider 却没说模型名时不知道它是哪个模型，不沿用父会话的
    const model = typeof opts.model === "string" && opts.model ? opts.model : opts.provider ? undefined : parent.child?.model;
    const child: Child = {
      session: parent,
      ref: { sessionId: opts.parent.sessionId, eventId: opts.parent.eventId },
      by,
      ...(typeof opts.label === "string" && opts.label ? { label: opts.label } : {}),
      ...(typeof opts.tools === "function" ? { tools: opts.tools } : {}),
      ...(typeof opts.system === "string" && opts.system ? { system: opts.system } : {}),
      ...(model ? { model } : {}),
    };
    const s: LiveSession = new LiveSession(crypto.randomUUID(), parent.store, host.report, () => this.#guarded(s), child);
    const core = this.#corePlugin(s);
    const delegation = this.#delegation(child);
    const kernelPlugins = () => [core, ...s.parts.map((p) => p.kernel()), delegation];
    let rt: Runtime;
    try {
      await host.prepareSession?.();
      await this.#joinAll(s);
      rt = await Runtime.create({ store: s.runtimeStore(), provider: s.wrap(provider), plugins: kernelPlugins(), sessionId: s.id, parent: child.ref });
    } catch (e) {
      s.leave();
      await this.#closeParts(s);
      release();
      throw e;
    }
    s.attach(rt, provider, kernelPlugins);
    s.subscribe((n) => {
      if (n.type === "hook-error") host.report(`plugin ${n.info.plugin} failed at ${n.info.point} in a sub-agent: ${n.info.error instanceof Error ? n.info.error.message : String(n.info.error)}`);
    });
    s.onEnd = release;
    // Runtime 建好了才算父会话的子会话：父会话离开时结束它要用 Runtime。开的期间父会话离开了：马上结束
    parent.children.add(s);
    if (parent.left) {
      await this.#end(s);
      throw new Error(`session ${parent.id} was closed`);
    }
    let closing: Promise<{ sessionId: string; seq: number }> | undefined;
    return {
      id: s.id,
      send: (input) => s.send(input),
      get state() {
        return s.state;
      },
      subscribe: (fn) => s.subscribe(fn),
      abort: (reason) => s.abort(new Error(reason ?? `stopped by plugin ${by}`)),
      close: () => (closing ??= this.#end(s)),
    };
  }

  /** 结束子会话：先结束它的子会话，中止正在跑的工作，写 session.ended，关闭插件的作用域。返回 ChildRef */
  async #end(s: LiveSession): Promise<{ sessionId: string; seq: number }> {
    if (s.ended) return s.ended;
    s.ended = (async () => {
      s.leave();
      // 子会话同时结束：各自最多等 closeTimeoutMs，不一个个累加
      await Promise.all([...s.children].map((c) => this.#end(c)));
      // 等不到它停下时由接手的 Runtime 结束这一轮（aborted，没结果的调用记为错误）再写 session.ended，和正常结束的日志一样收尾
      const abandoned = await this.#stopped(s);
      try {
        if (abandoned) await s.rt.endTurn(abandoned);
        await s.close();
      } catch (e) {
        this.#host.report(`sub-agent session ${s.id}: could not end it: ${e instanceof Error ? e.message : String(e)}`);
      }
      // 放掉日志的锁再交还会话：别的进程接着打开时不用等
      await Promise.resolve(s.store.release?.(s.id)).catch(() => {});
      await this.#closeParts(s);
      s.child?.session.children.delete(s);
      s.onEnd?.();
      return { sessionId: s.id, seq: s.rt.lastSeq };
    })();
    return s.ended;
  }

  /**
   * 子会话里的 ui@1：没有会话界面（状态栏、输入框）；对话框在整个进程里排成一队，一次一个，标题前标上是哪个子 Agent（7.4）
   */
  #childUI(ui: UI, s: LiveSession): UI {
    const name = s.child?.label ?? "sub-agent";
    const queued = <T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T | undefined> => {
      let started = false;
      const run = this.#dialogs.then(() => {
        if (signal?.aborted) return undefined;
        started = true;
        return fn();
      });
      this.#dialogs = run.catch(() => {});
      if (!signal) return run;
      // 还没轮到就中止了：马上返回，不等前面的人答完（不然离开会话时像是这个插件不理会中止）。轮到以后由前端处理中止
      return new Promise((resolve, reject) => {
        const stop = () => void (!started && resolve(undefined));
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
        run.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
      });
    };
    return new Proxy(ui, {
      get: (target, prop) => {
        if (prop === "session") return undefined;
        if (prop === "select") {
          return (req: Parameters<UI["select"]>[0], signal?: AbortSignal) =>
            queued(signal, () => target.select({ ...req, title: `[${name}] ${req.title}` }, signal));
        }
        if (prop === "input") {
          return (req: Parameters<UI["input"]>[0], signal?: AbortSignal) =>
            queued(signal, () => target.input({ ...req, title: `[${name}] ${req.title}` }, signal));
        }
        if (prop === "ask") {
          // 前端可能按连没连上外壳决定有没有 ask：每次读的时候看
          const ask = Reflect.get(target, "ask") as UI["ask"];
          if (!ask) return undefined;
          return (req: Parameters<NonNullable<UI["ask"]>>[0], signal?: AbortSignal) =>
            queued(signal, () => ask.call(target, { ...req, from: req.from ?? name }, signal));
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  }

  /** 全部激活的插件依次加入。等着某个插件时别的可能被隔离：按开始时的名单走，跳过已经停了的 */
  async #joinAll(s: LiveSession): Promise<void> {
    for (const p of [...this.#host.active()]) if (p.module.session && !p.owner.scope.closed) await this.#join(s, p);
  }

  /** 一个插件加入会话：执行它的 session()，失败就撤销它这次的注册 */
  async #join(s: LiveSession, p: { source: PluginSource; module: PluginModule; owner: Owner; mark?: (p: Plugin) => Plugin }): Promise<void> {
    const host = this.#host;
    const { manifest, layer } = p.source;
    const id = manifest.id;
    const scope = new Scope(id);
    const owner: Owner = { plugin: id, scope, session: s.id };
    /** 这个插件的工具，已包装；加入成功后就是 part.tools */
    const tools: Tool[] = [];
    const hooks: (LocalHookSpec | RemoteHookSpec)[] = [];
    let open = true;
    let part: Part | undefined;
    /** 现在交给内核的工具里叫这个名字的是谁的（被隔离的插件的工具已经不交给内核，不算） */
    const holder = (name: string) => s.parts.find((x) => !x.owner.scope.closed && x.tools.some((t) => t.name === name));
    const declared = (name: string, lists: (readonly string[] | undefined)[]) => {
      if (scope.closed) throw new StaleContext(id);
      if (!lists.some((l) => l?.includes(name))) throw new Error(`plugin ${id}: ${name} is not declared in plugin.json`);
    };
    // 前端给这个插件在这个会话里的状态栏段落和输入框（4.3）。界面的东西出问题不连累插件：调用失败当作没有
    const sessionUI = this.#sessionUI(s, id, owner);
    if (sessionUI) {
      try {
        scope.add(() => sessionUI.dispose());
      } catch {
        // 作用域已经关了：没有要清理的
      }
    }
    /** 子会话里的 ui@1 换成排队、标名字的那份 */
    const forSession = <T extends object>(name: string, h: T | undefined): T | undefined =>
      h && s.child && name === "ui@1" ? (this.#childUI(h as unknown as UI, s) as unknown as T) : h;
    const uiCall = (fn: () => void) => {
      try {
        fn();
      } catch {
        // 前端不在了（例如它的作用域已关闭）
      }
    };
    const ctx: SessionContext = {
      plugin: id,
      signal: scope.signal,
      cwd: host.cwd,
      home: host.home,
      config: host.config(p.source),
      secrets: scopedSecrets(host.secrets(id), () => scope.closed, id),
      ...(sessionUI
        ? {
            status: (text: string | StatusSegment | undefined) => uiCall(() => sessionUI.status(statusSegment(text))),
            // 带样式的文字（Text）原样交给前端，由它决定怎么画
            ...(sessionUI.panel ? { panel: (text: Text | undefined) => uiCall(() => sessionUI.panel!(text)) } : {}),
            // 项目层插件拿不到输入框（第 7 节）：克隆的仓库不能替用户写字
            ...(sessionUI.draft && layer !== "project" ? { input: sessionUI.draft } : {}),
          }
        : {}),
      require: <T extends object>(name: string): T => {
        declared(name, [manifest.requires]);
        const h = forSession<T>(name, host.service<T>(name, owner));
        if (!h) throw new ServiceUnavailable(name, "(none)");
        return h;
      },
      service: <T extends object>(name: string): T | undefined => {
        declared(name, [manifest.requires, manifest.optional]);
        return forSession<T>(name, host.service<T>(name, owner));
      },
      effect: (start) => runEffect(owner, start, (e) => host.report(e instanceof Error ? e.message : String(e))),
      report: (message) => {
        if (scope.closed) throw new StaleContext(id);
        host.report(`${id}: ${String(message)}`);
      },
      session: {
        id: s.id,
        afterTurn: (fn) => {
          if (scope.closed) throw new StaleContext(id);
          s.afterTurn(fn, owner);
        },
        send: (input, options) => {
          if (scope.closed) throw new StaleContext(id);
          if (layer === "project") throw new Error(`plugin ${id}: project plugins cannot send input on the user's behalf`);
          return s.send(input, options);
        },
        abort: (reason) => {
          if (scope.closed) throw new StaleContext(id);
          if (layer === "project") throw new Error(`plugin ${id}: project plugins cannot stop turns on the user's behalf`);
          const why = new Error(reason ?? `stopped by plugin ${id}`);
          s.abort(why);
          // 子会话里替用户喊停（例如审批时按 Esc）：用户要停的是整件事，顶层会话这一轮也停，不让父会话拿着结果接着干
          let top = s;
          while (top.child) top = top.child.session;
          if (top !== s) top.abort(why);
        },
        endReply: () => {
          if (scope.closed) throw new StaleContext(id);
          if (layer === "project") throw new Error(`plugin ${id}: project plugins cannot end replies on the user's behalf`);
          return s.endReply();
        },
        state: () => {
          if (scope.closed) throw new StaleContext(id);
          // session() 执行期间 Runtime 还没建（全部插件加入之后才建）
          if (!s.rt) throw new Error(`plugin ${id}: the session's state is not available while session() runs`);
          return s.rt.state;
        },
        phase: () => {
          if (scope.closed) throw new StaleContext(id);
          if (!s.rt) throw new Error(`plugin ${id}: the session's phase is not available while session() runs`);
          return s.rt.phase;
        },
        history: (options) => {
          if (scope.closed) return Promise.reject(new StaleContext(id));
          return s.history(options);
        },
        subscribe: (fn) => {
          if (scope.closed) throw new StaleContext(id);
          const off = s.watch(fn, owner);
          scope.add(off);
          return off;
        },
        tool: (name) => {
          if (scope.closed) throw new StaleContext(id);
          return s.tool(name);
        },
        ...(s.child ? { parent: { ...s.child.ref } } : {}),
        depth: s.depth,
        ...(s.child?.model ? { model: s.child.model } : {}),
        canSpawn: layer !== "project" && s.depth < this.#limits().maxDepth,
        spawn: (opts) => {
          if (scope.closed) return Promise.reject(new StaleContext(id));
          if (layer === "project") return Promise.reject(new Error(`plugin ${id}: project plugins cannot open sub-agent sessions`));
          return this.#spawn(s, opts, id);
        },
      },
      kernel: {
        tool: (t) => {
          if (scope.closed) throw new StaleContext(id);
          const tool = liveTool({ ...t, ...toolMeta(id, layer, t) }, owner);
          if (!open) {
            // session() 返回之后注册的从下一项工作起生效（重挂 Runtime）。重名的在这里拒绝，不能让重挂失败
            if (!part) throw new Error(`plugin ${id}: did not join session ${s.id}`);
            const other = holder(tool.name);
            if (other) throw new Error(`plugin ${id}: tool ${tool.name} is already registered by ${other.source.manifest.id}`);
          }
          tools.push(tool);
          if (!open) s.invalidate();
          let done = false;
          return () => {
            if (done) return;
            done = true;
            const i = tools.indexOf(tool);
            if (i < 0) return;
            tools.splice(i, 1);
            if (part) s.invalidate();
          };
        },
        hook: (h) => {
          if (!open) throw new Error(`plugin ${id}: hooks can only be registered while session() runs`);
          hooks.push(h);
        },
      },
    };
    host.track(id, scope);
    try {
      await invoke(owner, "session", () => p.module.session!(ctx));
    } catch (e) {
      open = false;
      host.untrack(id, scope);
      await scope.close();
      const reason = e instanceof PluginError && e.plugin === id ? String((e.cause as Error)?.message ?? e.message) : e instanceof Error ? e.message : String(e);
      host.report(`plugin ${id} did not join session ${s.id}: ${reason}`);
      host.fault(id, reason);
      return;
    }
    open = false;
    // session() 执行期间被隔离了：不加入，别的插件和会话照常
    if (scope.closed) {
      host.untrack(id, scope);
      return;
    }
    // 内核构造 Runtime 时会因为重名工具、不合法的 hook 拒绝整个会话：提前检查，只排除这一个插件
    // 和别的插件重名不一定是这个插件的错（先加入的留下），不记故障；自己注册了两个同名工具、hook 不合法是它自己写错了，
    // 和 session() 抛错一样记一次故障（5.4），连续几次就自动停用
    const clash = tools.find((t) => holder(t.name));
    const twice = tools.find((t, i) => tools.findIndex((x) => x.name === t.name) !== i);
    const own = twice ? `tool ${twice.name} is registered twice` : compatProblem(id, manifest.version, hooks);
    const problem = clash ? `tool ${clash.name} is already registered by ${holder(clash.name)!.source.manifest.id}` : own;
    if (problem) {
      host.untrack(id, scope);
      await scope.close();
      host.report(`plugin ${id} did not join session ${s.id}: ${problem}`);
      if (!clash) host.fault(id, problem);
      return;
    }
    const live = hooks.map((h) => liveHook(h, owner));
    part = {
      source: p.source,
      owner,
      gates: hooks.filter((h) => h.kind === "gate" && h.point === "tool.gate").length,
      tools,
      kernel: () =>
        this.#confirmed(p, kernelPlugin({
          id,
          version: manifest.version,
          layer: KERNEL_LAYER[layer],
          // 写日志的能力调用时才检查，推不出来（definePlugin 只补 hook 用到的）；jade 的插件都可以写
          needs: ["log:record", "log:emit"],
          tools: scope.closed ? [] : tools.filter((t) => s.keeps(t)),
          hooks: live,
        })),
    };
    s.parts.push(part);
    // 插件被隔离（作用域关闭）：它的工具从下一项工作起不再给模型看
    scope.add(() => s.invalidate());
  }

  /** 项目层插件交给内核的插件要用确认时拿到的 mark 标记，否则内核拒绝整个会话 */
  #confirmed(p: { source: PluginSource; mark?: (p: Plugin) => Plugin }, plugin: Plugin): Plugin {
    if (p.source.layer !== "project") return plugin;
    if (!p.mark) throw new Error(`plugin ${p.source.manifest.id}: project plugin was not confirmed`);
    return p.mark(plugin);
  }

  /**
   * 前端给这个插件在这个会话里的状态栏段落和输入框（4.3）。没有 ui@1、或前端不提供会话界面时没有；
   * 获取失败也只当作没有：界面上的东西坏了不该让插件加入不了会话
   */
  #sessionUI(s: LiveSession, plugin: string, owner: Owner): SessionUI | undefined {
    // 子会话不是当前会话，没有自己的界面（4.2）
    if (s.child) return undefined;
    try {
      const ui = this.#host.service<UI>("ui@1", owner);
      return ui?.session?.({ session: s.id, plugin });
    } catch {
      return undefined;
    }
  }

  /**
   * 兜底关卡（第 7 节）：approval@1 的提供者没有在本会话里注册仍然有效的 tool.gate 时，拒绝非只读工具。
   * 只认审批插件：其他插件的 gate（例如拒绝重复调用）全部弃权时内核会放行，不能让兜底关卡因此让开。
   * 项目层的提供者也不算：克隆的仓库不能放宽审批
   */
  #corePlugin(s: LiveSession): Plugin {
    const gate = (call: { tool: { effect: string } }): GateResult =>
      this.#guarded(s) || call.tool.effect === "read" ? { decision: "abstain" } : { decision: "deny", reason: NO_APPROVAL_REASON };
    // 发出的系统提示词：排在最后，看到的是别的插件都加完了的；和日志里上次记的不一样时写进日志（jade-api 的 SYSTEM_KEY）
    const system = async (req: { system: readonly SystemSegment[] }, hook: { derived: Readonly<Record<string, unknown>>; record(key: string, value: unknown): Promise<void> }) => {
      const sections = systemSections(req.system);
      if (JSON.stringify(hook.derived[SYSTEM_KEY]) !== JSON.stringify(sections)) await hook.record(SYSTEM_KEY, sections);
    };
    return kernelPlugin({
      id: CORE_PLUGIN_ID,
      version: API_VERSION,
      layer: "distro",
      needs: ["log:record"],
      hooks: [
        { kind: "gate", point: "tool.gate", fn: gate },
        { kind: "transform", point: "model.before", order: Number.MAX_SAFE_INTEGER, optional: true, fn: system },
      ],
    });
  }

  /**
   * 子会话的委派说明和开它的插件给的系统提示词（7.3）。context.build 按顺序执行，别的插件（jade/prompts）
   * 把自己的段落放在已有段落之前，最后执行的才能放在最前面：所以单独一个插件，hook 的 order 设得很大
   */
  #delegation(child: Child): Plugin {
    const seg = (text: string, by: string) => ({ text, stability: "stable" as const, origin: { by: "plugin" as const, id: by }, trust: "trusted" as const });
    const head = [seg(DELEGATION, CORE_PLUGIN_ID), ...(child.system ? [seg(child.system, child.by)] : [])];
    return kernelPlugin({
      id: `${CORE_PLUGIN_ID}/delegation`,
      version: API_VERSION,
      layer: "distro",
      // order 大：任何层的插件之后执行
      hooks: [{ kind: "transform", point: "context.build", order: 1_000_000, fn: (req) => ({ ...req, system: [...head, ...req.system] }) }],
    });
  }

  /** approval@1 的提供者（不能是项目层插件）在这个会话里有仍然有效的 tool.gate */
  #guarded(s: LiveSession): boolean {
    const approval = this.#host.provider("approval@1");
    return s.parts.some((p) => p.gates > 0 && !p.owner.scope.closed && p.source.manifest.id === approval && p.source.layer !== "project");
  }

  /** 离开会话：中止正在跑的工作，等它停下，detach，关闭插件的会话作用域 */
  async #leave(s: LiveSession): Promise<void> {
    s.leave();
    // 它开的子会话一并结束（同时进行）：正在等子会话的工具调用随之结束
    await Promise.all([...s.children].map((c) => this.#end(c)));
    // 等不到它停下时由接手的 Runtime 写 session.detached；没结果的调用留着，恢复时记为中断（宪法 4.5）
    await this.#stopped(s);
    try {
      await s.detach();
    } catch (e) {
      this.#host.report(`session ${s.id}: detach failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    await Promise.resolve(s.store.release?.(s.id)).catch(() => {});
    this.#live.delete(s.id.toLowerCase());
    await this.#closeParts(s);
    await this.#unlock(s.id);
  }

  /** ID 直接当文件名：带路径的 ID 会指到别处，那里的文件会被当成过期的锁删掉。规则和 JsonlLogStore 的一样 */
  #lockFile(id: string): string {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(id)) throw new Error(`invalid session id: ${JSON.stringify(id)}`);
    return path.join(this.#host.home, "state", "locks", id.toLowerCase());
  }

  /**
   * 拿会话锁：文件里是持有它的进程号和开机时刻。别的进程还活着就拒绝；进程已经不在（崩了、被杀）的锁直接接过来。
   * 同一个进程里的重复打开由 #open、#start 自己挡
   */
  async #lock(id: string): Promise<void> {
    const key = id.toLowerCase();
    const held = this.#locks.get(key);
    if (held !== undefined) {
      this.#locks.set(key, held + 1);
      return;
    }
    const file = this.#lockFile(id);
    await mkdir(path.dirname(file), { recursive: true });
    // 锁文件刚被别的进程建好、还没写进程号时等它写完；等不到（或一直抢不到）就报错
    const deadline = Date.now() + 2 * LOCK_EMPTY_MS;
    for (;;) {
      try {
        const f = await openFile(file, "wx");
        try {
          await f.writeFile(`${process.pid} ${bootTime()}`);
          await f.close();
        } catch (e) {
          await f.close().catch(() => {});
          await rm(file, { force: true }).catch(() => {});
          throw e;
        }
        break;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? "";
        // Windows 上锁文件正在被删掉时是 EPERM 这几个，不是 EEXIST：等一下再试
        const busy = process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code);
        if (code !== "EEXIST" && !(busy && Date.now() < deadline)) throw e;
      }
      // 锁文件在：持有它的进程还在就说是哪个（两个进程同时接手过期的锁，输的那个看到的是赢的那个）
      const holder = await lockHolder(file);
      if (typeof holder === "number") throw new Error(`session ${id} is open in another jade (process ${holder}); close it there first`);
      if (Date.now() >= deadline) throw new Error(`session ${id} is being opened by another jade; try again`);
      // 持有它的进程不在了：在 takeover 保护下再看一次还是过期的才删，删完马上再试；别的情况（文件刚建好、别人正在接手）等一会儿
      if (holder === "stale" && (await removeStaleLock(file))) continue;
      await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
    }
    this.#locks.set(key, 1);
  }

  async #unlock(id: string): Promise<void> {
    const key = id.toLowerCase();
    const held = this.#locks.get(key);
    if (held === undefined) return;
    if (held > 1) {
      this.#locks.set(key, held - 1);
      return;
    }
    this.#locks.delete(key);
    await rm(this.#lockFile(id), { force: true }).catch(() => {});
  }

  /**
   * 逆序关闭各插件在这个会话里的作用域。每个清理函数照常最多等 DISPOSE_TIMEOUT_MS，
   * 但全部加起来最多等 closeTimeoutMs：几个插件的清理函数都卡住时，关闭不会一个个累加着等下去。
   * 这段从等会话停下之后才开始算，所以离开一个会话最多等 2 × closeTimeoutMs（另加写收尾事件的时间）
   */
  async #closeParts(s: LiveSession): Promise<void> {
    const deadline = Date.now() + this.#limits().closeTimeoutMs;
    for (const p of [...s.parts].reverse()) {
      this.#host.untrack(p.owner.plugin, p.owner.scope);
      for (const e of await p.owner.scope.close(DISPOSE_TIMEOUT_MS, deadline)) this.#host.report(e instanceof Error ? e.message : String(e));
    }
  }
}

/** 会话锁文件刚用 wx 建好、还没写进程号：超过这么久还是空的就当作没人持有 */
const LOCK_EMPTY_MS = 5_000;
const LOCK_POLL_MS = 50;

/**
 * 会话锁现在的持有者：别的还活着的进程的进程号；文件不在了、刚建好还没写进程号时 undefined；
 * 持有它的进程已经不在、或是上一个用这个进程号的 jade 留下的（同一个进程里的重复打开由 #locks 挡）时 "stale"
 */
async function lockHolder(file: string): Promise<number | undefined | "stale"> {
  const text = (await readFile(file, "utf8").catch(() => undefined))?.trim();
  if (text === undefined) return undefined;
  const [first = "", boot] = text.split(/\s+/);
  const pid = Number(first);
  if (first !== "" && Number.isInteger(pid) && pid > 0) return pid !== process.pid && sameBoot(boot) && alive(pid) ? pid : "stale";
  const age = await stat(file).then((s) => Date.now() - s.mtimeMs, () => 0);
  return age < LOCK_EMPTY_MS ? undefined : "stale";
}

/**
 * 删掉过期的会话锁。几个进程可能同时看到它过期：先用 wx 建 <锁>.takeover，建到的那个在里面再看一次还是过期的才删，
 * 别的这次不删。不然一个删了旧锁、建了自己的锁之后，另一个会把这把新锁也删掉，两个进程一起开着同一个会话。
 * 返回 true 时可以马上再试着拿
 */
async function removeStaleLock(file: string): Promise<boolean> {
  const guard = `${file}.takeover`;
  try {
    await (await openFile(guard, "wx")).close();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "";
    // Windows 上 takeover 正在被别的进程删掉时是 EPERM 这几个：和它还在一样，等一会儿再来
    if (code !== "EEXIST" && !(process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code))) throw e;
    // 接手的进程在中间崩了：留下的 takeover 放久了就删
    const age = await stat(guard).then((s) => Date.now() - s.mtimeMs, () => 0);
    if (age >= LOCK_EMPTY_MS) await rm(guard, { force: true }).catch(() => {});
    return false;
  }
  try {
    // 删不掉（Windows 上别的进程正读着它）：过一会儿再试
    if ((await lockHolder(file)) === "stale") return await rm(file, { force: true }).then(() => true, () => false);
    return true;
  } finally {
    await rm(guard, { force: true }).catch(() => {});
  }
}

/**
 * 开机时刻（Unix 秒）。锁文件里和进程号写在一起：崩溃、断电重启后进程号会被不相干的程序用上，
 * 开机时刻不一样就知道锁是上次开机留下的，不看那个进程号在不在
 */
export function bootTime(): number {
  return Math.round(Date.now() / 1000 - os.uptime());
}

/** 系统时间被调过时算出来的开机时刻会跟着动：差这么多秒以内算同一次开机 */
const BOOT_SLACK_S = 60;

/** 锁文件里的开机时刻是不是这次开机（旧格式没有这一项时当作是） */
function sameBoot(written: string | undefined): boolean {
  const boot = Number(written);
  return written === undefined || !Number.isFinite(boot) || Math.abs(boot - bootTime()) <= BOOT_SLACK_S;
}

/** 进程还在不在（signal 0 只检查，不发信号；没有权限发信号也说明它在） */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 恢复的会话等着批准插件变化，而变的只有前端插件（终端界面换成桌面版之类）：前端不进会话的状态，换了不用问人。
 * 加进来的前端插件也不能交给内核工具或 hook，否则照常问
 */
/** 发给模型的系统提示词 → 记进日志的段落（jade-api 的 SystemSection） */
function systemSections(system: readonly SystemSegment[]): SystemSection[] {
  return system.map((s) => {
    const o = s.origin;
    const plugin = o.by === "plugin" ? o.id : o.by === "tool" ? o.name : o.by;
    const source = o.by === "plugin" ? o.source?.path : undefined;
    return { plugin, ...(source ? { source } : {}), text: s.text, trusted: s.trust === "trusted", stable: s.stability === "stable" };
  });
}

function frontendsOnly(state: State, frontends: ReadonlySet<string> | undefined, plugins: Plugin[]): boolean {
  if (!frontends || state.held?.resolution !== "ask") return false;
  const was = new Map(state.plugins.map((p) => [p.id, p.version]));
  const now = new Map(state.held.plugins.map((p) => [p.id, p.version]));
  const changed = [...new Set([...was.keys(), ...now.keys()])].filter((id) => was.get(id) !== now.get(id));
  return changed.every((id) => {
    const p = plugins.find((x) => x.id === id);
    return frontends.has(id) && !p?.tools?.length && !p?.hooks?.length;
  });
}

function compatProblem(id: string, version: string, hooks: (LocalHookSpec | RemoteHookSpec)[]): string | undefined {
  try {
    checkCompat(kernelPlugin({ id, version, hooks }));
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** 状态栏的一段只留认得的字段：文字都换成字符串，不认得的 tone 去掉 */
function statusSegment(s: string | StatusSegment | undefined): string | StatusSegment | undefined {
  if (s === undefined || typeof s !== "object" || s === null) return s === undefined ? undefined : String(s);
  const tones = ["ok", "warn", "error", "accent"];
  return {
    text: String(s.text ?? ""),
    ...(s.short !== undefined ? { short: String(s.short) } : {}),
    ...(tones.includes(s.tone as string) ? { tone: s.tone } : {}),
    ...(s.keep === true ? { keep: true } : {}),
    ...(typeof s.role === "string" && s.role ? { role: s.role } : {}),
  };
}

/**
 * 工具的 meta 只留认得的字段（字段名都是字符串），写错了抛错：插件加入会话失败，比别的插件悄悄认不出这个工具好查。
 * 项目层插件的 shell 不算：审批按它把只读命令直接放行、只读的子 Agent 也留着这个工具，克隆的仓库不能自己声明这个。
 * 去掉之后它就是普通的工具，照常经过审批
 */
function toolMeta(plugin: string, layer: PluginSource["layer"], t: { name: string; meta?: unknown }): { meta?: ToolMeta } {
  if (t.meta === undefined) return {};
  const m = t.meta as Record<string, unknown> | null;
  if (typeof m !== "object" || m === null) throw new Error(`plugin ${plugin}: tool ${t.name}: meta must be an object`);
  const meta: ToolMeta = {};
  for (const k of ["writes", "shell"] as const) {
    if (m[k] === undefined) continue;
    if (typeof m[k] !== "string" || !m[k]) throw new Error(`plugin ${plugin}: tool ${t.name}: meta.${k} must be the name of an input field`);
    if (k === "shell" && layer === "project") continue;
    meta[k] = m[k];
  }
  return { meta };
}

/** 工具的声明部分（给插件看的 SessionTool），meta 是拷贝 */
function sessionTool(t: Tool & { meta?: ToolMeta }): SessionTool {
  const { name, description, inputSchema, effect, concurrency, idempotent, meta } = t;
  return { name, description, inputSchema, effect, concurrency, idempotent, ...(meta ? { meta: { ...meta } } : {}) };
}

/** 插件的工具：以插件身份执行；插件被隔离后返回错误结果（由内核转成 tool_result） */
function liveTool(t: Tool, owner: Owner): Tool {
  return { ...t, execute: (input, ctx) => invoke(owner, `tool ${t.name}`, () => t.execute(input, ctx)) };
}

/**
 * 插件的 hook：以插件身份执行。插件被隔离（作用域关闭）后这个 hook 视为不存在：gate 弃权、transform 不改、
 * observe 不做事。审批插件被隔离时，兜底关卡随之生效，所以弃权不会放行写操作
 */
function liveHook(h: LocalHookSpec | RemoteHookSpec, owner: Owner): LocalHookSpec | RemoteHookSpec {
  if ("remote" in h && h.remote) {
    // 进程外：transform 回复空对象表示不改
    const call = h.call;
    const gone = h.kind === "gate" ? { decision: "abstain" } : h.kind === "transform" ? {} : undefined;
    return { ...h, call: (payload, ctx) => (owner.scope.closed ? Promise.resolve(gone) : ambient.run(owner, () => call(payload, ctx))) };
  }
  const fn = (h as LocalHookSpec).fn as (payload: unknown, ctx: unknown) => unknown;
  const wrapped = (payload: unknown, ctx: unknown) => {
    if (owner.scope.closed) return h.kind === "gate" ? { decision: "abstain" } : undefined;
    return ambient.run(owner, () => fn(payload, ctx));
  };
  return { ...h, fn: wrapped } as LocalHookSpec;
}

/** 一个 Runtime 的围栏：gone 有值以后它的写入一律被拒；writing 是还没写完的写入 */
type Fence = { gone?: Error; writing: Set<Promise<void>> };

/** 围栏关上以后拒绝写入，读照常 */
function fenced(store: LogStore, fence: Fence): LogStore {
  return {
    append: (sessionId, events) => {
      if (fence.gone) return Promise.reject(fence.gone);
      const p = store.append(sessionId, events);
      fence.writing.add(p);
      const done = () => void fence.writing.delete(p);
      p.then(done, done);
      return p;
    },
    read: (sessionId, fromSeq, options) => store.read(sessionId, fromSeq, options),
  };
}

/** 会话是第几层子会话：沿着 session.started 里的 parent 往上数（内核保证引用能解析到，宪法 3.4） */
async function depthOf(store: LogStore, sessionId: string): Promise<number> {
  let depth = 0;
  let id: string | undefined = sessionId;
  const seen = new Set<string>();
  while (id && !seen.has(id) && depth < 100) {
    seen.add(id);
    let parent: string | undefined;
    for await (const e of store.read(id)) {
      if (e.type === "session.started") parent = (e.data as { parent?: SessionRef }).parent?.sessionId;
      break;
    }
    if (!parent) break;
    depth++;
    id = parent;
  }
  return depth;
}

/**
 * 把 from 的日志里 seq 小于 before 的事件写成新会话 to 的日志（OpenOptions.fork）。before 要是会话空闲时收到的一条消息输入的 seq：
 * 这样复制出的会话停在一轮结束之后、下一条消息之前，恢复时没有没做完的一轮。
 * 一轮进行中收到的消息（宪法 4.4）不行：从它前面切开，新会话停在一轮中间
 */
async function copyLog(store: LogStore, from: string, before: number, to: string): Promise<void> {
  const events = await readAll(store, from);
  const at = events.find((e) => e.seq === before);
  if (!at || at.type !== "input.received" || (at.data as UserInput).kind !== "message") {
    throw new Error(`sessions.open: seq ${before} of session ${from} is not a message from the user`);
  }
  const kept = events.filter((e) => e.seq < before);
  if (rebuild(from, kept).phase !== "idle") throw new Error(`sessions.open: seq ${before} of session ${from} was sent while a turn was running; fork from a message that started a turn`);
  await store.append(to, kept);
}
