// jade --web 提供的这一页的入口（docs/design/web.md 4.5、第 5 节）：和以前的 main.tsx 一样起 createApp 和 Shell，
// 管道是到 jade --web 的 WebSocket（/ws，那边起 jade --desktop），宿主能力是 /api/<方法>。
// 两种地方打开它：
// - 浏览器：系统的选文件夹对话框、拖进来的文件的路径、桌面版的更新都没有，或者换成简单的办法（网上的图片两边都经 /api/remoteImage）；
// - 桌面版的窗口（Rust 起的 jade --web，有 __TAURI_INTERNALS__）：这些经 Tauri 的命令做，Rust 只给这一页的端口放行那几个（lib.rs 的 WEB_PERMISSIONS）
// 终端（/api/shells、/ws/term，web.md 4.6）和 HTML 预览（/api/previewUrl 加另一个端口的只读服务，4.7）都在 jade 进程里，两边一样，不经过壳
// 先取令牌（它会把 ?token= 从地址栏去掉），再读 #carry=
import { authHeaders, isRemote, saveToken, takePairCode, webToken, wsProtocols } from "./auth.ts";
import { carriedFolders, FOLDERS_CARRIED } from "./carry.ts";
import { getVersion } from "@tauri-apps/api/app";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { createEffect, createRoot, createSignal, on, Show, untrack } from "solid-js";
import { render } from "solid-js/web";
import { createApp, type Storage } from "./app.ts";
import { installClipboard } from "./clipboard.ts";
import { messages } from "./i18n.ts";
import { pickFiles } from "./images.ts";
import { savedPlace, savePlace } from "./resume.ts";
import type { SendFile } from "./uploads.ts";
import type { PanelHost, TermHandle } from "./panel.ts";
import { isWebKit, prefs } from "./prefs.ts";
import { autoHideScrollbars } from "./scrollbars.ts";
import { type ClientPluginDescriptor, loadClientPlugins, slots } from "./slots.ts";
import { sockets } from "./socket.ts";
import { base64, type Files } from "./ui/Composer.tsx";
import { Folders } from "./ui/Folders.tsx";
import { Pair } from "./ui/Pair.tsx";
import { type Host, Shell, type Updates } from "./ui/Shell.tsx";
import type { RemoteHost } from "./ui/Remote.tsx";
import { WindowControls } from "./ui/Window.tsx";
import { termEnds } from "./term-end.ts";
import { entryOf } from "./fresh.ts";
import { checkForUpdate, checkedAt } from "./updates.ts";
import { lockWheelAxis } from "./wheel.ts";
import "./styles.css";

installClipboard();
lockWheelAxis();
autoHideScrollbars();

const net = messages(
  {
    lost: "the connection to jade --web was lost",
    noConnect: "could not connect to jade --web",
    termEarly: "the terminal exited before it started",
    termFailed: "the terminal could not start",
    termClosed: "the terminal connection closed",
  },
  {
    lost: "和 jade --web 的连接断了",
    noConnect: "连不上 jade --web",
    termEarly: "终端还没开始就退出了",
    termFailed: "终端启动不了",
    termClosed: "终端的连接断了",
  },
);

/** 在桌面版的窗口里（Tauri 把它的脚本也注进了这一页） */
const inShell = "__TAURI_INTERNALS__" in window;

/** 调 jade --web 的一项宿主能力。二进制的结果（图片）给 Blob */
async function api<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
  const res = await fetch(`/api/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify(params),
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
  if (!res.ok) throw new Error(`${method}: ${res.status} ${await res.text()}`);
  const type = res.headers.get("Content-Type") ?? "";
  if (!type.startsWith("application/json")) return (await res.blob()) as T;
  const body = (await res.json()) as { result?: T; error?: string };
  if (body.error !== undefined) throw new Error(body.error);
  return body.result as T;
}

/** 传一个文件给这台电脑。用 XMLHttpRequest：fetch 说不出传了多少 */
const upload: SendFile = (file, sent, signal) =>
  new Promise((resolve, reject) => {
    const stop = () => x.abort();
    const done = (r: { path: string }) => {
      signal.removeEventListener("abort", stop);
      resolve(r);
    };
    const fail = (e: unknown) => {
      signal.removeEventListener("abort", stop);
      reject(e);
    };
    if (signal.aborted) return reject(signal.reason);
    const x = new XMLHttpRequest();
    x.open("POST", `/api/upload?name=${encodeURIComponent(file.name)}`);
    for (const [k, v] of Object.entries({ "Content-Type": "application/octet-stream", ...authHeaders() })) x.setRequestHeader(k, v as string);
    x.upload.onprogress = (e) => e.lengthComputable && sent(e.loaded / e.total);
    x.onerror = () => fail(new Error(net().lost));
    // abort() 之后不会有 onerror
    x.onabort = () => fail(signal.reason ?? new Error("aborted"));
    x.onload = () => {
      try {
        if (x.status !== 200) throw new Error(x.responseText || String(x.status));
        const body = JSON.parse(x.responseText) as { result?: { path: string }; error?: string };
        if (!body.result) throw new Error(body.error || "upload failed");
        done(body.result);
      } catch (e) {
        fail(e);
      }
    };
    signal.addEventListener("abort", stop, { once: true });
    x.send(file);
  });

/** 页面看得见时每隔这么久问一次连接还通不通 */
const PING_EVERY_MS = 30_000;
/** 问令牌还认不认，最多等这么久 */
const INFO_MS = 10_000;

/** 一根管道：/ws?cwd=…，那边在这个文件夹里起 jade --desktop，一条消息一行 */
const { spawn: wsSpawn, probe } = sockets({
  open: (cwd) => new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?cwd=${encodeURIComponent(cwd)}`, wsProtocols()),
  lost: () => net().lost,
});

/** at：接下来的第一个字符是这个 shell 输出的第几个 */
type TermMsg =
  | { type: "ready"; id?: string; reattached?: boolean; at?: number }
  | { type: "replay"; data: string }
  | { type: "data"; data: string }
  | { type: "pong" }
  | { type: "exit"; code: number | null }
  | { type: "error"; message?: string };

/** 正在刷新/卸载页面时断开终端 WebSocket 不发 close，让服务端保留 PTY 以便刷新后重连恢复 */
let unloading = false;
window.addEventListener("beforeunload", () => {
  unloading = true;
});

/** 开着的终端：问一遍连接还通不通（同 socket.ts 的 probe） */
const termProbes = new Set<() => void>();
const TERM_PONG_MS = 5_000;
/** 终端这么久还没连上就不等了；回到前台时，已经连了一会儿的也不等：多半是在后台时发出去的（同 socket.ts） */
const TERM_CONNECT_MS = 10_000;
const TERM_STALE_MS = 1_500;

/** 终端 → 这一页收到了它的第几个字符：断线后接着同一个屏幕（resume）时只要后面的 */
const termSeen = new Map<string, number>();

/** 一个终端：/ws/term 的一条连接，输出是二进制帧，其余一条 JSON 消息一行；支持携带 id 重连并重放屏幕 */
function startWebTerm(
  cwd: string,
  shell: string,
  size: { cols: number; rows: number; id?: string; resume?: boolean },
  on: { data: (d: string) => void; exit: (code: number | null) => void; ready?: (id: string, reattached: boolean) => void; replay?: (data: string) => void; lost?: () => void },
): Promise<TermHandle> {
  return new Promise((resolve, reject) => {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const params: Record<string, string> = { cwd, shell, cols: String(size.cols), rows: String(size.rows), bin: "1" };
    if (size.id) params.id = size.id;
    const seen = size.id && size.resume ? termSeen.get(size.id) : undefined;
    if (seen !== undefined) params.after = String(seen);
    const query = new URLSearchParams(params);
    const ws = new WebSocket(`${proto}://${location.host}/ws/term?${query}`, wsProtocols());
    ws.binaryType = "arraybuffer";
    // ignoreBOM：开头的 U+FEFF 也算一个字符，数目才和那边对得上
    const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
    let id: string | undefined;
    /** 数着收到了多少；at 没给时（旧的 jade --web）不数，下次整个重放 */
    const got = (n: number) => {
      const was = id === undefined ? undefined : termSeen.get(id);
      if (was !== undefined) termSeen.set(id!, was + n);
    };
    /** shell 没了、不要了：不用再记 */
    const forget = () => void (id !== undefined && termSeen.delete(id));
    let state: "connecting" | "open" | "closed" = "connecting";
    const closeWith = (error: string) => {
      if (state !== "connecting") return;
      state = "closed";
      try {
        ws.close();
      } catch {}
      reject(new Error(error));
    };
    let pong: ReturnType<typeof setTimeout> | undefined;
    const began = Date.now();
    const slow = setTimeout(() => ws.readyState === WebSocket.CONNECTING && giveUp(), TERM_CONNECT_MS);
    /** 不等 onclose：断了的连接 close() 之后很久才有 */
    const giveUp = () => {
      dropped();
      ws.close();
    };
    /** 连接没了。以前接上过、不是被别的页面接走的：shell 还在，交给界面再接 */
    const dropped = (taken = false) => {
      clearTimeout(pong);
      clearTimeout(slow);
      termProbes.delete(ask);
      if (state === "closed") return;
      const wasOpen = state === "open";
      state = "closed";
      if (!wasOpen) reject(new Error(net().termClosed));
      else if (on.lost && !taken && !left) on.lost();
      else on.exit(null);
    };
    const ask = () => {
      if (ws.readyState === WebSocket.CONNECTING && Date.now() - began >= TERM_STALE_MS) return giveUp();
      if (pong || ws.readyState !== WebSocket.OPEN) return;
      ws.send('{"type":"ping"}');
      pong = setTimeout(giveUp, TERM_PONG_MS);
    };
    termProbes.add(ask);
    /** 自己关的 */
    let left = false;
    const handle: TermHandle = {
      write: (data) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "data", data }));
      },
      resize: (cols, rows) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "resize", cols, rows }));
      },
      close: () => {
        left = true;
        forget();
        try {
          if (!unloading && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "close" }));
          ws.close();
        } catch {}
      },
    };
    ws.onmessage = (e) => {
      clearTimeout(pong);
      pong = undefined;
      if (typeof e.data !== "string") {
        if (state === "closed") return;
        const text = utf8.decode(e.data as ArrayBuffer);
        got(text.length);
        on.data(text);
        return;
      }
      let msg: TermMsg;
      try {
        msg = JSON.parse(String(e.data)) as TermMsg;
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object" || state === "closed") return;
      if (msg.type === "ready") {
        if (state !== "connecting") return;
        state = "open";
        if (typeof msg.id === "string") {
          id = msg.id;
          if (typeof msg.at === "number") termSeen.set(id, msg.at);
          else forget();
          on.ready?.(id, msg.reattached === true);
        }
        resolve(handle);
      } else if (msg.type === "replay") {
        if (typeof msg.data === "string") {
          got(msg.data.length);
          if (on.replay) on.replay(msg.data);
          else on.data(msg.data);
        }
      } else if (msg.type === "data") {
        if (typeof msg.data === "string") {
          got(msg.data.length);
          on.data(msg.data);
        }
      } else if (msg.type === "exit") {
        if (state !== "open") {
          closeWith(net().termEarly);
          return;
        }
        state = "closed";
        forget();
        on.exit(typeof msg.code === "number" ? msg.code : null);
      } else if (msg.type === "error") {
        closeWith(msg.message || net().termFailed);
      }
    };
    ws.onerror = () => closeWith(net().noConnect);
    // 1000：服务端说别的页面接走了这个 shell（"reattached elsewhere"）
    ws.onclose = (e) => dropped(e.code === 1000);
  });
}

const MEDIA: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

const TERM_END_MS = 10_000;
const ends = termEnds((id) => api("closeTerm", { id }, TERM_END_MS));

const panel: PanelHost = {
  listDir: (cwd, path, checkIgnored) => api("listDir", { cwd, path, checkIgnored }),
  readText: (cwd, path) => api("readText", { cwd, path }),
  async imageUrl(cwd, path) {
    return URL.createObjectURL(await api<Blob>("image", { cwd, path }));
  },
  shells: () => api<{ id: string; label: string }[]>("shells"),
  startTerm: (cwd, shell, size, on) => startWebTerm(cwd, shell, size, on),
  // 刷新页面时不结束（同 TermHandle.close）
  endTerm: (id) => void (unloading || ends.end(id)),
  ...(isRemote ? {} : { previewUrl: (cwd: string, path: string) => api<string>("previewUrl", { cwd, path }) }),
  async remoteImageUrl(url: string) {
    return URL.createObjectURL(await api<Blob>("remoteImage", { url }));
  },
};

const m = messages(
  {
    addFolder: "Add a folder",
    attachFiles: "Attach images or files",
    pluginLoadFailed: (id: string, err: string) => `Plugin ${id} failed to load: ${err}`,
    infoFailed: "Could not reach jade --web; check that jade is running and reload.",
    unauthorized: "Open the address that jade --web printed (the one with ?token=). Each start of jade --web uses a new one.",
    unpaired: "This device was removed on the computer. Reload the page to pair it again.",
  },
  {
    addFolder: "添加文件夹",
    attachFiles: "附加图片或文件",
    pluginLoadFailed: (id, err) => `插件 ${id} 的界面加载失败：${err}`,
    infoFailed: "连不上 jade --web；请确认 jade 正在运行并刷新页面。",
    unauthorized: "请打开 jade --web 打印的网址（带 ?token= 的那个）。每次启动 jade --web 都会换一个。",
    unpaired: "电脑上移除了这台设备。刷新页面可以重新配对。",
  },
);

/** 启动画面最多等这么久：jade 起得慢、起不来时窗口照样能用。要大于下面启动时的请求（STARTUP_API_MS）加上插件加载（每个最多 10 s，模块并行取） */
const SPLASH_MS = 20_000;
/** 启动画面淡入淡出（web.html 的 transition）用多久，稍留一点余地 */
const SPLASH_FADE_MS = 260;
/** 启动时问 jade --web 的几项（info、folders、plugins）各自最多等这么久，一起问 */
const STARTUP_API_MS = 5_000;
/** 设置改了以后攒这么久再交给 jade（和壳） */
const PREFS_SAVE_MS = 400;
let splashGone = false;
/** 启动画面的一份：重启时再放出来（coverForRestart） */
const splashCopy = document.getElementById("splash")?.cloneNode(true) as HTMLElement | undefined;
const hideSplash = () => {
  if (splashGone) return;
  splashGone = true;
  const el = document.getElementById("splash");
  if (!el) return;
  el.classList.add("gone");
  setTimeout(() => el.remove(), 300);
};
setTimeout(hideSplash, SPLASH_MS);
/**
 * 桌面版要停掉 jade（重启、装更新）：先盖上启动画面再停。壳停完 jade 才换到启动页，不盖的话中间露出"jade 断开了"，
 * 盖上后和启动页、下一页的启动画面是同一个样子，一直接着。没停成时揭开
 */
let covering: Promise<void> | undefined;
/** 已经在停了（按住回车会连着触发）：等同一次 */
const coverForRestart = (stop: () => Promise<void>) => (covering ??= coverAndStop(stop).finally(() => (covering = undefined)));
const coverAndStop = async (stop: () => Promise<void>) => {
  const el = splashCopy?.cloneNode(true) as HTMLElement | undefined;
  if (el) {
    document.getElementById("splash")?.remove();
    el.classList.add("gone");
    document.body.append(el);
    // 先按透明的排一次版，下面才有淡入；完全盖住了再停
    void el.offsetWidth;
    el.classList.remove("gone");
    await new Promise((r) => setTimeout(r, SPLASH_FADE_MS));
  }
  try {
    await stop();
  } catch (e) {
    el?.classList.add("gone");
    setTimeout(() => el?.remove(), 300);
    throw e;
  }
};

const pairCode = takePairCode();
/** 网址里要直接打开的插件页（#page=<页的 id>，jade/create 试插件的界面时用）；取出来就从地址栏去掉 */
const startPage = /^#page=([\w.:-]+)$/.exec(location.hash)?.[1];
if (startPage) history.replaceState(history.state, "", `${location.pathname}${location.search}`);
let infoError: string | undefined;
// Storage 是同步的：先取一份，改的时候本地先改、再存到 jade 那边。桌面版的启动页带来了以前存在窗口里的，并进去（只这一次）
const [info, startFolders, savedPrefs, clientPlugins, shellVersion] = await Promise.all([
  api<{ home: string; folder: string | null; version: string | null }>("info", {}, STARTUP_API_MS).catch((e) => {
    infoError = e instanceof Error ? e.message : String(e);
    return { home: "", folder: null, version: null };
  }),
  // 取不到是 undefined：和"一个都没有"分开，免得拿带来的盖掉 jade 那边记的
  api<string[]>("folders", {}, STARTUP_API_MS).catch(() => undefined),
  // 同样：取不到是 undefined，从来没记过是 null（prefs.sync）
  api<Record<string, unknown> | null>("prefs", {}, STARTUP_API_MS).catch(() => undefined),
  api<ClientPluginDescriptor[]>("plugins", {}, STARTUP_API_MS).catch(() => [] as ClientPluginDescriptor[]),
  inShell ? getVersion().catch(() => undefined) : Promise.resolve(undefined),
]);
// 没有令牌或令牌过期（jade --web 重启过）：界面起来了也什么都做不了，直接说怎么办
if (!webToken() || infoError?.startsWith("info: 401")) {
  hideSplash();
  // 远程的设备还没配对，或者配对被撤销了
  if (isRemote) {
    render(() => <Pair code={pairCode} api={api} save={saveToken} done={() => location.reload()} />, document.getElementById("root")!);
    await new Promise<never>(() => {});
  }
  // 桌面版的窗口没有系统标题栏：留一行能拖动、有关闭按钮的，不然关不掉
  render(
    () => (
      <>
        {inShell && (
          <div class="window-bar" data-tauri-drag-region>
            <WindowControls />
          </div>
        )}
        <p class="unauthorized">{m().unauthorized}</p>
      </>
    ),
    document.getElementById("root")!,
  );
  await new Promise<never>(() => {}); // 不再往下起界面
}
let folders = startFolders ?? [];
// 带来的文件夹只并一次，而且要先知道 jade 那边记着哪些（取不到就下次再说）
if (startFolders && carriedFolders.length && localStorage.getItem(FOLDERS_CARRIED) === null) {
  const added = carriedFolders.filter((f) => !folders.includes(f));
  const done = () => localStorage.setItem(FOLDERS_CARRIED, "1");
  if (added.length) {
    folders = [...folders, ...added];
    void api("setFolders", { folders }).then(done, () => {});
  } else done();
}
// 窗口的设置以 jade 那边记的为准（prefs.ts）。改的时候攒一会儿再交（拖侧栏宽度时一直在改），页面关掉时把攒着的交掉
{
  let pending: Record<string, unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = (keepalive = false) => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!pending) return;
    const body = JSON.stringify({ prefs: pending });
    pending = undefined;
    void fetch("/api/setPrefs", { method: "POST", headers: { "Content-Type": "application/json", ...authHeaders() }, body, keepalive }).catch(() => {});
  };
  prefs.sync(savedPrefs, (patch) => {
    pending = { ...pending, ...patch };
    if (!timer) timer = setTimeout(flush, PREFS_SAVE_MS);
  }, isRemote);
  window.addEventListener("pagehide", () => flush(true));
}
// 桌面版：启动页是另一个 origin，读不到这里的设置；交给壳记一份，它下次打开时照着定主题和语言，不闪成别的颜色
if (inShell) {
  let last = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  createRoot(() =>
    createEffect(() => {
      const next = JSON.stringify(prefs.snapshot());
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (next === last) return;
        last = next;
        invoke("remember_prefs", { prefs: next }).catch(() => {});
      }, PREFS_SAVE_MS);
    }),
  );
}

const storage: Storage = {
  folders: () => folders,
  setFolders(next) {
    const was = folders;
    folders = next;
    void api("setFolders", { folders: next, was }).catch(() => {});
  },
};

// 不出现在截图里：只在有 jade 操作电脑时（app.ts 的 window/conceal），且设置里开着
let computerInUse = false;
const protect = () => invoke<void>("plugin:window|set_content_protected", { label: "main", value: computerInUse && prefs.hideFromCapture() });
/** 藏起窗口后再等这么久才让 jade 截图 */
const CONCEAL_SETTLE_MS = 80;

// 只给 WebKit 的样式（styles.css）
document.documentElement.classList.toggle("webkit", isWebKit(navigator.userAgent));

/** 在任何窗口里按住一个键：壳认，经事件告诉这一页。没人听了就叫它别看键盘 */
const holds = new Set<{ key: string; fn: (state: "down" | "up" | "cancel") => void }>();
// 一条做完再发下一条：同时发的几条先后不定，换会话时先关后开，"关"后到就再也按不出来了
let watching: Promise<unknown> = Promise.resolve();
const watchKeys = () => (watching = watching.then(() => invoke<void>("watch_key", { on: holds.size > 0 })).catch(() => {}));
const onHoldKey = (key: string, fn: (state: "down" | "up" | "cancel") => void) => {
  const h = { key, fn };
  holds.add(h);
  if (holds.size === 1) void watchKeys();
  return () => {
    if (holds.delete(h) && !holds.size) void watchKeys();
  };
};
/** 屏幕底部的一行字。也一条做完再发下一条：第一次要建窗口，后发的"收起"先到就再也收不掉了 */
let noting: Promise<unknown> = Promise.resolve();
const screenNote = (text: string | undefined) => void (noting = noting.then(() => invoke<void>("screen_note", { text: text ?? null })).catch(() => {}));
const holdable = inShell && /Windows/.test(navigator.userAgent);
if (holdable) {
  void watchKeys();
  // 上一次的页面没来得及收起的
  screenNote(undefined);
  void listen<{ key: string; state: "down" | "up" | "cancel" }>("hold-key", (e) => {
    for (const h of [...holds]) {
      try {
        if (h.key === e.payload.key) h.fn(e.payload.state);
      } catch (err) {
        console.warn("a hold-key listener failed:", err);
      }
    }
  }).catch(() => {});
}

const client = inShell ? { name: "jade-desktop", version: shellVersion ?? info.version ?? "0" } : { name: "jade-web", version: info.version ?? "0" };
const app = createApp(wsSpawn, {
  // jade --web 重启过：令牌变了，再试也连不上
  refused: async () => {
    const res = await fetch("/api/info", { method: "POST", headers: { "Content-Type": "application/json", ...authHeaders() }, body: "{}", signal: AbortSignal.timeout(INFO_MS) });
    return res.status === 401 ? (isRemote ? m().unpaired : m().unauthorized) : undefined;
  },
  // 手机上切到别的应用、锁屏以后：断了就等回来再连（下面的 check），在后台一直试只是费电。本机的照常，连自己不花什么
  ...(isRemote ? { idle: () => document.visibilityState !== "visible" } : {}),
  storage,
  client,
  ...(isRemote ? {} : { openFile: (cwd: string, path: string) => api<void>("openFile", { cwd, path }) }),
  ...(inShell
    ? {
        conceal: async (hide: boolean) => {
          computerInUse = hide;
          await protect();
          // 系统合成下一帧之后才真的不出现在截图里
          if (hide && prefs.hideFromCapture()) await new Promise((r) => setTimeout(r, CONCEAL_SETTLE_MS));
        },
        restartJade: () => coverForRestart(() => invoke<void>("web_restart")),
      }
    : {}),
  ...(holdable ? { onHoldKey, screenNote } : {}),
});

/** 读一张附件图片（选的、拖进来的，绝对路径）：jade 那边检查类型和大小，原样给字节 */
async function readImage(path: string) {
  const blob = await api<Blob>("image", { path });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const mediaType = MEDIA[path.split(".").at(-1)!.toLowerCase()] ?? blob.type;
  const name = path.split(/[\\/]/).at(-1)!;
  return { data: base64(bytes), mediaType, name, url: URL.createObjectURL(new Blob([bytes], { type: mediaType })) };
}

const shellFiles: Files = {
  async pick() {
    const picked = await open({ multiple: true, title: m().attachFiles });
    return Array.isArray(picked) ? picked : typeof picked === "string" ? [picked] : [];
  },
  readImage,
  onDrop(handler) {
    let off: (() => void) | undefined;
    let gone = false;
    // 拖进窗口的文件：Tauri 的 drag-drop 事件
    void listen<{ paths: string[] }>("tauri://drag-drop", (e) => {
      if (e.payload.paths.length) handler(e.payload.paths);
    }).then(
      (f) => (gone ? f() : (off = f)),
      () => {},
    );
    return () => {
      gone = true;
      off?.();
    };
  },
};

const updates: Updates | undefined = shellVersion
  ? {
      version: shellVersion,
      check: (force, channel) => checkForUpdate({ current: shellVersion, ...(channel ? { channel } : {}), ...(force ? { force } : {}) }),
      lastChecked: (channel) => checkedAt(globalThis.localStorage, channel),
      pending: () => invoke<string | null>("update_pending"),
      open: (url) => invoke<void>("open_url", { url }),
      download(v, onProgress) {
        const progress = new Channel<{ downloaded: number; total?: number | null }>();
        progress.onmessage = (p) => onProgress?.(p.total ? Math.min(1, p.downloaded / p.total) : undefined);
        return invoke<void>("update_download", { version: v, onProgress: progress });
      },
      install: () => coverForRestart(() => invoke<void>("update_install")),
    }
  : undefined;

const openInBrowser = async (url: string) => {
  window.open(url, "_blank", "noopener,noreferrer");
};

const remote: RemoteHost = {
  status: () => api("remote"),
  setLan: (on, iface) => api("remoteLan", { on, ...(iface ? { iface } : {}) }),
  newCode: (lan) => api("remoteCode", { lan }),
  cancelCode: () => api("remoteCancelCode"),
  decide: (id, approve) => api("remoteDecide", { id, approve }),
  revoke: (id) => api("remoteRevoke", { id }),
};

/** 在选文件夹（Folders.tsx）；从上次加的那个旁边开始 */
const [picking, setPicking] = createSignal<{ done: (path?: string) => void }>();
const beside = () => folders.at(-1)?.replace(/[\\/]+$/, "").match(/^(.*[\\/])[^\\/]+$/)?.[1];

/** 这个页面的入口脚本；开发服务器的页面没有（不查） */
const ownEntry = entryOf([...document.scripts].map((s) => s.outerHTML).join(""));
/** 窗口是旧的：首页换了入口；桌面版重启时连 jade --web 一起换，所以它的版本变了也算（浏览器里重新加载换不掉它） */
const stale = async () => {
  const page = await fetch("/", { cache: "no-store" });
  const entry = page.ok ? entryOf(await page.text()) : undefined;
  if (entry !== undefined && entry !== ownEntry) return true;
  if (!inShell) return false;
  const i = await api<{ version: string | null; installed?: string | null }>("info", {}, STARTUP_API_MS);
  return !!i.installed && !!i.version && i.installed !== i.version;
};

const host: Host = inShell
  ? {
      ...(ownEntry ? { stale } : {}),
      ...(updates ? { updates } : {}),
      openUrl: (url) => invoke<void>("open_url", { url }),
      openLink: (url) => invoke<void>("open_link", { url }),
      async pickFolder() {
        const dir = await open({ directory: true, multiple: false, title: m().addFolder });
        return typeof dir === "string" ? dir : undefined;
      },
      openFile: (cwd, path) => api<void>("openFile", { cwd, path }),
      panel,
      files: shellFiles,
      remote,
      canConceal: true,
    }
  : {
      ...(ownEntry ? { stale } : {}),
      pickFolder: () => new Promise((done) => setPicking({ done })),
      ...(isRemote ? {} : { openFile: (cwd: string, path: string) => api<void>("openFile", { cwd, path }), remote }),
      panel,
      files: { pick: pickFiles, upload },
      openUrl: openInBrowser,
      openLink: openInBrowser,
      windowControls: false,
    };

// 这个标签页上次看着的对话（resume.ts）：先取出来，下面的 effect 会改它。启动时给了文件夹也照样：新开的标签页没有它
const place = inShell || !info.home ? undefined : savedPlace();
// 起 jade、接回对话不等插件的界面加载：在手机上两件事各要好几个来回
const booting = info.home ? app.boot(info.folder ?? undefined, info.home) : undefined;
// boot 里同步地列好了文件夹；上次的对话在哪个工作区就连哪个，不等第一个文件夹的
const reopening = place && app.state.workspaces[place.ws] ? app.openSession(place.ws, place.session) : undefined;

// 插件的浏览器一半在 Shell 起来之前加载（docs/design/web.md 6.1）：一个插件抛错/超时只跳过它，界面照常
const { failed: failedClientPlugins } = await loadClientPlugins(clientPlugins);

render(
  () => (
    <>
      <Shell app={app} host={host} />
      <Show when={picking()}>
        {(p) => (
          <Folders
            start={beside()}
            browse={(path) => api("browse", path === undefined ? {} : { path })}
            done={(path) => {
              const { done } = p();
              setPicking(undefined);
              done(path);
            }}
          />
        )}
      </Show>
    </>
  ),
  document.getElementById("root")!,
);
for (const f of failedClientPlugins) app.toast(m().pluginLoadFailed(f.id, f.error), "warning");
if (infoError) app.toast(`${m().infoFailed} (${infoError})`, "error");

if (inShell) {
  // 上一页可能在操作电脑的中途刷新或停掉，窗口还藏着：先放出来
  void protect().catch(() => {});
  // 操作电脑的中途改了设置：马上照着改
  createRoot(() => createEffect(on(prefs.hideFromCapture, () => void protect().catch(() => {}), { defer: true })));
}

if (booting) {
  void booting.finally(() => {
    const rememberPlace = () =>
      createRoot(() =>
        createEffect(() => {
          const s = app.state.current ? app.state.sessions[app.state.current] : undefined;
          // 还没说过话的不记：重新加载时它已经没了
          if (!s) savePlace(undefined);
          else if (!s.watch && !s.loading && s.items.length) savePlace({ ws: s.ws, session: s.id });
        }),
      );
    createRoot((dispose) =>
      createEffect(() => {
        if (app.state.listing) return;
        dispose();
        untrack(() => {
          hideSplash();
          // 工作区只从会话索引来的（不是加过的文件夹）：列表到了才认识它。那里的会话都删掉了的就不认识了
          if (startPage && slots.page(startPage)) app.showPage(startPage);
          else if (startPage && slots.page(startPage, "settings")) app.openSettings(startPage);
          else if (place && !reopening && app.state.workspaces[place.ws] && !app.state.current && !app.state.page) void app.openSession(place.ws, place.session);
          // 回到原处之后才开始记，不然先被"什么都没开"盖掉
          if (!inShell) rememberPlace();
        });
      }),
    );
  });
} else {
  hideSplash();
}
// 回到前台、网络回来：正在重连的马上再试，看上去还开着的问一下通不通
const probeAll = () => {
  probe();
  for (const p of [...termProbes]) p();
  ends.flush();
};
const check = () => {
  if (document.visibilityState !== "visible") return;
  app.wake();
  probeAll();
};
document.addEventListener("visibilitychange", check);
window.addEventListener("online", check);
window.addEventListener("pageshow", check);
setInterval(() => {
  if (document.visibilityState === "visible") probeAll();
}, PING_EVERY_MS);
window.addEventListener("beforeunload", () => app.shutdown());
