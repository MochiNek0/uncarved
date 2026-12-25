// jade/speech：在本机把语音转成文字，提供 speech@1（docs/design/my-skydive.md 第 4 步）。原来是 jade/computer 自己的一个文件。
// 只管识别：不知道谁在用（看视频时听声音的 jade/computer、听写的 jade/voice），也不录音。

import { definePlugin } from "@uncarved/jade-api";
import type { Listening, SpeechService } from "./types.ts";

export default definePlugin({
  async process(ctx) {
    const { installSpeech, speechDir, speechInstalled, speechMissingMB, speechSupported } = await import("./install.ts");
    const { listen, transcribe } = await import("./recognize.ts");
    const listeners = new Set<(line: string, percent?: number) => void>();
    let installing: Promise<void> | undefined;
    let percent = 0;
    /** 没结束的听写：jade 退出时一起关 */
    const open = new Set<Listening>();
    await ctx.effect(() => () => {
      for (const l of open) l.close();
    });
    ctx.provide("speech@1", {
      state: () => ({ supported: speechSupported, installed: speechInstalled(ctx.home), downloadMB: speechMissingMB(ctx.home), dir: speechDir(ctx.home), ...(installing ? { installing: percent } : {}) }),
      async install(signal, say) {
        if (speechInstalled(ctx.home)) return;
        listeners.add(say);
        try {
          await (installing ??= installSpeech(ctx.home, AbortSignal.any([signal, ctx.signal]), (line, p) => {
            percent = p ?? percent;
            for (const f of listeners) {
              try {
                f(line, p);
              } catch {
                // 听进度的出错不连累下载
              }
            }
          }).finally(() => {
            installing = undefined;
            percent = 0;
          }));
        } finally {
          listeners.delete(say);
        }
      },
      transcribe: (wav, signal) => transcribe(ctx.home, wav, signal),
      listen(rate, onText) {
        if (!Number.isInteger(rate) || rate < 8000 || rate > 192_000) throw new Error(`cannot listen at ${rate} Hz`);
        const it = listen(ctx.home, rate, (text) => {
          try {
            onText?.(text);
          } catch {
            // 看字的出错不连累听写
          }
        });
        const mine: Listening = {
          write: (pcm) => it.write(pcm),
          finish: (signal) => it.finish(signal).finally(() => open.delete(mine)),
          close() {
            open.delete(mine);
            it.close();
          },
        };
        open.add(mine);
        return mine;
      },
    } satisfies SpeechService);
  },
});
