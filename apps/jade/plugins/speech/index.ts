// jade/speech：在本机把语音转成文字，提供 speech@1（docs/design/my-skydive.md 第 4 步）。原来是 jade/computer 自己的一个文件。
// 只管识别：不知道谁在用（看视频时听声音的 jade/computer、听写的 jade/voice），也不录音。

import { definePlugin } from "@uncarved/jade-api";
import type { Listening, SpeechService } from "./types.ts";

export default definePlugin({
  async process(ctx) {
    const { installSpeech, languagesInstalled, languagesMB, speechDir, speechInstalled, speechMissingMB, speechSupported } = await import("./install.ts");
    const { listen, stopIdle, transcribe } = await import("./recognize.ts");
    const listeners = new Set<(line: string, percent?: number) => void>();
    /** 正在下的那次，几个人一起等；waiting 到 0（都不要了）才停下 */
    interface Installing {
      done: Promise<void>;
      stop: AbortController;
      waiting: number;
      percent: number;
    }
    let installing: Installing | undefined;
    const start = (languages: boolean): Installing => {
      const stop = new AbortController();
      const it: Installing = { done: Promise.resolve(), stop, waiting: 0, percent: 0 };
      const over = () => {
        if (installing === it) installing = undefined;
      };
      stop.signal.addEventListener("abort", over, { once: true });
      it.done = installSpeech(ctx.home, AbortSignal.any([stop.signal, ctx.signal]), (line, p) => {
        it.percent = p ?? it.percent;
        for (const f of listeners) {
          try {
            f(line, p);
          } catch {
            // 听进度的出错不连累下载
          }
        }
      }, languages).finally(over);
      // 都不等了以后停下来的那次没人接
      it.done.catch(() => {});
      return it;
    };
    /** 没结束的听写：jade 退出时一起关 */
    const open = new Set<Listening>();
    await ctx.effect(() => () => {
      for (const l of open) l.close();
      stopIdle();
    });
    ctx.provide("speech@1", {
      state: () => ({ supported: speechSupported, installed: speechInstalled(ctx.home), downloadMB: speechMissingMB(ctx.home), dir: speechDir(ctx.home), languages: { installed: languagesInstalled(ctx.home), downloadMB: languagesInstalled(ctx.home) ? 0 : languagesMB }, ...(installing ? { installing: installing.percent } : {}) }),
      async install(signal, say, languages = false) {
        const done = () => speechInstalled(ctx.home) && (!languages || languagesInstalled(ctx.home));
        listeners.add(say);
        try {
          // 正在下的那次可能没要日、韩、粤语：等它完了再下
          while (!done()) {
            signal.throwIfAborted();
            const it = (installing ??= start(languages));
            it.waiting++;
            let leave!: () => void;
            // 自己不等了只管自己：别人还在等同一次下载
            const left = new Promise<never>((_, reject) => {
              leave = () => reject(signal.reason);
              signal.addEventListener("abort", leave, { once: true });
            });
            try {
              await Promise.race([it.done, left]);
            } finally {
              signal.removeEventListener("abort", leave);
              if (--it.waiting === 0) it.stop.abort();
            }
          }
        } finally {
          listeners.delete(say);
        }
      },
      transcribe: (wav, signal) => transcribe(ctx.home, wav, signal),
      listen(rate, onText, pause, onSaid) {
        if (!Number.isInteger(rate) || rate < 8000 || rate > 192_000) throw new Error(`cannot listen at ${rate} Hz`);
        if (pause !== undefined && !(pause > 0)) throw new Error("the pause that ends a sentence must be longer than 0 s");
        // 收字的出错不连累听写
        const safe = <A extends unknown[]>(fn: ((...args: A) => void) | undefined) => (...args: A) => {
          try {
            fn?.(...args);
          } catch {}
        };
        const it = listen(ctx.home, rate, safe(onText), pause, safe(onSaid));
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
