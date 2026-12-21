// 窗口的设置（jade.prefs）由网页那边改，这一页是另一个 origin，读不到；网页改了交给壳记一份（lib.rs 的 remember_prefs），
// 这里在别的模块读 localStorage 之前取来、收进这一页的 localStorage：i18n.ts 照它选语言，theme.js 下次打开时第一帧就对。
// main.tsx 第一个 import 它（顶层 await：等它取完，别的模块才执行）

import { invoke } from "@tauri-apps/api/core";

const KEY = "jade.prefs";
/** 壳没回话（旧的壳没有这个命令也会很快报错）最多等这么久，不耽误起 jade */
const WAIT_MS = 300;

try {
  const saved = await Promise.race([invoke<string | null>("remembered_prefs"), new Promise<null>((r) => setTimeout(() => r(null), WAIT_MS))]);
  if (saved && saved !== localStorage.getItem(KEY)) {
    localStorage.setItem(KEY, saved);
    // 这一次 theme.js 已经照旧的定过了：再定一次
    const theme = (JSON.parse(saved) as { theme?: unknown }).theme;
    if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
  }
} catch {
  // 取不到就照这一页自己存的
}
