// 识别用的子进程（recognize.ts 起的）：一个进程做一件事，做完退出。参数是装识别程序的文件夹。

import { readFile } from "node:fs/promises";
import { Engine, Live } from "./engine.ts";
import type { Heard } from "./types.ts";
import { decodeWav } from "./wav.ts";

export type ToWorker = { kind: "transcribe"; wav: string } | { kind: "listen"; rate: number } | { kind: "sound"; pcm: Uint8Array } | { kind: "finish" };
export type FromWorker = { ok: true; heard?: Heard; text?: string } | { ok: false; error: string };

const reply = (m: FromWorker) => process.send!(m, () => process.exit(0));
let live: Live | undefined;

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
  } else reply({ ok: true, text: live!.finish() });
}

process.on("message", (m) => void on(m as ToWorker).catch((e: unknown) => reply({ ok: false, error: e instanceof Error ? e.message : String(e) })));
// jade 没了
process.on("disconnect", () => process.exit(0));
