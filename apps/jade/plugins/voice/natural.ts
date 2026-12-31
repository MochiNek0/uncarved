// 自然的声音：SPX TTS Mini（SurdAI，中英文，WASM，在本机跑）。用户要了才下载到 $JADE_HOME/voice，约 11 MB。
// 许可是 PolyForm Noncommercial 1.0.0，只能用于非商业用途：不随 jade 发布，也不默认下载，下载前在界面上说清楚。
// 这里管下载和起子进程，合成在 natural-worker.ts。

import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_SPOKEN } from "./audio.ts";
import type { FromVoice, ToVoice } from "./natural-worker.ts";

const REVISION = "4e2420461f3c7ae8134fa98e58b226d90554f8f9";
const BASE = `https://huggingface.co/spaces/SurdAI/spx-tts-mini/resolve/${REVISION}`;
/** page.html 是它的演示页：调用引擎的脚本只在那里面有。都固定在一次提交上，核对 sha256 */
export const VOICE_FILES = [
  { from: "engine.wasm", to: "engine.wasm", size: 5_362_180, sha256: "37a27e9cbe2b3c8a3e7c9dcc7966783003aed53d3e933c40766de2a110fc8267" },
  { from: "E06.int8.safetensors", to: "E06.int8.safetensors", size: 5_247_688, sha256: "ea5670696cbe086a342a28c8d77ba4f68ffd8d8e5392d91aee7aae3324c83328" },
  { from: "index.html", to: "page.html", size: 114_763, sha256: "7592e37c2065065f555017ee6712a0ebe7151a4addafbf4282b3c5bba8f8e6ed" },
] as const;

const parent = (home: string) => path.join(home, "voice");
const voiceDir = (home: string) => path.join(parent(home), `spx-tts-mini-${REVISION.slice(0, 8)}`);
export const naturalInstalled = (home: string) => VOICE_FILES.every((f) => existsSync(path.join(voiceDir(home), f.to)));
export const naturalMB = Math.round(VOICE_FILES.reduce((n, f) => n + f.size, 0) / 1e6);

/** 先下到临时目录，都对了才搬过去；progress 是百分之几。get 给测试换掉 */
export async function installNatural(home: string, signal: AbortSignal, progress: (percent: number) => void, get: typeof fetch = fetch): Promise<void> {
  if (naturalInstalled(home)) return;
  const dir = parent(home);
  await mkdir(dir, { recursive: true });
  // 下到一半退出了的留下的；一天以内的可能是另一个 jade 正在下
  for (const f of await readdir(dir)) {
    if (f.startsWith("download-") && (await stat(path.join(dir, f)).then((s) => Date.now() - s.mtimeMs > 86_400_000, () => false))) await rm(path.join(dir, f), { recursive: true, force: true }).catch(() => undefined);
  }
  const tmp = await mkdtemp(path.join(dir, "download-"));
  const total = VOICE_FILES.reduce((n, f) => n + f.size, 0);
  let bytes = 0;
  const stop = new AbortController();
  const jobs = VOICE_FILES.map(async (f) => {
    const res = await get(`${BASE}/${f.from}`, { signal: AbortSignal.any([signal, stop.signal]) });
    if (!res.ok || !res.body) throw new Error(`downloading ${f.from} failed: HTTP ${res.status}`);
    const parts: Uint8Array[] = [];
    for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
      parts.push(part);
      bytes += part.length;
      progress(Math.min(99, Math.floor((bytes / total) * 100)));
    }
    const all = Buffer.concat(parts);
    if (createHash("sha256").update(all).digest("hex") !== f.sha256) throw new Error(`${f.from} does not match its checksum; try again`);
    await writeFile(path.join(tmp, f.to), all);
  });
  try {
    await Promise.all(jobs);
    // 少了文件的旧目录挡着就搬不过去
    await rm(voiceDir(home), { recursive: true, force: true });
    await rename(tmp, voiceDir(home));
  } finally {
    stop.abort();
    await Promise.allSettled(jobs);
    await rm(tmp, { recursive: true, force: true });
  }
}

const SELF = fileURLToPath(import.meta.url);
/** 源码里是 .ts，编译后是 .js */
const WORKER = path.join(path.dirname(SELF), `natural-worker${path.extname(SELF)}`);
/** 一句不到一秒；这么久没有结果就是坏了 */
const TIMEOUT_MS = 30_000;
/** 不用了以后留这么久：占约 200 MB 内存，再起一次只要 0.1 秒多 */
const IDLE_MS = 60_000;

/** 合成的子进程：要念时才起，闲一会就关 */
export class NaturalVoice {
  #home: string;
  #p: ChildProcess | undefined;
  #jobs = new Map<number, { ok(pcm: Uint8Array): void; fail(e: Error): void }>();
  #last = 0;
  #idle: ReturnType<typeof setTimeout> | undefined;
  #stuck: ReturnType<typeof setTimeout> | undefined;

  constructor(home: string) {
    this.#home = home;
  }

  /** 一句话的声音：24 kHz、单声道、16 位小端的 PCM */
  async speak(text: string): Promise<Uint8Array> {
    if (typeof text !== "string" || !/[\p{L}\p{N}]/u.test(text)) throw new Error("there is nothing to say");
    if (text.length > MAX_SPOKEN) throw new Error(`that is longer than ${MAX_SPOKEN} characters; say it in pieces`);
    if (!naturalInstalled(this.#home)) throw new Error("the natural voice is not installed");
    clearTimeout(this.#idle);
    const p = (this.#p ??= this.#start());
    const id = ++this.#last;
    try {
      return await new Promise<Uint8Array>((ok, fail) => {
        this.#jobs.set(id, { ok, fail });
        if (this.#jobs.size === 1) this.#watch(p);
        p.send({ id, text } satisfies ToVoice, (e) => e && this.#end(p, e));
      });
    } finally {
      this.#jobs.delete(id);
      if (!this.#jobs.size) {
        clearTimeout(this.#idle);
        this.#idle = setTimeout(() => this.close(), IDLE_MS);
        this.#idle.unref?.();
      }
    }
  }

  /** 一句一句念：从上一句做完（或第一句交过去）算起，排在后面的不算它等的时间 */
  #watch(p: ChildProcess): void {
    clearTimeout(this.#stuck);
    if (this.#jobs.size) this.#stuck = setTimeout(() => this.#end(p, new Error("the natural voice took too long")), TIMEOUT_MS);
  }

  close(): void {
    clearTimeout(this.#idle);
    if (this.#p) this.#end(this.#p, new Error("the natural voice was stopped"));
  }

  #end(p: ChildProcess, why: Error): void {
    p.kill();
    // 已经换了一个进程：等着的是它的
    if (this.#p !== p) return;
    this.#p = undefined;
    clearTimeout(this.#stuck);
    for (const j of this.#jobs.values()) j.fail(why);
    this.#jobs.clear();
  }

  #start(): ChildProcess {
    // 跑的是下载来的脚本：环境变量里可能有模型的 key，不给它
    const env = process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
    const p = fork(WORKER, [voiceDir(this.#home)], { execArgv: [], env, serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true } as Parameters<typeof fork>[2]);
    let err = "";
    p.stderr?.on("data", (d: Buffer) => (err = (err + d.toString("utf8")).slice(-2000)));
    p.on("message", (m) => {
      const r = m as FromVoice;
      const job = this.#jobs.get(r.id);
      this.#jobs.delete(r.id);
      if (this.#p === p) this.#watch(p);
      if ("pcm" in r) job?.ok(r.pcm);
      else job?.fail(new Error(`the natural voice failed: ${r.error}`));
    });
    p.on("error", (e) => this.#end(p, e));
    p.on("close", (code) => this.#end(p, new Error(`the natural voice stopped (exit ${code}): ${err.trim().split(/\r?\n/).pop() ?? ""}`)));
    // 它不该让 jade 退不掉
    p.unref();
    (p.channel as { unref?(): void } | null | undefined)?.unref?.();
    return p;
  }
}
