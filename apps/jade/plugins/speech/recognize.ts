// 把声音转成文字：在本机跑 sherpa-onnx 的 X-ASR（中英文；日、韩、粤语用另外装的 SenseVoice）。不联网、不花钱，只有转出来的文字交给模型。
// 这里只管起子进程、收结果；识别在 engine.ts，下载在 install.ts。

import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { speechDir, speechInstalled } from "./install.ts";
import type { Heard, Listening } from "./types.ts";
import type { FromWorker, ToWorker } from "./worker.ts";

const SELF = fileURLToPath(import.meta.url);
/** 源码里是 .ts，编译后是 .js */
const WORKER = path.join(path.dirname(SELF), `worker${path.extname(SELF)}`);
/** 最后等结果最多这么久 */
const TIMEOUT_MS = 120_000;

/** 听写完的进程留这么久：加载模型要两秒左右，接着说的不用再等。留着占几百 MB 内存，所以不一直留 */
const IDLE_MS = 5 * 60_000;

interface Job {
  send(m: ToWorker): void;
  /** keep：成功了进程留着给下一次听写 */
  result(signal: AbortSignal, keep?: boolean): Promise<Extract<FromWorker, { ok: true }>>;
  /** 进程出错、没了的原因；还好好的时候没有 */
  failed(): Error | undefined;
  close(): void;
}

/** 留着的那个进程：最多一个 */
let idle: { home: string; p: ChildProcess; timer: ReturnType<typeof setTimeout> } | undefined;

/** 留着的进程关掉 */
export function stopIdle(): void {
  clearTimeout(idle?.timer);
  idle?.p.kill();
  idle = undefined;
}

function park(home: string, p: ChildProcess): void {
  if (idle || !p.connected) return void p.kill();
  const timer = setTimeout(stopIdle, IDLE_MS);
  timer.unref?.();
  // 它不该让 jade 退不掉。Bun 的 channel 没有 unref，还会留住 jade：index.ts 退出时叫 stopIdle
  p.unref();
  (p.channel as { unref?(): void } | null | undefined)?.unref?.();
  idle = { home, p, timer };
}

function spawnWorker(home: string): ChildProcess {
  const p: ChildProcess = fork(WORKER, [speechDir(home)], { execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true } as Parameters<typeof fork>[2]);
  // 这两个跟着进程，不是每次听写加一遍。没人接的 error 事件会让 jade 退掉
  p.on("error", () => {});
  p.once("close", () => {
    if (idle?.p !== p) return;
    clearTimeout(idle.timer);
    idle = undefined;
  });
  return p;
}

function take(home: string): ChildProcess | undefined {
  if (!idle || idle.home !== home || !idle.p.connected) return undefined;
  const { p, timer } = idle;
  clearTimeout(timer);
  idle = undefined;
  p.ref();
  (p.channel as { ref?(): void } | null | undefined)?.ref?.();
  return p;
}

function startWorker(home: string, onText?: (text: string) => void, reuse = false, onSaid?: (text: string) => void): Job {
  if (!speechInstalled(home)) throw new Error("speech recognition is not installed");
  const p: ChildProcess = (reuse ? take(home) : undefined) ?? spawnWorker(home);
  let err = "";
  let off = () => {};
  const done = new Promise<Extract<FromWorker, { ok: true }>>((resolve, reject) => {
    const onErr = (d: Buffer) => (err = (err + d.toString("utf8")).slice(-4000));
    const onMessage = (m: unknown) => {
      const r = m as FromWorker;
      if ("partial" in r) onText?.(r.partial);
      else if ("said" in r) onSaid?.(r.said);
      else if (r.ok) resolve(r);
      else reject(new Error(r.error));
    };
    const onClose = (code: number | null) => reject(new Error(`speech recognition stopped (exit ${code}): ${err.trim().split(/\r?\n/).pop() ?? ""}`));
    p.stderr?.on("data", onErr);
    p.on("message", onMessage);
    p.on("error", reject);
    p.on("close", onClose);
    // stderr 要一直有人读，写满了进程会停住
    off = () => {
      p.off("message", onMessage);
      p.off("error", reject);
      p.off("close", onClose);
      p.stderr?.off("data", onErr);
      p.stderr?.resume();
    };
  });
  let failure: Error | undefined;
  done.catch((e: Error) => (failure = e));
  const close = () => void p.kill();
  return {
    failed: () => failure,
    // 进程已经没了时写不进去：原因从 result 出来
    send: (m) => void (p.connected && p.send(m, () => undefined)),
    async result(signal, keep = false) {
      let stop!: () => void;
      const timer = setTimeout(() => stop(), TIMEOUT_MS);
      const stopped = new Promise<never>((_, reject) => {
        stop = () => reject(signal.aborted ? signal.reason : new Error("speech recognition took too long"));
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) stop();
      });
      let ok = false;
      try {
        const r = await Promise.race([done, stopped]);
        ok = true;
        return r;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        if (ok && keep) {
          off();
          park(home, p);
        } else close();
      }
    },
    close,
  };
}

/** 转写一个 wav 文件，返回的秒数从录音开始算；没装时抛错 */
export async function transcribe(home: string, wav: string, signal: AbortSignal): Promise<Heard> {
  const job = startWorker(home);
  job.send({ kind: "transcribe", wav });
  return (await job.result(signal)).heard!;
}

/** 开始听写，声音一边录一边给；onText 收到到现在听到的字；给了 pause 时一句一句地听，说完一句（停了 pause 秒）给 onSaid。没装时抛错 */
export function listen(home: string, rate: number, onText?: (text: string) => void, pause?: number, onSaid?: (text: string) => void): Listening {
  const job = startWorker(home, onText, true, onSaid);
  job.send({ kind: "listen", rate, ...(pause !== undefined ? { pause } : {}) });
  let said = false;
  // 出了结果的进程可能已经在给下一次听写用：不能再关
  let over = false;
  return {
    write(pcm) {
      if (said) return;
      // 通话不会 finish：进程没了要在这里说出来
      const failure = job.failed();
      if (failure) throw failure;
      job.send({ kind: "sound", pcm });
    },
    async finish(signal) {
      job.send({ kind: "finish" });
      said = true;
      return (await job.result(signal, true).finally(() => (over = true))).text ?? "";
    },
    close: () => void (over || job.close()),
  };
}
