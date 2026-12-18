// 浏览器里的入口（jade --web 提供这一页，docs/design/web.md 4.5）：和 main.tsx 一样起 createApp 和 Shell，
// 但管道是到 jade --web 的 WebSocket（/ws，那边起 jade --desktop），宿主能力是 /api/<方法>，没有 Tauri。
// 浏览器做不到的（系统的选文件夹对话框、拖进来的文件的路径、桌面版的更新、不出现在截图里）这里不提供或换成简单的办法

import { render } from "solid-js/web";
import { createApp, type Storage } from "./app.ts";
import type { Spawn } from "./jade.ts";
import { messages } from "./i18n.ts";
import type { PanelHost } from "./panel.ts";
import { autoHideScrollbars } from "./scrollbars.ts";
import { type Host, Shell } from "./ui/Shell.tsx";
import { lockWheelAxis } from "./wheel.ts";
import "temml/dist/Temml-Local.css";
import "./styles.css";

lockWheelAxis();
autoHideScrollbars();

/** 调 jade --web 的一项宿主能力。二进制的结果（图片）给 Blob */
async function api<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`/api/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(params) });
  if (!res.ok) throw new Error(`${method}: ${res.status} ${await res.text()}`);
  const type = res.headers.get("Content-Type") ?? "";
  if (!type.startsWith("application/json")) return (await res.blob()) as T;
  const body = (await res.json()) as { result?: T; error?: string };
  if (body.error !== undefined) throw new Error(body.error);
  return body.result as T;
}

/** 一根管道：/ws?cwd=…，那边在这个文件夹里起 jade --desktop，一条消息一行 */
const wsSpawn: Spawn = (cwd, on) =>
  new Promise((resolve) => {
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?cwd=${encodeURIComponent(cwd)}`);
    /** 连上之前写的行 */
    const early: string[] = [];
    let exited = false;
    const exit = (code: number | null, stderr: string) => {
      if (exited) return;
      exited = true;
      on.exit(code, stderr);
    };
    ws.onopen = () => {
      for (const line of early.splice(0)) ws.send(line);
    };
    ws.onmessage = (e) => {
      const line = String(e.data);
      // jade 的行都是 {"jsonrpc"…}；jade --web 自己的只有退出这一条
      if (line.startsWith('{"$exit"')) {
        const m = JSON.parse(line) as { $exit: number | null; stderr?: string };
        exit(m.$exit, m.stderr ?? "");
        return;
      }
      on.line(line);
    };
    ws.onclose = () => exit(null, "the connection to jade --web was lost");
    resolve({
      write(line) {
        if (ws.readyState === WebSocket.OPEN) ws.send(line);
        else if (ws.readyState === WebSocket.CONNECTING) early.push(line);
      },
      close: () => ws.close(),
    });
  });

const panel: PanelHost = {
  listDir: (cwd, path, checkIgnored) => api("listDir", { cwd, path, checkIgnored }),
  readText: (cwd, path) => api("readText", { cwd, path }),
  async imageUrl(cwd, path) {
    return URL.createObjectURL(await api<Blob>("image", { cwd, path }));
  },
  // 浏览器直接加载网上的图片（CSP 的 img-src 放开了）
  remoteImageUrl: async (url) => url,
  // HTML 预览要放在另一个 origin 上（web.md 4.4），还没做
  previewUrl: () => Promise.reject(new Error("HTML preview is not available in the browser yet")),
  // 终端要伪终端，jade 这一侧还没有：不列 shell，界面就不显示"新建终端"
  shells: async () => [],
  startTerm: () => Promise.reject(new Error("terminals are not available in the browser yet")),
};

const m = messages({ addFolder: "Path of the folder to add" }, { addFolder: "要添加的文件夹的路径" });

const info = await api<{ home: string; folder: string | null; version: string | null }>("info");

// Storage 是同步的：先取一份，改的时候本地先改、再存到 jade 那边
let folders = await api<string[]>("folders").catch(() => [] as string[]);
const storage: Storage = {
  folders: () => folders,
  setFolders(next) {
    folders = next;
    void api("setFolders", { folders: next }).catch(() => {});
  },
};

const app = createApp(wsSpawn, { storage, ...(info.version ? { client: { name: "jade-web", version: info.version } } : {}) });

const openInBrowser = async (url: string) => {
  window.open(url, "_blank", "noopener,noreferrer");
};

const host: Host = {
  // 浏览器拿不到文件夹的路径：先让用户输入（桌面版的壳以后经窄桥给系统的对话框，web.md 第 5 节）
  async pickFolder() {
    const dir = window.prompt(m().addFolder)?.trim();
    return dir || undefined;
  },
  openFile: (cwd, path) => api<void>("openFile", { cwd, path }),
  panel,
  openUrl: openInBrowser,
  openLink: openInBrowser,
  windowControls: false,
};

render(() => <Shell app={app} host={host} />, document.getElementById("root")!);

/** 启动画面最多等这么久 */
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

void app.boot(info.folder ?? undefined, info.home).finally(hideSplash);
window.addEventListener("beforeunload", () => app.shutdown());
