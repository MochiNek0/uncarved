// 窗口自己的设置：界面语言、主题、字号、侧栏收没收起和宽度，窗口要不要排除在截图之外（main.tsx 交给 Tauri）。改了马上用到 <html> 上。
// 以 jade 那边记的为准（$JADE_HOME/state/web.json，web.tsx 启动时取来交给 sync）：端口一变 localStorage 就是另一份，
// 所以 localStorage 只是这个 origin 的缓存，让第一帧就是上次的样子
// 这些只关窗口的样子，和 jade 无关（模型、权限模式是 jade 的，在设置里经协议改）

import { createEffect, createRoot, createSignal, untrack } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { UpdateChannel } from "@uncarved/jade-api";
import { slots } from "./slots.ts";
import { DEFAULT_CHANNEL } from "./updates.ts";

export type Theme = "system" | "light" | "dark" | (string & {});
export type FontSize = "small" | "default" | "large";
/** 界面语言：跟系统，或者定死一种（i18n.ts，也可以是插件新增的语言） */
export type Language = "system" | "en" | "zh" | (string & {});

const KEY = "jade.prefs";
const FONT_PX: Record<FontSize, number> = { small: 13, default: 14, large: 15.5 };
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 420;
export const REVIEW_MIN = 320;
export const REVIEW_MAX = 960;

interface Saved {
  language: Language;
  theme: Theme;
  fontSize: FontSize;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  /** 侧栏里每个文件夹展开着（true）还是收着：重新打开时照关掉时的样子。没有的还没定过（Shell.tsx 的 Workspace） */
  folderOpen: Record<string, boolean>;
  /** 右边的改动栏开着没有、多宽 */
  reviewOpen: boolean;
  reviewWidth: number;
  /**
   * 右栏预览文件时长行不换行（默认换行，同 dsh）。以前存的是 previewWrap（默认不换行），换了名字：
   * 旧的 false 是当时的默认，不是用户选的，不再照它
   */
  previewNoWrap: boolean;
  /** 有 jade 在操作电脑时窗口不出现在截图、录屏、共享屏幕里（computer use 的截图看不见 jade 自己，desktop.md 10）；别的时候照常 */
  hideFromCapture: boolean;
  /** 自动检查 Jade 和 Jade Desktop 更新（在设置里改时也写到 jade/update.enabled） */
  checkUpdates: boolean;
  /** 稳定版或预发布通道；用户没选过时不存，跟着 DEFAULT_CHANNEL 走（updates.ts） */
  updateChannel?: UpdateChannel;
}

/** 最多记这么多个文件夹的展开、收起，再多时去掉最早定的 */
const MAX_FOLDERS = 300;

/** 只关这块屏幕怎么摆的：手机、别的电脑各记各的（sync 的 own），在手机上收起侧栏不动电脑上的 */
const LAYOUT = ["fontSize", "sidebarCollapsed", "sidebarWidth", "folderOpen", "reviewOpen", "reviewWidth"] as const satisfies readonly (keyof Saved)[];
const without = (v: Partial<Saved>): Partial<Saved> => Object.fromEntries(Object.entries(v).filter(([k]) => !(LAYOUT as readonly string[]).includes(k)));

const DEFAULTS: Saved = { language: "system", theme: "system", fontSize: "default", sidebarCollapsed: false, sidebarWidth: 260, folderOpen: {}, reviewOpen: false, reviewWidth: 520, previewNoWrap: false, hideFromCapture: true, checkUpdates: true };

function load(): Saved {
  let local: Saved = DEFAULTS;
  try {
    const v = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "null") as Partial<Saved> | null;
    local = { ...DEFAULTS, ...(v && typeof v === "object" ? v : {}) };
  } catch {}
  // jade --web 写在页面上的、它记着的主题（同 theme.js）：先照它，sync 之前也不会先画成 localStorage 里旧的那种
  const saved = globalThis.document?.documentElement?.getAttribute("data-saved-theme");
  return saved ? { ...local, theme: saved } : local;
}

/** 存到 localStorage 前等这么久：拖侧栏、右栏时宽度每动一下都在变 */
const CACHE_MS = 300;

export const prefs = createRoot(() => {
  // 一项一项地订阅（store）：拖宽窄时只有用到宽度的地方跟着动，主题、终端、截图保护这些不重做
  const [saved, setSaved] = createStore<Saved>(load());
  /** 改了的几项交给它（web.tsx：存到 jade 那边）；sync 之前没有 */
  let save: ((patch: Partial<Saved>) => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    try {
      globalThis.localStorage?.setItem(KEY, JSON.stringify(saved));
    } catch {
      // 存不下也照常用
    }
  };
  const cache = () => {
    try {
      if (!globalThis.localStorage) return;
    } catch {
      // 浏览器禁了网站存储：读一下 localStorage 都会抛错
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(flush, CACHE_MS);
  };
  globalThis.window?.addEventListener?.("pagehide", flush);
  const set = (patch: Partial<Saved>) => {
    setSaved(patch);
    cache();
    save?.(patch);
  };
  /** 上一次插件主题写到 :root 上的变量名，切走时清掉 */
  let appliedVars: string[] = [];
  createEffect(() => {
    const root = globalThis.document?.documentElement;
    if (!root) return;
    const theme = saved.theme;
    for (const k of appliedVars) root.style.removeProperty(k);
    appliedVars = [];
    if (theme === "system") delete root.dataset.theme;
    else if (theme === "light" || theme === "dark") root.dataset.theme = theme;
    else {
      const custom = slots.theme(theme);
      if (custom) {
        root.dataset.theme = custom.scheme;
        for (const [k, v] of Object.entries(custom.vars)) {
          root.style.setProperty(k, v);
          appliedVars.push(k);
        }
      } else {
        delete root.dataset.theme;
      }
    }
  });
  createEffect(() => {
    globalThis.document?.documentElement?.style.setProperty("--font-size", `${FONT_PX[saved.fontSize] ?? 14}px`);
  });
  return {
    language: () => saved.language,
    setLanguage: (language: Language) => set({ language }),
    theme: () => saved.theme,
    fontSize: () => saved.fontSize,
    sidebarCollapsed: () => saved.sidebarCollapsed,
    sidebarWidth: () => Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, saved.sidebarWidth)),
    setTheme: (theme: Theme) => set({ theme }),
    setFontSize: (fontSize: FontSize) => set({ fontSize }),
    setSidebarCollapsed: (sidebarCollapsed: boolean) => set({ sidebarCollapsed }),
    setSidebarWidth: (w: number) => set({ sidebarWidth: Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w))) }),
    folderOpen: (ws: string): boolean | undefined => saved.folderOpen?.[ws],
    /** open 不给：不再记它（文件夹从侧栏拿掉了） */
    setFolderOpen: (ws: string, open: boolean | undefined) => {
      const was = untrack(() => ({ ...saved.folderOpen }));
      if (was[ws] === open) return;
      delete was[ws];
      const next = Object.entries(was);
      if (open !== undefined) next.push([ws, open]);
      set({ folderOpen: Object.fromEntries(next.slice(-MAX_FOLDERS)) });
    },
    reviewOpen: () => saved.reviewOpen,
    reviewWidth: () => Math.min(REVIEW_MAX, Math.max(REVIEW_MIN, saved.reviewWidth)),
    setReviewOpen: (reviewOpen: boolean) => set({ reviewOpen }),
    setReviewWidth: (w: number) => set({ reviewWidth: Math.round(Math.min(REVIEW_MAX, Math.max(REVIEW_MIN, w))) }),
    previewWrap: () => !saved.previewNoWrap,
    setPreviewWrap: (wrap: boolean) => set({ previewNoWrap: !wrap }),
    hideFromCapture: () => saved.hideFromCapture,
    setHideFromCapture: (hideFromCapture: boolean) => set({ hideFromCapture }),
    checkUpdates: () => saved.checkUpdates,
    setCheckUpdates: (checkUpdates: boolean) => set({ checkUpdates }),
    updateChannel: (): UpdateChannel => {
      const c = saved.updateChannel;
      return c === "prerelease" || c === "stable" ? c : DEFAULT_CHANNEL;
    },
    setUpdateChannel: (updateChannel: UpdateChannel) => set({ updateChannel }),
    /** 全部设置（桌面版把它交给壳，启动页照它定主题和语言） */
    snapshot: (): Readonly<Saved> => ({ ...saved }),
    /**
     * 接上 jade 那边记的。remote：记过的设置；null 是从来没记过（刚升级、刚从桌面版带过来），这时把这里的整份交上去；
     * undefined 是没取到，照用这里的，之后改的照样交上去（只交改了的几项，不会拿这份可能过时的盖掉别的）。
     * own：在别的设备上，LAYOUT 的几项只存在这个浏览器里
     */
    sync(remote: Record<string, unknown> | null | undefined, store: (patch: Partial<Saved>) => void, own = false) {
      save = own
        ? (patch) => {
            const rest = without(patch);
            if (Object.keys(rest).length) store(rest);
          }
        : store;
      if (remote === null) save({ ...saved });
      else if (remote) {
        const next = own ? { ...saved, ...without({ ...DEFAULTS, ...(remote as Partial<Saved>) }) } : { ...DEFAULTS, ...(remote as Partial<Saved>) };
        // 整份换成它的（没有的项也去掉），没变的项不惊动
        setSaved(reconcile(next));
        cache();
      }
    },
  };
});

/** 窄窗口（手机、分屏）：侧栏变成盖在上面的抽屉 */
export const NARROW = "(max-width: 720px)";

/** 只有触屏（手机、没接键盘鼠标的平板）：没有"指上去"，键盘是屏幕上的 */
export const TOUCH = "(hover: none) and (pointer: coarse)";

const media = (query: string) =>
  createRoot(() => {
    const mq = globalThis.matchMedia?.(query);
    const [is, setIs] = createSignal(mq?.matches ?? false);
    mq?.addEventListener("change", (e) => setIs(e.matches));
    return is;
  });
export const narrow = media(NARROW);
export const touch = media(TOUCH);
/** 系统要求少动 */
export const reducedMotion = media("(prefers-reduced-motion: reduce)");

/** 页面看得见：切到后台、最小化时，只给人看的计时和轮询停下来 */
export const visible = createRoot(() => {
  const now = () => globalThis.document?.visibilityState !== "hidden";
  const [is, setIs] = createSignal(now());
  globalThis.document?.addEventListener?.("visibilitychange", () => setIs(now()));
  return is;
});

/** 浏览器的引擎是 WebKit：Chrome、Edge 的 UA 里也有 AppleWebKit，但都带 Chrome；iPhone、iPad 上的（CriOS、EdgiOS）不带，引擎就是 WebKit */
export const isWebKit = (ua: string): boolean => /AppleWebKit/.test(ua) && !/Chrom(e|ium)/.test(ua);
