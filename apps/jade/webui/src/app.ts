// 外壳的控制器。一个窗口管全部工作区（desktop.md 2.2）：每个有会话开着的工作区一个 jade 进程，要用时才起，
// 没有会话开着、也没在跑的工作区过 idleMs 结束它的进程。侧栏的列表来自任意一个 jade 的 workspaces/list（全局的会话索引），
// 加上用户自己加的文件夹（storage 记着）。状态在 Solid 的 store 里；jade 的通知经 store.ts 的 apply 落进去，
// ui/select、ui/input 变成对话框，等用户回答。界面只调这里的方法。

import type { RpcHandler } from "@uncarved/jade-api/rpc";
import { batch, createSignal } from "solid-js";
import { createStore, produce, unwrap } from "solid-js/store";
import { appendDraft, composed } from "./drafts.ts";
import { savedUnread, saveUnread } from "./resume.ts";
import { messages } from "./i18n.ts";
import { Connection, Lost, type Spawn } from "./jade.ts";
import { type AskParams, type CardBlock, digest, type FileChange, type InitializeResult, type InputParams, type Item, type Opened, PROTOCOL, type Same, type SelectParams, type SessionSummary, type Text } from "./protocol.ts";
import { linkPath, panel } from "./panel.ts";
import { prefs } from "./prefs.ts";
import { slots } from "./slots.ts";
import { type AppState, apply, type CommandInfo, type CompletionInfo, type Confirm, dropSession, emptyApp, emptySession, emptyWorkspace, finishedUnseen, isNote, keyOf, lastTurn, putPage, refreshPage, sendingOf, resetLive, type SettingsPage, type Toast, type Phase, viewed } from "./store.ts";

const m = messages(
  {
    delete: "Delete",
    cancel: "Cancel",
    exited: (code: number | null) => `jade exited${code === null ? "" : ` with code ${code}`}.`,
    protocolMismatch: (jade: string, theirs: number, ours: number) => `This jade (${jade}) speaks protocol ${theirs}; this app speaks ${ours}. Update ${theirs > ours ? "the app" : "jade"}.`,
    notRunning: "jade is not running",
    notSent: "the message could not be sent to this session",
    outsideFolder: (path: string) => `${path} is not in this session's folder, so it cannot be previewed here.`,
    keptOne: "This session is open in another jade, so it was not deleted. Close it there first.",
    keptMany: (n: number) => `${n} sessions are open in another jade and were not deleted. Close them there first.`,
    thisSession: "this session",
    deleteSession: "Delete this session?",
    deleteSessionDetail: "The conversation is deleted for good, with its sub-agents' conversations and the files uploaded to it. Files it changed stay as they are.",
    restartBusy: "Restart this workspace now?",
    restartAllBusy: "Restart Jade now?",
    restartAllBusyDetail: "A reply or a background job is still running, here or on another device. Restarting Jade stops it and restarts every workspace.",
    restartBusyDetail: "A reply or a background job is still running in this workspace, here or on another device. Restarting stops it; the conversations reopen afterwards.",
    restart: "Restart",
    deleteFolderSessions: (n: number) => `Its ${n === 1 ? "session is" : `${n} sessions are`} deleted for good, with the files uploaded to them. The folder and its files are not touched.`,
    deleteFolderCounting: "Counting its sessions… The folder and its files are not touched.",
    deleteFolderEmpty: "It has no sessions; it is only removed from the sidebar. The folder and its files are not touched.",
    deleteFolder: "Remove this folder from Jade?",
    installed: "jade is installed.",
    installedNotFound: "npm says jade is installed, but it is still not found. Check that npm's global folder is on PATH, then Check again.",
    pluginsAbort: "The plugins changed since this session was last used, and it cannot continue with them.",
    pluginsAsk: "The plugins changed since this session was last used. Continue with the current plugins?",
    continue: "Continue",
    notNow: "Not now",
    subAgent: "Sub-agent",
    earlierGone: "The earlier content of this file is not kept.",
    reconnecting: "Not connected to jade right now. It reconnects by itself; try again in a moment.",
    maybeNotSent: "The connection was lost while sending. Check the conversation to see whether the message arrived before sending it again.",
    notReopened: (title: string, why: string) => `"${title}" could not be reopened after reconnecting: ${why}`,
  },
  {
    delete: "删除",
    cancel: "取消",
    exited: (code) => `jade 退出了${code === null ? "" : `，退出码 ${code}`}。`,
    protocolMismatch: (jade, theirs, ours) => `这个 jade（${jade}）用的是第 ${theirs} 版协议，这个应用用的是第 ${ours} 版。请更新${theirs > ours ? "应用" : " jade"}。`,
    notRunning: "jade 没有在运行",
    notSent: "消息发不到这个会话",
    outsideFolder: (path) => `${path} 不在这个会话的文件夹里，不能在这里预览。`,
    keptOne: "这个会话在另一个 jade 里开着，没有删除。先在那边关掉它。",
    keptMany: (n) => `${n} 个会话在另一个 jade 里开着，没有删除。先在那边关掉它们。`,
    thisSession: "这个会话",
    deleteSession: "删除这个会话？",
    deleteSessionDetail: "这段对话会被永久删除，连同它的子 Agent 的对话和上传到里面的文件。它改过的文件保持原样。",
    restartBusy: "现在重启这个工作区？",
    restartAllBusy: "现在重启 Jade？",
    restartAllBusyDetail: "这里或别的设备上还有回复或后台任务在运行。重启 Jade 会把它停掉，所有工作区都会重启。",
    restartBusyDetail: "这里或别的设备上，这个工作区还有回复或后台任务在运行，重启会把它停掉；对话之后会重新打开。",
    restart: "重启",
    deleteFolderSessions: (n) => `它的 ${n} 个会话会被永久删除，连同上传到里面的文件。文件夹和里面的文件不会动。`,
    deleteFolderCounting: "正在数它有几个会话……文件夹和里面的文件不会动。",
    deleteFolderEmpty: "它没有会话，只是从侧栏里拿掉。文件夹和里面的文件不会动。",
    deleteFolder: "从 Jade 里移除这个文件夹？",
    installed: "jade 装好了。",
    installedNotFound: "npm 说装好了，但还是找不到 jade。看看 npm 的全局目录在不在 PATH 里，然后点“重新检查”。",
    pluginsAbort: "上次用这个会话之后插件变了，它没法用现在的插件继续。",
    pluginsAsk: "上次用这个会话之后插件变了。要用现在的插件继续吗？",
    continue: "继续",
    notNow: "先不",
    subAgent: "子 Agent",
    earlierGone: "这个文件之前的内容没有保存。",
    reconnecting: "现在没连上 jade，正在自动重连，稍后再试。",
    maybeNotSent: "发送时连接断了。先看看对话里有没有这条消息，再决定要不要重发。",
    notReopened: (title, why) => `重连后打不开“${title}”：${why}`,
  },
);

/** 打开会话、往上翻时一次取这么多项 */
const PAGE = 60;
/** 输入框变了多久之后告诉 jade（desktop.md 5.2：节流 200 ms） */
const DRAFT_MS = 200;
/** 侧栏每个工作区先列这么多个会话，点一次"更多"再多这么多 */
const LISTED = 10;
/** 重启工作区时最多等旧的 jade 退出这么久（Tauri 那边关掉 stdin 5 s 后结束它），过了照样起新的 */
const EXIT_WAIT_MS = 8000;
/** 断线后马上重连一次，还不行就隔 1、2、4……秒再试，最多隔这么久 */
const RETRY_MS = 1000;
const RETRY_MAX_MS = 30_000;
/**
 * 窗口还不认识的会话的通知（desktop.md 3：可能比 session/open 的回复、session/replaced 先到）先收着，会话建好时补上。
 * 每个会话最多收这么多条，从第一条起最多收这么久（AppOptions.earlyMs）
 */
const EARLY_MAX = 500;
const EARLY_MS = 60_000;
/**
 * 属于一个会话、要先收着的通知。notify、notice 也收着：会话打开时插件发的（"loaded instructions"）在会话建好后是对话里的一行，
 * 不弹提示；会话没建成（中途关掉、换掉、jade 没了）时丢掉；一直没出现的会话的，到时照旧当提示显示，不丢。
 * job 不收着：按工作区记，带着 session，状态栏按 session 找，会话后来才建好也找得到
 */
const SESSION_NOTICES = new Set(["item/add", "item/update", "delta", "progress", "command/progress", "session/phase", "status", "panel", "session/attention", "draft/set", "draft/insert", "draft/hint", "notify", "notice"]);
/** 收着的会话一直没出现时，到时仍要显示的：提示 */
const TOASTS = new Set(["notify", "notice"]);

/** 外壳自己记的东西：用户加的文件夹 */
export interface Storage {
  folders(): string[];
  setFolders(folders: string[]): void;
}

export interface AppOptions {
  client?: { name: string; version: string };
  /** 工作区没有会话开着、也没在跑多久之后结束它的 jade（默认 10 分钟） */
  idleMs?: number;
  /** 还不认识的会话的通知最多收着多久（默认 60 s，测试用得短） */
  earlyMs?: number;
  storage?: Storage;
  /** 重连不上时问一次：再试也没用（jade --web 重启过，令牌变了）就给出原因，否则 undefined */
  refused?: () => Promise<string | undefined>;
  /** 现在别重连（手机上的页面在后台：没人看，一直试只是费电）；回到前台时要叫 wake */
  idle?: () => boolean;
  /** 重连的第一次间隔（默认 1 s，测试用得短） */
  retryMs?: number;
  /**
   * 窗口不出现在截图里（true）或恢复（false）：有 jade 在操作电脑（window/conceal）时才藏。
   * resolve 时已经生效；不给时（测试）什么也不做
   */
  conceal?: (on: boolean) => Promise<void>;
  /** 找 jade、装 jade（窗口里是 Rust 那边的 jade_status、jade_install）。不给时（测试）不查，当 jade 在 */
  setup?: JadeSetup;
  /** 重启 jade --web 本身（桌面版的壳停掉它、回启动页再起）：装好 jade 的新版本后窗口也用上它。浏览器里、测试里没有 */
  restartJade?: () => Promise<void>;
  /** 用系统的默认程序打开工作区里的一个文件（插件的 WebContext.openWithDefault）。测试里没有 */
  openFile?: (cwd: string, path: string) => Promise<void>;
  /** 见 WebContext.onHoldKey、screenNote：桌面版的壳做，浏览器里、测试里没有 */
  onHoldKey?: (key: string, fn: (state: "down" | "up" | "cancel") => void) => () => void;
  screenNote?: (text: string | undefined) => void;
}

/** 找到的 jade、node（node --version）、npm 的路径；没有的是 null */
export interface JadeStatus {
  jade: string | null;
  node: string | null;
  npm: string | null;
}

export interface JadeSetup {
  /** refresh：先重新算 PATH（用户刚在别处装了 Node、jade） */
  status(refresh: boolean): Promise<JadeStatus>;
  /** npm install -g @uncarved/jade：每行输出交给 line，resolve 它的退出码 */
  install(line: (line: string) => void): Promise<number | null>;
}

/** 装 jade 的页留着 npm 输出的这么多行 */
const SETUP_LOG = 200;

export type App = ReturnType<typeof createApp>;

/** 输入框里的图片（session/submit 的 images）：data 是 base64，url 是给缩略图用的 */
export interface Attachment {
  data: string;
  mediaType: string;
  name: string;
  url: string;
}

/** 一条消息最多发这么多次：每次都断在中间的（网太差，图片传不完）不一直重来 */
const SENDS = 3;

export function createApp(spawn: Spawn, options: AppOptions = {}) {
  const client = options.client ?? { name: "jade-desktop", version: "0.1.0" };
  const idleMs = options.idleMs ?? 10 * 60 * 1000;
  const storage = options.storage;
  const [state, setState] = createStore<AppState>({ ...emptyApp(), unread: Object.fromEntries(savedUnread().map((id) => [id, true as const])) });
  let unreadSaved = Object.keys(state.unread).join();
  const update = (fn: (a: AppState) => void) => {
    setState(
      produce((a) => {
        fn(a);
        // 看着的就是看过了：换会话的地方很多，在这里一处管
        const now = viewed(a);
        if (now && a.unread[now]) delete a.unread[now];
      }),
    );
    // 会话关掉、换掉的地方也很多：关于它的问题当取消，不然它不属于开着的会话了，会盖在整个窗口上
    for (const [key, session] of askedOf) if (!unwrap(state).sessions[session]) answers.get(key)?.();
    const ids = Object.keys(unwrap(state).unread);
    if (ids.join() === unreadSaved) return;
    unreadSaved = ids.join();
    saveUnread(ids);
  };
  /** 工作区的键 → 它的 jade（握手完才放进来） */
  const conns = new Map<string, Connection>();
  /** conns 变化时加一：settingsWs() 读它，响应式地跟着连接起停变 */
  const [connsVer, setConnsVer] = createSignal(0);
  const bumpConns = () => setConnsVer((n) => n + 1);
  /** 正在起的：同一个工作区同时要用时等同一个 */
  const starting = new Map<string, Promise<Connection | undefined>>();
  /** 每个 jade 进程（起它时的那个对象）现在有几个 use_computer 在操作屏幕：有一个以上时窗口不出现在截图里 */
  const concealing = new Map<object, number>();
  /** 改动 concealing 后：从没有变成有、从有变成没有时告诉窗口 */
  let concealed = false;
  /** 一次一个排着做：第二个要藏的请求也等到第一个真的藏好了才回答 */
  let conceal = Promise.resolve();
  const syncConceal = () =>
    (conceal = conceal.then(async () => {
      const want = [...concealing.values()].some((n) => n > 0);
      if (want === concealed) return;
      concealed = want;
      await options.conceal?.(want).catch(() => {});
    }));
  /** 正在重连的工作区（recover）。wake：别等了，马上再试；closed：断着的时候关掉的会话，连上后告诉 jade */
  const recovering = new Map<string, { done: Promise<void>; wake: () => void; closed: string[]; unwatched: string[] }>();
  /** 工作区闲下来的时间：到 idleMs 就结束它的 jade */
  const idleSince = new Map<string, number>();
  /** 对话框的 key → 回答它 */
  const answers = new Map<number, (value?: string | string[]) => void>();
  /** 外壳自己问的、关于某个会话的（localSelect）：key → 会话。没有 jade 来撤回，会话没了要自己收 */
  const askedOf = new Map<number, string>();
  let dialogKey = 0;
  let toastKey = 1_000_000;
  /** 侧栏里点过"更多"的工作区要列多少个会话（工作区键 → 数目）；别的列 LISTED 个 */
  const listed = new Map<string, number>();
  /** 还不认识的会话的通知：会话 id → 按到达顺序，和到时（earlyMs）放掉它们的定时器 */
  const early = new Map<string, { list: { ws: string; method: string; params: unknown }[]; timer: ReturnType<typeof setTimeout> }>();
  const earlyMs = options.earlyMs ?? EARLY_MS;
  /** 每个工作区还没回来的请求数（plugins/run、update/install 这些可能很久）：有的话不算闲着 */
  const inflight = new Map<string, number>();
  /**
   * 正在恢复的会话（session/open { resume } 还没回来）：中途关掉的标上 cancelled，回复到了就关掉它；
   * 再点开同一个会话时等前一次关好了再开
   */
  const opening = new Map<string, { cancelled: boolean; done: Promise<void> }>();
  /** 正在 watch 的子会话（session/watch 还没回来）：id → 这一次的标记，中途离开的删掉 */
  const watching = new Map<string, object>();
  /** 每个连接的进程标记（handler 的 proc） */
  const procOf = new WeakMap<Connection, object>();
  /**
   * 我们让它退出了的 jade（停掉、重启）：它退出之前还会发通知（关会话时的 job/remove、提示……），不再认。
   * 不然它的 job/add、job/remove 落在同一个工作区键下，和已经起来的新进程的 job 1 混在一起（forgetWs 收掉的又回来）
   */
  const retired = new WeakSet<object>();
  const retire = (c: Connection, restart = false) => {
    const proc = procOf.get(c);
    if (proc) retired.add(proc);
    c.close(restart);
  };

  /** 收着一条还不认识的会话的通知 */
  const hold = (id: string, ws: string, method: string, params: unknown) => {
    let held = early.get(id);
    if (!held) early.set(id, (held = { list: [], timer: setTimeout(() => expire(id), earlyMs) }));
    if (held.list.length < EARLY_MAX) held.list.push({ ws, method, params });
  };
  /** 不再收着这个会话的通知（会话关掉、换掉、没建成）：返回收着的 */
  const unhold = (id: string) => {
    const held = early.get(id);
    if (!held) return [];
    clearTimeout(held.timer);
    early.delete(id);
    return held.list;
  };
  /** 会话建好了：补上先到的通知 */
  const flushEarly = (id: string) => {
    const list = unhold(id);
    if (list.length) update((a) => void list.forEach((n) => apply(a, n.ws, n.method, n.params)));
  };
  /** 收够了时间，会话还没出现（不是窗口开的会话）：别的丢掉，提示照旧显示（store 里不认识的会话的提示是提示） */
  const expire = (id: string) => {
    const list = unhold(id).filter((n) => TOASTS.has(n.method));
    if (list.length) update((a) => void list.forEach((n) => apply(a, n.ws, n.method, n.params)));
  };
  /** 一个工作区的 jade 没了（退出、被停掉）：它的 job 去掉，等着回答的对话框（外壳自己问的也算）当取消，先收着的通知丢掉 */
  const forgetWs = (ws: string) => {
    for (const d of state.dialogs.filter((x) => x.ws === ws)) answers.get(d.key)?.();
    update((a) => {
      a.dialogs = a.dialogs.filter((d) => d.ws !== ws);
      for (const [key, job] of Object.entries(a.jobs)) if (job.ws === ws) delete a.jobs[key];
    });
    for (const [id, held] of early) if (held.list.every((n) => n.ws === ws)) unhold(id);
  };

  const toast = (message: string, level = "error", link?: Toast["link"]) => update((a) => void a.toasts.push({ key: ++toastKey, message, level, ...(link ? { link } : {}) }));
  const failed = (e: unknown) => toast(e instanceof Error ? e.message : String(e));
  const wsOf = (session: string) => state.sessions[session]?.ws;

  /** 一个工作区的 jade 发来的请求和通知 */
  const handler =
    (ws: string, proc: object = {}): RpcHandler =>
    (method, params, signal) => {
      // jade 要操作电脑：等窗口不出现在截图里了再回答；on: false 是它用完了
      if (method === "window/conceal") {
        const on = (params as { on?: unknown }).on === true;
        const n = Math.max(0, (concealing.get(proc) ?? 0) + (on ? 1 : -1));
        if (n) concealing.set(proc, n);
        else concealing.delete(proc);
        return syncConceal().then(() => ({}));
      }
      // 让它退出了的 jade：通知不再认，它的提问当取消
      if (retired.has(proc)) return undefined;
      if (method === "ui/select" || method === "ui/input") {
        const p = params as SelectParams & InputParams;
        return ask(ws, method === "ui/select" ? "select" : "input", p, signal).then((value) => (value === undefined ? {} : { value }));
      }
      // ask_user 的几个问题：显示在那个会话的输入框的位置，一起回答
      if (method === "ui/ask") {
        const p = params as AskParams;
        if (!Array.isArray(p?.questions) || !p.questions.length) return Promise.resolve({});
        return new Promise((resolve) => {
          const key = ++dialogKey;
          const finish = (value?: string | string[]) => {
            if (!answers.delete(key)) return;
            update((a) => void (a.dialogs = a.dialogs.filter((d) => d.key !== key)));
            resolve(Array.isArray(value) ? { answers: value } : {});
          };
          answers.set(key, finish);
          update((a) => void a.dialogs.push({ key, ws, session: p.session, kind: "ask", params: p }));
          signal?.addEventListener("abort", () => finish(), { once: true });
        });
      }
      if (method === "copy") {
        void navigator.clipboard?.writeText((params as { text: string }).text).catch(() => {});
        return undefined;
      }
      // 插件的服务推送的事件（plugin/subscribe 订的）：交给这个工作区里订了它的浏览器一半
      if (method === "plugin/event") {
        const p = params as { plugin?: unknown; service?: unknown; data?: unknown };
        if (typeof p.plugin === "string" && typeof p.service === "string") {
          for (const fn of [...(pluginListeners.get(ws)?.get(`${p.plugin}\0${p.service}`) ?? [])]) fn(p.data);
        }
        return undefined;
      }
      // 会话进了索引、改了名、模型起了名（索引是全局的，哪个 jade 发的都一样）：侧栏重新取
      if (method === "sessions/changed") {
        soonRefresh();
        return undefined;
      }
      // 各台设备上开着的会话（jade --web 自己发的，plugins/webui/server.ts）
      if (method === "sessions/open") {
        const { sessions } = params as { sessions: { session: string; cwd: string; phase: Phase; title?: string; jobs?: true }[] };
        batch(() => {
          for (const x of sessions) if (x.title) ensureWorkspace(x.cwd, false);
          update((a) => void (a.live = Object.fromEntries(sessions.map((x) => [x.session, { ws: keyOf(x.cwd), phase: x.phase, ...(x.title ? { title: x.title } : {}), ...(x.jobs ? { jobs: x.jobs } : {}) }]))));
        });
        return undefined;
      }
      const sid = (params as { session?: unknown } | undefined)?.session;
      if (typeof sid === "string" && SESSION_NOTICES.has(method) && !state.sessions[sid]) {
        hold(sid, ws, method, params);
        return undefined;
      }
      if (method === "session/replaced") {
        const p = params as { session: string; next: Opened };
        unhold(p.session);
        update((a) => apply(a, ws, method, params));
        void replaced(ws, p.next);
        return undefined;
      }
      if (method === "session/closed") unhold((params as { session: string }).session);
      update((a) => apply(a, ws, method, params));
      // 一轮结束：侧栏的标题、顺序可能变了；改了文件（或没法知道改没改）时右栏的文件树和预览重读
      if (method === "item/add" && (params as { item: Item }).item.kind === "turn") {
        void refreshList();
        const turn = (params as { item: Item & { kind: "turn" } }).item;
        if (turn.changes?.length || turn.untracked) panel.touch(ws);
      }
      return undefined;
    };

  /** 显示一个对话框，等用户回答（取消时 undefined）；signal 中止时收起 */
  function ask(ws: string, kind: "select" | "input", p: SelectParams & InputParams, signal?: AbortSignal, confirm?: Confirm): Promise<string | undefined> {
    return new Promise((resolve) => {
      const key = ++dialogKey;
      const finish = (value?: string | string[]) => {
        if (!answers.delete(key)) return;
        update((a) => void (a.dialogs = a.dialogs.filter((d) => d.key !== key)));
        resolve(typeof value === "string" ? value : undefined);
      };
      answers.set(key, finish);
      const base = { key, ws, session: p.session, ...(confirm ? { confirm } : {}) };
      update((a) => void a.dialogs.push(kind === "select" ? { ...base, kind: "select", params: p } : { ...base, kind: "input", params: p }));
      // jade 撤回了（别处先回答了、这一轮被中止）：收起对话框
      signal?.addEventListener("abort", () => finish(), { once: true });
    });
  }

  /** 删除之前问一下：选了 Delete 才是 true；默认选中的是 Cancel，直接回车不会删 */
  const confirmDelete = async (ws: string, title: string, subject: string, detail: string, pending = false) =>
    (await ask(ws, "select", { title, detail, options: [{ label: m().delete, value: "delete" }, { label: m().cancel, value: "cancel", current: true }] } as SelectParams & InputParams, undefined, { subject, ...(pending ? { pending } : {}) })) === "delete";

  /** 加一个工作区（还没有的话） */
  const ensureWorkspace = (cwd: string, pinned: boolean): string => {
    const key = keyOf(cwd);
    update((a) => {
      const w = a.workspaces[key];
      if (!w) a.workspaces[key] = emptyWorkspace(cwd, pinned);
      else if (pinned && !w.pinned) {
        w.pinned = true;
        w.cwd = cwd;
      }
    });
    return key;
  };

  /** 工作区的 jade：没起就起，握手。起不来时 undefined（原因记在工作区上） */
  function connect(ws: string): Promise<Connection | undefined> {
    const again = recovering.get(ws);
    if (again) return again.done.then(() => conns.get(ws));
    const have = conns.get(ws);
    if (have) return Promise.resolve(have);
    let p = starting.get(ws);
    if (p) return p;
    p = start(ws).finally(() => {
      starting.delete(ws);
      forgetLive();
    });
    starting.set(ws, p);
    return p;
  }

  /** 一个连接都没有了：各台设备上开着的会话（live）不会再有人告诉这里，不留着旧的 */
  const forgetLive = () => {
    if (!conns.size && !starting.size && !recovering.size && Object.keys(state.live).length) update((a) => void (a.live = {}));
  };

  /** 工作区的 jade 没了（退出、再也连不上）：它的会话都没了 */
  const gone = (ws: string, why: string) =>
    update((a) => {
      for (const s of Object.values(a.sessions)) if (s.ws === ws) delete a.sessions[s.id];
      if (a.current && !a.sessions[a.current]) a.current = undefined;
      if (a.review && !a.sessions[a.review.session]) a.review = undefined;
      const w = a.workspaces[ws]!;
      w.process = "failed";
      w.failure = why;
    });

  /** again：断线后重连，界面照旧，不成时抛错（recover 决定怎么办） */
  async function start(ws: string, again = false): Promise<Connection | undefined> {
    const cwd = state.workspaces[ws]?.cwd;
    // 已经从侧栏去掉了
    if (cwd === undefined) return undefined;
    const before = state.workspaces[ws]!.info?.hub;
    if (!again)
      update((a) => {
        const w = a.workspaces[ws]!;
        w.process = "starting";
        w.failure = undefined;
      });
    const fail = (why: unknown) => {
      if (again) throw why instanceof Error ? why : new Error(String(why));
      update((a) => {
        const w = a.workspaces[ws];
        if (!w) return;
        w.process = "failed";
        w.failure = why instanceof Error ? why.message : String(why);
      });
      return undefined;
    };
    let c: Connection;
    const proc = {};
    try {
      c = await Connection.start(spawn, cwd, handler(ws, proc));
      procOf.set(c, proc);
    } catch (e) {
      // 多半是找不到 jade（被卸载了之类）：是的话中间换成装 jade 的页
      if (options.setup && !state.setup) void findJade(false);
      return fail(e);
    }
    void c.exited.then(({ code, stderr, lost }) => {
      // 退出了的 jade 不再操作电脑：它没说用完的也算用完
      if (concealing.delete(proc)) void syncConceal();
      if (conns.get(ws) !== c) return;
      conns.delete(ws);
      bumpConns();
      idleSince.delete(ws);
      forgetWs(ws);
      // 只是连接断了：jade 还在，会话留着，重连（正在重连时又断的，recover 自己接着试）
      if (lost) {
        if (!recovering.has(ws)) void recover(ws);
        return;
      }
      // 不是我们让它退的
      endRecovery(ws);
      gone(ws, `${m().exited(code)}${stderr ? `\n\n${stderr}` : ""}`);
      forgetLive();
    });
    let info: InitializeResult;
    try {
      // features：外壳认识的可选请求，jade 据此决定用不用它们
      info = (await c.request("initialize", { protocol: PROTOCOL, client, features: ["ui/ask"] })) as InitializeResult;
      if (info.protocol !== PROTOCOL) {
        c.close();
        return fail(m().protocolMismatch(info.jade, info.protocol, PROTOCOL));
      }
      // 等的时候文件夹从侧栏去掉了：不要它了
      if (!state.workspaces[ws]) {
        c.close();
        return undefined;
      }
      update((a) => void Object.assign(a.workspaces[ws]!, { process: "ready", info }));
      conns.set(ws, c);
      resubscribe(ws, c, info);
      bumpConns();
    } catch (e) {
      c.close();
      return fail(e);
    }
    // 重连的由 reopen 最后取
    if (!again) void refreshList();
    // 接回同一个 jade 进程：命令这些还是原来那份
    const w = state.workspaces[ws]!;
    const had = w.commands && (w.completions || !info.services.completions) && (w.keys || !info.services.keys);
    if (!again || !before || before !== info.hub || !had) void extras(ws, c, info);
    return c;
  }

  /**
   * 窗口里有自己界面的内置命令：输入框的 / 列表里不列，打出来照样能用。
   * 侧栏、新会话和改名（resume、clear、rename）、回复上的复制按钮（copy）、标题栏的后台任务（shells）。
   * 插件页、插件控件替代的命令（model、mode、plugins、suggest、computer、search、schedule、cost……）由各插件自己的
   * page.commands、composer.commands、status.commands 或命令的 page 声明（slots.replacesCommand）。
   */
  const WINDOW_HAS = new Set(["resume", "clear", "rename", "copy", "shells"]);

  /** 不再重连（连上了、放弃了、用户关掉了工作区） */
  function endRecovery(ws: string) {
    const r = recovering.get(ws);
    if (!r) return;
    recovering.delete(ws);
    r.wake();
    update((a) => void (a.workspaces[ws] && (a.workspaces[ws].lost = undefined)));
  }

  /** 和 jade --web 的连接断了：一直试到连上，把开着的会话重新接上。jade 真的没了、令牌变了时放弃 */
  async function recover(ws: string) {
    let finish!: () => void;
    /** 正在连的时候叫过 wake：这次不成就马上再试，不等间隔 */
    let soon = false;
    let rouse = () => {};
    const me = {
      done: new Promise<void>((r) => (finish = r)),
      wake: () => {
        soon = true;
        rouse();
      },
      closed: [] as string[],
      unwatched: [] as string[],
    };
    recovering.set(ws, me);
    update((a) => void (a.workspaces[ws] && (a.workspaces[ws].lost = true)));
    const mine = () => recovering.get(ws) === me;
    const base = options.retryMs ?? RETRY_MS;
    try {
      for (let n = 0; mine(); n++) {
        const idle = options.idle?.() === true;
        if ((n || idle) && !soon)
          await new Promise<void>((r) => {
            const t = idle ? undefined : setTimeout(r, Math.min(RETRY_MAX_MS, base * 2 ** (n - 1)));
            rouse = () => {
              clearTimeout(t);
              r();
            };
          });
        // 叫醒的：间隔从头算
        if (soon) n = 0;
        soon = false;
        if (!mine()) return;
        try {
          const c = await start(ws, true);
          // 连上之前工作区被关掉了，或者已经从侧栏去掉了
          if (!c) return;
          if (!mine()) {
            if (conns.get(ws) === c) stop(ws);
            else retire(c);
            return;
          }
          await reopen(ws, c, me.closed, me.unwatched);
          if (conns.get(ws) === c) return;
        } catch (e) {
          if (!mine()) return;
          let why: string | undefined;
          if (!(e instanceof Lost)) why = e instanceof Error ? e.message : String(e);
          // 一直没连上的不用问：令牌不对时对面马上就拒绝。问的时候被叫醒就不等了，马上再试
          else if (!e.timedOut && !soon) {
            const woken = new Promise<undefined>((r) => (rouse = () => r(undefined)));
            why = await Promise.race([options.refused?.().catch(() => undefined), woken]);
          }
          if (why && mine()) {
            const c = conns.get(ws);
            conns.delete(ws);
            bumpConns();
            if (c) retire(c);
            return gone(ws, why);
          }
        }
      }
    } finally {
      if (mine()) endRecovery(ws);
      forgetLive();
      finish();
    }
  }

  /** 重连上了：开着的会话重新打开、取最近的一页，其余的状态 jade --web 补发。又断了时抛 Lost */
  async function reopen(ws: string, c: Connection, closed: string[], unwatched: string[]) {
    const open = Object.values(state.sessions).filter((s) => s.ws === ws && !s.loading);
    const one = async (id: string, watched: boolean) => {
      if (!state.sessions[id]) return;
      update((a) => void (a.sessions[id] && resetLive(a.sessions[id])));
      let page: { items: Item[]; more: boolean };
      let opened: Opened | undefined;
      try {
        if (watched) page = await latest(c, "session/watch", id);
        else {
          opened = await c.request<Opened>("session/open", { resume: id });
          page = await latest(c, "session/items", id);
        }
      } catch (e) {
        if (e instanceof Lost) throw e;
        await replaceLost(ws, c, id, e);
        return;
      }
      update((a) => {
        const s = a.sessions[id];
        if (!s) return;
        if (opened?.title) s.title = opened.title;
        const had = s.items.length > 0;
        const was = lastTurn(s);
        refreshPage(s, page.items, page.more);
        const now = lastTurn(s);
        if (had && now && now !== was) finishedUnseen(a, id);
      });
      if (opened?.held && state.sessions[id]) void afterRecovery(ws, () => adopt(ws, opened));
    };
    // 几个会话一起接，不一个等一个；先开会话，再看它们的子 Agent。都有了结果才往下走：又断了时不留半截的和下一次重连混在一起
    for (const watched of [false, true]) {
      const done = await Promise.allSettled(open.filter((s) => !!s.watch === watched).map((s) => one(s.id, watched)));
      for (const r of done) if (r.status === "rejected") throw r.reason;
    }
    // 断着的时候关掉的：子 Agent 先不再跟着，再关会话
    for (const [method, ids] of [["session/unwatch", unwatched], ["session/close", closed]] as const) {
      for (const id of ids) {
        await c.request(method, { session: id }).catch((e) => {
          if (e instanceof Lost) throw e;
        });
      }
    }
    // 断着的时候别的设备可能开了新会话、改了标题
    void refreshList();
  }

  /** 重连后最近的一页：带上手里这些项的摘要，jade 只发变了的，没变的用手里的（protocol.ts 的 digest） */
  async function latest(c: Connection, method: "session/items" | "session/watch", id: string): Promise<{ items: Item[]; more: boolean }> {
    const have = new Map(unwrap(state.sessions[id]?.items ?? []).filter((i) => i.kind !== "print").slice(-PAGE).map((i) => [i.id, i]));
    const known = Object.fromEntries([...have].map(([k, i]) => [k, digest(i)]));
    const page = await c.request<{ items: (Item | Same)[]; more: boolean }>(method, { session: id, limit: PAGE, ...(have.size ? { known } : {}) });
    return { items: page.items.map((i) => ("same" in i ? have.get(i.id)! : i)), more: page.more };
  }

  /** 重连后打不开的会话：还没说过话的（日志里没有它）换一个新的，写了一半的字带过去；别的关掉，说明原因 */
  async function replaceLost(ws: string, c: Connection, id: string, why: unknown) {
    const s = state.sessions[id];
    if (!s) return;
    if (!s.watch && s.items.every(isNote)) {
      const next = await c.request<Opened>("session/open").catch((e) => {
        if (e instanceof Lost) throw e;
        return undefined;
      });
      if (next) {
        update((a) => {
          apply(a, ws, "session/replaced", { session: id, next });
          const t = a.sessions[next.session];
          if (t) Object.assign(t, { loading: undefined, was: id });
        });
        flushEarly(next.session);
        return;
      }
    }
    const title = s.title ?? m().thisSession;
    const quiet = !!s.watch;
    update((a) => dropSession(a, id));
    if (!quiet) toast(m().notReopened(title, why instanceof Error ? why.message : String(why)));
  }

  /** 这一次重连完了、还连着时做 */
  async function afterRecovery(ws: string, fn: () => Promise<void>) {
    await recovering.get(ws)?.done;
    if (conns.has(ws)) await fn();
  }

  /** 网络回来了、页面回到前台：正在重连的不等了，马上再试 */
  const wake = () => {
    for (const r of recovering.values()) r.wake();
  };

  /** 握手后：命令、补全的触发字符、插件的键（取不到的就没有） */
  async function extras(ws: string, c: Connection, info: InitializeResult) {
    const get = <T>(method: string, ok: boolean) => (ok ? c.request<T>(method, {}).catch(() => undefined) : Promise.resolve(undefined));
    const [commands, completions, keys] = await Promise.all([
      get<CommandInfo[]>("commands/list", true),
      get<CompletionInfo[]>("completions/list", info.services.completions),
      get<{ key: string }[]>("keys/list", info.services.keys),
    ]);
    // 连接已被替换（重连、重启）：旧连接的慢响应不覆盖新的
    if (conns.get(ws) !== c) return;
    update((a) => {
      const w = a.workspaces[ws];
      if (!w) return;
      // 插件的界面替代的命令（slots.replacesCommand）不在这里删：Composer 按它响应式地筛，页面拿掉后命令就回来
      w.commands = Array.isArray(commands) ? commands.filter((c) => !WINDOW_HAS.has(c.name)) : undefined;
      w.completions = completions;
      w.keys = keys?.map((k) => k.key.toLowerCase());
    });
  }

  /** 关掉一个工作区的 jade（它会关好会话，之后还能恢复） */
  function stop(ws: string) {
    endRecovery(ws);
    const c = conns.get(ws);
    conns.delete(ws);
    bumpConns();
    idleSince.delete(ws);
    if (c) retire(c);
    // 之后它的退出不经过上面的 exited（conns 里已经不是它）：job、对话框在这里收掉，新进程的 job 编号从 1 开始，不和旧的混
    if (c) forgetWs(ws);
    update((a) => {
      const w = a.workspaces[ws];
      if (w && w.process !== "failed") w.process = "stopped";
    });
    forgetLive();
  }

  const request = async <T>(ws: string, method: string, params: Record<string, unknown> = {}): Promise<T> => {
    // 正在重连：不等（可能很久），说明白
    if (recovering.has(ws)) throw new Error(m().reconnecting);
    const c = await connect(ws);
    if (!c) throw new Error(state.workspaces[ws]?.failure ?? m().notRunning);
    idleSince.delete(ws);
    inflight.set(ws, (inflight.get(ws) ?? 0) + 1);
    try {
      return await c.request<T>(method, params);
    } finally {
      const n = (inflight.get(ws) ?? 1) - 1;
      if (n > 0) inflight.set(ws, n);
      else inflight.delete(ws);
    }
  };

  /** 别的设备上（这一页没开着的会话）有没有事在做：几个页面共用一个 jade，重启会把它们的也停掉 */
  const liveBusy = (ws?: string) => Object.values(state.live).some((x) => (ws === undefined || x.ws === ws) && (x.phase === "busy" || x.phase === "attention" || x.jobs === true));

  /** 重启整个 jade --web（桌面版装好 jade 的新版本后）之前：哪个工作区有会话在跑、有后台任务时先问 */
  async function confirmRestartAll(ws: string): Promise<boolean> {
    const busy = Object.values(state.sessions).some((s) => s.busy && !s.watch) || Object.values(state.jobs).some((j) => !j.done) || liveBusy();
    if (!busy) return true;
    const answer = await ask(ws, "select", { title: m().restartAllBusy, detail: m().restartAllBusyDetail, options: [{ label: m().restart, value: "restart" }, { label: m().cancel, value: "cancel", current: true }] } as SelectParams & InputParams, undefined, { icon: "update" });
    return answer === "restart";
  }

  /**
   * 安装好 Jade 后重启这个工作区：有回复或后台任务在跑时先问；关好会话、等旧进程退出，用新版本启动，再把原来开着的会话打开。
   * 用户取消时返回 false
   */
  async function restartWorkspace(ws: string): Promise<boolean> {
    if (recovering.has(ws)) throw new Error(m().reconnecting);
    const c = conns.get(ws);
    if (!c) return (await connect(ws)) !== undefined;
    const open = () => Object.values(state.sessions).filter((s) => s.ws === ws && !s.watch);
    const busy = open().some((s) => s.busy) || Object.values(state.jobs).some((j) => j.ws === ws && !j.done) || liveBusy(ws);
    if (busy) {
      const answer = await ask(ws, "select", { title: m().restartBusy, detail: m().restartBusyDetail, options: [{ label: m().restart, value: "restart" }, { label: m().cancel, value: "cancel", current: true }] } as SelectParams & InputParams, undefined, { icon: "update" });
      if (answer !== "restart") return false;
    }
    // 问的时候会话可能换了、关了：问完再看开着哪些
    const ids = open().map((s) => s.id);
    const current = state.current && ids.includes(state.current) ? state.current : undefined;
    // 关掉、再打开都会去掉"还没看"的标记，可用户并没有看：最后放回去（正看着的那个 update 会去掉）
    const unread = ids.filter((id) => state.unread[id]);
    const keepUnread = () => update((a) => unread.forEach((id) => (a.unread[id] = true)));
    const exited = c.exited;
    for (const s of Object.values(state.sessions)) if (s.ws === ws) await closeSession(s.id);
    // 不经过 stop()：它把工作区标成 stopped，设置页看到会马上 retry，新进程可能在旧的退出之前就起来
    conns.delete(ws);
    bumpConns();
    idleSince.delete(ws);
    update((a) => {
      const w = a.workspaces[ws];
      if (w) w.process = "starting";
    });
    retire(c, true);
    forgetWs(ws);
    // 旧进程一直不退（Windows 上 jade.cmd 起的 node 之类）也不一直等
    await Promise.race([exited, new Promise((r) => setTimeout(r, EXIT_WAIT_MS))]);
    if (!(await connect(ws))) {
      keepUnread();
      return true;
    }
    for (const id of ids) await openSession(ws, id);
    if (current) await openSession(ws, current);
    keepUnread();
    return true;
  }
  /** WebContext.restart：桌面版连 jade --web 一起重启（失败时抛错），否则只重启这个工作区 */
  const restarts: "app" | "workspace" = options.restartJade ? "app" : "workspace";
  async function restart(ws: string): Promise<boolean> {
    if (!options.restartJade) return restartWorkspace(ws);
    if (!(await confirmRestartAll(ws))) return false;
    await options.restartJade();
    return true;
  }


  /** 这个工作区的 jade 被外面停掉之后（装桌面版更新失败）：等它退出，最多等几秒，再连上 */
  async function reconnect(ws: string) {
    const c = conns.get(ws);
    if (c) await Promise.race([c.exited, new Promise((r) => setTimeout(r, 6000))]);
    if (!conns.has(ws)) await connect(ws);
  }

  /** 侧栏：问任意一个起着的 jade 要全局的会话索引 */
  async function refreshList() {
    const [ws, c] = [...conns].find(([k]) => state.workspaces[k]?.info?.services.sessions) ?? [];
    if (!ws || !c) return setState("listing", false);
    try {
      const { workspaces } = await c.request<{ workspaces: { cwd: string; sessions: SessionSummary[]; more: boolean }[] }>("workspaces/list", {
        limit: LISTED,
        limits: Object.fromEntries([...listed].flatMap(([k, n]) => (state.workspaces[k] ? [[state.workspaces[k]!.cwd, n]] : []))),
      });
      batch(() => {
        for (const w of workspaces) ensureWorkspace(w.cwd, false);
        update((a) => {
          const seen = new Set<string>();
          for (const w of workspaces) {
            const key = keyOf(w.cwd);
            seen.add(key);
            Object.assign(a.workspaces[key]!, { sessions: w.sessions, more: w.more });
            // 开着的会话的标题跟着索引（改了名、模型起了名）
            for (const x of w.sessions) {
              const open = a.sessions[x.id];
              if (open && open.title !== x.title) open.title = x.title;
            }
          }
          // 索引里没有了的（会话都被清理了）：用户加的和用户目录留着，其余的去掉
          for (const [key, w] of Object.entries(a.workspaces)) {
            if (seen.has(key)) continue;
            w.sessions = [];
            w.more = false;
            if (!w.pinned && key !== a.home && w.process === "stopped" && !Object.values(a.sessions).some((s) => s.ws === key)) delete a.workspaces[key];
          }
        });
      });
    } catch {
      // 侧栏照旧
    }
    setState("listing", false);
  }

  /** 一下子来几个 sessions/changed（进索引、起名）时只取一次 */
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  function soonRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      void refreshList();
    }, 100);
  }

  /** 一个连着的 jade 都没有，这个工作区的正在重连：要问 jade 的事直接说，不等（可能很久） */
  const offline = (ws: string) => !conns.size && recovering.has(ws);

  /** 侧栏里给会话改名：空的回到自动的标题。改名记在全局的会话索引里，用哪个起着的 jade 都行 */
  async function renameSession(ws: string, id: string, title: string) {
    if (offline(ws)) return void toast(m().reconnecting);
    const name = title.replace(/\s+/g, " ").trim();
    const before = state.sessions[id]?.title;
    // 先显示新名字，不等 jade；失败时放回去
    if (name) update((a) => {
      const s = a.sessions[id];
      if (s) s.title = name;
      const row = a.workspaces[ws]?.sessions.find((x) => x.id === id);
      if (row) Object.assign(row, { title: name, titledBy: "user" });
    });
    try {
      const running = [...conns].find(([k]) => state.workspaces[k]?.info?.services.rename);
      const c = running?.[1] ?? (await connect(ws));
      if (!c) throw new Error(state.workspaces[ws]?.failure ?? m().notRunning);
      await c.request("session/rename", { session: id, title: name });
    } catch (e) {
      update((a) => {
        const s = a.sessions[id];
        if (s) s.title = before;
      });
      failed(e);
    }
    await refreshList();
  }

  /** 侧栏一个工作区的"更多"：它多列一些 */
  async function showMore(ws: string) {
    listed.set(ws, (listed.get(ws) ?? LISTED) + LISTED);
    await refreshList();
  }

  /**
   * 开始：用户加过的文件夹列出来。命令行给了文件夹时选中它；别的时候什么都不选（中间是活跃度的方块图），
   * 只起一个 jade 回答侧栏和方块图：加过的第一个文件夹的，一个都没加过时用户目录的（不选中、不算用户加的），闲够了照常结束
   */
  async function boot(first?: string, home?: string) {
    const folders = storage?.folders() ?? [];
    for (const f of folders) ensureWorkspace(f, true);
    setState("folders", folders.map(keyOf));
    if (home) setState("home", ensureWorkspace(home, false));
    // 起 jade 要的工作区有了：之前插件经 plugin/call 来的调用接着走（pluginCall）
    bootReady();
    // 没装 jade：中间是装 jade 的页，装好了再起（findJade）
    if (options.setup && !(await findJade(false))) {
      if (first) pin(first);
      return;
    }
    await begin(first);
  }

  /** 起第一个 jade：命令行给的文件夹，否则加过的第一个文件夹的、用户目录的 */
  async function begin(first?: string) {
    const ws = first ? undefined : (state.folders[0] ?? state.home);
    // 侧栏等第一次的列表：这之前显示占位
    if (first || ws) setState("listing", true);
    const c = first ? await addFolder(first) : ws ? await connect(ws) : undefined;
    if (!c) setState("listing", false);
  }

  /**
   * 找 jade。找不到时 state.setup 是装 jade 的页；之前找不到、这次找到了：收起那一页，起不来过的工作区重新起。
   * 返回找没找到（问不了时当找到了，照常起，起不来的原因照旧显示在失败页上）
   */
  async function findJade(refresh: boolean): Promise<boolean> {
    let found: JadeStatus;
    try {
      found = await options.setup!.status(refresh);
    } catch {
      return true;
    }
    if (found.jade) {
      if (!state.setup) return true;
      // 选中的、用户加的里起不来过的：再起一次
      const again = Object.keys(state.workspaces).filter((k) => k === state.selected || (state.workspaces[k]!.pinned && state.workspaces[k]!.process === "failed"));
      setState("setup", undefined);
      await begin();
      for (const ws of again) void connect(ws);
      return true;
    }
    setState("setup", { phase: "missing", ...(found.node ? { node: found.node } : {}), npm: !!found.npm, log: state.setup?.log ?? [] });
    return false;
  }

  /** 装 jade 的页的"重新检查"：用户在别处装了 Node 或 jade */
  async function recheck() {
    if (!state.setup || state.setup.phase === "installing") return;
    setState("setup", "phase", "checking");
    await findJade(true);
  }

  /** 装 jade 的页的"安装"：npm install -g，装好了就起 */
  async function installJade() {
    if (!options.setup || !state.setup || state.setup.phase === "installing") return;
    setState("setup", { ...state.setup, phase: "installing", log: [] });
    let code: number | null;
    try {
      code = await options.setup.install((line) =>
        update((a) => {
          if (!a.setup) return;
          a.setup.log.push(line);
          if (a.setup.log.length > SETUP_LOG) a.setup.log.splice(0, a.setup.log.length - SETUP_LOG);
        }),
      );
    } catch (e) {
      update((a) => {
        if (!a.setup) return;
        a.setup.log.push(e instanceof Error ? e.message : String(e));
        a.setup.phase = "failed";
      });
      return;
    }
    if (code !== 0) {
      update((a) => void (a.setup && (a.setup.phase = "failed")));
      return;
    }
    if (await findJade(true)) toast(m().installed, "info");
    else
      update((a) => {
        if (!a.setup) return;
        a.setup.log.push(m().installedNotFound);
        a.setup.phase = "failed";
      });
  }

  /** 空白页的方块图：每天的人工消息、完成的轮次、Token 和费用，问任意一个起着、能数的 jade（全部目录的） */


  /** 加一个文件夹（已经有的就是选中它），起它的 jade */
  async function addFolder(cwd: string) {
    return connect(pin(cwd));
  }

  /** 加一个文件夹、选中它，不起 jade */
  function pin(cwd: string): string {
    const ws = ensureWorkspace(cwd, true);
    update((a) => {
      if (!a.folders.includes(ws)) a.folders.push(ws);
      a.selected = ws;
      a.current = undefined;
      a.page = undefined;
    });
    storage?.setFolders(state.folders.map((k) => state.workspaces[k]!.cwd));
    return ws;
  }

  /** 从侧栏拿掉一个文件夹：它开着的会话关掉、jade 结束；索引里还有它的会话时仍会列出来 */
  async function removeFolder(ws: string) {
    for (const s of Object.values(state.sessions)) if (s.ws === ws) await closeSession(s.id);
    stop(ws);
    // 右栏里这个文件夹的 tab 全关掉：终端结束，不然要到关窗口才停
    panel.closeWs(ws);
    update((a) => {
      a.folders = a.folders.filter((k) => k !== ws);
      const w = a.workspaces[ws];
      if (w) w.pinned = false;
      if (w && w.sessions.length === 0 && ws !== a.home) delete a.workspaces[ws];
      if (a.selected === ws) a.selected = undefined;
    });
    storage?.setFolders(state.folders.map((k) => state.workspaces[k]!.cwd));
  }

  /** 用来删会话的 jade：已经起着、能删的任意一个（日志是全局的），没有就起这个工作区的 */
  async function remover(ws: string): Promise<Connection> {
    if (offline(ws)) throw new Error(m().reconnecting);
    const running = [...conns].find(([k]) => state.workspaces[k]?.info?.services.delete);
    const c = running?.[1] ?? (await connect(ws));
    if (!c) throw new Error(state.workspaces[ws]?.failure ?? m().notRunning);
    return c;
  }

  /** 做 fn 的时候侧栏里这些（会话、文件夹）写着"正在删除"：jade 删之前要看一遍全部日志，日志多时要等一会儿 */
  async function whileRemoving<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
    update((a) => {
      for (const k of keys) a.removing[k] = true;
    });
    try {
      return await fn();
    } finally {
      update((a) => {
        for (const k of keys) delete a.removing[k];
      });
    }
  }

  /** 删掉这些会话：窗口里开着的先关掉，再让 jade 删日志。别的 jade 开着的删不了，说一声 */
  const removeSessions = (ws: string, ids: string[]) => whileRemoving(ids, () => deleteLogs(ws, ids));

  /** 全删掉了是 true */
  async function deleteLogs(ws: string, ids: string[]): Promise<boolean> {
    let all = false;
    try {
      // 删不了时（正在重连）窗口里开着的不关
      const c = await remover(ws);
      for (const id of ids) if (state.sessions[id]) await closeSession(id);
      const { deleted, kept } = await c.request<{ deleted: string[]; kept: string[] }>("session/delete", { sessions: ids });
      // 下面重取列表失败时，删了的也不再列出来
      const gone = new Set(deleted);
      update((a) => {
        for (const w of Object.values(a.workspaces)) if (w.sessions.some((x) => gone.has(x.id))) w.sessions = w.sessions.filter((x) => !gone.has(x.id));
      });
      if (kept.length === 1) toast(m().keptOne, "warning");
      else if (kept.length > 1) toast(m().keptMany(kept.length), "warning");
      all = !kept.length;
    } catch (e) {
      failed(e);
    }
    await refreshList();
    return all;
  }

  /** 问用户要不要删的时候让 jade 先看一遍日志（空的列表什么都不删）：确认以后只看变了的，很快就删完 */
  const prepareDelete = (ws: string) =>
    void remover(ws)
      .then((c) => c.request("session/delete", { sessions: [] }))
      .catch(() => {}); // 真的删的时候再说

  /** 侧栏里删一个会话（先问） */
  async function deleteSession(ws: string, id: string) {
    const title = state.sessions[id]?.title ?? state.workspaces[ws]?.sessions.find((x) => x.id === id)?.title ?? m().thisSession;
    prepareDelete(ws);
    if (!(await confirmDelete(ws, m().deleteSession, title, m().deleteSessionDetail))) return;
    await removeSessions(ws, [id]);
  }

  /** 侧栏里删一个文件夹（先问）：它的会话全部删掉，从侧栏拿掉。文件夹本身和里面的文件不动 */
  async function deleteFolder(ws: string) {
    const w = state.workspaces[ws];
    if (!w) return;
    const { cwd } = w;
    // 马上问，有几个会话随后补上（jade 可能还要先起）：补上之前不能确认
    let ids: string[] | undefined;
    const asking = confirmDelete(ws, m().deleteFolder, cwd, m().deleteFolderCounting, true);
    const key = dialogKey;
    void (async () => {
      try {
        const { workspaces } = await (await remover(ws)).request<{ workspaces: { cwd: string; sessions: SessionSummary[] }[] }>("workspaces/list", { limit: 1_000_000 });
        const found = workspaces.find((x) => keyOf(x.cwd) === ws)?.sessions.map((x) => x.id) ?? [];
        for (const s of Object.values(state.sessions)) if (s.ws === ws && !s.watch && !found.includes(s.id)) found.push(s.id);
        // 已经取消了
        if (!answers.has(key)) return;
        ids = found;
        update((a) => {
          const d = a.dialogs.find((x) => x.key === key);
          if (d?.kind !== "select" || !d.confirm) return;
          d.params.detail = found.length ? m().deleteFolderSessions(found.length) : m().deleteFolderEmpty;
          d.confirm.pending = false;
        });
        if (found.length) prepareDelete(ws);
      } catch (e) {
        if (!answers.has(key)) return;
        answers.get(key)!();
        failed(e);
      }
    })();
    if (!(await asking) || !ids) return;
    const doomed = ids;
    await whileRemoving([ws], async () => {
      // 有没删成的（别的 jade 开着、出错了）：文件夹和它们都留着
      if (doomed.length && !(await removeSessions(ws, doomed))) return;
      await removeFolder(ws);
    });
  }

  /** 选中一个工作区（没有会话开着时显示它的空白页） */
  function select(ws: string) {
    update((a) => {
      a.selected = ws;
      a.current = undefined;
      a.page = undefined;
    });
    // 失败过的不自动重试：失败页上有"重试"
    if (state.workspaces[ws]?.process === "stopped") void connect(ws);
  }

  const retry = (ws: string) => {
    const r = recovering.get(ws);
    if (r) r.wake();
    else void connect(ws);
  };

  /** 回到没选文件夹的页（方块图）：开着的会话不关 */
  const showOverview = () =>
    update((a) => {
      a.selected = undefined;
      a.current = undefined;
      a.page = undefined;
    });

  /** 插件清单变了（desktop.md 5.4）：问用户要不要接受 */
  async function adopt(ws: string, opened: Opened) {
    if (!opened.held) return;
    if (opened.held.resolution === "abort") {
      toast(m().pluginsAbort);
      return;
    }
    const value = await localSelect(ws, {
      session: opened.session,
      title: m().pluginsAsk,
      options: [
        { label: m().continue, value: "yes" },
        { label: m().notNow, value: "no" },
      ],
    });
    // 问的时候会话关掉了、jade 没了（问题当取消收起）：不再为它起 jade
    if (!state.sessions[opened.session] || !conns.has(ws)) return;
    await request(ws, "session/plugins", { session: opened.session, approved: value === "yes" }).catch(failed);
  }

  /** 外壳自己要问的（不是 jade 发来的），用同一种对话框 */
  function localSelect(ws: string, params: SelectParams): Promise<string | undefined> {
    return new Promise((resolve) => {
      const key = ++dialogKey;
      if (params.session !== undefined) askedOf.set(key, params.session);
      answers.set(key, (value) => {
        answers.delete(key);
        askedOf.delete(key);
        update((a) => void (a.dialogs = a.dialogs.filter((d) => d.key !== key)));
        resolve(typeof value === "string" ? value : undefined);
      });
      update((a) => void a.dialogs.push({ key, ws, session: params.session, kind: "select", params }));
    });
  }

  interface Fresh {
    opened: Promise<string | undefined>;
    /** 已经有消息要发给它 */
    sent: boolean;
  }
  /** 正在开的新会话（每个工作区最近的一个）。这期间再点"新会话"、发消息，用的是同一个；已经发过消息的，再点就另开一个 */
  const fresh = new Map<string, Fresh>();

  /**
   * 在一个工作区里开新会话（不给就是选中的那个）。马上换到这个工作区的空白页，可以直接打字；
   * jade 开好以后换成那个会话，写了的字带过去
   */
  const newSession = (ws = state.selected): Promise<string | undefined> => freshSession(ws, false);

  /** sending：为了发一条消息要的会话 */
  function freshSession(ws: string | undefined, sending: boolean): Promise<string | undefined> {
    if (!ws) return Promise.resolve(undefined);
    blankPage(ws);
    // 又点了新会话：空白页是下一个会话的了，上一条在它自己的会话里
    if (!sending && state.workspaces[ws]?.sending) update((a) => void (a.workspaces[ws]!.sending = undefined));
    const now = fresh.get(ws);
    if (now && (sending || !now.sent)) {
      now.sent ||= sending;
      return now.opened;
    }
    const latest = () => fresh.get(ws) === mine;
    const mine: Fresh = {
      sent: sending,
      opened: openNew(ws, true, latest).finally(() => {
        if (latest()) fresh.delete(ws);
      }),
    };
    fresh.set(ws, mine);
    return mine.opened;
  }

  const blankPage = (ws: string) =>
    update((a) => {
      a.selected = ws;
      a.current = undefined;
      a.page = undefined;
    });

  /** 开一个新会话；carry：空白页上写了的字归它；show：开好时空白页还是不是它的（用户可能又点了一次新会话） */
  async function openNew(ws: string, carry: boolean, show = () => true): Promise<string | undefined> {
    try {
      const opened = await request<Opened>(ws, "session/open");
      update((a) => void (a.sessions[opened.session] = emptySession(opened.session, ws, opened.title)));
      flushEarly(opened.session);
      // 正在用输入法选字：换页会打断它，等选完
      await composed();
      // 等的时候用户去看了别的（别的会话、别的文件夹、方块图）：会话照样建好，不把用户拉回来
      if (state.sessions[opened.session] && !state.current && state.selected === ws && !state.page && show())
        update((a) => {
          const s = a.sessions[opened.session]!;
          if (carry) s.draftFrom = `ws:${ws}`;
          // 同一次更新里交过去：不先闪一下空会话的样子
          const w = a.workspaces[ws];
          if (w?.sending) {
            s.sending ??= w.sending;
            w.sending = undefined;
          }
          a.current = opened.session;
        });
      return opened.session;
    } catch (e) {
      failed(e);
      return undefined;
    }
  }

  /** 侧栏点一个会话：开着的切过去，没开的在它的工作区里恢复 */
  async function openSession(ws: string, id: string) {
    if (state.sessions[id]) {
      update((a) => {
        a.current = id;
        a.selected = a.sessions[id]!.ws;
        a.page = undefined;
      });
      return;
    }
    // 先显示它（标题和"加载中"），jade 起来、打开、第一页回来之后再填上：不闪别的页面
    update((a) => {
      a.sessions[id] = { ...emptySession(id, ws, a.workspaces[ws]?.sessions.find((x) => x.id === id)?.title), loading: true };
      a.current = id;
      a.selected = ws;
      a.page = undefined;
    });
    const prev = opening.get(id);
    let settle!: () => void;
    const me = { cancelled: false, done: new Promise<void>((r) => (settle = r)) };
    /** 它现在用的 id：jade 可能换了一个 */
    let now = id;
    opening.set(id, me);
    try {
      if (prev) await prev.done;
      if (me.cancelled) return;
      const opened = await request<Opened>(ws, "session/open", { resume: id });
      // 回复之前用户关掉了它：jade 那边已经开了（session/close 那时还找不到它），关掉，不留一个看不见、还可能在继续工作的会话
      if (me.cancelled) {
        await closeOpened(ws, opened.session);
        return;
      }
      update((a) => {
        const s = a.sessions[id];
        if (opened.session !== id) {
          if (s) delete a.sessions[id];
          a.sessions[opened.session] = { ...emptySession(opened.session, ws), loading: true };
          if (a.current === id) a.current = opened.session;
          now = opened.session;
        }
        const t = a.sessions[opened.session]!;
        if (opened.title) t.title = opened.title;
      });
      flushEarly(opened.session);
      await loadItems(opened.session, false);
      update((a) => {
        const s = a.sessions[opened.session];
        if (s) s.loading = undefined;
      });
      if (state.sessions[opened.session]) await adopt(ws, opened);
    } catch (e) {
      if (!me.cancelled) {
        update((a) => {
          if (a.sessions[now]?.loading) dropSession(a, now);
        });
        failed(e);
      }
    } finally {
      if (opening.get(id) === me) opening.delete(id);
      settle();
    }
  }

  /** 按文件夹路径打开以前的会话（搜索的结果）：侧栏还没列出那个文件夹时先加上 */
  const openIn = (cwd: string, id: string) => openSession(ensureWorkspace(cwd, false), id);

  /** jade 开着、窗口里已经没有了的会话：关掉，丢掉它先到的通知 */
  async function closeOpened(ws: string, id: string) {
    if (conns.has(ws)) await request(ws, "session/close", { session: id }).catch(() => {});
    unhold(id);
  }

  /** 标签页里换了会话（session/replaced，store 已经换好、标成加载中）：补上先到的通知，取它的对话，插件清单变了时问用户 */
  async function replaced(ws: string, next: Opened) {
    flushEarly(next.session);
    try {
      await loadItems(next.session, false);
    } catch {
      // 又被换掉、关掉了，或者 jade 没了：照旧
    }
    update((a) => {
      const s = a.sessions[next.session];
      if (s) s.loading = undefined;
    });
    if (state.sessions[next.session]) await adopt(ws, next);
  }

  async function closeSession(id: string) {
    const s = state.sessions[id];
    if (!s) return;
    if (s.watch) return unwatch(id);
    const o = opening.get(id);
    if (o) o.cancelled = true;
    const watched = Object.values(state.sessions).filter((x) => x.watch?.parent === id).map((x) => x.id);
    const ws = s.ws;
    // 界面上去掉时出了错（某个组件卸载时抛的）也照样让 jade 关掉它，不留一个窗口里看不见、jade 里还开着的会话
    try {
      update((a) => dropSession(a, id));
    } finally {
      const r = recovering.get(ws);
      if (r) {
        for (const child of watched) {
          watching.delete(child);
          unhold(child);
        }
        r.unwatched.push(...watched);
        r.closed.push(id);
      } else if (conns.has(ws)) {
        for (const child of watched) {
          watching.delete(child);
          await request(ws, "session/unwatch", { session: child }).catch(() => {});
          unhold(child);
        }
        await request(ws, "session/close", { session: id }).catch(() => {});
      }
      // session/close 回来之后不会再有它的通知（同一根管道，按顺序）
      unhold(id);
    }
  }

  /** 打开子 Agent 的对话（工具项的 child；只读）：最近的一页，之后的经通知来 */
  async function watch(parent: string, child: string) {
    const p = state.sessions[parent];
    if (!p) return;
    if (state.sessions[child]) {
      update((a) => void (a.current = child));
      return;
    }
    // 先建好：比回复先到的通知（订阅之后的）落得进来，回复的一页再按 id 合进去
    update((a) => {
      a.sessions[child] = { ...emptySession(child, p.ws, m().subAgent), watch: { parent } };
      a.current = child;
    });
    const mark = {};
    watching.set(child, mark);
    try {
      const page = await request<{ items: Item[]; more: boolean }>(p.ws, "session/watch", { session: child, limit: PAGE });
      // 回复之前离开了（或者关掉了父会话）：那时的 session/unwatch 走在前面，jade 这边还在跟着，再取消一次
      if (watching.get(child) !== mark) {
        if (!state.sessions[child] && conns.has(p.ws)) await request(p.ws, "session/unwatch", { session: child }).catch(() => {});
        if (!state.sessions[child]) unhold(child);
        return;
      }
      update((a) => {
        const s = a.sessions[child];
        if (s) putPage(s, page.items, page.more, false);
      });
    } catch (e) {
      if (watching.get(child) === mark) {
        update((a) => {
          dropSession(a, child);
          if (a.sessions[parent]) a.current = parent;
        });
        failed(e);
      }
    } finally {
      if (watching.get(child) === mark) watching.delete(child);
    }
  }

  /** 离开子 Agent 的对话：回到打开它的会话 */
  async function unwatch(child: string) {
    const s = state.sessions[child];
    if (!s?.watch) return;
    const parent = s.watch.parent;
    const ws = s.ws;
    watching.delete(child);
    update((a) => {
      dropSession(a, child);
      if (a.sessions[parent]) a.current = parent;
    });
    if (conns.has(ws)) await request(ws, "session/unwatch", { session: child }).catch(() => {});
    unhold(child);
  }

  /** 取一页对话：打开时最近的一页，older 时更早的一页 */
  async function loadItems(id: string, older: boolean) {
    const s = state.sessions[id];
    if (!s) return;
    const first = s.items.find((i) => "seq" in i) as { seq: number } | undefined;
    const before = older && first ? first.seq : undefined;
    const page = await request<{ items: Item[]; more: boolean }>(s.ws, "session/items", { session: id, limit: PAGE, ...(before !== undefined ? { before } : {}) });
    update((a) => {
      const t = a.sessions[id];
      if (t) putPage(t, page.items, page.more, older);
    });
  }

  /**
   * session/submit。发到一半断线时不知道 jade 收没收到：重连后带同一个 requestId 再发，收过的 jade --web 不会再交给它。
   * 重连上的已经是另一个 jade 进程时不再发（它不记得），让用户自己看；发了 SENDS 次都断在中间也不再发
   */
  async function send(ws: string, id: string, text: string, images: Attachment[] = []): Promise<string | undefined> {
    const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    const params = { session: id, text, ...(images.length ? { images: images.map(({ data, mediaType }) => ({ data, mediaType })) } : {}), requestId };
    const hub = state.workspaces[ws]?.info?.hub;
    for (let n = 1; ; n++) {
      const c = conns.get(ws);
      try {
        return (await request<{ as?: string } | undefined>(ws, "session/submit", params))?.as;
      } catch (e) {
        if (!(e instanceof Lost)) throw e;
        // 请求先被拒绝，之后才开始重连：等它开始，再等它完
        await c?.exited;
        await new Promise((r) => setTimeout(r));
        await recovering.get(ws)?.done;
        if (n >= SENDS || !hub || state.workspaces[ws]?.info?.hub !== hub || !conns.has(ws) || !state.sessions[id]) throw new Error(m().maybeNotSent);
      }
    }
  }

  /** 发一条消息（可以带图片）；还没有会话时在选中的工作区里先开一个。没发出去时返回 false（输入框留着内容）；to 收到发给了哪个会话 */
  async function submit(text: string, images: Attachment[] = [], to?: (session: string) => void): Promise<boolean> {
    const at = state.current;
    const home = at ? wsOf(at) : state.selected;
    const shown = at && state.sessions[at]?.watch ? undefined : sendingOf(home ? state.workspaces[home] : undefined, at ? state.sessions[at] : undefined, text, images);
    if (shown)
      update((a) => {
        const holder = at ? a.sessions[at] : a.workspaces[home!];
        if (holder) holder.sending = shown;
      });
    /** 收起先画出来的；taken：这一轮开始了，等正式的来换 */
    const settle = (taken: boolean) => {
      if (!shown) return;
      update((a) => {
        for (const x of [...Object.values(a.workspaces), ...Object.values(a.sessions)]) {
          if (x.sending?.item.id !== shown.item.id) continue;
          if (taken && "busy" in x && x.busy) x.sending.taken = true;
          else x.sending = undefined;
        }
      });
    };
    const id = at ?? (await freshSession(home, true));
    const ws = id && wsOf(id);
    if (!id || !ws || state.sessions[id]?.watch) {
      settle(false);
      return false;
    }
    to?.(id);
    try {
      settle((await send(ws, id, text, images)) === "sent");
      return true;
    } catch (e) {
      settle(false);
      failed(e);
      return false;
    }
  }

  /** 没发出去的内容放回哪个草稿（Composer 的 draftKey）：重连时换了新会话的给新的，再也打不开的给工作区 */
  const draftHome = (key: string, ws: string | undefined): string => {
    if (state.sessions[key]) return key;
    const next = Object.values(state.sessions).find((s) => s.was === key);
    if (next) return next.id;
    return ws === undefined || Object.values(state.workspaces).some((w) => w.sessions.some((x) => x.id === key)) ? key : `ws:${ws}`;
  };

  /** 现在看的工作区：看着的会话的，或者选中的；都没有时 undefined（中间是方块图） */
  const currentWs = () => (state.current ? wsOf(state.current) : state.selected);

  /**
   * 设置里问哪个 jade（模型、权限模式、插件是整个 JADE_HOME 的，哪个都一样）：现在看的；没有时用起着的任意一个，
   * 都没起时用户目录的（设置页把它起起来）
   */
  /** boot 定下了加过的文件夹和用户目录（pluginCall 等它） */
  let booted = false;
  let bootReady!: () => void;
  const bootWait = new Promise<void>((r) => {
    bootReady = () => {
      booted = true;
      r();
    };
  });

  const settingsWs = () => {
    const cur = currentWs();
    if (cur) return cur;
    connsVer();
    return [...conns.keys()][0] ?? [...starting.keys()][0] ?? state.folders[0] ?? state.home;
  };

  /**
   * 某个工作区里谁提供 service：只看 initialize 报告的 providers（关掉、换掉内置插件时照样对）。
   * 不猜内置插件的 id：没有提供者就是没有这项功能，界面把对应的入口藏起来
   */
  const provider = (ws: string, service: string): string | undefined => state.workspaces[ws]?.info?.providers?.[service];

  /** 对话和插件的会话视图（会话视图插槽，例如轨迹）之间切换；视图的内容由插件自己取 */
  function showView(session: string, view: string) {
    if (!state.sessions[session]) return;
    update((a) => void (a.sessions[session]!.view = view));
  }

  // 插件的浏览器一半：打开/关闭侧栏页、经 plugin/call 调用本插件的服务、在指定工作区发消息（docs/design/web.md 第 6 节）
  const showPage = (id: string | undefined) => update((a) => void (a.page = id));

  /** start 为 false：工作区的 jade 没在运行也没在起时不为这次调用起它（WebContext.call 的 start） */
  async function pluginCall<T = unknown>(plugin: string, service: string, method: string, args: readonly unknown[] = [], cwd?: string, start = true): Promise<T> {
    let ws = cwd ? ensureWorkspace(cwd, false) : settingsWs();
    // 界面刚起来、还不知道用哪个工作区（概览页的卡片挂载时 boot 还没走到）：等 boot 定下来再调用，不当作 jade 没在运行
    if (!ws && !booted) {
      // 没有 boot 的页（拿不到用户目录）不会等到：最多等一会儿
      await Promise.race([bootWait, new Promise((r) => setTimeout(r, 10_000))]);
      ws = settingsWs();
    }
    if (!ws) throw new Error(m().notRunning);
    if (!start && !conns.has(ws) && !starting.has(ws)) throw new Error(m().notRunning);
    const r = await request<{ result?: T }>(ws, "plugin/call", { plugin, service, method, args: [...args] });
    return r.result as T;
  }

  /** 浏览器一半订的事件：工作区 → "插件\0服务" → 监听的函数。jade 那边每个工作区、每个插件和服务只订一次 */
  const pluginListeners = new Map<string, Map<string, Set<(data: unknown) => void>>>();
  const subscribeOn = (c: Connection, info: InitializeResult | undefined, key: string) => {
    if (!info?.services.pluginEvents) return;
    const [plugin, service] = key.split("\0") as [string, string];
    c.request("plugin/subscribe", { plugin, service }).catch((e: unknown) => console.warn(`plugin ${plugin}: could not subscribe to ${service}:`, e));
  };
  /** 工作区的 jade 起好（第一次、重启、重连）：把订着的重新订上 */
  function resubscribe(ws: string, c: Connection, info: InitializeResult) {
    for (const key of pluginListeners.get(ws)?.keys() ?? []) subscribeOn(c, info, key);
  }

  /**
   * 订阅一个工作区里某插件的服务推送的事件（WebContext.on 用）。工作区的 jade 没起时不为此起它：起好后自动订上。
   * 返回取消订阅的函数；同一个插件和服务最后一个监听取消时，jade 那边也退订
   */
  function pluginSubscribe(ws: string, plugin: string, service: string, fn: (data: unknown) => void): () => void {
    const key = `${plugin}\0${service}`;
    let byKey = pluginListeners.get(ws);
    if (!byKey) pluginListeners.set(ws, (byKey = new Map()));
    let set = byKey.get(key);
    const first = !set;
    if (!set) byKey.set(key, (set = new Set()));
    const own = (data: unknown) => fn(data);
    set.add(own);
    const c = conns.get(ws);
    if (first && c) subscribeOn(c, state.workspaces[ws]?.info, key);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      set.delete(own);
      if (set.size || byKey.get(key) !== set) return;
      byKey.delete(key);
      if (!byKey.size) pluginListeners.delete(ws);
      const conn = conns.get(ws);
      if (conn && state.workspaces[ws]?.info?.services.pluginEvents) conn.request("plugin/unsubscribe", { plugin, service }).catch(() => {});
    };
  }

  /** 插件向会话发送消息：newSession 为 true（或给了 cwd 且未打开会话）时在该目录开新会话并发送，否则发到当前会话 */
  async function sendIn(text: string, opts?: { cwd?: string; newSession?: boolean }): Promise<void> {
    const target = opts?.cwd ? ensureWorkspace(opts.cwd, false) : undefined;
    const curWs = state.current ? wsOf(state.current) : undefined;
    // 要新会话、没有打开的会话、或指定的目录不是当前会话的目录：在那里开新会话
    if (opts?.newSession || !state.current || (target !== undefined && target !== curWs)) {
      const ws = target ?? currentWs() ?? settingsWs();
      if (!ws) throw new Error(m().notRunning);
      blankPage(ws);
      // 自己开一个：不和用户点的"新会话"用同一个，也不拿走空白页上写了一半的字
      const id = await openNew(ws, false);
      if (!id) throw new Error(state.workspaces[ws]?.failure ?? m().notRunning);
      await send(ws, id, text);
      return;
    }
    if (!(await submit(text))) throw new Error(m().notSent);
  }

  /** 插件写好了一段话让用户改（WebContext.newDraft）：写进那个文件夹的空白页，再开新会话，字跟着过去 */
  function newDraft(text: string, cwd?: string): void {
    const ws = cwd !== undefined ? ensureWorkspace(cwd, false) : (currentWs() ?? settingsWs());
    if (!ws) return toast(m().notRunning);
    if (text) appendDraft(`ws:${ws}`, text);
    void newSession(ws);
  }

  /** 打开设置，page 是哪一页；不给时停在上次那页 */
  const openSettings = (page?: SettingsPage) => setState("settings", page ?? state.settings ?? "general");
  const closeSettings = () => setState("settings", undefined);

  /** 补全的候选（completions@1） */
  const candidates = (ws: string, trigger: string, dir?: string) =>
    request<string[]>(ws, "completions/candidates", { trigger, ...(dir !== undefined ? { dir } : {}) }).catch(() => [] as string[]);

  /** 插件的键 */
  async function runKey(ws: string, key: string) {
    await request(ws, "keys/run", { key }).catch(failed);
  }

  /** job 的键是 "工作区键#job" */
  async function stopJob(key: string) {
    const j = state.jobs[key];
    if (j) await request(j.ws, "job/stop", { job: j.job }).catch(failed);
  }

  async function jobOutput(key: string): Promise<Text | undefined> {
    const j = state.jobs[key];
    if (!j) return undefined;
    try {
      return (await request<{ output: Text }>(j.ws, "job/output", { job: j.job })).output;
    } catch (e) {
      failed(e);
      return undefined;
    }
  }

  const sessionRequest = (id: string, method: string) => {
    const ws = wsOf(id);
    if (ws) void request(ws, method, { session: id }).catch(failed);
  };
  const abort = (id: string) => sessionRequest(id, "session/abort");
  const unqueue = (id: string) => sessionRequest(id, "session/unqueue");

  /** 每个会话各自节流：200 ms 内换到别的会话，前一个会话最后的输入照样发出去 */
  /** 插件要在当前输入框里插的字（WebContext.insertDraft）：每次是新的对象，同样的字插两次也认得出来 */
  const [draftInsert, setDraftInsert] = createSignal<{ text: string }>();
  /** 输入框接过了 draftFrom 的草稿 */
  const tookDraft = (id: string) => update((a) => void (a.sessions[id] && (a.sessions[id].draftFrom = undefined)));
  const draftTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 输入框变了：节流后告诉 jade（插件的 Draft.text() 读这份） */
  function draftChanged(id: string, text: string) {
    clearTimeout(draftTimers.get(id));
    draftTimers.set(
      id,
      setTimeout(() => {
        draftTimers.delete(id);
        const ws = wsOf(id);
        if (ws) conns.get(ws)?.notify("draft/changed", { session: id, text });
      }, DRAFT_MS),
    );
  }

  /** 展开一项：取它的完整内容 */
  async function details(id: string, itemId: string) {
    const s = state.sessions[id];
    if (!s || s.details[itemId]) return;
    try {
      const found = await request<{ details?: Text; card?: CardBlock[] }>(s.ws, "item/details", { session: id, id: itemId });
      update((a) => {
        const t = a.sessions[id];
        if (t) t.details[itemId] = found;
      });
    } catch (e) {
      failed(e);
    }
  }

  /**
   * 打开一轮的 diff 审阅，看其中一个文件：右栏里声明了 turnChanges 的插件 tab（jade/undo）画它。
   * 没有这样的插件时在右栏预览这个文件。changes 不给时从对话里的 turn 项抄
   */
  function openReview(session: string, turn: string, path: string, changes?: FileChange[]) {
    const s = state.sessions[session];
    if (!s) return;
    if (!slots.panels().some((k) => k.turnChanges)) return openFileAt(s.ws, path);
    const item = s.items.find((i) => i.kind === "turn" && i.id === turn);
    const listed = changes ?? (item?.kind === "turn" ? (item.changes ?? []) : (state.review?.session === session && state.review.turn === turn ? state.review.changes : []));
    // 右栏切到改动的 tab、打开右栏：Shell 跟着 review 做
    update((a) => void (a.review = { session, turn, changes: listed, path }));
  }

  /** 用系统的默认程序打开工作区里的一个文件 */
  const openWith = options.openFile ? (ws: string, path: string) => options.openFile!(state.workspaces[ws]?.cwd ?? "", path) : undefined;

  /**
   * 对话里点了文件链接：在右栏预览这个文件（打开右栏），有行号时跳到那一行。路径从会话的工作区算；工作区外的绝对路径也预览（只读），
   * 出了工作区的相对路径只提示一下。
   * 文件在不在由预览去读，没有时预览里写着为什么打不开
   */
  function openFileAt(ws: string, path: string, line?: number) {
    const cwd = state.workspaces[ws]?.cwd;
    const rel = cwd ? linkPath(cwd, path) : undefined;
    if (!rel) return toast(m().outsideFolder(path), "warning");
    panel.openFile(ws, rel, false, line);
    prefs.setReviewOpen(true);
  }

  /** 关掉改动的 tab */
  function closeReview() {
    update((a) => void (a.review = undefined));
  }

  /** 回答一个对话框：选项的 value、输入的文字，或者 ask_user 每个问题的回答；不给就是取消 */
  const answer = (key: number, value?: string | string[]) => answers.get(key)?.(value);
  const dismiss = (key: number) => update((a) => void (a.toasts = a.toasts.filter((t) => t.key !== key)));

  /** 闲着的工作区：没有会话开着、没有对话框在等、没有后台任务在跑、没有请求没回来（插件的按钮、装更新）。闲够 idleMs 就结束它的 jade */
  function sweep(now = Date.now()) {
    for (const ws of conns.keys()) {
      const busy =
        Object.values(state.sessions).some((s) => s.ws === ws) ||
        state.dialogs.some((d) => d.ws === ws) ||
        Object.values(state.jobs).some((j) => j.ws === ws && !j.done) ||
        (inflight.get(ws) ?? 0) > 0;
      if (busy) {
        idleSince.delete(ws);
        continue;
      }
      const since = idleSince.get(ws);
      if (since === undefined) idleSince.set(ws, now);
      else if (now - since >= idleMs) stop(ws);
    }
  }
  const sweeper = setInterval(sweep, Math.min(60_000, Math.max(50, idleMs / 4)));

  /** 窗口关之前：让每个 jade 关好会话 */
  const shutdown = () => {
    clearInterval(sweeper);
    for (const t of draftTimers.values()) clearTimeout(t);
    draftTimers.clear();
    for (const id of [...early.keys()]) unhold(id);
    for (const ws of new Set([...conns.keys(), ...recovering.keys()])) stop(ws);
  };

  /** 测试用：哪些工作区的 jade 起着 */
  const running = () => [...conns.keys()];

  return {
    state,
    boot,
    addFolder,
    removeFolder,
    deleteSession,
    renameSession,
    deleteFolder,
    select,
    showOverview,
    retry,
    wake,
    recheck,
    installJade,
    newSession,
    tookDraft,
    openSession,
    openIn,
    closeSession,
    watch,
    unwatch,
    currentWs,
    settingsWs,
    restartWorkspace,
    restart,
    restarts,
    reconnect,
    openSettings,
    closeSettings,
    showPage,
    pluginCall,
    pluginSubscribe,
    provider,
    sendIn,
    newDraft,
    showView,
    candidates,
    runKey,
    stopJob,
    jobOutput,
    loadItems,
    submit,
    draftHome,
    abort,
    unqueue,
    draftChanged,
    ...(options.onHoldKey ? { onHoldKey: options.onHoldKey } : {}),
    ...(options.screenNote ? { screenNote: options.screenNote } : {}),
    draftInsert,
    insertDraft: (text: string) => void setDraftInsert({ text }),
    details,
    openReview,
    openFileAt,
    closeReview,
    openWith,
    toast,
    answer,
    dismiss,
    showMore,
    refreshList,
    sweep,
    running,
    shutdown,
  };
}
