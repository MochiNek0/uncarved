/**
 * 跑模型写的 JavaScript（computer 工具的 code）。参考 Codex 的 cua_repl：模型写一段代码操作电脑，
 * 循环、判断、"滚到看见那个词为止"都在一次调用里，不用每看一次就回一轮。
 *
 * 隔离：代码在 worker 线程里的 vm 上下文里跑。上下文里只有下面 API 里的几个函数，是在上下文自己里面定义的，
 * 宿主（worker 和 jade）的对象一个也不放进去（放进去的函数顺着 .constructor 就能拿到宿主的 Function、process）；
 * 和外面只交换字符串：上下文把请求排进队列，worker 每 5 ms 取一次转给 jade，jade 的回复由上下文里的函数 JSON.parse。
 * 不许从字符串生成代码（eval、new Function）。worker 是为了能结束它：vm 的超时管不到 await 之后的死循环，
 * worker 卡住了照样能 terminate。vm 不算安全边界，这里防的是模型写出的代码顺手碰到文件、网络、子进程，
 * 能做的事和 actions 列表一样，只是多了判断
 *
 * 跨调用保留（2026-12-15，借鉴 deepseek-harness 的 cua_run_code）：同一个 computer 工具（一个子会话）的几次 code 在同一个
 * worker、同一个上下文里跑，放在 globalThis 上的函数和值下一次还在。merge 评测里时间大多花在模型每段重写一遍策略
 * （每段几千 token 的输出），策略留下来以后后面几段只要调用它。超时、取消、急停时结束 worker，放着的东西没了，结果里说明
 */
import { Worker } from "node:worker_threads";

/**
 * 上下文里的 API；只用字符串和宿主来往。最后的值是给 worker 用的几个函数，不放在 globalThis 上：脚本换不掉它们。
 * 脚本的 Promise 也在这里等，worker 不碰：在它上面调 .then，脚本改过的 then 就拿到了宿主的回调
 */
const API = String.raw`
(function () {
  "use strict";
  var stringify = JSON.stringify, parse = JSON.parse;
  var q = [], p = new Map(), n = 0, run = 0, ended = "";
  function ask(k, a) {
    var id = ++n;
    return new Promise(function (res, rej) {
      p.set(id, { res: res, rej: rej });
      q.push({ id: id, k: k, a: a === undefined ? null : a });
    });
  }
  function str(v) {
    if (typeof v === "string") return v;
    try { var s = stringify(v); return s === undefined ? String(v) : s; } catch (e) { return String(v); }
  }
  function message(e) { return e && typeof e.message === "string" ? (e.name && e.name !== "Error" ? e.name + ": " : "") + e.message : str(e); }
  globalThis.look = function () { return ask("look"); };
  globalThis.act = function (steps) { return ask("act", steps); };
  globalThis.sleep = function (ms) { return ask("sleep", ms); };
  globalThis.log = function () { q.push({ id: 0, k: "log", a: Array.prototype.map.call(arguments, str).join(" ") }); };
  globalThis.console = { log: globalThis.log };
  return {
    take: function () { return q.length ? stringify(q.splice(0)) : ""; },
    reply: function (id, ok, v) {
      var r = p.get(id);
      if (!r) return;
      p.delete(id);
      if (ok) r.res(v === "" ? undefined : parse(v)); else r.rej(new Error(v));
    },
    // 开始时清掉上一次没回复的请求：上一段没 await 的 act() 不会跑进这一段，等着它们的代码永远停在那里
    start: function (fn) {
      var me = ++run;
      q.length = 0;
      p.clear();
      ended = "";
      (async function () {
        var r;
        try {
          var v = await fn();
          r = { t: "done", v: v === undefined ? "" : str(v) };
        } catch (e) {
          try { r = { t: "error", e: message(e) }; } catch (e2) { r = { t: "error", e: "the script failed" }; }
        }
        if (me === run) ended = stringify(r);
      })();
    },
    // 结束了就是结果（JSON），还在跑时是空字符串
    ended: function () { return ended; }
  };
})()
`;

/**
 * worker 里跑的（CommonJS，Node 和 Bun 都认 eval 的 worker）：收到 run 就在同一个上下文里跑一段，回 done / error（带 run 的编号）。
 * 严格模式：脚本从 arguments.callee.caller、Error.prepareStackTrace 的调用栈里拿不到这里的函数。
 * import() 失败时的错误是宿主的对象，拦不住，所以宿主这边从函数找到 Function 的路（.constructor）也去掉
 */
const WORKER = String.raw`
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");
const ctx = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
const api = vm.runInContext(workerData.api, ctx);
for (const f of [function () {}, async function () {}, function* () {}, async function* () {}]) delete Object.getPrototypeOf(f).constructor;
// 脚本改过内建对象时，拿到的可能不是字符串：不要
const text = (v) => (typeof v === "string" ? v : "");
let timer;
const finish = (run, r) => { clearInterval(timer); parentPort.postMessage({ ...r, run }); };
const pump = (run) => {
  // 先看结束没有再取请求：结束之前发的请求、log 都在结果前面
  const end = text(api.ended());
  const s = text(api.take());
  if (s) parentPort.postMessage({ t: "asks", s });
  if (end) finish(run, JSON.parse(end));
};
parentPort.on("message", (m) => {
  if (m.t !== "run") return api.reply(m.id, m.ok, m.v);
  clearInterval(timer);
  let fn;
  try {
    fn = vm.runInContext("(async () => {\n" + m.code + "\n})", ctx, { filename: "script.js", lineOffset: -1 });
  } catch (e) {
    return finish(m.run, { t: "error", e: e.name + ": " + e.message });
  }
  api.start(fn);
  timer = setInterval(pump, 5, m.run);
});
`;

/**
 * jade 这边接请求的；抛错的话错误信息交给脚本（它可以 catch），fatal 的错误结束整个脚本。
 * ended：脚本结束（急停、超时、取消、worker 没了）时 abort，正在做的 act 做完手上这一步就停（不是立刻打断：
 * 做到一半结束辅助进程会留下按着的键）。run 等它停下来才返回
 */
export interface ScriptHost {
  look(): Promise<unknown>;
  act(steps: unknown, ended: AbortSignal): Promise<unknown>;
  sleep(ms: number): Promise<void>;
  /** 这个错误不交给脚本，结束脚本并原样抛出（急停、取消） */
  fatal(err: unknown): boolean;
}

export interface ScriptResult {
  ok: boolean;
  /** 脚本 return 的值（字符串原样，别的 JSON），没有 return 时是空字符串 */
  value: string;
  error?: string;
  log: string[];
  /** 超时被结束 */
  timedOut?: boolean;
  /** 这一次结束了 worker（超时、出了意外）：globalThis 上放的东西没了，下一次从空的开始 */
  cleared?: boolean;
}

export const MAX_LOG_CHARS = 4000;

/** 脚本结束时最多等正在做的请求停下来这么久：一步最长是 10 s 的 wait、sleep（取消时驱动立刻停） */
const DRAIN_MS = 15_000;

/** 一个子会话的脚本环境：几次 run 共用一个 worker（globalThis 上的东西留着），close 时结束 */
export interface ScriptRunner {
  run(code: string, host: ScriptHost, timeoutMs: number, signal: AbortSignal): Promise<ScriptResult>;
  close(): void;
}

export function scriptRunner(): ScriptRunner {
  let worker: Worker | undefined;
  let runs = 0;
  // 正在跑的那一次收 worker 的消息；没在跑时为空
  let onMessage: ((m: { t: string; run?: number; s?: string; v?: string; e?: string }) => void) | undefined;
  let onGone: ((err: unknown) => void) | undefined;
  // 正在跑的那一次用的 worker：结束掉的旧 worker 晚到的 exit、error、消息不算到下一次头上
  let active: Worker | undefined;
  const kill = () => {
    const w = worker;
    worker = undefined;
    if (w) void w.terminate();
  };
  const spawn = () => {
    const w = new Worker(WORKER, { eval: true, workerData: { api: API } });
    // 空着的 worker 不拦着 jade 退出
    w.unref();
    w.on("message", (m) => {
      if (active === w) onMessage?.(m);
    });
    w.on("error", (err: unknown) => {
      if (worker === w) worker = undefined;
      if (active === w) onGone?.(err);
    });
    w.on("exit", () => {
      if (worker === w) worker = undefined;
      if (active === w) onGone?.(new Error("the script stopped unexpectedly"));
    });
    return w;
  };
  return {
    close: kill,
    run(code, host, timeoutMs, signal) {
      signal.throwIfAborted();
      return new Promise<ScriptResult>((resolve, reject) => {
        const log: string[] = [];
        let logChars = 0;
        let settled = false;
        const w = (worker ??= spawn());
        active = w;
        const run = ++runs;
        // 结束时 abort：正在做的 act 做完这一步就停
        const stop = new AbortController();
        // 正在做的请求（宿主那边），结束时等它停下来再返回：返回以后调用方要松开按住的键、截最后一张图，
        // 晚到的 act 不能和这些、和下一次调用交错，晚到的 keydown 也不能按下一个没人松开的键
        let current: Promise<unknown> | undefined;
        const end = (r: ScriptResult | { err: unknown }, clear = false) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          onMessage = undefined;
          onGone = undefined;
          if (active === w) active = undefined;
          if (clear) kill();
          stop.abort(new Error("the script ended"));
          const finish = () => {
            if ("err" in r) reject(r.err);
            else resolve(clear ? { ...r, cleared: true } : r);
          };
          if (!current) return finish();
          let cap: ReturnType<typeof setTimeout> | undefined;
          void Promise.race([current, new Promise((res) => (cap = setTimeout(res, DRAIN_MS)))]).then(() => {
            clearTimeout(cap);
            finish();
          });
        };
        const onAbort = () => end({ err: signal.reason ?? new Error("aborted") }, true);
        signal.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(
          () => end({ ok: false, value: "", error: `the script ran longer than ${Math.round(timeoutMs / 1000)} s and was stopped`, log, timedOut: true }, true),
          timeoutMs,
        );
        // 请求一个接一个做：脚本同时发几个 act（Promise.all）也不会交错着点。
        // 脚本结束了（急停、超时、取消、worker 没了）排着的请求一个也不做：急停以后用户把鼠标挪开，后面的 act 不会接着点
        let queue = Promise.resolve();
        const handle = async (id: number, kind: string, arg: unknown) => {
          if (settled) return;
          let p: Promise<unknown>;
          if (kind === "look") p = host.look();
          else if (kind === "act") p = host.act(arg, stop.signal);
          else if (kind === "sleep") p = host.sleep(typeof arg === "number" ? arg : NaN);
          else p = Promise.reject(new Error(`unknown request ${kind}`));
          current = p.catch(() => {});
          try {
            const v = await p;
            if (!settled) w.postMessage({ id, ok: true, v: v === undefined ? "" : JSON.stringify(v) });
          } catch (err) {
            if (settled) return;
            if (host.fatal(err)) return end({ err }, true);
            w.postMessage({ id, ok: false, v: err instanceof Error ? err.message : String(err) });
          } finally {
            current = undefined;
          }
        };
        onMessage = (m) => {
          if (settled) return;
          if (m.t === "asks") {
            for (const a of JSON.parse(m.s!) as { id: number; k: string; a: unknown }[]) {
              if (a.k === "log") {
                const line = String(a.a);
                if (logChars < MAX_LOG_CHARS) log.push(logChars + line.length > MAX_LOG_CHARS ? `${line.slice(0, MAX_LOG_CHARS - logChars)}… (log cut off)` : line);
                logChars += line.length;
              } else queue = queue.then(() => handle(a.id, a.k, a.a));
            }
          } else if ((m.t === "done" || m.t === "error") && m.run === run) {
            // 先等排着的请求做完（最后一个 log 之前的 act 已经发出去了，脚本却没 await 它）
            void queue.then(() => end(m.t === "done" ? { ok: true, value: m.v ?? "", log } : { ok: false, value: "", error: m.e, log }));
          }
        };
        onGone = (err) => end({ ok: false, value: "", error: err instanceof Error ? err.message : String(err), log }, true);
        w.postMessage({ t: "run", run, code });
      });
    },
  };
}

/** 跑一次就结束（不留东西） */
export async function runScript(code: string, host: ScriptHost, timeoutMs: number, signal: AbortSignal): Promise<ScriptResult> {
  const r = scriptRunner();
  try {
    return await r.run(code, host, timeoutMs, signal);
  } finally {
    r.close();
  }
}
