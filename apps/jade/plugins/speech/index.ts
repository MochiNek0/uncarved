// jade/speech：在本机把语音转成文字，提供 speech@1（docs/design/my-skydive.md 第 4 步）。原来是 jade/computer 自己的一个文件。
// 只管识别：不知道谁在用（看视频时听声音的 jade/computer、听写的 jade/voice），也不录音。

import { definePlugin } from "@uncarved/jade-api";
import type { SpeechService } from "./types.ts";

export default definePlugin({
  async process(ctx) {
    const m = await import("./recognize.ts");
    const supported = process.platform === "win32";
    const listeners = new Set<(line: string) => void>();
    let installing: Promise<void> | undefined;
    ctx.provide("speech@1", {
      state: () => ({ supported, installed: supported && m.speechInstalled(ctx.home), downloadMB: m.DOWNLOAD_MB, dir: m.speechDir(ctx.home) }),
      async install(signal, say) {
        if (!supported) throw new Error("speech recognition is only available on Windows");
        if (m.speechInstalled(ctx.home)) return;
        listeners.add(say);
        try {
          await (installing ??= m
            .installSpeech(ctx.home, AbortSignal.any([signal, ctx.signal]), (line) => {
              for (const f of listeners) f(line);
            })
            .finally(() => (installing = undefined)));
        } finally {
          listeners.delete(say);
        }
      },
      transcribe: (wav, signal) => m.transcribe(ctx.home, wav, signal),
      dictate: (pcm, signal) => m.dictate(ctx.home, pcm, signal),
    } satisfies SpeechService);
  },
});
