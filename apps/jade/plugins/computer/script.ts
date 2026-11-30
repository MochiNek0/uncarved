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
 */
import { Worker } from "node:worker_threads";

/** 上下文里的 API；只用字符串和宿主来往 */
const API = String.raw`
var __q = [], __p = new Map(), __n = 0;
function __ask(k, a) {
  var id = ++__n;
  return new Promise(function (res, rej) {
    __p.set(id, { res: res, rej: rej });
    __q.push({ id: id, k: k, a: a === undefined ? null : a });
  });
}
function __str(v) {
  if (typeof v === "string") return v;
  try { var s = JSON.stringify(v); return s === undefined ? String(v) : s; } catch (e) { return String(v); }
}
globalThis.look = function () { return __ask("look"); };
globalThis.act = function (steps) { return __ask("act", steps); };
globalThis.sleep = function (ms) { return __ask("sleep", ms); };
globalThis.log = function () { __q.push({ id: 0, k: "log", a: Array.prototype.map.call(arguments, __str).join(" ") }); };
globalThis.console = { log: globalThis.log };
globalThis.__take = function () { return __q.length ? JSON.stringify(__q.splice(0)) : ""; };
globalThis.__reply = function (id, ok, v) {
  var p = __p.get(id);
  if (!p) return;
  __p.delete(id);
  if (ok) p.res(v === "" ? undefined : JSON.parse(v)); else p.rej(new Error(v));
};
globalThis.__result = function (v) { return v === undefined ? "" : __str(v); };
globalThis.__error = function (e) { return e && typeof e.message === "string" ? (e.name && e.name !== "Error" ? e.name + ": " : "") + e.message : __str(e); };
`;

/** worker 里跑的（CommonJS，Node 和 Bun 都认 eval 的 worker） */
const WORKER = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");
const ctx = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
vm.runInContext(workerData.api, ctx);
const pump = () => { const s = ctx.__take(); if (s) parentPort.postMessage({ t: "asks", s }); };
const timer = setInterval(pump, 5);
const finish = (m) => { clearInterval(timer); pump(); parentPort.postMessage(m); };
parentPort.on("message", (m) => ctx.__reply(m.id, m.ok, m.v));
let fn;
try {
  fn = vm.runInContext("(async () => {\n" + workerData.code + "\n})", ctx, { filename: "script.js", lineOffset: -1 });
} catch (e) {
  finish({ t: "error", e: ctx.__error(e) });
}
if (fn) fn().then((v) => finish({ t: "done", v: ctx.__result(v) }), (e) => finish({ t: "error", e: ctx.__error(e) }));
`;

/** jade 这边接请求的；抛错的话错误信息交给脚本（它可以 catch），fatal 的错误结束整个脚本 */
export interface ScriptHost {
  look(): Promise<unknown>;
  act(steps: unknown): Promise<unknown>;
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
}

export const MAX_LOG_CHARS = 4000;

export function runScript(code: string, host: ScriptHost, timeoutMs: number, signal: AbortSignal): Promise<ScriptResult> {
  signal.throwIfAborted();
  return new Promise<ScriptResult>((resolve, reject) => {
    const log: string[] = [];
    let logChars = 0;
    let settled = false;
    const worker = new Worker(WORKER, { eval: true, workerData: { api: API, code } });
    const end = (r: ScriptResult | { err: unknown }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      void worker.terminate();
      if ("err" in r) reject(r.err);
      else resolve(r);
    };
    const onAbort = () => end({ err: signal.reason ?? new Error("aborted") });
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => end({ ok: false, value: "", error: `the script ran longer than ${Math.round(timeoutMs / 1000)} s and was stopped`, log, timedOut: true }), timeoutMs);
    // 请求一个接一个做：脚本同时发几个 act（Promise.all）也不会交错着点
    let queue = Promise.resolve();
    const handle = async (id: number, kind: string, arg: unknown) => {
      try {
        let v: unknown;
        if (kind === "look") v = await host.look();
        else if (kind === "act") v = await host.act(arg);
        else if (kind === "sleep") await host.sleep(typeof arg === "number" ? arg : NaN);
        else throw new Error(`unknown request ${kind}`);
        if (!settled) worker.postMessage({ id, ok: true, v: v === undefined ? "" : JSON.stringify(v) });
      } catch (err) {
        if (host.fatal(err)) return end({ err });
        if (!settled) worker.postMessage({ id, ok: false, v: err instanceof Error ? err.message : String(err) });
      }
    };
    worker.on("message", (m: { t: string; s?: string; v?: string; e?: string }) => {
      if (settled) return;
      if (m.t === "asks") {
        for (const a of JSON.parse(m.s!) as { id: number; k: string; a: unknown }[]) {
          if (a.k === "log") {
            const line = String(a.a);
            if (logChars < MAX_LOG_CHARS) log.push(logChars + line.length > MAX_LOG_CHARS ? `${line.slice(0, MAX_LOG_CHARS - logChars)}… (log cut off)` : line);
            logChars += line.length;
          } else queue = queue.then(() => handle(a.id, a.k, a.a));
        }
      } else if (m.t === "done" || m.t === "error") {
        // 先等排着的请求做完（最后一个 log 之前的 act 已经发出去了，脚本却没 await 它）
        void queue.then(() => end(m.t === "done" ? { ok: true, value: m.v ?? "", log } : { ok: false, value: "", error: m.e, log }));
      }
    });
    worker.on("error", (err: unknown) => end({ ok: false, value: "", error: err instanceof Error ? err.message : String(err), log }));
    worker.on("exit", () => end({ ok: false, value: "", error: "the script stopped unexpectedly", log }));
  });
}
