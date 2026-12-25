// 识别用的子进程（recognize.ts 起的）：一个进程做一件事，做完退出。参数是装识别程序的文件夹。

import { readFile } from "node:fs/promises";
import { Engine, Live } from "./engine.ts";
import type { Heard } from "./types.ts";
import { decodeWav } from "./wav.ts";

export type ToWorker = { kind: "transcribe"; wav: string } | { kind: "listen"; rate: number } | { kind: "sound"; pcm: Uint8Array } | { kind: "finish" };
export type FromWorker = { ok: true; heard?: Heard; text?: string } | { ok: false; error: string } | { partial: string };

/** 边说边认的隔多久一次：至少这么久，也至少是上一次用时的三倍，免得声音越排越多、停下时要等 */
const PARTIAL_MS = 500;

const reply = (m: FromWorker) => process.send!(m, () => process.exit(0));
let live: Live | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let wait = PARTIAL_MS;
let shown = "";
const partial = () => {
  timer = undefined;
  const t = performance.now();
  const text = live!.partial();
  wait = Math.max(PARTIAL_MS, (performance.now() - t) * 3);
  if (text && text !== shown) process.send!({ partial: (shown = text) } satisfies FromWorker);
};

async function on(m: ToWorker): Promise<void> {
  const dir = process.argv[2]!;
  if (m.kind === "transcribe") {
    // 看视频时电脑还在放：少占两个核
    reply({ ok: true, heard: new Engine(dir, 2).transcribe(decodeWav(await readFile(m.wav))) });
  } else if (m.kind === "listen") {
    const engine = new Engine(dir);
    live = new Live(engine, m.rate);
    // 趁用户说话的时候加载模型；声音先在管道里排着
    engine.load();
  } else if (m.kind === "sound") {
    // 传过来的字节不一定从偶数位置开始
    const bytes = Uint8Array.from(m.pcm);
    live!.write(new Int16Array(bytes.buffer, 0, bytes.length >> 1));
    timer ??= setTimeout(partial, wait);
  } else {
    clearTimeout(timer);
    reply({ ok: true, text: live!.finish() });
  }
}

process.on("message", (m) => void on(m as ToWorker).catch((e: unknown) => reply({ ok: false, error: e instanceof Error ? e.message : String(e) })));
// jade 没了
process.on("disconnect", () => process.exit(0));
