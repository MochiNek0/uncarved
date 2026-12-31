// 进程级的插件宿主：发现、解析、激活、服务注册、故障隔离、关闭（3.1、4.1、5.3、5.4）。

import path from "node:path";
import { pathToFileURL } from "node:url";
import { importProjectModule, UntrustedPlugin, type Plugin, type TrustOptions } from "uncarved";
import {
  API_VERSION,
  PluginError,
  ServiceUnavailable,
  StaleContext,
  type Caller,
  type Cli,
  type CliCommand,
  type ClientPageManifest,
  type Jade,
  type PluginLayer,
  type PluginModule,
  type PluginSource,
  type ProcessContext,
  type Secrets,
  type Sources,
  type Trust,
} from "./api.ts";
import { pluginConfig, readConfigFile, type ConfigFile } from "./config.ts";
import { fetchSource } from "./fetch.ts";
import { treeHash } from "./hash.ts";
import { discover, type BrokenSource, type LayerRoot } from "./manifest.ts";
import { ambient, deliveredError, DISPOSE_TIMEOUT_MS, invoke, runEffect, Scope, serviceHandle, type Inject, type Owner } from "./membrane.ts";
import { startRemote } from "./remote.ts";
import { resolve, type Plan, type PlanState } from "./resolve.ts";
import { scopedSecrets, SecretsStore } from "./secrets.ts";
import { CORE_PLUGIN_ID, Sessions } from "./session.ts";
import { parseSource } from "./source.ts";
import { countFault, FileTrustStore, readFaults, readPluginsConfig, updateFaults, updateFaultsSync, type Faults } from "./state.ts";
import { updater } from "./update.ts";

/** untrusted：项目层插件没有得到用户确认，没有执行它的任何代码 */
export type PluginState = PlanState | "broken" | "failed" | "untrusted" | "quarantined";

export interface PluginInfo {
  id?: string;
  version?: string;
  layer: PluginLayer;
  dir: string;
  state: PluginState;
  reason?: string;
  client?: string;
  clientPages?: ClientPageManifest[];
  replaces?: string[];
}

export interface HostOptions {
  roots: LayerRoot[];
  /** $JADE_HOME：plugins.json、state/faults.json 所在目录 */
  home: string;
  /** 工作目录，默认 process.cwd() */
  cwd?: string;
  /** 配置文件（第 8 节）：用户层默认 $JADE_HOME/config.json；项目层不写就没有 */
  config?: { user?: string; project?: string };
  flags?: readonly string[];
  /**
   * 命令行的第一个参数是个词（不是选项）：可能是插件注册的子命令（cli@1，例如 jade mcp add … --web 里的 --web 是给子命令的）。
   * 这时不走无会话前端（sessions: false）的精简激活，否则注册子命令的插件不会激活
   */
  subcommand?: string;
  safe?: boolean;
  /** 项目层插件的确认（第 7 节）：确认记录和向用户提问的方式。不提供时不加载带代码的项目层插件 */
  trust?: TrustOptions;
  /** 要告诉用户的事（插件失败、被隔离、自动停用……），由前端或 CLI 显示 */
  report?: (message: string) => void;
  /**
   * 只给测试用：故障注入（decoupling.md 第 5 节）。每次经膜调用服务方法时问一次，返回的函数包住这次调用
   * （例如不调用、直接抛错，或者返回一个永远不 resolve 的 Promise），出的错照常归提供者
   */
  inject?: Inject;
}

/** 核心自己的身份：核心通过服务句柄调用插件（例如 frontend@1）时的调用方 */
const CORE_ID = "jade";

/** 核心自己提供的诊断服务（3.4），名字要和 api.ts 的 Jade 一致 */
export const JADE_SERVICE = "jade@1";
/** 核心自己提供的 jade <子命令> 注册表（3.4），名字要和 api.ts 的 Cli 一致 */
export const CLI_SERVICE = "cli@1";
/** 核心自己的下载器（3.4），名字要和 api.ts 的 Sources 一致 */
export const SOURCES_SERVICE = "sources@1";
/** jade 本身的版本和升级（3.4），名字要和 api.ts 的 Updater 一致 */
export const UPDATE_SERVICE = "update@1";
/** 用户确认过的东西（3.4），名字要和 api.ts 的 Trust 一致 */
export const TRUST_SERVICE = "trust@1";
const CORE_SERVICES = [JADE_SERVICE, CLI_SERVICE, SOURCES_SERVICE, UPDATE_SERVICE, TRUST_SERVICE];

/** main.ts 在启动宿主之前自己处理的第一个参数：插件注册了也轮不到，所以不让注册 */
const CORE_WORDS: ReadonlySet<string> = new Set(["plugins", "update", "upgrade", "help", "list", "ls", "add", "install", "remove", "rm", "uninstall", "enable", "disable"]);
const CLI_NAME = /^[a-z0-9][a-z0-9-]*$/;
const LAYER_RANK: Record<Caller["layer"], number> = { project: 0, bundled: 1, core: 1, user: 2 };

interface Active {
  source: PluginSource;
  module: PluginModule;
  /** 进程级作用域 */
  owner: Owner;
  /** 会话级作用域：隔离插件时一并关闭 */
  sessions: Set<Scope>;
  /** 项目层插件：把它交给内核的插件标记为已确认（内核拒绝未经确认的项目层插件） */
  mark?: (p: Plugin) => Plugin;
}

/** 状态在启动时由 plugins.json、faults.json 和清单算出（不执行插件代码），之后只由宿主改动 */
export async function planPlugins(opts: Pick<HostOptions, "roots" | "home" | "flags" | "safe">): Promise<{ plan: Plan; broken: BrokenSource[]; faults: Faults }> {
  const [{ sources, broken }, config, faults] = await Promise.all([discover(opts.roots), readPluginsConfig(opts.home), readFaults(opts.home)]);
  const disabled = new Set([...config.disabled, ...faults.autoDisabled]);
  const plan = resolve(sources, { apiVersion: API_VERSION, disabled, safe: opts.safe, flags: opts.flags, coreServices: CORE_SERVICES });
  // 区分"用户停用"和"连续崩溃后自动停用"
  for (const e of plan.entries) {
    if (e.state === "disabled" && e.reason !== "safe mode" && !config.disabled.includes(e.source.manifest.id)) {
      e.reason = `disabled after ${faults.streaks[e.source.manifest.id]?.count ?? "repeated"} faulty launches (last: ${faults.streaks[e.source.manifest.id]?.last ?? "unknown"}); run "jade plugins enable ${e.source.manifest.id}" to retry`;
    }
  }
  return { plan, broken, faults };
}

/** 还没写进 faults.json 的改动：新的故障、归不到插件的错误、要清零连续计数的插件 */
type FaultChanges = { faults: { id: string; reason: string }[]; unattributed: Faults["unattributed"]; reset?: Set<string> };

const pluginCallNotFound = (msg: string) => Object.assign(new Error(msg), { name: "PluginCallNotFound" });

export class PluginHost {
  readonly plan: Plan;
  readonly #opts: HostOptions;
  readonly #broken: BrokenSource[];
  readonly #faults: Faults;
  /** 本次启动里已经记过故障的插件 */
  readonly #faulted = new Set<string>();
  /**
   * 插件 → 这次激活里对它隐藏的可选服务：激活时这些服务在它用的时候抛了错（#activate）。
   * 只管这一次激活：激活结束（成功或失败）就撤掉，之后它再取、经它转发的 plugin/call 照常拿到服务
   */
  readonly #withheld = new Map<string, Set<string>>();
  /**
   * 还没写进 faults.json 的改动。写的时候读出文件现在的内容再改（read-modify-write），
   * 不拿启动时读的那份整个盖回去：运行期间 `jade plugins enable`、别的 jade 进程写的记录不会丢（5.4）
   */
  #pending: FaultChanges = { faults: [], unattributed: [] };
  /** 正在写进 faults.json 的改动：没写完进程就退出时，由 exit 事件补写 */
  #saving: FaultChanges | undefined;
  /** 关到哪一步了：先不再开会话，会话都离开之后不再激活懒激活的插件 */
  #stage: "open" | "sessions" | "plugins" = "open";
  /** 激活途中没人接住的错误：插件 id → 原因。这次激活按失败算 */
  readonly #early = new Map<string, string>();
  /** close() 已经开始：之后进程退出时不用再在 exit 事件里补写 */
  #closing = false;
  readonly #status = new Map<string, { state: PluginState; reason?: string }>();
  readonly #active: Active[] = [];
  /** 计划激活但尚未加载的懒激活插件（按 id 索引，保留拓扑顺序查表） */
  readonly #pendingLazy = new Map<string, PluginSource>();
  /** 正在进行中的懒激活 Promise，避免并发重复加载 */
  readonly #activating = new Map<string, Promise<void>>();
  readonly #services = new Map<string, { impl: object | ((caller: Caller) => object); provider: Owner }>();
  /** 按调用方创建的服务实例：调用方作用域 → 服务名 → 实例 */
  readonly #perCaller = new WeakMap<Scope, Map<string, object>>();
  /** Caller → 它背后的 Owner（核心服务内部经膜转发调用用，例如 jade@1.call） */
  readonly #owners = new WeakMap<Caller, Owner>();
  /** 调用方作用域里还开着的 jade@1.subscribe 退订函数（每个作用域只在 Scope 上挂一个清理函数，退订即移出，不随订阅次数增长） */
  readonly #subCleanups = new WeakMap<Scope, Set<() => void>>();
  readonly #core: Owner = { plugin: CORE_ID, scope: new Scope(CORE_ID) };
  /** 每个插件自己的密钥；进程级和会话级 ctx 共享同一个实例 */
  readonly #secrets: SecretsStore;
  #config: { user: ConfigFile; project: ConfigFile } = { user: {}, project: {} };
  readonly #pluginConfigs = new Map<string, Readonly<Record<string, unknown>>>();
  readonly #cli = new Map<string, { entry: { command: CliCommand; plugin: string }; layer: Caller["layer"] }[]>();
  #sessions: Sessions | undefined;
  #writing: Promise<void> = Promise.resolve();

  private constructor(opts: HostOptions, plan: Plan, broken: BrokenSource[], faults: Faults) {
    this.#opts = opts;
    this.plan = plan;
    this.#broken = broken;
    this.#faults = faults;
    this.#secrets = new SecretsStore(opts.home);
    for (const e of plan.entries) this.#status.set(e.source.dir, { state: e.state, ...(e.reason ? { reason: e.reason } : {}) });
    // 核心自己的诊断服务：插件在激活阶段就能取（`/plugins`、jade/webui、jade/desktop 的 plugin/call 用它）
    this.#services.set(JADE_SERVICE, {
      impl: (caller: Caller): Jade => ({
        plugins: () => this.status().map((p) => ({ ...p, ...(p.replaces ? { replaces: [...p.replaces] } : {}) })),
        services: () => {
          const all = new Map<string, string>();
          for (const [service, e] of this.#services) all.set(service, e.provider.plugin);
          for (const s of this.#pendingLazy.values()) {
            for (const svc of s.manifest.provides ?? []) {
              if (!all.has(svc) && this.plan.providers.get(svc) === s.manifest.id) all.set(svc, s.manifest.id);
            }
          }
          return [...all].map(([service, provider]) => ({ service, provider })).sort((a, b) => a.service.localeCompare(b.service));
        },
        call: (plugin, service, method, args = []) => this.#callPluginService(caller, plugin, service, method, args),
        subscribe: (plugin, service, fn) => this.#subscribePluginService(caller, plugin, service, fn),
        history: async (session, from, options) => {
          if (caller.layer === "project") throw pluginCallNotFound("project plugins cannot read session logs");
          if (typeof session !== "string" || !session) throw new TypeError("session must be a non-empty string");
          return this.sessions.history(session, typeof from === "number" && Number.isFinite(from) ? from : undefined, undefined, options);
        },
        logs: async () => {
          if (caller.layer === "project") throw pluginCallNotFound("project plugins cannot read session logs");
          return this.sessions.logs();
        },
        beforeDelete: (fn) => {
          if (caller.layer === "project") throw pluginCallNotFound("project plugins cannot read session logs");
          if (typeof fn !== "function") throw new TypeError("beforeDelete needs a function");
          const owner = this.#owners.get(caller)!;
          const off = this.sessions.beforeDelete(async () => {
            if (!owner.scope.closed) await invoke(owner, "beforeDelete", fn);
          });
          caller.onDispose(off);
          return off;
        },
      }),
      provider: this.#core,
    });
    // 核心自己装插件、升级自己用的代码，插件经服务用同一份，不 import 核心的模块（3.5）
    this.#services.set(SOURCES_SERVICE, { impl: { parse: parseSource, fetch: fetchSource, hash: treeHash } satisfies Sources, provider: this.#core });
    this.#services.set(UPDATE_SERVICE, { impl: updater(opts.home), provider: this.#core });
    // 插件要用户确认的东西（检查命令、项目里的 MCP 服务）记在同一处，每个调用方一份：记录的键带着插件 id，查不到别的插件的。
    // 和项目层插件的确认（state/trust.json）分开放：那份由内核的确认流程写
    const confirmed = new FileTrustStore(path.join(opts.home, "state", "confirmed.json"));
    /** 写入排队：FileTrustStore 每次读出整份再写回，并发的两次写会丢一条 */
    let writing: Promise<unknown> = Promise.resolve();
    this.#services.set(TRUST_SERVICE, {
      impl: (caller: Caller): Trust => {
        const key = (hash: string) => `${caller.plugin}\0${String(hash)}`;
        return {
          has: async (hash) => {
            await writing;
            return confirmed.has(key(hash));
          },
          add: (hash, where) => {
            const run = writing.then(() => confirmed.add({ hash: key(hash), path: String(where), at: new Date().toISOString() }));
            writing = run.catch(() => {});
            return run;
          },
        };
      },
      provider: this.#core,
    });
    // jade <子命令> 的注册表：每个调用方一个实例，调用方关闭（停用、被隔离）时撤销它注册的
    this.#services.set(CLI_SERVICE, {
      impl: (caller: Caller): Cli => ({
        register: (command) => {
          const name = command?.name;
          if (typeof name !== "string" || !CLI_NAME.test(name)) throw new Error(`invalid jade subcommand name ${JSON.stringify(name)}`);
          if (CORE_WORDS.has(name)) throw new Error(`"jade ${name}" belongs to jade itself`);
          if (typeof command.run !== "function") throw new Error(`jade ${name} has no run function`);
          // 同层重名、或 project 层遇上已登记的，跳过并报告（抛错会让调用方整个激活失败）；
          // 高层（user > bundled）覆盖低层，晚到的低层（非 project）静默当备选，与激活先后无关（同 commands@1）
          const stack = this.#cli.get(name) ?? [];
          const taken = caller.layer === "project" ? stack.at(-1) : stack.find((s) => LAYER_RANK[s.layer] === LAYER_RANK[caller.layer]);
          if (taken) {
            this.#report(`"jade ${name}" from ${caller.plugin} was skipped: ${taken.entry.plugin} already registered it`);
            return () => {};
          }
          const item = { entry: { command, plugin: caller.plugin }, layer: caller.layer };
          if (!this.#cli.has(name)) this.#cli.set(name, stack);
          const at = stack.findIndex((s) => LAYER_RANK[s.layer] > LAYER_RANK[caller.layer]);
          stack.splice(at === -1 ? stack.length : at, 0, item);
          const revoke = () => {
            const s = this.#cli.get(name);
            if (!s) return;
            const i = s.indexOf(item);
            if (i !== -1) s.splice(i, 1);
            if (s.length === 0) this.#cli.delete(name);
          };
          caller.onDispose(revoke);
          return revoke;
        },
      }),
      provider: this.#core,
    });
  }

  /** 插件注册的 jade <子命令>；main.ts 在交给前端之前查它 */
  cliCommand(name: string): { command: CliCommand; plugin: string } | undefined {
    return this.#cli.get(name)?.at(-1)?.entry;
  }

  /** 解析并按顺序激活全部插件。单个插件失败不影响其他插件，不抛出 */
  static async start(opts: HostOptions): Promise<PluginHost> {
    const [{ plan, broken, faults }, user, project] = await Promise.all([
      planPlugins(opts),
      readConfigFile(opts.config?.user ?? path.join(opts.home, "config.json")),
      opts.config?.project ? readConfigFile(opts.config.project) : { config: {}, error: undefined },
    ]);
    const host = new PluginHost(opts, plan, broken, faults);
    host.#config = { user: user.config, project: project.config };
    for (const e of [user.error, project.error]) if (e) host.#report(e);
    for (const w of plan.warnings) host.#report(w);
    // 缺依赖、成环而没加载的插件：例如停用 jade/shell 之后 jade/checks 也不会运行，不能悄悄发生
    for (const e of plan.entries) if (e.state === "skipped" && !e.expected) host.#report(`plugin ${e.source.manifest.id} is not loaded: ${e.reason}`);
    for (const b of broken) host.#report(`plugin at ${b.dir}: ${b.error}`);

    const byId = new Map(plan.order.map((s) => [s.manifest.id, s]));
    const frontend = plan.frontend ? byId.get(plan.frontend) : undefined;
    // 无会话前端（如 jade --web，manifest.frontend.sessions === false）：只激活前端自身及其依赖，
    // 跳过无关会话/工具插件；jade@1.plugins() 仍基于 plan.entries 返回完整清单（含 client 与 clientPages）
    if (frontend?.manifest.frontend?.sessions === false && opts.subcommand === undefined) {
      const needed = host.#closure([frontend], byId);
      for (const source of plan.order) {
        if (needed.has(source.manifest.id)) await host.#activate(source);
      }
      await host.#saveFaults();
      return host;
    }

    // 通用插件懒激活：activation === "session" 或 "on-demand" 且未被任何 eager 插件依赖的，延后到首次会话或显式调用时加载
    const eagerSeeds = plan.order.filter((s) => (s.manifest.activation ?? "eager") === "eager");
    const eager = host.#closure(eagerSeeds, byId);
    for (const source of plan.order) {
      if (eager.has(source.manifest.id)) await host.#activate(source);
      else host.#pendingLazy.set(source.manifest.id, source);
    }
    await host.#saveFaults();
    return host;
  }

  /** 计算一组种子插件的传递依赖集合（requires + optional），用于确定最小立即激活集 */
  #closure(seeds: readonly PluginSource[], byId: ReadonlyMap<string, PluginSource>): Set<string> {
    const keep = new Set<string>();
    const stack = [...seeds];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (keep.has(cur.manifest.id)) continue;
      keep.add(cur.manifest.id);
      for (const svc of [...(cur.manifest.requires ?? []), ...(cur.manifest.optional ?? [])]) {
        const providerId = this.plan.providers.get(svc);
        const dep = providerId ? byId.get(providerId) : undefined;
        if (dep && !keep.has(dep.manifest.id)) stack.push(dep);
      }
    }
    return keep;
  }

  /**
   * 确保某个懒激活插件（及其尚未激活的依赖）已激活。
   * 一次把它和还没开始激活的依赖按 plan.order（拓扑序，optional 环已在 resolve 里放开）排成一批依次激活，
   * 不递归互等：并发调用等正在进行的那批，不会重复激活，optional 互相依赖也不会互等
   */
  ensureActive(id: string): Promise<void> {
    const running = this.#activating.get(id);
    if (running) return running;
    const pending = this.#pendingLazy.get(id);
    if (!pending) return Promise.resolve();
    const waiting = new Map([...this.#pendingLazy].filter(([k]) => !this.#activating.has(k)));
    const needed = this.#closure([pending], waiting);
    const batch = this.plan.order.filter((s) => needed.has(s.manifest.id));
    // 依赖里正由更早的调用激活着的：等那几批完成。更早的批次不会反过来等这一批，所以不会互等
    const earlier = new Set<Promise<void>>();
    for (const s of batch) {
      for (const svc of [...(s.manifest.requires ?? []), ...(s.manifest.optional ?? [])]) {
        const providerId = this.plan.providers.get(svc);
        const running = providerId ? this.#activating.get(providerId) : undefined;
        if (running) earlier.add(running.catch(() => {}));
      }
    }
    const task = Promise.all(earlier).then(async () => {
      try {
        for (const s of batch) {
          if (this.#stage === "plugins") return;
          // 激活前一刻才移出待激活表：激活中 jade@1.services() 仍能列出它的服务
          this.#pendingLazy.delete(s.manifest.id);
          await this.#activate(s);
        }
        await this.#saveFaults();
      } finally {
        for (const s of batch) if (this.#activating.get(s.manifest.id) === task) this.#activating.delete(s.manifest.id);
      }
    });
    for (const s of batch) this.#activating.set(s.manifest.id, task);
    return task;
  }

  /** 在首次创建/打开会话前，按拓扑顺序激活全部声明为 activation: "session" 的懒激活插件（包括别的调用正在激活的） */
  async prepareSession(): Promise<void> {
    const toLoad = this.plan.order.filter((s) => s.manifest.activation === "session" && (this.#pendingLazy.has(s.manifest.id) || this.#activating.has(s.manifest.id)));
    for (const s of toLoad) await this.ensureActive(s.manifest.id);
  }

  /** 每个插件的状态和原因，包括读不出清单的目录 */
  status(): PluginInfo[] {
    const infos: PluginInfo[] = this.plan.entries.map((e) => {
      const s = this.#status.get(e.source.dir)!;
      const m = e.source.manifest;
      return {
        id: m.id,
        version: m.version,
        layer: e.source.layer,
        dir: e.source.dir,
        state: s.state,
        ...(s.reason ? { reason: s.reason } : {}),
        ...(m.client ? { client: m.client } : {}),
        ...(m.clientPages?.length ? { clientPages: m.clientPages } : {}),
        ...(m.replaces?.length ? { replaces: [...m.replaces] } : {}),
      };
    });
    for (const b of this.#broken) infos.push({ layer: b.layer, dir: b.dir, state: "broken", reason: b.error });
    return infos;
  }

  /** 核心取服务（例如 frontend@1、provider@1）。没有提供者时返回 undefined */
  service<T extends object>(name: string): T | undefined {
    return this.#handle<T>(name, this.#core);
  }

  /** 一个插件的密钥；会话级 ctx 也用它，和进程级共享同一份 */
  secrets(plugin: string): Secrets {
    return this.#secrets.for(plugin);
  }

  /**
   * 处理没人接住的异常（5.3）。归属顺序：错误交给了谁 → AsyncLocalStorage → 错误栈里的插件目录 → 未归属。
   * 服务方法 reject 给调用方、调用方没接住（`void svc.fail()`）的，是调用方没处理，归调用方，不隔离提供者：
   * 否则一个插件不 await 就能让大家都在用的提供者（例如模型）被隔离。
   * 能归到插件的隔离它；未归属的记下来，进程不退出
   */
  handleUncaught(error: unknown): void {
    const plugin = deliveredError(error) ?? ambient.getStore()?.plugin ?? (error instanceof PluginError ? error.plugin : undefined) ?? this.#blame(error);
    const message = error instanceof Error ? error.message : String(error);
    if (plugin && plugin !== CORE_ID) {
      void this.quarantine(plugin, message);
      return;
    }
    const entry = { at: new Date().toISOString(), error: error instanceof Error ? (error.stack ?? message) : message };
    this.#faults.unattributed = [...this.#faults.unattributed, entry].slice(-20);
    this.#pending.unattributed.push(entry);
    this.#report(`unhandled error not attributable to any plugin: ${message}`);
    void this.#saveFaults();
  }

  /**
   * 安装进程级的异常处理器，返回卸载函数。也在进程退出（exit 事件）时补写故障记录：
   * 连按两次 Ctrl+C、前端或插件直接 process.exit 时 close() 不会执行，不补写的话这次启动里跑得好好的插件
   * 连续故障计数清不了零，隔着几次启动的故障也会凑成"连续 3 次"
   */
  installProcessHandlers(): () => void {
    const handler = (e: unknown) => this.handleUncaught(e);
    const exit = () => this.saveFaultsOnExit();
    process.on("uncaughtException", handler);
    process.on("unhandledRejection", handler);
    process.on("exit", exit);
    return () => {
      process.off("uncaughtException", handler);
      process.off("unhandledRejection", handler);
      process.off("exit", exit);
    };
  }

  /**
   * 进程要退出了、close() 没有执行：同步地把还没写的故障记录写下，并像 close() 一样把这次启动里跑过、没出故障的插件的连续计数清零。
   * 被强行杀掉（SIGKILL、断电）时什么都来不及写，那次启动不清零
   */
  saveFaultsOnExit(): void {
    // close() 已经开始时它登记过要清零的插件，只是可能还没写完
    if (!this.#closing) {
      this.#closing = true;
      this.#markRan();
    }
    const p = this.#pending;
    // 写到一半的也算没写：刚好写完、还没轮到我们知道时会多算一次，比丢掉好
    const saving = this.#saving;
    if (!saving && p.faults.length === 0 && p.unattributed.length === 0 && !p.reset) return;
    try {
      const change = (f: Faults) => {
        if (saving) this.#apply(f, saving);
        this.#apply(f, this.#take());
      };
      updateFaultsSync(this.#opts.home, change, () => this.#faults);
    } catch {
      // 退出时写不了就算了：下次启动最多多算一次
    }
  }

  /** 隔离一个插件：关闭它的作用域、撤销它的注册，它提供的服务随之失效（5.3） */
  async quarantine(id: string, reason: string): Promise<void> {
    const i = this.#active.findIndex((a) => a.source.manifest.id === id);
    if (i === -1) {
      // 还在激活：没有可以停的，记下来让这次激活失败（#activateOnce）；已经停了的不用管
      if (this.#withheld.has(id) && !this.#early.has(id)) this.#early.set(id, reason);
      return;
    }
    const [a] = this.#active.splice(i, 1);
    this.#status.set(a!.source.dir, { state: "quarantined", reason });
    this.#report(`plugin ${id} was stopped after an error: ${reason}`);
    this.#fault(id, reason);
    // 先会话级、再进程级：会话里的东西可能用着进程级的服务
    for (const s of [...a!.sessions, a!.owner.scope]) {
      for (const e of await s.close()) this.#report(String(e instanceof Error ? e.message : e));
    }
    await this.#saveFaults();
  }

  /** 会话：新建、恢复、切换（4.2） */
  get sessions(): Sessions {
    return (this.#sessions ??= new Sessions({
      home: this.#opts.home,
      cwd: this.#cwd,
      config: (source) => this.#configOf(source),
      // 只读用户的：项目层的配置不能放宽子会话的上限
      coreConfig: () => this.#config.user[CORE_PLUGIN_ID] ?? {},
      core: this.#core,
      closing: () => this.#stage !== "open",
      prepareSession: () => this.prepareSession(),
      active: () => this.#active,
      service: (name, caller) => this.#handle(name, caller),
      provider: (name) => this.plan.providers.get(name),
      secrets: (plugin) => this.#secrets.for(plugin),
      track: (plugin, scope) => this.#active.find((a) => a.source.manifest.id === plugin)?.sessions.add(scope),
      untrack: (plugin, scope) => this.#active.find((a) => a.source.manifest.id === plugin)?.sessions.delete(scope),
      fault: (plugin, reason) => {
        this.#fault(plugin, reason);
        void this.#saveFaults();
      },
      report: (m) => this.#report(m),
      frontends: () => new Set(this.plan.entries.filter((e) => e.source.manifest.frontend).map((e) => e.source.manifest.id)),
    }));
  }

  /**
   * 逆序关闭全部插件。这次启动里跑过、没出故障的插件，连续故障计数清零；
   * 没有加载的（自动停用、用户停用、安全模式）不算，保留它们的记录和最后一次的错误
   */
  async close(): Promise<void> {
    if (this.#stage === "open") this.#stage = "sessions";
    if (this.#sessions) await this.#sessions.close();
    await this.#core.scope.close();
    // 不再激活新的；正在激活的等它自己撤销（#activateOnce），不然它起的进程没人结束。卡住的不一直等
    this.#stage = "plugins";
    this.#pendingLazy.clear();
    if (this.#activating.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, DISPOSE_TIMEOUT_MS)));
      await Promise.race([Promise.allSettled([...this.#activating.values()]), late]);
      clearTimeout(timer);
    }
    const exiting = this.#closing;
    this.#closing = true;
    if (!exiting) this.#markRan();
    while (this.#active.length > 0) {
      const a = this.#active.pop()!;
      for (const e of await a.owner.scope.close()) this.#report(String(e instanceof Error ? e.message : e));
    }
    await this.#saveFaults();
  }

  // ---------- 激活 ----------

  async #activate(source: PluginSource): Promise<void> {
    const { manifest, dir } = source;
    const id = manifest.id;
    // 必需服务的提供者激活失败：不激活，原因精确到服务
    for (const need of manifest.requires ?? []) {
      const provider = this.plan.providers.get(need);
      if (provider && !this.#services.has(need)) {
        this.#status.set(dir, { state: "skipped", reason: `requires ${need}: its provider ${provider} failed to activate` });
        return;
      }
    }
    // 对它隐藏的服务只在这次激活里有效（可能是一时的错，提供者之后能用）
    const hidden = new Set<string>();
    this.#withheld.set(id, hidden);
    try {
      await this.#activateOnce(source, hidden);
    } finally {
      if (this.#withheld.get(id) === hidden) this.#withheld.delete(id);
    }
  }

  async #activateOnce(source: PluginSource, hidden: Set<string>): Promise<void> {
    const { manifest } = source;
    const id = manifest.id;
    for (;;) {
      const scope = new Scope(id);
      const owner: Owner = { plugin: id, scope };
      this.#early.delete(id);
      try {
        const { module, mark } = await this.#load(source, owner);
        if (module.process) await invoke(owner, "process", () => module.process!(this.#processContext(source, owner)));
        const missing = (manifest.provides ?? []).filter((s) => this.#services.get(s)?.provider !== owner);
        if (missing.length > 0) throw new Error(`declares ${missing.join(", ")} in provides but did not provide it`);
        const early = this.#early.get(id);
        if (early !== undefined) throw new Error(early);
        // 激活途中宿主关闭了：不加入，撤销它做过的
        if (this.#stage === "plugins") {
          for (const e of await scope.close()) this.#report(String(e instanceof Error ? e.message : e));
          return;
        }
        this.#active.push({ source, module, owner, sessions: new Set(), ...(mark ? { mark } : {}) });
        return;
      } catch (e) {
        // 事务性：已经做的注册全部撤销（4.1）
        await scope.close();
        // 一个可选服务在这个插件用它时抛了错（错误归它的提供者）：不让它拖垮这个插件，
        // 对这个插件隐藏这个服务，重新激活一次，像没有这个服务一样（decoupling.md 第 5 节，故障注入）
        const optional = this.#failedOptional(manifest, e);
        if (optional) {
          hidden.add(optional);
          this.#report(`plugin ${id} runs without ${optional}: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
        this.#failed(source, e);
        return;
      }
    }
  }

  /** 激活失败的错误来自 manifest 的一个可选服务（还没对它隐藏过）时，返回这个服务 */
  #failedOptional(manifest: PluginSource["manifest"], e: unknown): string | undefined {
    if (!(e instanceof PluginError) || e.plugin === manifest.id) return undefined;
    const service = /^([^\s]+@\d+)(?:\.| |$)/.exec(e.where)?.[1];
    if (!service || !manifest.optional?.includes(service) || manifest.requires?.includes(service)) return undefined;
    if (this.plan.providers.get(service) !== e.plugin || this.#withheld.get(manifest.id)?.has(service)) return undefined;
    return service;
  }

  #failed(source: PluginSource, e: unknown): void {
    const { manifest, dir } = source;
    const id = manifest.id;
    const reason = e instanceof PluginError && e.plugin === id ? String((e.cause as Error)?.message ?? e.message) : e instanceof Error ? e.message : String(e);
    // 用户没有确认不是插件的故障，不计入连续崩溃
    const untrusted = e instanceof UntrustedPlugin;
    this.#status.set(dir, { state: untrusted ? "untrusted" : "failed", reason });
    this.#report(`plugin ${id} ${untrusted ? "was not loaded" : "failed to activate"}: ${reason}`);
    if (!untrusted) this.#fault(id, reason);
  }

  async #load(source: PluginSource, owner: Owner): Promise<{ module: PluginModule; mark?: (p: Plugin) => Plugin }> {
    const { manifest, dir } = source;
    if (manifest.runtime) {
      // 进程外的项目层插件：内核的确认只能检查 JS 的 import，管不住另一种语言的代码从目录外加载什么
      if (source.layer === "project") throw new Error(`out-of-process plugins cannot be loaded from a project yet; put it in ${path.join(this.#opts.home, "plugins")}`);
      const module = await startRemote(source, owner, { report: (m) => this.#report(m), exited: (reason) => void this.quarantine(manifest.id, reason) });
      return { module };
    }
    let mod: { default?: unknown };
    let mark: ((p: Plugin) => Plugin) | undefined;
    if (source.layer === "project") {
      // 项目层：内核负责确认（哈希、import 不出目录、请求确认、导入），之前不执行任何代码（第 7 节）
      const trust = this.#opts.trust;
      if (!trust) throw new UntrustedPlugin(dir, "project plugins need confirmation, which this jade cannot ask for");
      // 模块顶层代码也归这个插件（顶层启动的定时器出错时能找到它）
      const loaded = await ambient.run(owner, () => importProjectModule(dir, { ...trust, entry: manifest.entry! }));
      mod = loaded.module as { default?: unknown };
      mark = loaded.mark;
    } else {
      const file = path.resolve(dir, manifest.entry!);
      const rel = path.relative(dir, file);
      if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`entry ${manifest.entry} is outside the plugin directory`);
      mod = (await ambient.run(owner, () => import(pathToFileURL(file).href))) as { default?: unknown };
    }
    const m = mod.default;
    if (typeof m !== "object" || m === null) throw new Error(`entry ${manifest.entry} must default-export definePlugin({ ... })`);
    return { module: m as PluginModule, ...(mark ? { mark } : {}) };
  }

  #processContext(source: PluginSource, owner: Owner): ProcessContext {
    const { manifest } = source;
    const id = manifest.id;
    // 每个方法都先检查：作用域关闭后旧 ctx 一律抛 StaleContext（4.1）
    const declared = (name: string, lists: (readonly string[] | undefined)[]) => {
      if (owner.scope.closed) throw new StaleContext(id);
      if (!lists.some((l) => l?.includes(name))) throw new Error(`plugin ${id}: ${name} is not declared in plugin.json`);
    };
    return {
      plugin: id,
      signal: owner.scope.signal,
      cwd: this.#cwd,
      home: this.#opts.home,
      config: this.#configOf(source),
      secrets: scopedSecrets(this.#secrets.for(id), () => owner.scope.closed, id),
      require: <T extends object>(name: string): T => {
        declared(name, [manifest.requires]);
        const h = this.#handle<T>(name, owner);
        if (!h) throw new ServiceUnavailable(name, this.plan.providers.get(name) ?? "(none)");
        return h;
      },
      service: <T extends object>(name: string): T | undefined => {
        declared(name, [manifest.requires, manifest.optional]);
        return this.#handle<T>(name, owner);
      },
      provide: (name: string, impl: object | ((caller: Caller) => object)): void => {
        declared(name, [manifest.provides]);
        if (this.plan.providers.get(name) !== id) throw new Error(`plugin ${id}: ${name} is provided by ${this.plan.providers.get(name)}`);
        if (this.#services.has(name)) throw new Error(`plugin ${id}: ${name} is already provided`);
        owner.scope.add(() => {
          if (this.#services.get(name)?.provider === owner) this.#services.delete(name);
        });
        this.#services.set(name, { impl, provider: owner });
      },
      report: (message: string): void => {
        if (owner.scope.closed) throw new StaleContext(id);
        this.#report(`${id}: ${String(message)}`);
      },
      // Scope.close 自己以插件身份执行清理函数、接住错误；作用域关了以后才拿到的清理函数由 runEffect 当场执行
      effect: (start): Promise<void> => runEffect(owner, start, (e) => this.#report(e instanceof Error ? e.message : String(e))),
    };
  }

  #handle<T extends object>(name: string, caller: Owner): T | undefined {
    // 这次激活里这个服务让它失败过：激活结束前对它隐藏（#activate）
    if (this.#withheld.get(caller.plugin)?.has(name)) return undefined;
    const entry = this.#services.get(name);
    if (!entry) return undefined;
    const { impl, provider } = entry;
    const isLive = () => this.#services.get(name)?.provider === provider && !provider.scope.closed;
    if (typeof impl !== "function") return serviceHandle<T>(name, impl, provider, caller, isLive, this.#opts.inject);

    let mine = this.#perCaller.get(caller.scope);
    if (!mine) this.#perCaller.set(caller.scope, (mine = new Map()));
    let instance = mine.get(name);
    if (!instance) {
      // 调用方在等懒激活时关了：不替它创建实例，也不把它的过期错误算到提供者头上
      if (caller !== this.#core && caller.scope.closed) throw new StaleContext(caller.plugin);
      const info: Caller = {
        plugin: caller.plugin,
        layer: caller === this.#core ? "core" : (this.plan.entries.find((e) => e.source.manifest.id === caller.plugin)?.source.layer ?? "core"),
        signal: caller.scope.signal,
        onDispose: (d) => caller.scope.add(d, provider),
        ...(caller.session !== undefined ? { session: caller.session } : {}),
      };
      this.#owners.set(info, caller);
      try {
        instance = ambient.run(provider, () => impl(info));
      } catch (e) {
        throw new PluginError(provider.plugin, `${name} for ${caller.plugin}`, e);
      }
      if (typeof instance !== "object" || instance === null) throw new PluginError(provider.plugin, name, new Error("the service factory must return an object"));
      mine.set(name, instance);
    }
    return serviceHandle<T>(name, instance, provider, caller, isLive, this.#opts.inject);
  }

  static readonly #deniedPluginCallServices = new Set(["shell@1", "approval@1", "frontend@1", "ui@1", "provider@1"]);

  /** 经膜调用一个插件自己提供的服务（web.md 6.3），检查见 #pluginServiceMethod */
  async #callPluginService(caller: Caller, plugin: string, service: string, method: string, args: readonly unknown[]): Promise<unknown> {
    if (!Array.isArray(args)) throw pluginCallNotFound("args must be an array");
    const fn = await this.#pluginServiceMethod(caller, plugin, service, method);
    return await fn(...args);
  }

  /**
   * 订阅一个插件自己提供的服务推送的事件（decoupling.md 4.2 的 `plugin/event`）：检查和 #callPluginService 一样，
   * 方法固定是 `subscribe`（也要在 exposes 里）。服务的 subscribe(fn) 每次调用 fn(data) 就把 data 交给 listener；
   * 返回取消订阅的函数，调用方（前端插件）的作用域关闭时也自动取消
   */
  async #subscribePluginService(caller: Caller, plugin: string, service: string, listener: (data: unknown) => void): Promise<() => void> {
    if (typeof listener !== "function") throw pluginCallNotFound("listener must be a function");
    const subscribe = await this.#pluginServiceMethod(caller, plugin, service, "subscribe");
    const owner = this.#owners.get(caller)!;
    let off: unknown;
    let cb: ((data: unknown) => void) | undefined = listener;
    let done = false;
    let tracked: Set<() => void> | undefined;
    const unsubscribe = () => {
      if (done) return;
      done = true;
      tracked?.delete(unsubscribe);
      const stop = off;
      off = undefined;
      cb = undefined;
      if (typeof stop === "function") {
        try {
          (stop as () => void)();
        } catch {
          // 提供者自己的取消失败了：它的作用域关闭时会清掉
        }
      }
    };
    off = await subscribe((data: unknown) => {
      if (!done) cb?.(data);
    });
    if (caller.signal.aborted) {
      unsubscribe();
      throw new StaleContext(caller.plugin);
    }
    let set = this.#subCleanups.get(owner.scope);
    if (!set) {
      set = new Set();
      this.#subCleanups.set(owner.scope, set);
      try {
        caller.onDispose(() => {
          for (const u of [...set!]) u();
          set!.clear();
        });
      } catch (e) {
        this.#subCleanups.delete(owner.scope);
        unsubscribe();
        throw e;
      }
    }
    tracked = set;
    set.add(unsubscribe);
    return unsubscribe;
  }

  /**
   * plugin/call 和 plugin/event 共用的检查（web.md 6.3）：
   * - 只允许非项目层的前端插件调用（防普通插件绕过 plugin.json 依赖声明）；
   * - 只放行 plugin 自己提供（provides）、正在激活、非核心、非项目层的服务，并拒绝高危基础设施服务；
   * - 方法必须在目标插件清单的 exposes[service] 里（白名单），且是服务对象自身的 own function 属性（拒绝原型链方法与 getter）；
   * - 经 #handle 取服务句柄，调用照常过膜（作用域、隔离、错误归属）
   */
  async #pluginServiceMethod(caller: Caller, plugin: string, service: string, method: string): Promise<(...args: unknown[]) => unknown> {
    const notFound = pluginCallNotFound;
    if (typeof plugin !== "string" || typeof service !== "string" || typeof method !== "string") {
      throw notFound("plugin, service and method must be strings");
    }
    if (caller.layer === "project") throw notFound("project plugins cannot call other plugins' services");
    const owner = this.#owners.get(caller);
    if (!owner) throw notFound("unknown caller");
    const callerActive = this.#active.find((a) => a.owner === owner);
    if (!callerActive?.source.manifest.frontend) throw notFound("only frontend plugins can use jade@1.call");
    if (PluginHost.#deniedPluginCallServices.has(service)) throw notFound(`${service} cannot be called via plugin/call`);
    // 懒激活的目标：先按清单做同样的检查，不放行的调用不触发激活
    const lazy = this.#pendingLazy.get(plugin);
    if (lazy || this.#activating.has(plugin)) {
      if (lazy) {
        if (lazy.layer === "project") throw notFound(`project plugin ${plugin} cannot be called via plugin/call`);
        if (!lazy.manifest.provides?.includes(service) || this.plan.providers.get(service) !== plugin) throw notFound(`plugin ${plugin} does not provide ${service}`);
        if (!lazy.manifest.exposes?.[service]?.includes(method)) {
          throw notFound(`${plugin} does not expose ${service}.${method} to the browser (plugin.json "exposes")`);
        }
      }
      await this.ensureActive(plugin);
    }
    const entry = this.#services.get(service);
    if (!entry) throw notFound(`service ${service} is not available`);
    if (entry.provider === this.#core) throw notFound(`${service} is provided by jade itself and cannot be called via plugin/call`);
    if (entry.provider.plugin !== plugin) throw notFound(`plugin ${plugin} does not provide ${service}`);
    const active = this.#active.find((a) => a.owner === entry.provider);
    if (!active) throw new ServiceUnavailable(service, plugin);
    if (active.source.layer === "project") throw notFound(`project plugin ${plugin} cannot be called via plugin/call`);
    if (!active.source.manifest.exposes?.[service]?.includes(method)) {
      throw notFound(`${plugin} does not expose ${service}.${method} to the browser (plugin.json "exposes")`);
    }
    const handle = this.#handle<Record<string, unknown>>(service, owner);
    if (!handle) throw new ServiceUnavailable(service, plugin);
    const raw = typeof entry.impl === "function" ? this.#perCaller.get(owner.scope)?.get(service) : entry.impl;
    const desc = raw ? Object.getOwnPropertyDescriptor(raw, method) : undefined;
    if (!desc || typeof desc.value !== "function") throw notFound(`${service} has no method ${method}`);
    const fn = handle[method];
    if (typeof fn !== "function") throw notFound(`${service} has no method ${method}`);
    return fn as (...a: unknown[]) => unknown;
  }

  get #cwd(): string {
    return this.#opts.cwd ?? process.cwd();
  }

  /** 插件的配置；项目层设置了不允许设置的键时告诉用户一次 */
  #configOf(source: PluginSource): Readonly<Record<string, unknown>> {
    const id = source.manifest.id;
    let c = this.#pluginConfigs.get(id);
    if (!c) {
      const { config, ignored } = pluginConfig(source, this.#config.user, this.#config.project);
      if (ignored.length > 0) this.#report(`project config for ${id}: ${ignored.join(", ")} can only be set in your own config.json; ignored`);
      this.#pluginConfigs.set(id, (c = config));
    }
    return c;
  }

  // ---------- 故障 ----------

  /** 错误栈里第一个落在某个激活插件目录下的帧（5.3 第 2 步） */
  #blame(error: unknown): string | undefined {
    const stack = error instanceof Error ? error.stack : undefined;
    if (!stack) return undefined;
    const norm = (p: string) => p.replaceAll("\\", "/").toLowerCase();
    // file:// URL 里的空格等被编码过。一帧一帧解：某一帧里有单独的 % 时只有它保持原样
    const decode = (line: string) => {
      try {
        return decodeURIComponent(line);
      } catch {
        return line;
      }
    };
    // 开头是错误消息，里面可能提到别的插件的路径，不算
    const message = (error as Error).message;
    const at = message ? stack.indexOf(message) : -1;
    const frames = norm((at === -1 ? stack : stack.slice(at + message.length)).split("\n").map(decode).join("\n"));
    let best: { id: string; at: number } | undefined;
    for (const a of this.#active) {
      const at = frames.indexOf(norm(a.source.dir) + "/");
      if (at !== -1 && (!best || at < best.at)) best = { id: a.source.manifest.id, at };
    }
    return best?.id;
  }

  #fault(id: string, reason: string): void {
    if (this.#faulted.has(id)) return;
    this.#faulted.add(id);
    this.#pending.faults.push({ id, reason });
    if (countFault(this.#faults, id, reason)) {
      this.#report(`plugin ${id} faulted in ${this.#faults.streaks[id]!.count} launches in a row and will be disabled from the next launch; run "jade plugins enable ${id}" to retry`);
    }
  }

  /** 这次启动里跑到关闭的插件：没出故障的连续计数清零（写的时候再看有没有出故障） */
  #markRan(): void {
    const reset = (this.#pending.reset ??= new Set());
    for (const a of this.#active) reset.add(a.source.manifest.id);
  }

  /** 取走还没写的改动 */
  #take(): FaultChanges {
    const taken = this.#pending;
    this.#pending = { faults: [], unattributed: [] };
    return taken;
  }

  /** 把改动用到 faults.json 现在的内容上 */
  #apply(f: Faults, changes: FaultChanges): void {
    for (const { id, reason } of changes.faults) countFault(f, id, reason);
    f.unattributed.push(...changes.unattributed);
    for (const id of changes.reset ?? []) if (!this.#faulted.has(id)) delete f.streaks[id];
  }

  #saveFaults(): Promise<void> {
    this.#writing = this.#writing.then(async () => {
      const changes = this.#take();
      if (changes.faults.length === 0 && changes.unattributed.length === 0 && !changes.reset) return;
      this.#saving = changes;
      try {
        await updateFaults(this.#opts.home, (f) => this.#apply(f, changes), () => this.#faults);
      } catch (e) {
        // 没写成：改动放回去，下次再写
        this.#pending.faults.unshift(...changes.faults);
        this.#pending.unattributed.unshift(...changes.unattributed);
        if (changes.reset) for (const id of changes.reset) (this.#pending.reset ??= new Set()).add(id);
        this.#report(`cannot save faults: ${e instanceof Error ? e.message : e}`);
      } finally {
        this.#saving = undefined;
      }
    });
    return this.#writing;
  }

  #report(message: string): void {
    this.#opts.report?.(message);
  }
}
