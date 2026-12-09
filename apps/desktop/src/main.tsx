// 窗口的入口：用 Tauri 起 jade。侧栏列出用户加过的文件夹；命令行上给了文件夹时选中它，别的时候什么都不选（中间是方块图）。
// 起一个 jade 回答侧栏和方块图：加过的第一个文件夹的，一个都没加过时用户目录的。
// index.html 里的启动画面在第一次的列表到了之后淡出（最多等 SPLASH_MS）

import { getVersion } from "@tauri-apps/api/app";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { homeDir } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import { createEffect, createRoot, on } from "solid-js";
import { render } from "solid-js/web";
import { createApp, type Storage } from "./app.ts";
import { messages } from "./i18n.ts";
import { prefs } from "./prefs.ts";
import { autoHideScrollbars } from "./scrollbars.ts";
import { tauriSetup, tauriSpawn } from "./tauri.ts";
import { base64 } from "./ui/Composer.tsx";
import { type Host, Shell, type Updates } from "./ui/Shell.tsx";
import { checkForUpdate } from "./updates.ts";
import { lockWheelAxis } from "./wheel.ts";
import "./styles.css";

lockWheelAxis();
autoHideScrollbars();

const FOLDERS = "jade.folders";
/** 6a 只记一个文件夹：第一次启动时接过来 */
const LAST_FOLDER = "jade.lastFolder";

const storage: Storage = {
  folders() {
    try {
      const list = JSON.parse(localStorage.getItem(FOLDERS) ?? "null") as unknown;
      if (Array.isArray(list)) return list.filter((f): f is string => typeof f === "string");
    } catch {
      // 坏了就当没有
    }
    const last = localStorage.getItem(LAST_FOLDER);
    return last ? [last] : [];
  },
  setFolders(folders) {
    localStorage.setItem(FOLDERS, JSON.stringify(folders));
  },
};

// 不出现在截图里：只在有 jade 操作电脑时（app.ts 的 window/conceal），且设置里开着。平时用户自己截图、录屏照常有这个窗口
let computerInUse = false;
const protect = () => invoke<void>("plugin:window|set_content_protected", { label: "main", value: computerInUse && prefs.hideFromCapture() });
/** 藏起窗口后再等这么久才让 jade 截图 */
const CONCEAL_SETTLE_MS = 80;
const app = createApp(tauriSpawn, {
  setup: tauriSetup,
  storage,
  conceal: async (hide) => {
    computerInUse = hide;
    await protect();
    // 系统合成下一帧之后才真的不出现在截图里
    if (hide && prefs.hideFromCapture()) await new Promise((r) => setTimeout(r, CONCEAL_SETTLE_MS));
  },
});

const m = messages(
  {
    addFolder: "Add a folder",
    attachImages: "Attach images",
    images: "Images",
    newDesktop: (v: string) => `Jade desktop ${v} is available.`,
    download: "Download",
    readyDesktop: (v: string) => `Jade desktop ${v} is ready. It installs when you quit.`,
    restart: "Restart now",
    installFailed: (why: string) => `Couldn't install the update: ${why}`,
  },
  {
    addFolder: "添加文件夹",
    attachImages: "附加图片",
    images: "图片",
    newDesktop: (v) => `Jade 桌面版 ${v} 已发布。`,
    download: "下载",
    readyDesktop: (v) => `Jade 桌面版 ${v} 已下载，退出时安装。`,
    restart: "立即重启",
    installFailed: (why) => `更新没装上：${why}`,
  },
);

const version = await getVersion().catch(() => undefined);
const updates: Updates | undefined = version
  ? {
      version,
      check: (force) => checkForUpdate({ current: version, ...(force ? { force } : {}) }),
      open: (url) => invoke<void>("open_url", { url }),
      download(v, onProgress) {
        const progress = new Channel<{ downloaded: number; total?: number | null }>();
        progress.onmessage = (p) => onProgress?.(p.total ? Math.min(1, p.downloaded / p.total) : undefined);
        return invoke<void>("update_download", { version: v, onProgress: progress });
      },
      install: () => invoke<void>("update_install"),
    }
  : undefined;

const MEDIA: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

const host: Host = {
  ...(updates ? { updates } : {}),
  openUrl: (url) => invoke<void>("open_url", { url }),
  async pickFolder() {
    const dir = await open({ directory: true, multiple: false, title: m().addFolder });
    return typeof dir === "string" ? dir : undefined;
  },
  openFile: (cwd, path) => invoke<void>("open_file", { cwd, path }),
  files: {
    async pickImages() {
      const picked = await open({ multiple: true, title: m().attachImages, filters: [{ name: m().images, extensions: Object.keys(MEDIA) }] });
      return Array.isArray(picked) ? picked : typeof picked === "string" ? [picked] : [];
    },
    async readImage(path) {
      // Rust 一侧检查类型和大小，原样给字节
      const bytes = new Uint8Array(await invoke<ArrayBuffer>("read_image", { path }));
      const ext = path.split(".").at(-1)!.toLowerCase();
      const mediaType = MEDIA[ext]!;
      const name = path.split(/[\\/]/).at(-1)!;
      return { data: base64(bytes), mediaType, name, url: URL.createObjectURL(new Blob([bytes], { type: mediaType })) };
    },
    onDrop(handler) {
      let off: (() => void) | undefined;
      let gone = false;
      // 拖进窗口的文件：Tauri 的 drag-drop 事件（getCurrentWebview().onDragDropEvent 也是它，但要带上整个窗口模块）
      void listen<{ paths: string[] }>("tauri://drag-drop", (e) => {
        if (e.payload.paths.length) handler(e.payload.paths);
      }).then((f) => (gone ? f() : (off = f)));
      return () => {
        gone = true;
        off?.();
      };
    },
  },
};

render(() => <Shell app={app} host={host} />, document.getElementById("root")!);

/** 启动画面最多等这么久：jade 起得慢、起不来时窗口照样能用（侧栏有自己的占位，失败页有原因） */
const SPLASH_MS = 10_000;
let splashGone = false;
const hideSplash = () => {
  if (splashGone) return;
  splashGone = true;
  const el = document.getElementById("splash");
  if (!el) return;
  el.classList.add("gone");
  setTimeout(() => el.remove(), 300);
};
setTimeout(hideSplash, SPLASH_MS);

// 操作电脑的中途改了设置：马上照着改
createRoot(() => createEffect(on(prefs.hideFromCapture, () => void protect().catch(() => {}), { defer: true })));

const first = (await invoke<string | null>("initial_folder").catch(() => null)) ?? undefined;
const home = await homeDir().catch(() => undefined);
void app.boot(first, home).finally(() =>
  createRoot((dispose) =>
    createEffect(() => {
      if (app.state.listing) return;
      hideSplash();
      dispose();
    }),
  ),
);
window.addEventListener("beforeunload", () => app.shutdown());

/** 启动后等这么久再查桌面版的更新：启动画面淡出之后，提示才看得见 */
const UPDATE_DELAY_MS = 5_000;
// 开发时（bunx tauri dev）不查
if (updates && prefs.checkUpdates() && !import.meta.env.DEV)
  setTimeout(() => {
    void updates
      .check()
      .then(async (r) => {
        if (!r) return;
        // 后台下载、验好签名，提示可以马上重启；下不了（这个发布没有这个系统的更新包、断网）就照旧给下载页
        try {
          await updates.download(r.version);
        } catch {
          app.toast(m().newDesktop(r.version), "info", { label: m().download, url: r.url });
          return;
        }
        const restart = () => void updates.install().catch((e: unknown) => app.toast(m().installFailed(e instanceof Error ? e.message : String(e))));
        app.toast(m().readyDesktop(r.version), "info", { label: m().restart, run: restart });
      })
      .catch(() => {});
  }, UPDATE_DELAY_MS);
