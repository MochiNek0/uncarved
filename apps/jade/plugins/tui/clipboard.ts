// 系统剪贴板。主要靠 OSC 52 交给终端（ssh 过去也管用），但 GNOME 终端这类用 VTE 的终端收到了不理、也不报错：
// 在 Linux 本机的桌面会话里另外交给 wl-copy、xclip 或 xsel。

import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";

type Env = Record<string, string | undefined>;

/** OSC 52：让终端把文字放进系统剪贴板（Windows Terminal、iTerm2、kitty、WezTerm 等支持） */
const osc52 = (text: string) => `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;

export const NOT_COPIED = "Not copied: this terminal does not let programs set the clipboard. Install wl-clipboard (Wayland) or xclip (X11), or select with Shift held down";

function onPath(name: string, env: Env): string | undefined {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // 继续找
    }
  }
  return undefined;
}

/** 本机桌面会话里能写剪贴板的程序。ssh 过来的不用：写的是远处那台机器的剪贴板 */
export function clipboardCommand(env: Env = process.env, platform: string = process.platform): string[] | undefined {
  if (platform !== "linux" || env.SSH_CONNECTION || env.SSH_TTY) return undefined;
  const wl = env.WAYLAND_DISPLAY && onPath("wl-copy", env);
  // 不写类型时 wl-copy 按内容猜：带 #!/usr/bin/perl 的代码会标成 application/x-perl，别的程序当文字粘贴就什么都没有
  if (wl) return [wl, "--type", "text/plain"];
  if (!env.DISPLAY) return undefined;
  const xclip = onPath("xclip", env);
  if (xclip) return [xclip, "-selection", "clipboard"];
  const xsel = onPath("xsel", env);
  return xsel ? [xsel, "--clipboard", "--input"] : undefined;
}

/**
 * 把文字放进剪贴板。终端不支持、又没有别的办法时返回 false；程序起来了却没写成时之后调一次 failed。
 * VTE 的终端都设 VTE_VERSION；别的终端支不支持问不出来，当作支持
 */
export function copyToClipboard(text: string, write: (s: string) => void, failed: () => void, env: Env = process.env, platform: string = process.platform): boolean {
  write(osc52(text));
  const ignored = Boolean(env.VTE_VERSION);
  const cmd = clipboardCommand(env, platform);
  if (!cmd) return !ignored;
  let told = false;
  const fail = () => {
    if (told || !ignored) return;
    told = true;
    failed();
  };
  // 它们自己转到后台一直拿着剪贴板：输出不接管道，免得等它
  const child = spawn(cmd[0]!, cmd.slice(1), { stdio: ["pipe", "ignore", "ignore"], env: env as NodeJS.ProcessEnv });
  child.on("error", fail);
  child.on("exit", (code) => code !== 0 && fail());
  child.stdin.on("error", () => {});
  child.stdin.end(text);
  child.unref();
  return true;
}
