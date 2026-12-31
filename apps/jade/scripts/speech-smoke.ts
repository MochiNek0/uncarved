// 试一遍 jade/speech：真的下载、真的识别。开发机是 Windows，macOS、Linux 的组件只能在 CI 里跑（.github/workflows/speech.yml）。
//   bun apps/jade/scripts/speech-smoke.ts <装到哪个文件夹> [说中文的 wav，默认下载一段示例]
// 示例说的是"开饭时间早上九点至下午五点"。声音按说话的速度给，看停下以后等多久。

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { installSpeech, speechInstalled } from "../plugins/speech/install.ts";
import { listen, stopIdle, transcribe } from "../plugins/speech/recognize.ts";
import { decodeWav } from "../plugins/speech/wav.ts";

const SAMPLE = "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/test_wavs/zh.wav";
const home = path.resolve(process.argv[2] ?? "speech-home");
const signal = AbortSignal.timeout(600_000);
const ms = (t: number) => `${Math.round(performance.now() - t)} ms`;

let t = performance.now();
if (!speechInstalled(home)) await installSpeech(home, signal, (line) => console.log(line));
console.log(`installed on ${process.platform} ${process.arch}: ${ms(t)}`);

let wav = process.argv[3];
if (!wav) {
  wav = path.join(home, "sample.wav");
  const res = await fetch(SAMPLE, { signal });
  if (!res.ok) throw new Error(`downloading the sample failed: HTTP ${res.status}`);
  await writeFile(wav, Buffer.from(await res.arrayBuffer()));
}

t = performance.now();
const heard = await transcribe(home, wav, signal);
console.log(`transcribe: ${ms(t)}`, JSON.stringify(heard));

const sound = decodeWav(await readFile(wav));
const pcm = Buffer.from(Int16Array.from(sound, (v) => Math.max(-1, Math.min(1, v)) * 32767).buffer);
const live = listen(home, 16_000);
for (let i = 0; i < pcm.length; i += 6400) {
  live.write(pcm.subarray(i, i + 6400));
  await new Promise((r) => setTimeout(r, 200));
}
t = performance.now();
const text = await live.finish(signal);
// 留着给下一次听写的进程：不关的话 Bun 不退出
stopIdle();
console.log(`listen: ${Math.round(sound.length / 1600) / 10} s of speech, ${ms(t)} after the end: ${text}`);

const words = /\p{Script=Han}{4}/u;
if (!words.test(text) || !/[。？！]$/.test(text) || !heard.speech.some((s) => words.test(s.text))) throw new Error("the text is not what was said");
console.log("speech smoke ok");
