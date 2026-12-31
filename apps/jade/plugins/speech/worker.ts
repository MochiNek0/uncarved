// 识别用的子进程（recognize.ts 起的）：转写做完一个文件就退出；听写完了留着，等下一次 listen（recognize.ts 决定留多久）。参数是装识别程序的文件夹。

import { readFile } from "node:fs/promises";
import { Engine, Live } from "./engine.ts";
import type { Heard } from "./types.ts";
import { decodeWav } from "./wav.ts";

export type ToWorker = { kind: "transcribe"; wav: string } | { kind: "listen"; rate: number; pause?: number } | { kind: "sound"; pcm: Uint8Array } | { kind: "finish" };
export type FromWorker = { ok: true; heard?: Heard; text?: string } | { ok: false; error: string } | { partial: string; start?: number } | { said: string; start: number; end: number };

/** 边说边认的隔多久一次：至少这么久，也至少是上一次用时的三倍，免得声音越排越多、停下时要等 */
const PARTIAL_MS = 500;

const reply = (m: FromWorker) => process.send!(m, () => process.exit(0));
const fail = (e: unknown) => reply({ ok: false, error: e instanceof Error ? e.message : String(e) });
let engine: Engine | undefined;
let live: Live | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
/** 通话：停这么多秒算说完一句 */
let pause: number | undefined;
let wait = PARTIAL_MS;
let shown = "";
const partial = () => {
  timer = undefined;
  const t = performance.now();
  let text: string | undefined;
  try {
    text = live!.partial();
  } catch (e) {
    // 在定时器里，on 的 catch 接不到：不接的话进程直接没了，说不出原因
    return fail(e);
  }
  wait = Math.max(PARTIAL_MS, (performance.now() - t) * 3);
  if (text && text !== shown) process.send!({ partial: (shown = text), start: live!.start } satisfies FromWorker);
};

async function on(m: ToWorker): Promise<void> {
  const dir = process.argv[2]!;
  if (m.kind === "transcribe") {
    // 看视频时电脑还在放：少占两个核
    reply({ ok: true, heard: new Engine(dir, 2).transcribe(decodeWav(await readFile(m.wav))) });
  } else if (m.kind === "listen") {
    engine ??= new Engine(dir);
    live = new Live(engine, m.rate);
    pause = m.pause;
    wait = PARTIAL_MS;
    shown = "";
    // 趁用户说话的时候加载模型；声音先在管道里排着
    engine.load();
  } else if (m.kind === "sound") {
    // 传过来的字节不一定从偶数位置开始
    const bytes = Uint8Array.from(m.pcm);
    live!.write(new Int16Array(bytes.buffer, 0, bytes.length >> 1));
    const said = pause === undefined ? undefined : live!.said(pause);
    if (said !== undefined) {
      shown = "";
      process.send!({ said: said.text, start: said.start, end: said.end } satisfies FromWorker);
    }
    timer ??= setTimeout(partial, wait);
  } else {
    clearTimeout(timer);
    timer = undefined;
    const text = live!.finish();
    live = undefined;
    process.send!({ ok: true, text } satisfies FromWorker);
  }
}

process.on("message", (m) => void on(m as ToWorker).catch(fail));
// jade 没了
process.on("disconnect", () => process.exit(0));
