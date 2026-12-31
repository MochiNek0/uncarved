// 膜：所有跨插件的调用都经过这里（5.2）。负责归属、过期检查、错误包装。
// 作用域：所有注册都挂在作用域上，关闭时逆序撤销（4.1）。

import { AsyncLocalStorage } from "node:async_hooks";
import { PluginError, ServiceUnavailable, StaleContext, type Disposer } from "./api.ts";

export const DISPOSE_TIMEOUT_MS = 5000;

export class Scope {
  readonly plugin: string;
  #ctrl = new AbortController();
  /** owner：以谁的身份执行（提供者挂在调用方作用域上的清理函数属于提供者） */
  #disposers: { d: Disposer; owner?: Owner }[] = [];
  /** 正在进行（或已经做完）的关闭 */
  #closing: Promise<unknown> | undefined;
  #closed = false;

  constructor(plugin: string) {
    this.plugin = plugin;
  }

  get signal(): AbortSignal {
    return this.#ctrl.signal;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** 登记清理函数，默认以本作用域的插件身份执行。作用域已关闭时抛 StaleContext */
  add(d: Disposer, owner?: Owner): void {
    if (this.#closed) throw new StaleContext(this.plugin);
    this.#disposers.push(owner ? { d, owner } : { d });
  }

  /**
   * 中止 signal，逆序执行清理函数；每个最多等 timeoutMs，到了 deadline（Date.now() 的时刻）以后不再等。
   * 每个清理函数都会被调用，没等到的在后台接着跑。返回清理时的错误，不抛出。
   * 已经在关了（例如隔离和离开会话撞在一起）：等那一次做完，时限照样按自己的（清理函数里又关自己时不会一直互等）；
   * 错误由先关的那次返回
   */
  async close(timeoutMs = DISPOSE_TIMEOUT_MS, deadline = Infinity): Promise<unknown[]> {
    if (this.#closing) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, Math.min(timeoutMs, deadline - Date.now())))));
      await Promise.race([this.#closing, late]);
      clearTimeout(timer);
      return [];
    }
    const closing = this.#close(timeoutMs, deadline);
    this.#closing = closing;
    return closing;
  }

  async #close(timeoutMs: number, deadline: number): Promise<unknown[]> {
    this.#closed = true;
    this.#ctrl.abort(new StaleContext(this.plugin));
    const errors: unknown[] = [];
    const self: Owner = { plugin: this.plugin, scope: this };
    for (const { d, owner = self } of this.#disposers.reverse()) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const done = ambient.run(owner, d);
        const wait = Math.max(0, Math.min(timeoutMs, deadline - Date.now()));
        const timeout = new Promise<never>((_, reject) => {
          const why = wait < timeoutMs ? "dispose did not finish before the close deadline" : `dispose timed out after ${timeoutMs} ms`;
          timer = setTimeout(() => reject(new Error(why)), wait);
        });
        await Promise.race([done, timeout]);
      } catch (e) {
        errors.push(new PluginError(owner.plugin, "dispose", e));
      } finally {
        clearTimeout(timer);
      }
    }
    this.#disposers = [];
    return errors;
  }
}

/**
 * ctx.effect 的实现（4.1）：以 owner 的身份执行 start，把它返回的清理函数登记到 owner 的作用域。
 * start 同步返回时当场登记：session() / process() 返回时已经登记好，顺序也和之后的同步注册一致，
 * 紧接着的回滚（scope.close）能执行它。start 是异步的、等它的期间作用域关了：清理函数马上执行，不丢下它，
 * 出错交给 onError。插件调用自己的代码，不过膜：膜会把返回的清理函数也包起来，作用域关闭时它就被当成过期调用拒绝了
 */
export function runEffect(owner: Owner, start: () => unknown, onError: (e: unknown) => void): Promise<void> {
  if (owner.scope.closed) return Promise.reject(new StaleContext(owner.plugin));
  const settle = (d: unknown): void | Promise<void> => {
    if (typeof d !== "function") return;
    if (!owner.scope.closed) return owner.scope.add(d as Disposer);
    return (async () => {
      try {
        await ambient.run(owner, d as Disposer);
      } catch (e) {
        onError(new PluginError(owner.plugin, "dispose", e));
      }
    })();
  };
  let result: unknown;
  try {
    result = ambient.run(owner, start);
  } catch (e) {
    return Promise.reject(e);
  }
  if (result instanceof Promise) return result.then(settle);
  try {
    return Promise.resolve(settle(result));
  } catch (e) {
    return Promise.reject(e);
  }
}

/** 一段代码属于哪个插件的哪个作用域 */
export interface Owner {
  plugin: string;
  scope: Scope;
  /** 插件在某个会话里的作用域：那个会话的 id；进程作用域、核心没有 */
  session?: string;
}

/** 当前正在执行的插件代码的归属；定时器、Promise 回调会继承它（node 下可靠，bun 下只有定时器可靠，见 5.3） */
export const ambient = new AsyncLocalStorage<Owner>();

/**
 * 交还给调用方的错误 → 调用方的插件 id。服务方法、回调抛出或 reject 的错误交到调用方手里以后，
 * 接不接住是调用方的事：调用方没接住、变成没人处理的异常时，归调用方（5.3），不隔离提供者
 */
const deliveredTo = new WeakMap<object, string>();

/** 这个错误最后交给了哪个插件；没经过服务句柄、回调交给谁时 undefined */
export function deliveredError(e: unknown): string | undefined {
  return typeof e === "object" && e !== null ? deliveredTo.get(e) : undefined;
}

/** fn 的结果（或它抛出、reject 的错误）交给 caller：错误记在 caller 名下 */
function deliver<T>(caller: string, fn: () => T): T {
  const mark = (e: unknown) => {
    if (typeof e === "object" && e !== null) deliveredTo.set(e, caller);
    throw e;
  };
  let result: T;
  try {
    result = fn();
  } catch (e) {
    return mark(e);
  }
  return (result instanceof Promise ? result.catch(mark) : result) as T;
}

const PASS_THROUGH = (e: unknown) => e instanceof PluginError || e instanceof StaleContext || e instanceof ServiceUnavailable;

/** 以 owner 的身份执行 fn：过期检查、归属、把错误包成 PluginError。结果里的函数和普通对象也归 owner */
export function invoke<T>(owner: Owner, where: string, fn: () => T): T {
  if (owner.scope.closed) throw new StaleContext(owner.plugin);
  const fail = (e: unknown) => {
    throw PASS_THROUGH(e) ? e : new PluginError(owner.plugin, where, e);
  };
  let result: T;
  try {
    result = ambient.run(owner, fn);
  } catch (e) {
    return fail(e);
  }
  if (result instanceof Promise) return result.then((v) => wrap(v, owner), fail) as T;
  return wrap(result, owner);
}

const MAX_DEPTH = 4;
const wrapped = new WeakSet<object>();

/**
 * 把值里的函数包成"属于 owner 的函数"：被别人调用时以 owner 身份执行，出错归 owner，owner 关闭后失效。
 * 只深入普通对象和数组；class 实例、Promise 等原样返回（对象的身份会变，见 5.2）
 */
export function wrap<T>(value: T, owner: Owner, depth = 0): T {
  if (typeof value === "function") {
    if (wrapped.has(value)) return value;
    const fn = value as unknown as (...args: unknown[]) => unknown;
    const out = function (this: unknown, ...args: unknown[]) {
      // 参数里的回调属于调用方
      const caller = ambient.getStore();
      const a = caller ? args.map((x) => wrap(x, caller)) : args;
      const run = () => invoke(owner, fn.name || "callback", () => fn.apply(this, a));
      return caller ? deliver(caller.plugin, run) : run();
    };
    wrapped.add(out);
    return out as T;
  }
  if (depth >= MAX_DEPTH || value === null || typeof value !== "object" || wrapped.has(value)) return value;
  if (Array.isArray(value)) return value.map((x) => wrap(x, owner, depth + 1)) as T;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  // defineProperty 而不是赋值：JSON.parse 出来的自有键 "__proto__" 赋值会改掉 out 的原型。
  // getter 留成 getter，每次读都重新取（例如 SessionManager.current：/clear 换了会话之后要读到新的），以 owner 的身份执行
  for (const k of Object.keys(value)) {
    const d = Object.getOwnPropertyDescriptor(value, k)!;
    if (d.get || d.set) {
      const { get, set } = d;
      const wrappedGet = get
        ? wrapped.has(get)
          ? get
          : (() => {
              const fn = () => {
                const caller = ambient.getStore();
                const run = () => invoke(owner, `get ${k}`, () => get.call(value));
                return caller ? deliver(caller.plugin, run) : run();
              };
              wrapped.add(fn);
              return fn;
            })()
        : undefined;
      const wrappedSet = set
        ? wrapped.has(set)
          ? set
          : (() => {
              const fn = (v: unknown) => {
                const caller = ambient.getStore();
                const arg = caller ? wrap(v, caller) : v;
                const run = () => void invoke(owner, `set ${k}`, () => set.call(value, arg));
                return caller ? deliver(caller.plugin, run) : run();
              };
              wrapped.add(fn);
              return fn;
            })()
        : undefined;
      Object.defineProperty(out, k, {
        enumerable: true,
        configurable: true,
        ...(wrappedGet ? { get: wrappedGet } : {}),
        ...(wrappedSet ? { set: wrappedSet } : {}),
      });
    } else Object.defineProperty(out, k, { value: wrap(d.value, owner, depth + 1), enumerable: true, writable: true, configurable: true });
  }
  return out as T;
}

/**
 * 调用方 caller 手里的服务句柄。每次访问检查：调用方没有过期、提供者仍然有效。
 * 方法以提供者身份执行，参数里的回调归调用方
 */
/** 故障注入（测试用，decoupling.md 第 5 节）：包住一次服务方法调用，run 是真正的调用 */
export type Inject = (call: { service: string; method: string; provider: string; caller: string }) => ((run: () => unknown) => unknown) | undefined;

export function serviceHandle<T extends object>(service: string, impl: object, provider: Owner, caller: Owner, isLive: () => boolean, inject?: Inject): T {
  const handle = new Proxy(Object.create(null) as T, {
    get(_, prop) {
      if (caller.scope.closed) throw new StaleContext(caller.plugin);
      if (!isLive()) throw new ServiceUnavailable(service, provider.plugin);
      const v = deliver(caller.plugin, () => {
        try {
          return ambient.run(provider, () => (impl as Record<string | symbol, unknown>)[prop]);
        } catch (e) {
          throw PASS_THROUGH(e) ? e : new PluginError(provider.plugin, `${service}.${String(prop)}`, e);
        }
      });
      if (typeof v !== "function") return wrap(v, provider);
      const method = v as (...args: unknown[]) => unknown;
      return (...args: unknown[]) => {
        if (caller.scope.closed) throw new StaleContext(caller.plugin);
        if (!isLive()) throw new ServiceUnavailable(service, provider.plugin);
        const a = args.map((x) => wrap(x, caller));
        const call = () => method.apply(impl, a);
        const around = inject?.({ service, method: String(prop), provider: provider.plugin, caller: caller.plugin });
        return deliver(caller.plugin, () => invoke(provider, `${service}.${String(prop)}`, around ? () => around(call) : call));
      };
    },
    has(_, prop) {
      return prop in impl;
    },
    set() {
      throw new TypeError(`service ${service} is read-only`);
    },
  });
  wrapped.add(handle);
  return handle;
}
