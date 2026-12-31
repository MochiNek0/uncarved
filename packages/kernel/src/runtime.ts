// 内存运行时：执行 Effect，把结果作为事件写回日志。对应宪法 4.2 ~ 4.5。

import { deepFreeze } from "./freeze.ts";
import {
  HookBus,
  type GatePayloads,
  type GatePoint,
  type HookContextFor,
  type HookErrorInfo,
  type TransformPayloads,
  type TransformPoint,
} from "./hooks.ts";
import { checkCompat, PluginIncompatible, resumePolicy, type Plugin } from "./plugin.ts";
import { ProviderError } from "./provider.ts";
import { requestHash } from "./request-hash.ts";
import { initialState, InvalidTransition, rebuild, step } from "./step.ts";
import { isConfirmed, UntrustedPlugin } from "./trust.ts";
import { readAll, type LogStore } from "./store.ts";
import type {
  Block,
  ChildRef,
  CoreEventType,
  Delta,
  Effect,
  LogEvent,
  EventDataMap,
  Message,
  ModelRequest,
  Origin,
  PendingCall,
  PluginManifestEntry,
  Provider,
  SessionRef,
  State,
  SystemSegment,
  Tool,
  ToolInfo,
  UserInput,
} from "./types.ts";

export type RuntimeNotice =
  | { type: "event"; event: LogEvent }
  | { type: "delta"; delta: Delta }
  /** 工具通过 ctx.progress 推送的进度，不记入日志 */
  | { type: "tool-progress"; toolUseId: string; name: string; update: unknown }
  | { type: "awaiting"; toolUseIds: string[] }
  /** event-loop：event observe 引发的写入超过上限（链太深或总数太多），之后的事件不再分发给 event observe */
  | { type: "warning"; code: "cache-order" | "event-loop" }
  | { type: "hook-error"; info: HookErrorInfo };

export interface RuntimeOptions {
  store: LogStore;
  provider: Provider;
  plugins?: Plugin[];
  now?: () => string;
  newId?: () => string;
}

export class RuntimeBusy extends Error {
  constructor() {
    super("runtime is already driving this session");
    this.name = "RuntimeBusy";
  }
}

/** 插件清单变化尚未被接受，会话暂停（4.6） */
export class PluginsHeld extends Error {
  readonly resolution: "ask" | "abort";
  constructor(resolution: "ask" | "abort") {
    super(`plugin change not accepted (${resolution})`);
    this.name = "PluginsHeld";
    this.resolution = resolution;
  }
}

/** 投影中带模型来源的块与日志中的任何模型块都不一致（I-6） */
export class ModelOutputModified extends Error {
  constructor() {
    super("model output block was modified");
    this.name = "ModelOutputModified";
  }
}

/** 本实例已经 detach，要继续这个会话请用 Runtime.resume（4.2） */
export class SessionDetached extends Error {
  constructor() {
    super("runtime has detached from the session; use Runtime.resume to continue it");
    this.name = "SessionDetached";
  }
}

/** tool.before 只能修改参数，不能修改 toolUseId 和 name（4.4） */
export class ToolCallModified extends Error {
  constructor(field: string) {
    super(`tool.before must not change ${field}`);
    this.name = "ToolCallModified";
  }
}

/** hook 产出的内容块或系统段没有标明来源、信任级别（I-8、5.4），或者工具结果冒充模型输出 */
export class UnattributedContent extends Error {
  constructor(what: string) {
    super(`${what} must carry a valid origin and trust level`);
    this.name = "UnattributedContent";
  }
}

export class UnresolvedRef extends Error {
  constructor(detail: string) {
    super(`unresolved session reference: ${detail}`);
    this.name = "UnresolvedRef";
  }
}

/** event observe 写入链的最大层数 */
const MAX_EVENT_DEPTH = 16;
/**
 * 一条写入链（由一个不是 event observe 写入的事件引出）中，由 event observe 写入、还会再分发给 event observe 的事件总数上限。
 * 只限层数不够：两个插件互相回应时，事件数随层数指数增长。
 * 按链计而不是按对外调用计：一轮很长时，各个事件正常引出的写入加起来会超过上限，之后的事件（包括 turn.ended）就再也分发不到了
 */
const MAX_CASCADE_EVENTS = 256;

/** 一条 event observe 写入链：已写入的事件数 */
interface Cascade {
  count: number;
}

/** 中断后等 provider 自己结束的时间，超过就不再等它 */
const ABORT_GRACE_MS = 1_000;
const RUNTIME: Origin = { by: "runtime" };
const HOST: Origin = { by: "host" };

export class Runtime {
  #state: State;
  #store: LogStore;
  #provider: Provider;
  #hooks: HookBus;
  #tools = new Map<string, Tool>();
  #plugins: Plugin[];
  #manifest: PluginManifestEntry[];
  /** 每个插件声明的能力 */
  #needs: Map<string, Set<string>>;
  #now: () => string;
  #newId: () => string;

  #queue: Effect[] = [];
  #writes: Promise<void> = Promise.resolve();
  #listeners = new Set<(n: RuntimeNotice) => void>();
  #abort = new AbortController();
  #busy = false;
  /** #drive 正在执行 Effect：这期间用户消息可以直接提交（4.4） */
  #driving = false;
  #detached = false;
  /** 本次对外调用中是否已经因为写入链超过上限警告过 */
  #cascadeWarned = false;

  private constructor(opts: RuntimeOptions, state: State) {
    this.#state = state;
    this.#store = opts.store;
    this.#provider = opts.provider;
    this.#now = opts.now ?? (() => new Date().toISOString());
    this.#newId = opts.newId ?? (() => crypto.randomUUID());
    this.#hooks = new HookBus((info) => this.#notify({ type: "hook-error", info }));

    const plugins = opts.plugins ?? [];
    const ids = new Set<string>();
    for (const p of plugins) {
      // 能力（needs）按 id 查找，同 id 的插件会拿到彼此的能力（8.2）
      if (ids.has(p.id)) throw new Error(`duplicate plugin id ${p.id}`);
      ids.add(p.id);
      checkCompat(p);
      if (p.layer === "project" && !isConfirmed(p)) throw new UntrustedPlugin(p.id, "not loaded via loadProjectPlugin");
      for (const t of p.tools ?? []) {
        if (this.#tools.has(t.name)) throw new Error(`duplicate tool name ${t.name} (plugin ${p.id})`);
        this.#tools.set(t.name, t);
      }
      for (const h of p.hooks ?? []) this.#hooks.add(p.id, p.layer ?? "distro", h);
    }
    this.#plugins = plugins;
    this.#manifest = plugins.map((p) => ({ id: p.id, version: p.version }));
    this.#needs = new Map(plugins.map((p) => [p.id, new Set(p.needs ?? [])]));
  }

  static async create(opts: RuntimeOptions & { sessionId?: string; parent?: SessionRef }): Promise<Runtime> {
    const newId = opts.newId ?? (() => crypto.randomUUID());
    const parent = opts.parent;
    if (parent && !(await resolves(opts.store, parent.sessionId, 1, (e) => e.id === parent.eventId))) {
      throw new UnresolvedRef(`parent ${parent.sessionId}#${parent.eventId}`);
    }
    // 已有日志的会话再写一条 session.started 会让它无法重建，继续已有会话要用 resume
    if (opts.sessionId && (await resolves(opts.store, opts.sessionId, 1, () => true))) {
      throw new Error(`session ${opts.sessionId} already exists; use Runtime.resume`);
    }
    const rt = new Runtime(opts, initialState(opts.sessionId ?? newId()));
    await rt.#commit("session.started", { plugins: rt.#manifest, parent }, RUNTIME);
    // observe 自己为每个 hook 同步拷贝，这里直接交出状态
    rt.#hooks.observe("session.start", rt.#state, rt.#hookCtx);
    await rt.#settle();
    return rt;
  }

  /**
   * 只凭日志重建状态。插件清单与日志记录不同时写入 plugins.changed（4.6）。
   * 调用 recover() 才会继续执行未完成的工作
   */
  static async resume(opts: RuntimeOptions & { sessionId: string }): Promise<Runtime> {
    const events = await readAll(opts.store, opts.sessionId);
    if (events.length === 0) throw new Error(`session ${opts.sessionId} not found`);
    const rt = new Runtime(opts, rebuild(opts.sessionId, events));
    const s = rt.#state;
    const recorded = s.held?.plugins ?? s.plugins;
    // 已结束的会话不再接受任何事件（5.1），插件变化无需记录
    if (s.phase !== "ended" && JSON.stringify(recorded) !== JSON.stringify(rt.#manifest)) {
      const resolution = resumePolicy(s.plugins, rt.#plugins);
      await rt.#commit("plugins.changed", { plugins: rt.#manifest, resolution }, RUNTIME);
      // 返回前等它触发的 observe 及其写入完成（5.1）
      await rt.#settle();
      // 接下来该做什么一律由 recover() 根据状态决定
      rt.#queue.length = 0;
    }
    return rt;
  }

  /**
   * 现在的状态，深度冻结：之后的事件产生新的状态，不会改到已经拿到的这份；要改就自己拷贝。
   * 和交给 hook 的是同一份，不拷贝历史；冻结跳过已冻结的部分，每次只走新增的
   */
  get state(): State {
    return deepFreeze(this.#state);
  }

  /** 当前阶段，同 state.phase */
  get phase(): State["phase"] {
    return this.#state.phase;
  }

  get lastSeq(): number {
    return this.#state.lastSeq;
  }

  /** 一项派生数据的拷贝，可以改；只读时用 state.derived */
  derived(key: string): unknown {
    return structuredClone(this.#state.derived[key]);
  }

  /** 某个扩展点上 hook 的实际执行顺序（5.3） */
  hookOrder(point: string): string[] {
    return this.#hooks.ordered(point).map((h) => h.plugin);
  }

  subscribe(fn: (n: RuntimeNotice) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  abort(reason?: unknown): void {
    this.#abort.abort(reason);
  }

  /**
   * 交给会话一条输入。空闲时开始一轮，这一轮结束后返回。
   * 一轮正在驱动时只接受用户消息：记进日志（进收件箱，由 step 决定并入的位置，4.4）后就返回，不另起驱动；
   * 别的输入这时抛 RuntimeBusy；这一轮已经结束、驱动还在收尾时，用户消息也抛 RuntimeBusy（没有写进日志，稍后重发就开始新的一轮）
   */
  async send(input: UserInput): Promise<void> {
    // 外部输入不能自称模型输出：写进日志后 I-6 的检查会把它当成被改过的模型块，会话再也无法继续（I-8）。
    // 只在这里拦新的输入，不放进 step()：旧日志里已经有的照样能重建（8.3）
    // 每个块都必须标明来源和信任级别（I-8）：类型检查管不到 JS 调用方和反序列化来的输入
    if (input.kind === "message" && !(Array.isArray(input.content) && input.content.every(attributed))) {
      throw new InvalidTransition("input.received", this.#state.phase, "input blocks must carry an origin and a trust level");
    }
    if (input.kind === "message" && input.content.some((b) => b.origin.by === "model")) {
      throw new InvalidTransition("input.received", this.#state.phase, "input blocks must not be attributed to the model");
    }
    // 检查和提交之间不能有 await：#drive 结束前会等已经排进写入队列的事件，排进去的就一定有人驱动。
    // 返回前等它落盘、它直接触发的 observe 及其写入完成；不等这一轮别的 observe（5.1）
    if (input.kind === "message" && this.#driving && !this.#detached && inTurn(this.#state)) {
      // 轮到它写入时 turn.ended 可能已经排在前面落盘了：那时写进去会开始新的一轮，却由上一轮的调用方驱动，这里又提前返回
      let taken = false;
      const { observed } = await this.#write("input.received", input, { by: "user" }, 0, (s) => (taken = inTurn(s)));
      if (!taken) throw new RuntimeBusy();
      return observed;
    }
    this.#enter(input.kind === "plugins");
    try {
      await this.#commit("input.received", input, { by: "user" });
      // 插件变化的批准只记录结果，接下来做什么一律由 recover() 根据状态决定，与 resume() 一致（4.6）
      if (input.kind === "plugins") this.#queue.length = 0;
      else await this.#drive();
    } finally {
      await this.#settle();
      this.#busy = false;
    }
  }

  /** 崩溃或重启后，继续执行日志里尚未完成的工作（4.5） */
  async recover(): Promise<void> {
    this.#enter();
    try {
      this.#queue.length = 0;
      const s = this.#state;
      switch (s.phase) {
        case "model":
          this.#queue.push({ type: "CallModel" });
          break;
        case "deciding":
          this.#queue.push({
            type: "DecideTools",
            toolUseIds: s.batch.filter((c) => !c.decision).map((c) => c.toolUseId),
          });
          break;
        case "awaiting":
          this.#notify({
            type: "awaiting",
            toolUseIds: s.batch.filter((c) => c.decision === "ask").map((c) => c.toolUseId),
          });
          break;
        case "tools": {
          const rerun: string[] = [];
          for (const c of s.batch) {
            if (c.decision !== "allow" || c.result) continue;
            if (!c.stale && this.#tools.get(c.name)?.idempotent) rerun.push(c.toolUseId);
            else await this.#commit("tool.interrupted", { toolUseId: c.toolUseId }, RUNTIME);
          }
          if (rerun.length > 0) this.#queue.push({ type: "RunTools", toolUseIds: rerun });
          break;
        }
        case "continuing":
          this.#queue.push({ type: "DecideContinue" });
          break;
        case "ending":
          this.#queue.push({ type: "EndTurn", reason: s.ending ?? "end" });
          break;
      }
      await this.#drive();
    } finally {
      await this.#settle();
      this.#busy = false;
    }
  }

  /**
   * 结束没有在驱动的那一轮：等待人工审批的，或者恢复后不打算 recover() 的。写入 turn.ended（aborted），
   * 没有结果的工具调用记为错误。正在驱动时用 abort()；没有未完成的一轮时什么都不做（4.4）
   */
  async endTurn(reason?: unknown): Promise<void> {
    this.#enter();
    try {
      this.#queue.length = 0;
      const phase = this.#state.phase;
      if (phase === "new" || phase === "idle" || phase === "ended") return;
      const error = reason instanceof Error ? reason.message : reason === undefined ? undefined : String(reason);
      await this.#commit("turn.ended", { reason: "aborted", error }, RUNTIME);
    } finally {
      await this.#settle();
      this.#busy = false;
    }
  }

  /**
   * 结束会话。session.end 的 observe 在 session.ended 之前执行并等待完成，
   * 因此仍可写入；session.ended 之后日志不再接受任何事件（5.1）
   */
  async close(): Promise<void> {
    // 插件变化未被接受的会话也可以结束，所以不走 #enter
    await this.#exclusive(async () => {
      this.#hooks.observe("session.end", this.#state, this.#hookCtx);
      await this.#settle();
      await this.#commit("session.ended", {}, RUNTIME);
    });
  }

  /**
   * 宿主进程离开会话，会话保持可恢复：写入 session.detached，等它触发的 observe 及其写入完成。
   * 之后本实例不再可用（4.2）
   */
  async detach(): Promise<void> {
    await this.#exclusive(() => this.#commit("session.detached", {}, RUNTIME));
    this.#detached = true;
  }

  /** 宿主写入派生数据（derived.recorded），插件可以从 ctx.derived 读到，恢复后仍在（4.8） */
  async record(key: string, value: unknown): Promise<void> {
    await this.#exclusive(() => this.#commit("derived.recorded", { key, value }, HOST));
  }

  /** 宿主写入自定义事件，类型必须带命名空间 `<ns>/<type>`（3.2、4.8） */
  async emit(type: string, data: unknown): Promise<void> {
    if (!/^[^/]+\/./.test(type)) throw new Error(`host event type must be namespaced "<ns>/<type>": ${JSON.stringify(type)}`);
    await this.#exclusive(() => this.#append(type, data, HOST));
  }

  // ---------- 驱动 ----------

  /** 不驱动循环的对外调用：独占运行时，返回前等 observe 完成（5.1） */
  async #exclusive(fn: () => Promise<void>): Promise<void> {
    if (this.#detached) throw new SessionDetached();
    if (this.#busy) throw new RuntimeBusy();
    this.#busy = true;
    this.#cascadeWarned = false;
    // 之前的中断只针对当时的那一轮，不能带进这次调用触发的 hook
    if (this.#abort.signal.aborted) this.#abort = new AbortController();
    try {
      await this.#settle();
      await fn();
    } finally {
      await this.#settle();
      this.#busy = false;
    }
  }

  #enter(pluginApproval = false): void {
    if (this.#detached) throw new SessionDetached();
    if (this.#busy) throw new RuntimeBusy();
    const held = this.#state.held;
    if (held && !(pluginApproval && held.resolution === "ask")) throw new PluginsHeld(held.resolution);
    this.#busy = true;
    this.#cascadeWarned = false;
    if (this.#abort.signal.aborted) this.#abort = new AbortController();
  }

  async #drive(): Promise<void> {
    this.#driving = true;
    try {
      for (;;) {
        if (this.#queue.length === 0) {
          // 驱动中途提交的用户消息可能还在写入队列里：等它们落盘，它们带来的 Effect 也由这里执行
          let writes: Promise<void>;
          do {
            writes = this.#writes;
            await writes;
          } while (writes !== this.#writes);
          if (this.#queue.length === 0) break;
        }
        // 中断后不再开始任何 Effect，即使上一步（例如关卡）没有理会 signal（4.4）
        this.#abort.signal.throwIfAborted();
        const effect = this.#queue.shift()!;
        // 被之后的事件取代了的不再执行：例如要结束这一轮时收到用户消息，step 改成了接着这一轮
        if (!current(effect, this.#state)) continue;
        await this.#execute(effect);
      }
      // 从最后一次检查到这里没有 await：此后提交的用户消息走 #enter，不会落进没人驱动的队列
      this.#driving = false;
    } catch (err) {
      this.#driving = false;
      this.#queue.length = 0;
      const phase = this.#state.phase;
      if (phase !== "new" && phase !== "idle" && phase !== "ended") {
        const aborted = this.#abort.signal.aborted;
        const cause = aborted ? this.#abort.signal.reason : err;
        const error = cause instanceof Error ? cause.message : cause === undefined ? undefined : String(cause);
        try {
          await this.#commit("turn.ended", { reason: aborted ? "aborted" : "error", error }, RUNTIME);
        } catch {
          // 存储本身坏了时这次写入也会失败：抛出最初的错误，它才说明发生了什么。
          // 状态停在原阶段，之后可以用 recover() 继续
        }
      }
      throw err;
    }
  }

  async #execute(effect: Effect): Promise<void> {
    switch (effect.type) {
      case "CallModel":
        return this.#callModel();
      case "DecideTools":
        for (const id of effect.toolUseIds) {
          // 中断后剩下的调用不再走 hook，否则中断要等每个关卡各自超时
          this.#abort.signal.throwIfAborted();
          await this.#decideTool(this.#call(id));
        }
        return;
      case "RunTools":
        return this.#runTools(effect.toolUseIds.map((id) => this.#call(id)));
      case "AwaitInput":
        this.#notify({ type: "awaiting", toolUseIds: effect.toolUseIds });
        return;
      case "DecideContinue": {
        const g = await this.#gate("turn.continue", this.#state);
        // 中断时关卡多半是出错（被中断）才判了 deny：这一轮要以 aborted 结束，而不是 stopped（4.4）
        this.#abort.signal.throwIfAborted();
        if (g.decision === "allow" || g.decision === "abstain") return this.#callModel();
        return this.#commit("turn.ended", { reason: "stopped" }, RUNTIME);
      }
      case "EndTurn":
        // 写入队列里可能排着一条用户消息，它让 step 接着这一轮：轮到这里时不再是 ending 就不写（4.4）
        return this.#append("turn.ended", { reason: effect.reason }, RUNTIME, 0, (s) => s.phase === "ending");
    }
  }

  async #callModel(): Promise<void> {
    const signal = this.#abort.signal;
    // 模型块只能整块省略，不能编辑（I-6）：每个 hook 的输出都要检查
    const logged = modelBlocks(this.#state.messages);
    const unmodified = (messages: Message[]) => {
      // 投影里的每个块都要标明来源和信任级别（I-8）
      if (!messages.every((m) => Array.isArray(m.content) && m.content.every(attributed))) throw new UnattributedContent("message block");
      // 投影里的模型块必须是日志中模型块的子序列：不能编辑、复制、调换顺序，也不能挪出 assistant 消息。
      // assistant 消息里只能有模型块，否则把模型块改个来源就能绕过检查
      let next = 0;
      for (const m of messages) {
        for (const b of m.content) {
          if (b.origin.by !== "model") {
            if (m.role === "assistant") throw new ModelOutputModified();
            continue;
          }
          if (m.role !== "assistant") throw new ModelOutputModified();
          let at = next;
          while (at < logged.length && !sameJson(logged[at], b)) at++;
          if (at >= logged.length) throw new ModelOutputModified();
          next = at + 1;
        }
      }
    };
    // 状态由 step() 生成、从不原地修改，交给 hook 时被冻结，可以直接共享，不必拷贝整段历史
    const messages = await this.#transform("context.project", this.#state.messages, unmodified);
    let request: ModelRequest = {
      system: [],
      messages,
      // 拷贝 schema：hook 改了请求里的 schema 不能影响工具本身（关卡按它校验参数）
      tools: [...this.#tools.values()].map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: structuredClone(t.inputSchema),
      })),
    };
    // 系统段和内容块一样必须带 origin 和 trust，并标注 stable 或 volatile（5.4）：做不到的算这个 hook 出错
    const wellFormed = (r: ModelRequest) => {
      if (!Array.isArray(r.system) || !r.system.every(segmentOk)) throw new UnattributedContent("system segment");
      unmodified(r.messages);
    };
    request = await this.#transform("context.build", request, wellFormed);
    if (cacheOrderBroken(request.system)) this.#notify({ type: "warning", code: "cache-order" });
    request = await this.#transform("model.before", request, wellFormed);

    signal.throwIfAborted();
    await this.#commit("model.requested", { requestHash: requestHash(request) }, RUNTIME);

    // 不理会 signal 的 provider 不能让中断一直等下去（I-9）：模型调用没有副作用，宽限期过后直接放弃，迟到的结果丢弃。
    // 工具不这样处理：工具可能还在改动外部状态，提前结束会让下一轮和它同时运行
    // 放弃之后 provider 可能还在推增量，不再转发给订阅者
    let live = true;
    const res = await abortable(
      this.#provider.complete(request, {
        signal,
        onDelta: (delta) => {
          if (live) this.#notify({ type: "delta", delta });
        },
      }),
      signal,
    ).finally(() => {
      live = false;
    });
    // I-6 的检查靠 origin 认出模型块，来源不对的块写进日志后就再也认不出来了（I-8）。
    // 信任级别也要查：没标的块进了日志，之后每次请求都过不了上面 unmodified 的检查，会话再也用不了
    if (!Array.isArray(res.content) || !res.content.every((b) => attributed(b) && b.origin.by === "model")) {
      throw new ProviderError(`provider ${res.provider ?? this.#provider.id} returned a block not attributed to the model, or without a trust level`, {
        retryable: false,
      });
    }
    await this.#commit(
      "model.responded",
      { content: res.content, stopReason: res.stopReason, usage: res.usage },
      { by: "model", provider: res.provider ?? this.#provider.id, model: res.model },
    );
    // provider 自己可能还留着 res 的引用：拷贝一次再交给 hook 冻结
    this.#hooks.observe("model.after", structuredClone(res), this.#hookCtx);
  }

  async #decideTool(call: PendingCall): Promise<void> {
    if (!this.#tools.has(call.name)) {
      // 未知工具：内核不写说明文字（I-1），需要说明的话由关卡插件提供
      await this.#commit("tool.decided", { toolUseId: call.toolUseId, decision: "deny", input: call.input }, RUNTIME);
      return;
    }
    // tool.before 必须在 tool.gate 之前：关卡审的是最终参数（4.4）
    const final = await this.#transform(
      "tool.before",
      { toolUseId: call.toolUseId, name: call.name, input: call.input },
      (out) => {
        if (out.toolUseId !== call.toolUseId) throw new ToolCallModified("toolUseId");
        if (out.name !== call.name) throw new ToolCallModified("name");
      },
    );
    const g = await this.#gate("tool.gate", {
      toolUseId: call.toolUseId,
      name: call.name,
      input: final.input,
      tool: toolInfo(this.#tools.get(call.name)!),
    });
    // 中断时的决策（多半是关卡被中断、按出错判的 deny）不记：这一轮以 aborted 结束，没有决策的调用由 turn.ended 收尾
    this.#abort.signal.throwIfAborted();
    await this.#commit(
      "tool.decided",
      {
        toolUseId: call.toolUseId,
        decision: g.decision === "abstain" ? "allow" : g.decision,
        input: final.input,
        reason: g.reason,
        decidedBy: g.by,
      },
      RUNTIME,
    );
  }

  async #runTools(calls: PendingCall[]): Promise<void> {
    const run = async (c: PendingCall) => {
      const tool = this.#tools.get(c.name)!;
      const origin: Origin = { by: "tool", name: c.name };
      const signal = this.#abort.signal;
      // 依次执行时，前一个工具执行期间被中断，后面的不再启动
      signal.throwIfAborted();
      const sessionId = this.#state.sessionId;
      let raw: Block[] | string;
      let content: Block[];
      let isError: boolean;
      let child: ChildRef | undefined;
      try {
        // 工具拿到的是拷贝，修改参数不会改到状态里的调用记录
        const r = await tool.execute(structuredClone(c.input), {
          sessionId,
          toolUseId: c.toolUseId,
          signal,
          parent: { sessionId, eventId: c.decidedAt! },
          progress: (update) => this.#notify({ type: "tool-progress", toolUseId: c.toolUseId, name: c.name, update }),
        });
        raw = r.content;
        isError = r.isError ?? false;
        child = r.child;
      } catch (err) {
        if (signal.aborted) throw err;
        const text = err instanceof Error ? err.message : String(err);
        raw = [{ kind: "text", text, origin, trust: "untrusted" }];
        isError = true;
      }
      // 工具结果默认是 untrusted（第六章），来源就是这个工具（I-8）。工具不能把自己的输出记成模型的：
      // 写进日志后 I-6 的检查会把它当成被改过的模型块，会话再也无法继续。
      // 不在上面的 try 里：内容根本不是块的，是工具违反了契约，本轮出错（内核不替工具写给模型看的说明，I-1）
      content = typeof raw === "string" ? [{ kind: "text", text: raw, origin, trust: "untrusted" }] : withDefaults(raw, origin);
      // 工具的输出拷贝一次再交给 hook 冻结：工具自己可能还留着引用
      const out = await this.#transform(
        "tool.after",
        {
          call: { toolUseId: c.toolUseId, name: c.name, input: c.input },
          content: structuredClone(content),
          isError,
        },
        (o) => {
          if (!Array.isArray(o.content) || !o.content.every((b) => attributed(b) && b.origin.by !== "model")) throw new UnattributedContent("tool result block");
        },
      );
      if (child && !(await resolves(this.#store, child.sessionId, child.seq, (e) => e.seq === child.seq))) {
        throw new UnresolvedRef(`child ${child.sessionId}@${child.seq}`);
      }
      await this.#commit("tool.completed", { toolUseId: c.toolUseId, content: out.content, isError: out.isError, child }, origin);
    };

    // 按模型给出的顺序分段：连续的 safe 调用并发，exclusive 的调用单独执行（第六章）。
    // exclusive 的调用不和任何调用同时执行，它前后的调用也不会越过它
    const safe = (c: PendingCall) => this.#tools.get(c.name)?.concurrency === "safe";
    for (let i = 0; i < calls.length; ) {
      let end = i + 1;
      if (safe(calls[i]!)) while (end < calls.length && safe(calls[end]!)) end++;
      const settled = await Promise.allSettled(calls.slice(i, end).map(run));
      const failed = settled.find((r) => r.status === "rejected");
      if (failed) throw failed.reason;
      i = end;
    }
  }

  /** 等到没有未完成的 observe，也没有排队中的写入。observe 写入的事件会再触发 observe，所以要循环 */
  async #settle(): Promise<void> {
    do {
      await this.#hooks.idle();
      await this.#writes;
    } while (this.#hooks.busy);
  }

  // ---------- 写入（单写者队列，I-10） ----------

  #commit<T extends CoreEventType>(type: T, data: EventDataMap[T], origin: Origin, depth = 0, chain?: Cascade): Promise<void> {
    return this.#append(type, data, origin, depth, undefined, chain);
  }

  /**
   * depth：这个事件是 event observe 写入链上的第几层，0 表示不是由 event observe 写入的。
   * when：轮到它写入时状态还满足才写，否则什么都不做（排在它前面的事件可能已经改了阶段）。
   * chain：depth > 0 时它所在的写入链；depth 为 0 的事件开始一条新链
   */
  #append(type: string, data: unknown, origin: Origin, depth = 0, when?: (s: State) => boolean, chain?: Cascade): Promise<void> {
    return this.#write(type, data, origin, depth, when, chain).then(() => {});
  }

  /** 同 #append；observed 是这个事件直接触发的 event observe（没有写入或没有分发时没有） */
  #write(
    type: string,
    data: unknown,
    origin: Origin,
    depth = 0,
    when?: (s: State) => boolean,
    chain: Cascade = { count: 0 },
  ): Promise<{ observed?: Promise<void> }> {
    // 调用时立即拷贝：工具、provider、插件可能还留着 data 的引用，之后再改不能影响日志和状态（I-5）
    // 不是普通数据的（Buffer、Map、Date 等）JSON 日志存不下原样，恢复后就不一样了，Buffer 还冻结不了：落盘之前就拒绝
    data = deepFreeze(structuredClone(data), true);
    const run = async (): Promise<{ observed?: Promise<void> }> => {
      if (when && !when(this.#state)) return {};
      const event = {
        v: 1,
        id: this.#newId(),
        seq: this.#state.lastSeq + 1,
        at: this.#now(),
        type,
        data,
        origin,
      } as LogEvent;
      // 先校验状态转换，再落盘，落盘成功后才更新状态、交出 Effect
      const next = step(this.#state, event);
      await this.#store.append(this.#state.sessionId, [event]);
      this.#state = next.state;
      this.#queue.push(...next.effects);
      // 事件的 data 被状态引用着，订阅者拿到的是拷贝
      this.#notify({ type: "event", event: structuredClone(event) });
      // event observe 的写入会再触发 event observe。链条过长（例如插件对每个事件都写一条）时不再分发，
      // 否则 #settle 永远等不完
      if (depth > 0) chain.count++;
      if (depth < MAX_EVENT_DEPTH && chain.count <= MAX_CASCADE_EVENTS) {
        return { observed: this.#hooks.observe("event", event, this.#ctxAt(depth + 1, chain)) };
      }
      if (!this.#cascadeWarned) {
        this.#cascadeWarned = true;
        this.#notify({ type: "warning", code: "event-loop" });
      }
      return {};
    };
    const p = this.#writes.then(run);
    this.#writes = p.then(
      () => {},
      () => {},
    );
    return p;
  }

  // ---------- 辅助 ----------

  #hookCtx: HookContextFor = (plugin) => this.#ctxAt(0)(plugin);

  /** hook 上下文，写入的事件记为第 depth 层、属于写入链 chain（见 #append）；depth 为 0 时每次写入各开一条链 */
  #ctxAt(depth: number, chain?: Cascade): HookContextFor {
    return (plugin) => {
      const origin: Origin = { by: "plugin", id: plugin };
      // 写日志的能力必须在 needs 中声明（8.2）
      const declared = (need: string) =>
        this.#needs.get(plugin)?.has(need) ? Promise.resolve() : Promise.reject(new PluginIncompatible(plugin, `requires capability ${need}`));
      return {
        sessionId: this.#state.sessionId,
        signal: this.#abort.signal,
        derived: deepFreeze(this.#state.derived),
        record: (key, value) =>
          declared("log:record").then(() => this.#commit("derived.recorded", { key, value }, origin, depth, chain)),
        emit: (type, data) => declared("log:emit").then(() => this.#append(`${plugin}/${type}`, data, origin, depth, undefined, chain)),
      };
    };
  }

  #transform<P extends TransformPoint>(
    point: P,
    value: TransformPayloads[P],
    check?: (value: TransformPayloads[P]) => void,
  ) {
    return this.#hooks.transform(point, value, this.#hookCtx, check);
  }

  #gate<P extends GatePoint>(point: P, payload: GatePayloads[P]) {
    return this.#hooks.gate(point, payload, this.#hookCtx);
  }

  #call(toolUseId: string): PendingCall {
    const c = this.#state.batch.find((x) => x.toolUseId === toolUseId);
    if (!c) throw new Error(`unknown toolUseId ${toolUseId}`);
    return c;
  }

  #notify(n: RuntimeNotice): void {
    for (const fn of this.#listeners) {
      try {
        fn(n);
      } catch {
        // 订阅者的错误不影响运行
      }
    }
  }
}

/** 一轮正在进行：这时收到的用户消息并进这一轮（4.4） */
function inTurn(s: State): boolean {
  return s.phase !== "new" && s.phase !== "idle" && s.phase !== "ended";
}

/** Effect 还对应当前的阶段：不对应的是被之后的事件取代了的（4.4） */
function current(effect: Effect, s: State): boolean {
  switch (effect.type) {
    case "CallModel":
      return s.phase === "model";
    case "DecideTools":
      return s.phase === "deciding";
    case "RunTools":
      return s.phase === "tools";
    case "AwaitInput":
      return s.phase === "awaiting";
    case "DecideContinue":
      return s.phase === "continuing";
    case "EndTurn":
      return s.phase === "ending";
  }
}

/** 工具的声明部分，深拷贝，插件改了也不影响执行 */
function toolInfo(t: Tool): ToolInfo {
  const { name, description, inputSchema, effect, concurrency, idempotent } = t;
  return structuredClone({ name, description, inputSchema, effect, concurrency, idempotent });
}

/**
 * 中断后 p 在宽限期内结束的，照常返回它的结果或错误；超过宽限期就以 signal.reason 拒绝，不再等 p，
 * p 之后的结果或错误被丢弃
 */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      timer = setTimeout(() => reject(signal.reason), ABORT_GRACE_MS);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    });
  });
}

/** 从 fromSeq 起有没有符合的事件；只看有没有，不用读出图片 */
async function resolves(store: LogStore, sessionId: string, fromSeq: number, match: (e: LogEvent) => boolean): Promise<boolean> {
  for await (const e of store.read(sessionId, fromSeq, { media: false })) if (match(e)) return true;
  return false;
}

/** 消息中所有模型来源的块，按出现顺序 */
function modelBlocks(messages: Message[]): Block[] {
  const out: Block[] = [];
  for (const m of messages) for (const b of m.content) if (b.origin.by === "model") out.push(b);
  return out;
}

/**
 * 两个值的规范化 JSON 表示（canonical）是否相同：忽略键的顺序和值为 undefined 的键。
 * 直接比较，不拼字符串：每个 hook 的输出都要对整段历史检查一遍，不一样的块通常在第一个字段就分出来
 */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameJson(a[i], b[i])) return false;
    return true;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const x = a as Record<string, unknown>;
    const y = b as Record<string, unknown>;
    const kx = Object.keys(x).filter((k) => x[k] !== undefined);
    const ky = Object.keys(y).filter((k) => y[k] !== undefined);
    if (kx.length !== ky.length) return false;
    for (const k of kx) if (!Object.hasOwn(y, k) || !sameJson(x[k], y[k])) return false;
    return true;
  }
  return canonical(a) === canonical(b);
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const keys = Object.keys(v)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

const ORIGINS = new Set(["user", "model", "tool", "plugin", "runtime", "host"]);

function isOrigin(o: unknown): o is Origin {
  return o !== null && typeof o === "object" && ORIGINS.has((o as { by?: unknown }).by as string);
}

function isTrust(t: unknown): boolean {
  return t === "trusted" || t === "untrusted";
}

/** 块（以及 tool_result 里的块）标明了来源和信任级别（I-8） */
function attributed(b: unknown): b is Block {
  if (b === null || typeof b !== "object") return false;
  const x = b as Block;
  if (!isOrigin(x.origin) || !isTrust(x.trust)) return false;
  return x.kind !== "tool_result" || (Array.isArray(x.content) && x.content.every(attributed));
}

function segmentOk(seg: unknown): boolean {
  if (seg === null || typeof seg !== "object") return false;
  const x = seg as SystemSegment;
  return typeof x.text === "string" && (x.stability === "stable" || x.stability === "volatile") && isOrigin(x.origin) && isTrust(x.trust);
}

/**
 * 工具返回的块：没有信任级别的按工具结果的默认补成 untrusted（第六章）；没有来源、来源不合法或者冒充模型的，来源记为这个工具（I-8）。
 * 已经标好的原样保留（工具可以把自己读到的用户内容等标成别的来源）
 */
function withDefaults(blocks: Block[], origin: Origin): Block[] {
  if (!Array.isArray(blocks)) throw new TypeError("tool result content must be a string or an array of blocks");
  return blocks.map((b) => {
    if (b === null || typeof b !== "object") throw new TypeError("tool result content must be a string or an array of blocks");
    const fixed = { ...b } as Block;
    if (!isOrigin(fixed.origin) || fixed.origin.by === "model") fixed.origin = origin;
    if (!isTrust(fixed.trust)) fixed.trust = "untrusted";
    if (fixed.kind === "tool_result") fixed.content = withDefaults(fixed.content, origin);
    return fixed;
  });
}

function cacheOrderBroken(system: SystemSegment[]): boolean {
  let seenVolatile = false;
  for (const seg of system) {
    if (seg.stability === "volatile") seenVolatile = true;
    else if (seenVolatile) return true;
  }
  return false;
}
