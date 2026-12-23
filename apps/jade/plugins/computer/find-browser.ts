// 找 Chrome / Edge 的可执行文件。和 screenshot 插件的 tool.ts 里的同一套位置：内置插件之间不能互相 import 实现（test/boundaries.test.ts），各留一份。

import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

type Env = Record<string, string | undefined>;

function isProgram(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 完整路径直接看在不在，只有名字的在 PATH 里找（Windows 上可以不写 .exe） */
function which(bin: string, env: Env): string | undefined {
  const exts = process.platform === "win32" ? ["", ".exe"] : [""];
  const dirs = /[\\/]/.test(bin) ? [""] : (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = path.join(dir, bin + ext);
      if (isProgram(file)) return file;
    }
  }
  return undefined;
}

/** Windows 上程序可能装在的几个目录 */
export const programRoots = (env: Env): string[] =>
  [env.ProgramFiles ?? "C:\\Program Files", env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", env.LOCALAPPDATA].filter((r): r is string => !!r);

/** 常见的安装位置，按优先级。Windows 上 Edge 总是有的 */
function candidates(env: Env): string[] {
  if (process.platform === "win32") {
    const rel = ["Google\\Chrome\\Application\\chrome.exe", "Microsoft\\Edge\\Application\\msedge.exe", "Chromium\\Application\\chrome.exe"];
    return rel.flatMap((r) => programRoots(env).map((root) => path.join(root, r)));
  }
  if (process.platform === "darwin") {
    return ["Google Chrome", "Microsoft Edge", "Chromium", "Brave Browser"].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`);
  }
  return ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable"];
}

/** 找到的第一个浏览器；JADE_BROWSER 指定了就只用它 */
export function findBrowser(env: Env = process.env): string | undefined {
  const explicit = env.JADE_BROWSER?.trim();
  if (explicit) return which(explicit, env);
  for (const c of candidates(env)) {
    const found = which(c, env);
    if (found) return found;
  }
  return undefined;
}
