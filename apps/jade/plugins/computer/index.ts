// jade/computer：让模型看屏幕、操作键鼠。Windows（windows.ts）、macOS（macos.ts）、Linux 的 X11 和 Wayland（GNOME、KDE）会话（linux.ts），
// 后两个没在真机上跑过；驱动的接口和协议见 driver.ts，提示词里和系统有关的例子见 platform.ts。
// Beta，默认不开：/computer on（写进 config.json 的 "jade/computer": {"enabled": true}）或设 JADE_COMPUTER=1 才注册。
// 它能操作整台电脑，写代码时不该出现在模型面前。
//
// computer 模式（delegate.ts）：主会话只有 use_computer，把任务交给一个子会话；子会话只有 computer 工具（tool.ts），
// 系统提示词只剩核心的委派说明和 delegate.ts 的 SYSTEM，每轮重发的固定部分从约 7k token 降到约 1k。
// 只有 use_computer 开的子会话有 computer：别的插件开的子会话（例如 jade/task 配置了 write 的）没有。
// 模型不能看图片时（models@1 的 vision）use_computer 只做网页（tool.ts 的 textOnly），没有 Chrome、Edge 时不给；配置了子会话的模型（model）时不看这个。
// 读不到控件的窗口（微信 4.x）里，系统 OCR 找到的字块拼成图交给模型读（tool.ts 的 readText）：readModel 选读字的模型（默认同子会话），read: false 只用系统 OCR。

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Block, Usage, UserInput } from "uncarved";
import { definePlugin, type UI } from "@uncarved/jade-api";
import type { Commands } from "../commands/types.ts";
import type { Models } from "../models/types.ts";
import type { Renderers } from "../renderers/types.ts";
import type { SettingField, Settings } from "../settings/types.ts";
import type { SpeechService, SpeechState } from "../speech/types.ts";
import type { Bridge } from "./browser.ts";
import type { Control, ComputerProgress } from "./delegate.ts";
import { older as olderVersion } from "./version.ts";
import { changeConfig } from "./home-files.ts";
import { describeSteps, KEEP_READS, USE_COMPUTER } from "./describe.ts";
import type { Driver } from "./driver.ts";
import { MouseKeeper } from "./mouse.ts";
import { currentPlatform } from "./platform.ts";
import type { ComputerTool } from "./tool.ts";

/** use_computer 正在开的子会话：那次调用的 parent.eventId 和子会话的状态。子会话的 session() 据此知道自己是 computer 模式 */
const opening = new Map<string, Control>();

/** 驱动（常驻的辅助进程）整个进程共用：每个子会话各起一个要多等一两秒（Windows 编译 C#）。use_computer 持有屏幕锁（lock.ts），同一时间只有一个子会话在用 */
let driver: Driver | undefined;
let driverFactory: (() => Driver) | undefined;
let browserModule: typeof import("./browser.ts") | undefined;
/** 用户把鼠标放在哪：use_computer 做完时放回去。同驱动，整个进程一个 */
const mouse = new MouseKeeper(() => (driver ??= newDriver()));
/** 放回鼠标最多等这么久 */
const GIVE_BACK_MS = 5000;

/** jade 自己的浏览器（jade-browser.ts）：找到 Chrome / Edge 时才有；整个进程共用，同驱动 */
let jadeModule: typeof import("./jade-browser.ts") | undefined;
let jadeBrowser: import("./jade-browser.ts").JadeBrowser | undefined;
/** 用户的 Chrome 里 jade 的窗口（chrome-tab.ts，经扩展）：扩展连着时优先用它，jade 的浏览器是后备。只有 Windows（扩展只在 Windows 上接） */
let chromeTab: import("./chrome-tab.ts").ChromeTab | undefined;
/** 配置 browserWindow: true：jade 的浏览器开成看得见的窗口（默认无头） */
let browserWindow = false;
/** 配置 userChrome: false：不在用户的 Chrome 里开 jade 的窗口，只用 jade 自己的浏览器（评测台 --web jade） */
let userChrome = true;
/** 配置 browserProfile（/computer profile 改它）：用哪个个人资料（user-browser.ts 的 profileKey，例如 Chrome/Profile 3）；不设时用用户最近在用的 */
let browserProfile: string | undefined;
/** 正在做的 use_computer 是哪一轮的：一轮里不换个人资料（jade-browser.ts 的 WebTask） */
let webTask: import("./jade-browser.ts").WebTask | undefined;
let browserLoading: Promise<typeof import("./browser.ts")> | undefined;

/**
 * 正在用的 computer 工具（最近打开的 computer 子会话的）。审批的预览是进程级的渲染器，要靠它把编号解释成控件；
 * use_computer 持有屏幕锁（lock.ts），同一时间只有一个子会话在操作
 */
let active: ComputerTool | undefined;

const platform = currentPlatform();
/** 配置的 enabled 或 JADE_COMPUTER=1；/computer on|off 改它，之后开的会话照它办 */
let on = false;
const enabled = () => on && platform !== undefined;
/** linuxNotes 的提醒这个进程里说过了 */
let warnedLinux = false;
/** 当前系统的驱动和浏览器扩展模块都按需加载：默认关闭 computer use 时启动不加载它们 */
async function loadDriver(): Promise<void> {
  if (driverFactory || !platform) return;
  await loadJadeBrowser();
  if (platform === "windows") {
    driverFactory = (await import("./windows.ts")).windowsDriver;
    await loadBrowser();
  } else if (platform === "macos") {
    driverFactory = (await import("./macos.ts")).macosDriver;
  } else {
    driverFactory = (await import("./linux.ts")).linuxDriver;
  }
}

/**
 * 浏览器扩展连过来的服务（browser.ts）。只有 Windows：网页在屏幕上的位置靠 UI Automation 里的网页 document 和标出的网页控件。
 * computer use 开着时才开，扩展连上之前（最多 30 s）照旧走 UI Automation
 */
let bridge: Bridge | undefined;
/** $JADE_HOME：process() 里记下 */
let home: string | undefined;
/** 没能准备好扩展的文件夹时的原因 */
let extensionError: string | undefined;
/** 用不了扩展（端口被旧版的 jade 或别的程序占着）、扩展文件夹没准备好时，每隔这么久再试 */
const BRIDGE_RETRY_MS = 30_000;
let retry: ReturnType<typeof setInterval> | undefined;
/**
 * computer use 开着时开服务，关着时关掉（/computer off）。端口被另一个 jade 占着时连到它、共用扩展（joinBridge）；
 * 那也不行时（旧版的 jade、别的程序）重开：它退出以后这里要接得上，不能等到重启。成没成要等 bridge.ready()
 */
async function loadBrowser(): Promise<typeof import("./browser.ts")> {
  if (!browserModule) {
    browserLoading ??= import("./browser.ts");
    try {
      browserModule = await browserLoading;
    } catch (e) {
      browserLoading = undefined;
      throw e;
    }
  }
  return browserModule;
}
const startBrowser = async () => {
  if (platform !== "windows" || !home) return;
  if (!enabled()) return stopBrowser();
  if (bridge?.error()) {
    bridge.close();
    bridge = undefined;
  }
  if (!bridge) {
    try {
      const { joinBridge } = await loadBrowser();
      if (!enabled() || !home || bridge) return;
      bridge = joinBridge({ key: prepareExtension(home) });
      extensionError = undefined;
    } catch (e) {
      extensionError = `could not prepare ${extensionDir(home)}: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  if (!retry) {
    retry = setInterval(() => void startBrowser(), BRIDGE_RETRY_MS);
    retry.unref?.();
  }
};
const stopBrowser = () => {
  if (retry) clearInterval(retry);
  retry = undefined;
  bridge?.close();
  bridge = undefined;
};
/** 随 jade 发布的扩展文件 */
const EXTENSION_SOURCE = fileURLToPath(new URL("./extension", import.meta.url));
/**
 * 用户加载的扩展文件夹：在 chrome://extensions 里"加载已解压的扩展程序"选它。
 * 放在 $JADE_HOME 下：密钥只在这里，不写进 jade 的安装目录（不会跟着发布出去，升级也不会丢）
 */
const extensionDir = (h: string) => path.join(h, "browser-extension");

/**
 * 把扩展复制到 $JADE_HOME/browser-extension（内容变了才写，升级 jade 后跟着更新），没有密钥时生成一个（key.txt），返回密钥。
 * 扩展从自己的文件夹读 key.txt，和 jade 互相证明（browser.ts 开头）
 */
function prepareExtension(h: string): string {
  const dir = extensionDir(h);
  const copy = (from: string, to: string) => {
    mkdirSync(to, { recursive: true });
    for (const e of readdirSync(from, { withFileTypes: true })) {
      const a = path.join(from, e.name), b = path.join(to, e.name);
      if (e.isDirectory()) copy(a, b);
      else if (e.isFile()) {
        const data = readFileSync(a);
        let old: Buffer | undefined;
        try {
          old = readFileSync(b);
        } catch {}
        if (!old || !old.equals(data)) writeFileSync(b, data);
      }
    }
  };
  copy(EXTENSION_SOURCE, dir);
  const file = path.join(dir, "key.txt");
  try {
    const k = readFileSync(file, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(k)) return k;
  } catch {}
  const k = randomBytes(32).toString("hex");
  writeFileSync(file, k + "\n", { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {}
  return k;
}
/** jade 带的扩展的版本 */
function shippedVersion(): string | undefined {
  try {
    return (JSON.parse(readFileSync(path.join(EXTENSION_SOURCE, "manifest.json"), "utf8")) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

const newDriver = (): Driver => {
  const d = driverFactory!();
  void startBrowser();
  // 网页只有一条路：jade 的窗口（用户的 Chrome 里经扩展，或者 jade 自己的浏览器）。桌面驱动不再拼扩展读到的网页（2026-12-23 去掉）
  return jadeModule && jadeBrowser ? jadeModule.jadeBrowserDriver(d, { jade: jadeBrowser, ...(chromeTab ? { chrome: chromeTab, launch: openUserChrome, task: () => webTask, wanted: () => browserProfile, why: () => extensionError ?? bridge?.error() ?? bridge?.rejected() } : {}) }) : d;
};

/** 浏览器开着时扩展最迟这么久连上来（每 30 s 试一次） */
const EXTENSION_RETRY_MS = 32_000;
/** 开起浏览器以后最多等扩展这么久（实测 2–3 s，标签页多的慢一些） */
const LAUNCH_MS = 20_000;
/** 开了还是没连上：这么久以内不再试 */
const LAUNCH_AGAIN_MS = 5 * 60_000;
let launchFailedAt = 0;

/**
 * 扩展没连着时：找装了它的浏览器和个人资料，开起来，等扩展连上（jadeBrowserDriver 用网页之前调）。
 * 没装、用不了端口时什么都不做，马上返回
 */
async function openUserChrome(signal: AbortSignal): Promise<void> {
  const tab = chromeTab;
  if (!tab || !home || Date.now() - launchFailedAt < LAUNCH_AGAIN_MS) return;
  await startBrowser();
  // 端口占没占到要过一会儿才知道：不等就看，永远是没出错，白等一分钟、多开一个窗口（2026-12-25）
  await bridge?.ready();
  if (!bridge || bridge.error()) return;
  const { findUserBrowser, isRunning, openUserBrowser } = await import("./user-browser.ts");
  const found = await findUserBrowser(extensionDir(home), process.env, browserProfile);
  if (!found) return;
  const until = async (end: number) => {
    // 扩展可能早就连着（经另一个 jade）：先认一遍，不然过了时间就一次都没看
    await tab.refresh();
    while (!tab.available && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 100));
      signal.throwIfAborted();
      await tab.refresh();
    }
    return tab.available;
  };
  // 浏览器开着、jade 刚起来：扩展正要连，不多开一个窗口
  if (isRunning(found) && (await until(bridge.since() + EXTENSION_RETRY_MS))) return;
  openUserBrowser(found);
  if (!(await until(Date.now() + LAUNCH_MS))) launchFailedAt = Date.now();
}

let loadingJade: Promise<void> | undefined;
/** 找 Chrome / Edge（JADE_BROWSER 可以指定），找到就准备好 jade 的浏览器（用的时候才起） */
async function loadJadeBrowser(): Promise<void> {
  if (jadeModule || !home) return;
  // 预热和 context.build 可能同时来：只准备一个
  await (loadingJade ??= prepareJadeBrowser(home).finally(() => void (loadingJade = undefined)));
}
async function prepareJadeBrowser(home: string): Promise<void> {
  const { findBrowser } = await import("./find-browser.ts");
  const exe = findBrowser(process.env);
  if (!exe) return;
  const mod = await import("./jade-browser.ts");
  if (platform === "windows" && userChrome) chromeTab = new (await import("./chrome-tab.ts")).ChromeTab(() => bridge, shippedVersion(), {
    wanted: () => browserProfile,
    async of(id) {
      const { listUserBrowsers, profileKey, profileOf } = await import("./user-browser.ts");
      const b = await profileOf(id, await listUserBrowsers(extensionDir(home)));
      return b && profileKey(b);
    },
  });
  jadeBrowser = new mod.JadeBrowser({ exe, profile: mod.browserProfile(home), headless: !browserWindow });
  // 最后才记：别处看到它有了就当都准备好了
  jadeModule = mod;
}

/** 装了扩展的个人资料，连着的打上标记；指定的那个现在没装时也列出来 */
async function profileChoices(): Promise<{ key: string; label: string; connected: boolean }[]> {
  if (platform !== "windows" || !home) return [];
  const { listUserBrowsers, profileKey, profileLabel, profileOf } = await import("./user-browser.ts");
  const list = await listUserBrowsers(extensionDir(home));
  const live = new Set<string>();
  for (const c of bridge?.conns() ?? []) {
    const b = c.hello?.profile ? await profileOf(c.hello.profile, list) : undefined;
    if (b) live.add(profileKey(b));
  }
  const out = list.map((b) => ({ key: profileKey(b), label: profileLabel(b), connected: live.has(profileKey(b)) }));
  if (browserProfile && !out.some((x) => x.key === browserProfile)) out.push({ key: browserProfile, label: `${browserProfile} (jade's extension is not installed there)`, connected: false });
  return out;
}

/** /computer、/computer profile 里的个人资料一段 */
async function profileStatus(): Promise<string> {
  const all = await profileChoices();
  if (!all.length) return "";
  return (
    `Browser profile for web tasks: ${browserProfile ? all.find((x) => x.key === browserProfile)!.label : "auto (the one you used last)"}. A task stays in the profile it started in.\n` +
    all.map((x, i) => `  ${i + 1}. ${x.label}${x.connected ? ", connected" : ""}${x.key === browserProfile ? ", chosen" : ""}\n`).join("") +
    "/computer profile <number> chooses one, /computer profile auto goes back.\n"
  );
}

/** /computer 里说浏览器扩展接上了没有 */
function browserStatus(): string {
  if (platform !== "windows") return "";
  const conns = bridge?.conns() ?? [];
  if (conns.length) {
    const agents = conns.map((c) => /(Edg|Chrome)\/[\d.]+/.exec(c.hello?.agent ?? "")?.[0] ?? "a browser").join(", ");
    const old = conns.some((c) => !(c.hello?.version && /^(0\.([3-9]|\d{2,})|[1-9])/.test(c.hello.version)) || c.hello?.cdp === false);
    const shipped = shippedVersion();
    if (!old && shipped && conns.some((c) => olderVersion(c.hello?.code, shipped))) {
      return `Browser extension: connected (${agents}), an older version: jade updates it (to ${shipped}) when the next web task starts. If it stays old, reload it in chrome://extensions.\n`;
    }
    return old
      ? `Browser extension: connected (${agents}), but an older version: reload it in chrome://extensions (it asks for the debugger permission). Until then web tasks run in jade's own browser.\n`
      : `Browser extension: connected (${agents}). Web tasks run in a tab of jade's own in this browser, with your sign-ins, through the debugger, without your mouse and keyboard (the browser shows a "Jade started debugging" bar while it works).\n`;
  }
  const why = extensionError ?? bridge?.error() ?? bridge?.rejected();
  const dir = home ? extensionDir(home) : "the browser-extension folder in jade's home";
  return (
    `Browser extension: not connected${why ? ` (${why})` : ""}. If a browser on this computer has it, jade opens that browser when a web task needs it; otherwise web tasks run in jade's own browser (its own profile). To run them in a tab in your Chrome or Edge, with your sign-ins, ` +
    `open chrome://extensions in the browser profile it should use, turn on developer mode, click "Load unpacked" and pick ${dir} ` +
    "(remove a jade extension loaded from another folder first: it has no key and is refused); " +
    "it connects within 30 s while computer use is on.\n"
  );
}

/** 认得哪些语言：日、韩、粤语要另外装 */
const otherLanguages = ({ languages }: SpeechState): string =>
  !languages ? "" : languages.installed ? " It knows Chinese, English, Japanese, Korean and Cantonese." : ` It knows Chinese and English; /computer speech languages adds Japanese, Korean and Cantonese (about ${languages.downloadMB} MB).`;
/** 没有 speech@1（jade/speech 停用了） */
const NO_SPEECH = "Speech recognition comes from the jade/speech plugin, which is not on.";

export default definePlugin({
  async process(ctx) {
    on = ctx.config.enabled === true || process.env.JADE_COMPUTER === "1";
    home = ctx.home;
    browserWindow = ctx.config.browserWindow === true || ctx.config.browserWindow === "true";
    userChrome = !(ctx.config.userChrome === false || ctx.config.userChrome === "false");
    browserProfile = typeof ctx.config.browserProfile === "string" && ctx.config.browserProfile.trim() ? ctx.config.browserProfile.trim() : undefined;
    await startBrowser();
    const configFile = path.join(ctx.home, "config.json");
    /** 开、关（/computer on|off 和设置页）：从下一个会话起 */
    const turn = async (value: boolean) => {
      await changeConfig(configFile, "jade/computer", (now) => ({ ...now, enabled: value }));
      on = value || process.env.JADE_COMPUTER === "1";
      await startBrowser();
    };
    /** 换个人资料：从下一轮起。undefined：用户最近在用的 */
    const chooseProfile = async (key: string | undefined) => {
      await changeConfig(configFile, "jade/computer", (now) => ({ ...now, browserProfile: key }));
      browserProfile = key;
      launchFailedAt = 0;
    };

    // 桌面版设置里的"插件"页：和 /computer 改的是同一份
    ctx.service<Settings>("settings@1")?.register({
      title: "Computer use (beta)",
      description: "The model hands screen work to a sub-agent that sees screenshots and uses the mouse and keyboard; each action goes through approval like other tools.",
      async fields() {
        if (platform === undefined) return [{ kind: "note", text: `Computer use is not available on ${process.platform}.`, tone: "warn" }];
        const fields: SettingField[] = [
          {
            kind: "toggle",
            key: "enabled",
            label: "Let the model use this computer",
            hint: "From the next session.",
            value: on,
            ...(process.env.JADE_COMPUTER === "1" ? { disabled: "JADE_COMPUTER=1 in the environment keeps it on." } : {}),
          },
        ];
        if (platform !== "windows") fields.push({ kind: "note", text: `The ${platform === "macos" ? "macOS" : "Linux"} driver has only run in CI so far.`, tone: "warn" });
        if (platform === "windows") {
          const status = browserStatus().trim();
          if (on && status) fields.push({ kind: "note", text: status, tone: (bridge?.conns().length ?? 0) > 0 ? "ok" : "warn" });
          const profiles = on && userChrome ? await profileChoices() : [];
          if (profiles.length) {
            fields.push({
              kind: "choice",
              key: "browserProfile",
              label: "Browser profile for web tasks",
              hint: "Which browser profile, with its sign-ins, jade opens its tab in. A task stays in the profile it started in.",
              value: browserProfile ?? "",
              options: [{ label: "Auto (the one you used last)", value: "" }, ...profiles.map((p) => ({ label: p.connected ? `${p.label}, connected` : p.label, value: p.key }))],
            });
          }
          const speech = ctx.service<SpeechService>("speech@1")?.state();
          const installed = speech?.installed;
          if (speech) fields.push({
            kind: "action",
            key: "speech",
            label: "Speech recognition",
            hint: installed
              ? `Installed in ${speech.dir}: watch turns what is said into text on this computer.`
              : `Lets watch hear the sound playing and turn speech into text, on this computer (downloads about ${speech.downloadMB} MB).`,
            button: installed ? "Installed" : "Install",
            ...(installed ? { disabled: "Already installed." } : {}),
          });
        }
        return fields;
      },
      async set(key, value) {
        if (key === "browserProfile" && typeof value === "string") {
          if (value && !(await profileChoices()).some((p) => p.key === value)) throw new Error(`jade's extension is not installed in ${value}`);
          await chooseProfile(value || undefined);
          return value ? `Web tasks use ${value} from the next request.` : "Web tasks use the browser profile you used last.";
        }
        if (key !== "enabled" || typeof value !== "boolean") throw new Error(`unknown setting ${key}`);
        if (platform === undefined) throw new Error(`computer use is not available on ${process.platform}`);
        await turn(value);
        return `Computer use is ${value ? "on" : "off"} from the next session.`;
      },
      async run(key, o) {
        if (key !== "speech" || platform !== "windows") throw new Error(`unknown action ${key}`);
        const speech = ctx.service<SpeechService>("speech@1");
        if (!speech) throw new Error(NO_SPEECH);
        if (speech.state().installed) return "Speech recognition is already installed.";
        await speech.install(o.signal, (line) => o.progress(line));
        return "Speech recognition is installed: watch now also turns what is said into text.";
      },
    });

    ctx.service<Commands>("commands@1")?.register({
      name: "computer",
      page: "plugins",
      args: "[on|off|speech [languages]|browser [hide]|profile [number|auto]]",
      description: "computer use (beta): the model sees the screen and uses the mouse and keyboard",
      instant: true,
      async run(args, cmd) {
        const arg = args.trim();
        if (arg !== "" && arg !== "on" && arg !== "off" && arg !== "speech" && arg !== "speech languages" && arg !== "browser" && arg !== "browser hide" && !/^profile(\s|$)/.test(arg)) return "usage: /computer [on|off|speech [languages]|browser [hide]|profile [number|auto]]";
        if (platform === undefined) return `Computer use (beta) is not available on ${process.platform}.`;
        if (/^profile(\s|$)/.test(arg)) {
          if (platform !== "windows") return "Working in your own browser through the extension is only available on Windows.";
          const pick = arg.slice("profile".length).trim();
          const all = await profileChoices();
          if (!pick) return (await profileStatus()) || browserStatus();
          const found = pick === "auto" ? undefined : (/^\d+$/.test(pick) ? all[Number(pick) - 1] : all.find((p) => p.key.toLowerCase() === pick.toLowerCase()));
          if (pick !== "auto" && !found) return `There is no browser profile "${pick}" with jade's extension.\n${(await profileStatus()) || browserStatus()}`;
          try {
            await chooseProfile(found?.key);
          } catch (e) {
            return `Could not update ${configFile}: ${e instanceof Error ? e.message : String(e)}`;
          }
          return found
            ? `Web tasks use ${found.label} from your next request; jade opens it when it is not running. If it cannot be reached, jade says so and stops; they never run in another profile or browser.`
            : "Web tasks use the browser profile you used last, from your next request.";
        }
        if (arg === "browser" || arg === "browser hide") {
          // jade 自己的浏览器开成看得见的窗口，用户在里面登录要用的网站（登录状态存在它的用户目录里）；hide 回到无头
          await loadJadeBrowser();
          if (!jadeBrowser || !jadeModule) return "jade's own browser needs Chrome or Edge (or JADE_BROWSER pointing to one), and none was found.";
          const show = arg === "browser";
          try {
            await jadeBrowser.reopen(!show);
            if (show) await jadeBrowser.ready(cmd.signal);
          } catch (e) {
            return `Could not open jade's browser: ${e instanceof Error ? e.message : String(e)}`;
          }
          const profile = jadeModule.browserProfile(ctx.home);
          return show
            ? `jade's browser is open as a window (its own profile in ${profile}). Sign in there to the sites computer use should use; it remembers them. ` +
                "Computer use keeps working in this window while it is open; /computer browser hide closes it and goes back to working without a window."
            : "jade's browser closed its window; from the next use it runs without a window again.";
        }
        if (arg === "speech" || arg === "speech languages") {
          // watch 听声音用的本地转写程序和模型：用户要了才下载。中英文之外的（日、韩、粤语）是另一个模型
          if (platform !== "windows") return "Hearing the sound in watch is only available on Windows.";
          const speech = ctx.service<SpeechService>("speech@1");
          if (!speech) return NO_SPEECH;
          const more = arg === "speech languages";
          const was = speech.state();
          if (more && !was.languages) return "This speech recognition has no other languages to install.";
          if (was.installed && (!more || was.languages?.installed)) return `Speech recognition is installed in ${was.dir}: watch turns what is said into text on this computer.${otherLanguages(was)}`;
          try {
            await speech.install(cmd.signal, (line) => (cmd.progress ? cmd.progress(line) : cmd.print(line)), more);
          } catch (e) {
            return `Could not install speech recognition: ${e instanceof Error ? e.message : String(e)}`;
          }
          const now = speech.state();
          return `Speech recognition is installed in ${now.dir}. From now on, watch also records the sound playing on the computer and turns what is said into text, on this computer.${otherLanguages(now)}`;
        }
        const env = process.env.JADE_COMPUTER === "1" ? " JADE_COMPUTER=1 keeps it on whatever config.json says." : "";
        if (!arg) {
          const linux = platform === "linux" ? (await import("./linux.ts")).linuxNotes() : "";
          const heard = on && platform === "windows" ? ctx.service<SpeechService>("speech@1")?.state() : undefined;
          const speech = !heard
            ? ""
            : heard.installed
              ? "Speech: installed; watch turns what is said into text on this computer.\n"
              : `Speech: not installed, so watch does not hear the sound. /computer speech downloads local speech recognition (about ${heard.downloadMB} MB).\n`;
          return (
            `Computer use (beta) is ${on ? "on" : "off"}.${env}\n` +
            "When on, the model hands screen work to a sub-agent (use_computer) that sees screenshots and clicks and types; each action goes through approval like other tools.\n" +
            linux +
            (on ? browserStatus() : "") +
            (on && userChrome ? await profileStatus() : "") +
            speech +
            `${platform === "windows" ? "" : `The ${platform === "macos" ? "macOS" : "Linux"} driver has only run in CI so far. `}/computer on|off turns it on or off from the next session.`
          );
        }
        try {
          await turn(arg === "on");
        } catch (e) {
          return `Could not update ${configFile}: ${e instanceof Error ? e.message : String(e)}`;
        }
        return `Computer use (beta) is ${arg} from the next session (/clear or restart).${env}`;
      },
    });
    ctx.effect(() => () => {
      driver?.close();
      driver = undefined;
      // /computer browser 单独开起来的：没有驱动替它关
      jadeBrowser?.close();
      stopBrowser();
    });
    const renderers = ctx.service<Renderers>("renderers@1");
    // preview（问用户批准时显示）和 review（auto 模式的审查看的）：点的是哪个控件、在哪个窗口
    const explain = (input: unknown) => active?.explain(input);
    renderers?.tool({ tool: "computer", summary: describeSteps, preview: explain, review: explain });
    // 主会话里 use_computer 运行中显示子会话正在做什么
    renderers?.tool({
      tool: USE_COMPUTER,
      summary: (input) => {
        // 旧日志里是 task
        const i = (input ?? {}) as { goal?: unknown; task?: unknown };
        const task = String(i.goal ?? i.task ?? "");
        return task.length > 80 ? `${task.slice(0, 80)}…` : task;
      },
      progress(update) {
        const p = update as ComputerProgress;
        if (p?.kind === "computer-wait") return `  ↳ waiting: another session${p.pid ? ` (process ${p.pid})` : ""} is using the screen`;
        if (p?.kind === "computer-start") return "  ↳ starting";
        if (p?.kind === "computer-model") return "  ↳ thinking";
        if (p?.kind === "computer-said") return "  ↳ passed on what you said";
        if (p?.kind === "computer-step") return `  ↳ ${p.decision === "deny" ? "✗ " : ""}${describeSteps(p.input)}`;
        return undefined;
      },
    });
  },

  async session(ctx) {
    if (!enabled()) return;
    const { childEffort, elideBatch, KEEP_LOOKS, MAX_ROUNDS, repliesThisTurn, SAID_STOP, systemPrompt, TEXT_ONLY_USE, textReader, useComputerTool } = await import("./delegate.ts");
    const models = ctx.service<Models>("models@1");
    // 子会话用的模型（配置 model）：/model 保存过的名字，或当前服务上的另一个模型；不设时用会话的模型。
    // 配了就当它能看图片：models@1 只知道会话模型的 vision，配置的模型是用户特意为看屏幕选的
    const model = typeof ctx.config.model === "string" && ctx.config.model.trim() ? ctx.config.model.trim() : undefined;
    const sees = () => model !== undefined || models?.current(ctx.session.id)?.vision !== false;
    // 看不到图片的模型也能做网页上的事：jade 的浏览器里控件、文字、视频里说的话都读得到（会话 e8ee8058：交了截图它也看不到，反复截图）
    const available = () => sees() || jadeBrowser !== undefined;
    const provider =
      model && models
        ? { id: ctx.plugin, complete: (req: Parameters<Models["complete"]>[0], o: Parameters<Models["complete"]>[1]) => models.complete(req, { ...o, model }) }
        : undefined;
    const parent = ctx.session.parent;

    if (parent) {
      const control = opening.get(parent.eventId);
      if (!control) return;
      // 轮数上限；要报告时只再给一次回复
      ctx.kernel.hook({
        kind: "gate",
        point: "turn.continue",
        fn: (s) => (repliesThisTurn(s.messages) >= (control.wrapUp ? 1 : MAX_ROUNDS) ? { decision: "deny" } : { decision: "abstain" }),
      });
      // computer 模式的子会话：computer 工具，系统提示词里别的插件的段落全部去掉（核心的委派说明和 SYSTEM 在这之后才加，见 spawn 的 system）
      // 读不到控件的窗口里，OCR 找到的块交给子会话的模型（或配置的 readModel）看图读字；用量算进子会话。配置 "read": false 时只用系统的 OCR（快、不花钱，认字差）
      const readModel = typeof ctx.config.readModel === "string" && ctx.config.readModel.trim() ? ctx.config.readModel.trim() : model;
      const complete = models && textReader(models);
      const read = complete && ctx.config.read !== false && ctx.config.read !== "false"
        ? async (content: Block[], signal: AbortSignal) => {
            const origin = { by: "plugin" as const, id: ctx.plugin };
            const request: Parameters<Models["complete"]>[0] = {
              system: [{ text: "You read text from screenshot pieces.", stability: "stable", origin, trust: "trusted" }],
              messages: [{ role: "user", content }],
              tools: [],
            };
            const res = await complete(request, { signal, ...(readModel ? { model: readModel } : {}) });
            // 按回复它的模型算钱（同主会话的回复）
            if (res.usage) control.addUsage?.(res.usage, res.model);
            return res.content.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("");
          }
        : undefined;
      /**
       * 转来、模型还没读到的话。sending：发出去了、还没进日志的有几条；inbox：进了，读到没有看收件箱
       */
      let sending = 0;
      let inbox = false;
      const unread = () => {
        if (inbox && sending === 0 && ctx.session.state().inbox.length === 0) inbox = false;
        return sending > 0 || inbox;
      };
      /**
       * 内核在驱动这一轮：从第一次请求模型到这一轮结束。刚开始的那一小段（任务记下了、还没请求）和收尾时，
       * join 会把话排成另外的一轮：这一轮里一直等不到它，之后又没有屏幕锁、没人看着就动起来
       */
      let driving = false;
      ctx.session.subscribe((n) => {
        if (n.type !== "event") return;
        if (n.event.type === "model.requested") driving = true;
        else if (n.event.type === "turn.ended") {
          driving = false;
          sending = 0;
        } else if (n.event.type === "input.received" && sending > 0 && (n.event.data as UserInput).kind === "message") {
          sending--;
          inbox = true;
        }
      });
      const { computerTool, elideOldLooks, elideOldReads, KEEP_TEXTS } = await import("./tool.ts");
      await loadDriver();
      // watch 听声音：Windows 才能录；配置 hear: false 时不录也不提
      const ears = platform === "windows" && ctx.config.hear !== false && ctx.config.hear !== "false" ? ctx.service<SpeechService>("speech@1") : undefined;
      const speech = ears
        ? {
            ready: () => ears.state().installed,
            transcribe: (wav: string, signal: AbortSignal) => ears.transcribe(wav, signal),
            install: `/computer speech (it downloads about ${ears.state().downloadMB} MB)`,
          }
        : undefined;
      // 截图上的编号、点击处的红圈：配置 labels: false、ring: false 时不画（评测台比较有没有它们）
      const off = (v: unknown) => v === false || v === "false";
      const tool = computerTool({
        driver: () => (driver ??= newDriver()),
        available: () => control.textOnly === true || sees(),
        ...(control.textOnly ? { textOnly: true } : {}),
        platform,
        ...(read ? { read } : {}),
        ...(speech ? { speech } : {}),
        ...(off(ctx.config.labels) ? { labels: false } : {}),
        ...(off(ctx.config.ring) ? { ring: false } : {}),
        // 后台模式：按编号的点击、打字、select 改调控件自己的接口，不动用户的鼠标键盘。默认开（2026-12-23），配置 background: false 关
        ...(off(ctx.config.background) ? {} : { background: true }),
        // jade 自己的浏览器：找到 Chrome / Edge 时工具描述里说怎么用（open）
        ...(jadeBrowser ? { jadeBrowser: true } : {}),
        // 整个 use_computer 做完把鼠标放回原处（用户这期间没动过时）；配置 restoreMouse: false 不放
        ...(off(ctx.config.restoreMouse) ? {} : { mouse }),
        // 点之前看目标附近的画面变了没有；配置 recheck: false 不看（评测台比较用）
        ...(off(ctx.config.recheck) ? { recheck: false } : {}),
        interrupted: () => (unread() ? SAID_STOP : undefined),
      });
      ctx.kernel.tool(tool);
      // 用户中途说的话（主会话那边转来）并进这一轮，在下一批工具结果之后交给模型（宪法 4.4）
      control.steer = (content) => {
        if (!driving) return false;
        sending++;
        void ctx.session.send({ kind: "message", content }, { join: true }).catch((e) => {
          sending = Math.max(0, sending - 1);
          ctx.report(`could not pass on what the user said: ${e instanceof Error ? e.message : String(e)}`);
        });
        return true;
      };
      // 话到的时候模型可能已经想好了下一步：那是没听到这句话时的打算，不做
      ctx.kernel.hook({
        kind: "gate",
        point: "tool.gate",
        fn: () => (unread() ? { decision: "deny", reason: SAID_STOP } : { decision: "abstain" }),
      });
      active = tool;
      await ctx.effect(() => () => {
        if (active === tool) active = undefined;
        // 子会话结束：脚本环境（worker）跟着结束
        tool.close();
      });
      control.firstLook = (signal) => tool.firstLook(signal);
      // 每次 computer 调用各段花的时间记成 jade/computer/timing（设计文档 5.7 第 1 项），评测台按它拆开工具这边的耗时。
      // 被中断的调用不经过 tool.after，不记
      ctx.kernel.hook({
        kind: "transform",
        point: "tool.after",
        fn: async (outcome, hook) => {
          if (outcome.call.name !== "computer") return undefined;
          const t = tool.takeTiming();
          if (t) await hook.emit("timing", { toolUseId: outcome.call.toolUseId, ...t });
          return undefined;
        },
      });
      // context.build 在每次请求模型之前、等它跑完才请求：这时最新的截图就是模型这次回复时看到的（见 tool.ts 的 seen）
      ctx.kernel.hook({
        kind: "transform",
        point: "context.build",
        order: 100,
        fn: (req) => {
          tool.viewed();
          const bare = { ...req, system: [] };
          const { effort, unlessSet } = childEffort(ctx.config);
          return models?.withEffort?.(bare, effort, { unlessSet, ...(model !== undefined ? { model } : { session: ctx.session.id }) }) ?? bare;
        },
      });
      ctx.kernel.hook({ kind: "transform", point: "context.project", fn: (messages) => elideOldReads(elideOldLooks(messages, KEEP_LOOKS, KEEP_TEXTS, elideBatch(ctx.config)), KEEP_READS) });
      return;
    }

    if (!ctx.session.canSpawn) return;
    /** 这一轮的网页在哪个个人资料里做（WebTask） */
    let web: import("./jade-browser.ts").WebTask = {};
    /** 跑完、还没记进日志的子会话用量，按 use_computer 调用的 toolUseId */
    const usage = new Map<string, { usage: Usage; byModel: Record<string, Usage> }>();
    const useComputer = useComputerTool({
        available,
        platform,
        spawn: async (ref, signal, control) => {
          // GNOME 的 Wayland 上没启用扩展时急停的角落、不点 jade 自己的窗口都不起作用：开子会话时说一次
          if (platform === "linux" && !warnedLinux) {
            warnedLinux = true;
            const note = (await import("./linux.ts")).linuxNotes();
            if (note) ctx.service<UI>("ui@1")?.notify(note.trim(), "warning");
          }
          control.textOnly = !sees();
          opening.set(ref.eventId, control);
          try {
            return await ctx.session.spawn({ parent: ref, signal, label: "computer", system: systemPrompt(platform, elideBatch(ctx.config), control.textOnly), tools: (t) => t.name === "computer", ...(provider ? { provider, model } : {}) });
          } finally {
            opening.delete(ref.eventId);
          }
        },
        usage: (id, u, byModel) => void usage.set(id, { usage: u, byModel }),
    });
    // 只有一块屏幕：别的会话、别的 jade 在用时排队等（lock.ts），等太久报错给模型
    const home = ctx.home;
    ctx.kernel.tool({
      ...useComputer,
      execute: async (input, tctx) => {
        // 从排队等屏幕起就收用户中途说的话
        const deaf = useComputer.listen();
        const { withScreen, ScreenBusy } = await import("./lock.ts");
        try {
          return await withScreen(
            home,
            tctx.signal,
            (pid) => tctx.progress({ kind: "computer-wait", ...(pid ? { pid } : {}) } satisfies ComputerProgress),
            async () => {
              // 操作屏幕期间桌面版的窗口不出现在截图里（看不到、也点不到 jade 自己）；别的时候用户截图照常有它
              const reveal = (await ctx.service<UI>("ui@1")?.conceal?.()) ?? (() => {});
              webTask = web;
              try {
                return await useComputer.execute(input, tctx);
              } finally {
                webTask = undefined;
                reveal();
                // 被取消时不放：辅助进程多半已经结束，用户也正在用电脑
                if (tctx.signal.aborted) mouse.forget();
                else await mouse.giveBack(AbortSignal.timeout(GIVE_BACK_MS));
                // 指示（"jade · click …"）去掉，桌面上说一声做完了
                driver?.rest?.();
              }
            },
          );
        } catch (e) {
          if (e instanceof ScreenBusy) return { content: `${e.message}. Tell the user, or try again later.`, isError: true };
          throw e;
        } finally {
          deaf();
        }
      },
    });
    // 子会话的用量记成本插件的事件（和 jade/task 的子 Agent 一样），界面据此计入会话用量；只能在 hook 里记
    ctx.kernel.hook({
      kind: "transform",
      point: "tool.after",
      fn: async (outcome, hook) => {
        const u = usage.get(outcome.call.toolUseId);
        if (!u) return undefined;
        usage.delete(outcome.call.toolUseId);
        // 同 jade/task：合计加上按模型分的
        await hook.emit("subagent", { toolUseId: outcome.call.toolUseId, usage: u.usage, byModel: u.byModel });
        return undefined;
      },
    });
    ctx.kernel.hook({ kind: "observe", point: "event", fn: async (e, hook) => {
        // 预热：用户开口时在后台把驱动起好（Windows 起 PowerShell、编译 C# 约 2 s），藏在主会话第一次请求模型的时间里，
        // 不然这段算在交任务时的第一眼上。只发只读的 idle：不截图、不动键鼠。
        // 只有 Windows：Wayland 上辅助进程一起来就要开远程桌面会话（GNOME 顶栏出现共享图标，KDE 弹窗问用户），没用到 computer 时不该有
        if (platform === "windows" && e.type === "input.received" && available()) void prewarm();
        // 正在操作电脑时用户说的话：主会话要等 use_computer 做完才看得到，先转给子会话。话从哪来的（打字、别的插件）都一样
        if (e.type === "input.received") {
          const input = e.data as UserInput;
          if (input.kind === "message") useComputer.said(input.content.filter((b) => b.origin.by === "user"));
        }
        if (e.type !== "turn.ended") return;
        // 前面子会话的前情只带给同一轮里的下一个：下一轮是用户的新请求，屏幕也可能变了
        useComputer.newTurn();
        web = {};
        // 同 jade/task：被中断的调用不经过 tool.after，还没记的用量在一轮结束时记上（宽限期之后才到的下一轮结束时记）
        const left = [...usage];
        usage.clear();
        for (const [toolUseId, u] of left) await hook.emit("subagent", { toolUseId, usage: u.usage, byModel: u.byModel });
      },
    });
    ctx.kernel.hook({
      kind: "transform",
      point: "context.build",
      fn: async (req) => {
        if (sees()) return req;
        await loadJadeBrowser().catch(() => undefined);
        return {
          ...req,
          tools: available() ? req.tools.map((t) => (t.name === USE_COMPUTER ? { ...t, description: TEXT_ONLY_USE + t.description } : t)) : req.tools.filter((t) => t.name !== USE_COMPUTER),
        };
      },
    });
  },
});

/** 让驱动的辅助进程先起来；起不来不管，用的时候照常报错 */
async function prewarm(): Promise<void> {
  try {
    await loadDriver();
    if (!driverFactory) return;
    const d = (driver ??= newDriver());
    await d.idle?.(new AbortController().signal);
  } catch {}
}
