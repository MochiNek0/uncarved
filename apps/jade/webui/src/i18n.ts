// 界面文字的中英文。只管窗口自己写的字；jade 和插件送来的 Text（工具调用、状态栏……）照原样显示，常见的几类有译文（host-text.ts）。
// 每个文件在自己顶上用 messages() 写一份英文、一份中文：中文的类型就是英文的，少一条、参数不对 typecheck 就报。
// 要插值、单复数的写成函数。读的时候 m().key，在 JSX、createMemo 里会跟着语言变

import { createEffect, createRoot } from "solid-js";
import { prefs } from "./prefs.ts";
import { slots } from "./slots.ts";

export type Locale = "en" | "zh" | (string & {});

/** 系统语言：中文（含繁体）用中文，别的都用英文 */
export function systemLocale(): Locale {
  const l = globalThis.navigator?.language ?? "";
  return l.toLowerCase().startsWith("zh") ? "zh" : "en";
}

/** 现在用的语言（设置里选了就用选的，否则跟系统） */
export function locale(): Locale {
  const l = prefs.language();
  return l === "system" ? systemLocale() : l;
}

/** 日期、数字交给 Intl 时用的 BCP 47 名字 */
export function intlLocale(): string {
  const l = locale();
  return l === "zh" ? "zh-CN" : l === "en" ? "en-US" : l;
}

type Msg = string | ((...args: never[]) => string);

/** 一组界面文字：en 是样子，zh 的键和参数都要和它一样；插件经 strings 插槽登记的同名字符串优先 */
export function messages<T extends Record<string, Msg>>(en: T, zh: NoInfer<T>): () => T {
  let lastLoc: string | undefined;
  let lastVer = -1;
  let lastOut: T | undefined;
  return () => {
    const loc = locale();
    const ver = slots.version();
    if (lastOut !== undefined && loc === lastLoc && ver === lastVer) return lastOut;
    const base = loc === "zh" ? zh : en;
    const out: Record<string, Msg> = { ...base };
    for (const key of Object.keys(base)) {
      if (typeof base[key] === "string") {
        const override = slots.string(loc, key);
        if (override !== undefined) out[key] = override;
      }
    }
    lastLoc = loc;
    lastVer = ver;
    return (lastOut = out as T);
  };
}

createRoot(() => {
  createEffect(() => {
    const root = globalThis.document?.documentElement;
    if (root) root.lang = intlLocale();
  });
});
