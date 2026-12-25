// 把声音转成文字：在本机跑 sherpa-onnx 的 SenseVoice（中、英、日、韩、粤语）。不联网、不花钱，只有转出来的文字交给模型。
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

interface Job {
  send(m: ToWorker): void;
  result(signal: AbortSignal): Promise<Extract<FromWorker, { ok: true }>>;
  close(): void;
}

function startWorker(home: string, onText?: (text: string) => void): Job {
  if (!speechInstalled(home)) throw new Error("speech recognition is not installed");
  const p: ChildProcess = fork(WORKER, [speechDir(home)], { execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true } as Parameters<typeof fork>[2]);
  let err = "";
  p.stderr?.on("data", (d: Buffer) => (err = (err + d.toString("utf8")).slice(-4000)));
  const done = new Promise<Extract<FromWorker, { ok: true }>>((resolve, reject) => {
    p.on("message", (m) => {
      const r = m as FromWorker;
      if ("partial" in r) onText?.(r.partial);
      else if (r.ok) resolve(r);
      else reject(new Error(r.error));
    });
    p.on("error", reject);
    p.on("close", (code) => reject(new Error(`speech recognition stopped (exit ${code}): ${err.trim().split(/\r?\n/).pop() ?? ""}`)));
  });
  done.catch(() => undefined);
  const close = () => void p.kill();
  return {
    // 进程已经没了时写不进去：原因从 result 出来
    send: (m) => void (p.connected && p.send(m, () => undefined)),
    async result(signal) {
      let stop!: () => void;
      const timer = setTimeout(() => stop(), TIMEOUT_MS);
      const stopped = new Promise<never>((_, reject) => {
        stop = () => reject(signal.aborted ? signal.reason : new Error("speech recognition took too long"));
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) stop();
      });
      try {
        return await Promise.race([done, stopped]);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        close();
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

/** 开始听写，声音一边录一边给；onText 收到到现在听到的字。没装时抛错 */
export function listen(home: string, rate: number, onText?: (text: string) => void): Listening {
  const job = startWorker(home, onText);
  job.send({ kind: "listen", rate });
  return {
    write: (pcm) => job.send({ kind: "sound", pcm }),
    async finish(signal) {
      job.send({ kind: "finish" });
      return (await job.result(signal)).text ?? "";
    },
    close: () => job.close(),
  };
}
