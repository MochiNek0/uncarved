// 评测台在 Windows 上要做的杂事：查进程、关进程、开浏览器、关资源管理器窗口、读计算器的显示。都经 PowerShell。

import { execFile, spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { findBrowser } from "../../plugins/screenshot/tool.ts";

export function ps(script: string, timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: timeoutMs, windowsHide: true }, (err, out) =>
      err ? reject(err) : resolve(out.trim()),
    );
  });
}

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** 这些映像名的进程 ID */
export async function pids(images: string[]): Promise<number[]> {
  if (!images.length) return [];
  const names = images.map((i) => quote(i.replace(/\.exe$/i, ""))).join(",");
  const out = await ps(`Get-Process -Name ${names} -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }; exit 0`);
  return out ? out.split(/\s+/).map(Number) : [];
}

export async function kill(ids: number[]): Promise<void> {
  if (ids.length) await ps(`Stop-Process -Id ${ids.join(",")} -Force -ErrorAction SilentlyContinue`).catch(() => {});
}

/** 结束一个进程和它的子进程（jade 的 PowerShell 驱动） */
export function killTree(pid: number): Promise<void> {
  return new Promise((resolve) => execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve()));
}

/**
 * 用单独的配置目录开一个最大化的浏览器窗口；清理时按命令行里的配置目录找到它的全部进程。
 * 关掉遮挡检测：窗口开在别的窗口后面时 Chrome 不画网页，放到前台以后也还是白的（11-29 两次评测里子会话看到空白页，等、刷新，多花好几轮）
 */
export async function openBrowser(url: string, profile: string, cleanup: (fn: () => Promise<void>) => void): Promise<void> {
  const exe = findBrowser();
  if (!exe) throw new Error("no Chrome or Edge found (set JADE_BROWSER)");
  const child = spawn(
    exe,
    [`--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-features=Translate,CalculateNativeWinOcclusion", "--disable-backgrounding-occluded-windows", "--start-maximized", "--new-window", url],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  cleanup(async () => {
    await ps(
      `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like ${quote(`*--user-data-dir=${profile}*`)} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
    ).catch(() => {});
  });
  // 等窗口出来、页面画好
  await new Promise((r) => setTimeout(r, 3000));
  // 新进程不一定能抢到前台（用户刚在别的窗口里操作过时 Windows 不让）。没抢到时子会话先看到别的窗口，
  // 会去任务栏上找浏览器，点开用户自己的 Chrome（个人资料选择窗口），后面几次运行都被它挡着：这一次不算，报出来
  if (!(await focusProfile(profile))) throw new Error("the bench browser could not be brought to the front; another window kept focus");
}

/**
 * 在 jade 自己的浏览器里打开（--web jade）：用这次运行的 jade 的用户目录起一个无头的浏览器，带调试端口，jade 起来以后接上它（jade-browser.ts 的 running）。
 * 没有窗口，不抢前台；等它写出 DevToolsActivePort 再返回，不然 jade 会自己另起一个空白的
 */
export async function openJadeBrowser(url: string, profile: string, cleanup: (fn: () => Promise<void>) => void): Promise<void> {
  const exe = findBrowser();
  if (!exe) throw new Error("no Chrome or Edge found (set JADE_BROWSER)");
  rmSync(path.join(profile, "DevToolsActivePort"), { force: true });
  const child = spawn(
    exe,
    ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--window-size=1280,800", url],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  cleanup(async () => {
    await ps(
      `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like ${quote(`*--user-data-dir=${profile}*`)} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
    ).catch(() => {});
  });
  for (let i = 0; i < 150; i++) {
    if (existsSync(path.join(profile, "DevToolsActivePort"))) {
      await new Promise((r) => setTimeout(r, 1500));
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("jade's browser did not start");
}

/**
 * 把这个配置目录的浏览器窗口放到前台；返回它是不是前台窗口。已经在前台时什么都不按；不在时先按一下 shift（本进程收到最近一次输入，Windows 才让它换前台）。
 * 原来不管在不在前台都按 alt：Chrome 把单按的 alt 当成把焦点给右上角的菜单按钮，之后的 ↑↓ 打开"自定义及控制 Google Chrome"，←→ 在工具栏里移动，网页收不到（ds-repeat-limit 的 merge，2026-12-17）
 */
async function focusProfile(profile: string): Promise<boolean> {
  const out = await ps(
    `Add-Type -Namespace Jade -Name W -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, IntPtr extra);'
$ids = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like ${quote(`*--user-data-dir=${profile}*`)} } | ForEach-Object { [uint32]$_.ProcessId })
$w = Get-Process -Id $ids -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($w -and [Jade.W]::GetForegroundWindow() -ne $w.MainWindowHandle) { [Jade.W]::keybd_event(0x10, 0, 0, [IntPtr]::Zero); [Jade.W]::keybd_event(0x10, 0, 2, [IntPtr]::Zero); [void][Jade.W]::SetForegroundWindow($w.MainWindowHandle); Start-Sleep -Milliseconds 300 }
$p = [uint32]0; [void][Jade.W]::GetWindowThreadProcessId([Jade.W]::GetForegroundWindow(), [ref]$p)
if ($ids -contains $p) { 'front' } else { 'other' }`,
  ).catch(() => "");
  return out === "front";
}

const EXPLORER_WINDOWS = `(New-Object -ComObject Shell.Application).Windows() | Where-Object { $_.Document -and $_.Document.Folder }`;

/** 现在开着的资源管理器窗口（窗口句柄） */
export async function explorerWindows(): Promise<number[]> {
  const out = await ps(`${EXPLORER_WINDOWS} | ForEach-Object { $_.HWND }`).catch(() => "");
  return out ? out.split(/\s+/).map(Number) : [];
}

/** 关掉 before 里没有的资源管理器窗口：模型可能从工作目录走到别处，按路径找会漏掉 */
export async function closeExplorerExcept(before: number[]): Promise<void> {
  const keep = before.length ? before.join(",") : "0";
  await ps(`${EXPLORER_WINDOWS} | Where-Object { @(${keep}) -notcontains $_.HWND } | ForEach-Object { $_.Quit() }`).catch(() => {});
}

/** 计算器显示的内容（例如 "Display is 7,006,652"，按控件 ID 找，不管系统语言）；没开着时 undefined */
export async function readCalculator(): Promise<string | undefined> {
  const out = await ps(
    `Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$a=[Windows.Automation.AutomationElement]
$r=$a::RootElement.FindFirst([Windows.Automation.TreeScope]::Descendants,(New-Object Windows.Automation.PropertyCondition($a::AutomationIdProperty,'CalculatorResults')))
if($r){$r.Current.Name}`,
  ).catch(() => "");
  return out || undefined;
}
