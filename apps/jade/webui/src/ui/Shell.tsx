// 窗口的布局（照 deepseek-harness）：左边侧栏是"工作区 → 会话"，底部是设置；中间是对话（或轨迹）和输入框，底下是状态栏。
// 侧栏可以收起（Ctrl+B）、拖宽窄；窄窗口里它是盖在上面的抽屉。
// 没选文件夹时中间是活跃度的方块图和最近的文件夹（Overview.tsx）；选中的工作区的 jade 起不来、退出了时说明原因，可以重试。
// 找不到 jade 时中间是装 jade 的页（Setup.tsx）。
// 模型和权限模式在输入框下面；子 Agent 的对话是只读的，标题栏上可以回到打开它的会话

import { createEffect, createMemo, createSignal, For, type JSX, lazy, Match, on, onCleanup, onMount, Show, Suspense, Switch } from "solid-js";
import type { App } from "../app.ts";
import { ago } from "../format.ts";
import { emptySession, inlineDialog, type SessionState, shownDialog, shownWorkspaces, type WorkspaceState, type Phase } from "../store.ts";
import { Composer, dropDraft, type Files } from "./Composer.tsx";
import { Ask } from "./Ask.tsx";
import { DecideInput, DecideSelect } from "./Decide.tsx";
import { Dialogs } from "./Dialogs.tsx";
import { keySpec } from "../keys.ts";
import { backCloses } from "../back.ts";
import { createResize } from "./drag.ts";
import { I } from "./icons.tsx";
import { narrow, prefs, touch } from "../prefs.ts";
import { DIFF, panel, panelLayout, type PanelHost } from "../panel.ts";
import { Overview } from "./Overview.tsx";
import { Setup } from "./Setup.tsx";
import { createWebContext, SlotIcon, SlotMount } from "./Slots.tsx";
import { resolveText, slots } from "../slots.ts";
import { locale } from "../i18n.ts";
import { hostText } from "../host-text.ts";
import { Jobs } from "./Toolbar.tsx";
import { keepInView, Menu } from "./Menu.tsx";
import { Txt } from "./Txt.tsx";
import { Viewer } from "./Viewer.tsx";
import type { RemoteHost } from "./Remote.tsx";
import { WindowControls } from "./Window.tsx";
import { UpdateIndicator } from "./UpdateIndicator.tsx";
import { watchStale } from "../fresh.ts";

// 对话、右栏、设置、轨迹包含 markdown-it、highlight.js 等重模块：按需加载，让首屏（概览/空工作区）启动更快
const Conversation = lazy(() => import("./Conversation.tsx").then((m) => ({ default: m.Conversation }), () => ({ default: () => <LoadFailed /> })));
const Panel = lazy(() =>
  import("./Panel.tsx").then(
    (m) => ({ default: m.Panel }),
    () => ({ default: ((p) => <Show when={p.shown}><LoadFailed width={p.width} /></Show>) as typeof import("./Panel.tsx").Panel }),
  ),
);
const Settings = lazy(() => import("./Settings.tsx").then((m) => ({ default: m.Settings }), () => ({ default: ((p) => <LoadFailed floating onClose={() => p.app.closeSettings()} />) as typeof import("./Settings.tsx").Settings })));

/**
 * 用到时才加载的一块没加载成：jade 升级并重启过，页面还是旧的（同一个 jade 里旧文件都留着，见 plugins/webui/server.ts 的
 * keepAssets），或者网络断了。浏览器会记住失败的模块，再点也没用，要重新加载页面
 */
function LoadFailed(props: { width?: number; floating?: boolean; onClose?: () => void }) {
  const onKey = (e: KeyboardEvent) => void (e.key === "Escape" && props.onClose?.());
  window.addEventListener("keydown", onKey);
  onCleanup(() => window.removeEventListener("keydown", onKey));
  return (
    <div class={`load-failed ${props.floating ? "floating" : ""}`} role="alert" style={props.width !== undefined ? { width: `${props.width}px` } : {}}>
      <p>{m().loadFailed}</p>
      <button class="primary" onClick={() => location.reload()}>
        {m().reload}
      </button>
      {/* 盖住整个窗口的：能退回去，写了一半的先存下来 */}
      <Show when={props.onClose}>
        <button onClick={() => props.onClose!()}>{m().back}</button>
      </Show>
    </div>
  );
}
// 吉祥物：jade 的 logo（apps/jade/assets/logo.svg），应用图标也是从它画的
import mascot from "../../../assets/logo.svg";
import { messages } from "../i18n.ts";
import { createDesktopUpdates, type DesktopUpdateController, type Updates } from "../desktop-updates.ts";
import { CHECK_EVERY_MS } from "../updates.ts";
import type { AskParams, InputParams, SelectParams, StatusSegment } from "../protocol.ts";

const m = messages(
  {
    showSidebar: "Show the sidebar (Ctrl+B)",
    hideSidebar: "Hide the sidebar (Ctrl+B)",
    hideChanges: "Hide the panel",
    showChanges: "Show the panel: changes, files, terminals",
    conversation: "Conversation",
    chat: "Chat",
    newSession: "New session",
    back: "Back",
    subagent: "Sub-agent",
    subOf: (title: string) => `of ${title} · read only`,
    working: "Working",
    notRunningIn: (folder: string) => `jade is not running in ${folder}`,
    tryAgain: "Try again",
    lost: "Disconnected from jade. Reconnecting…",
    retryNow: "Retry now",
    loadFailed: "This part of the window could not be loaded. Jade may have been updated; reload the window to go on.",
    reload: "Reload",
    updated: (restart: boolean): string => (restart ? "Jade was updated · Restart" : "Jade was updated · Reload"),
    updatedHint: "This window still shows the version from before the update.",
    ask: (folder: string) => `What should jade do in ${folder}?`,
    starting: "Starting jade…",
    overview: "Overview",
    workspaces: "Workspaces",
    addFolder: "Add a folder",
    loadingSessions: "Loading sessions",
    moreFolders: "Show more folders",
    settings: "Settings",
    dragResize: "Drag to resize",
    phaseAttention: "Open · waiting for your answer",
    phaseBusy: "Open · working",
    phaseFailed: "Open · the last turn failed",
    phaseIdle: "Open · idle",
    waitingAnswer: "Waiting for your answer",
    unread: "Finished · you have not looked at it yet",
    notRunning: (why: string) => `jade is not running: ${why}`,
    newInFolder: "New session in this folder",
    deleteFolder: "Delete this folder's sessions and remove it from the list",
    deleteSession: "Delete this session",
    deleting: "Deleting…",
    sessionActions: "More actions",
    rename: "Rename",
    copyIdShort: "Copy session ID",
    renameSession: "Rename (double-click the title too)",
    renameHint: "Enter saves · Esc cancels · empty for the automatic title",
    copyId: (id: string) => `Copy the session ID (${id})`,
    idCopied: "Session ID copied",
    closeSession: "Close (it can be resumed)",
    noSessions: "No sessions yet",
    showMore: "Show more",
    gitBranch: "Git branch",
    spentMoney: (amount: string) => `spent ${amount}`,
    moreStatus: "More status",
  },
  {
    showSidebar: "显示侧栏 (Ctrl+B)",
    hideSidebar: "隐藏侧栏 (Ctrl+B)",
    hideChanges: "隐藏右栏",
    showChanges: "显示右栏：改动、文件、终端",
    conversation: "对话",
    chat: "对话",
    newSession: "新会话",
    back: "返回",
    subagent: "子 Agent",
    subOf: (title) => `来自「${title}」· 只读`,
    working: "运行中",
    notRunningIn: (folder) => `jade 没有在 ${folder} 中运行`,
    tryAgain: "重试",
    lost: "和 jade 的连接断了，正在重连……",
    retryNow: "马上重试",
    loadFailed: "界面的这一部分没有加载成功，可能是 jade 刚更新过。重新加载窗口就好。",
    reload: "重新加载",
    updated: (restart) => (restart ? "Jade 已更新 · 重启" : "Jade 已更新 · 重新加载"),
    updatedHint: "这个窗口还是更新之前的版本。",
    ask: (folder) => `要 jade 在 ${folder} 里做什么？`,
    starting: "正在启动 jade…",
    overview: "概览",
    workspaces: "文件夹",
    addFolder: "添加文件夹",
    loadingSessions: "正在加载会话",
    moreFolders: "显示更多文件夹",
    settings: "设置",
    dragResize: "拖动调整宽度",
    phaseAttention: "已打开 · 等你回答",
    phaseBusy: "已打开 · 运行中",
    phaseFailed: "已打开 · 上一轮失败",
    phaseIdle: "已打开 · 空闲",
    waitingAnswer: "等你回答",
    unread: "跑完了 · 还没看",
    notRunning: (why) => `jade 没有在运行：${why}`,
    newInFolder: "在这个文件夹里新建会话",
    deleteFolder: "删除这个文件夹的会话，并把它从列表中移除",
    deleteSession: "删除这个会话",
    deleting: "正在删除",
    sessionActions: "更多操作",
    rename: "重命名",
    copyIdShort: "复制会话 ID",
    renameSession: "重命名（也可以双击标题）",
    renameHint: "回车保存 · Esc 取消 · 留空恢复自动标题",
    copyId: (id) => `复制会话 ID（${id}）`,
    idCopied: "已复制会话 ID",
    closeSession: "关闭（之后可以恢复）",
    noSessions: "还没有会话",
    showMore: "显示更多",
    gitBranch: "Git 分支",
    spentMoney: (amount) => `花费 ${amount}`,
    moreStatus: "更多状态",
  },
);

/** 外壳（Tauri 一侧）给窗口的：选文件夹、打开文件、图片附件 */
export interface Host {
  /** 窗口是不是旧的：jade 在它开着时更新过（fresh.ts）；开发服务器的页面和测试里没有 */
  stale?(): Promise<boolean>;
  pickFolder(): Promise<string | undefined>;
  /** 用默认程序打开文件；远程时没有（会在电脑上打开） */
  openFile?(cwd: string, path: string): Promise<void>;
  /** 设置里的“远程”页；只在运行 jade 的电脑上有 */
  remote?: RemoteHost;
  files?: Files;
  /** 右栏的工作区文件和终端；测试里没有 */
  panel?: PanelHost;
  /** 桌面版自己的版本和更新检查（updates.ts）；测试里没有 */
  updates?: Updates;
  /** 用默认浏览器打开网址（只放行桌面版的发布页和 Node 的下载页）；测试里没有 */
  openUrl?: (url: string) => Promise<void>;
  /** 用默认浏览器打开对话、Markdown 预览里点的链接（http、https、mailto）；测试里没有，链接照 WebView 的默认 */
  openLink?: (url: string) => Promise<void>;
  /** false：不画窗口自己的标题栏按钮（浏览器里，web.tsx）；不给时画 */
  windowControls?: false;
  /** true：外壳支持 set_content_protected（只在桌面版窗口里显示截图隐藏设置） */
  canConceal?: boolean;
}

export type { Updates } from "../desktop-updates.ts";


/** 界面出来这么久以后取设置、右栏的代码 */
const PRELOAD_MS = 1500;

/** 侧栏开着没有、开关它：宽窗口记在设置里，窄窗口是抽屉（不记） */
interface Side {
  shown: () => boolean;
  toggle: () => void;
}

export function Shell(props: { app: App; host: Host }) {
  const a = props.app;
  const st = a.state;
  const host = props.host.updates;
  // Windows 上装更新之前 Rust 先让所有 jade 退出（安装包接手后进程直接退出）；没装上时把原来起着的工作区重新连上
  const desktopUpdates = host
    ? createDesktopUpdates(
        {
          ...host,
          async install() {
            const running = a.running();
            try {
              await host.install();
            } catch (e) {
              for (const ws of running) void a.reconnect(ws);
              throw e;
            }
          },
        },
        () => prefs.updateChannel(),
      )
    : undefined;
  // 后台检查：启动画面淡出之后查一次，之后每次查完隔 CHECK_EVERY_MS 再查（比缓存的有效期稍长，必定联网）。
  // 设置里打开、关掉自动更新马上生效。只有界面自己跑在 Vite 开发服务器上时不查；
  // bunx tauri dev 的壳打开的是 jade --web 发的构建产物（webui/ui），DEV 恒为 false，照样会查
  const [outdated, setOutdated] = createSignal(false);
  if (props.host.stale) onCleanup(watchStale(props.host.stale, () => setOutdated(true)));
  let renewing = false;
  /** 桌面版连 jade --web 一起重启（有事在跑时先问），浏览器里重新加载页面就行：正在跑的不受影响 */
  const renew = () => {
    if (a.restarts !== "app") return location.reload();
    if (renewing) return;
    renewing = true;
    // 一个工作区都没连着也能重启：ws 只用来问要不要停掉在跑的
    a.restart(a.currentWs() ?? a.settingsWs() ?? "")
      .catch((e: unknown) => a.toast(e instanceof Error ? e.message : String(e), "error"))
      .finally(() => (renewing = false));
  };
  const Outdated = () => (
    <Show when={outdated()}>
      <div class="update-entry">
        <button class="update-pill ready" title={m().updatedHint} onClick={renew}>
          <I.update size={13} />
          <span>{m().updated(a.restarts === "app")}</span>
        </button>
      </div>
    </Show>
  );
  const [restored, setRestored] = createSignal(false);
  onMount(() => void desktopUpdates?.restore().finally(() => setRestored(true)));
  // 界面出来以后就把对话这一块取好：第一次点开会话不用再等
  onMount(() => void Conversation.preload());
  // 设置、右栏也取好，等首屏忙完：第一次点开时不空一下
  onMount(() => {
    const timer = setTimeout(() => void Promise.all([Settings.preload(), import("./Panel.tsx").then((p) => props.host.panel && p.shellsOf(props.host.panel))]), PRELOAD_MS);
    onCleanup(() => clearTimeout(timer));
  });
  createEffect(() => {
    const u = desktopUpdates;
    if (!u || !restored() || !prefs.checkUpdates() || import.meta.env.DEV) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gone = false;
    const loop = (delay: number) => {
      timer = setTimeout(() => {
        void u.check(true).finally(() => {
          if (!gone) loop(CHECK_EVERY_MS);
        });
      }, delay);
    };
    loop(5000);
    onCleanup(() => {
      gone = true;
      clearTimeout(timer);
    });
  });
  const choose = async () => {
    const dir = await props.host.pickFolder();
    if (dir) await a.addFolder(dir);
  };
  const session = () => (st.current ? st.sessions[st.current] : undefined);
  /** 右栏：和侧栏一样用按钮开关，记着开没开；在对话里点了改了的文件时自己打开，切到改动 tab */
  const changes: Side = {
    shown: () => prefs.reviewOpen(),
    toggle: () => prefs.setReviewOpen(!prefs.reviewOpen()),
  };
  const startedOpen = prefs.reviewOpen();
  const [panelMounted, setPanelMounted] = createSignal(startedOpen);
  createEffect(() => {
    if (panelMounted()) return;
    const ws = session()?.ws ?? st.selected;
    if (changes.shown() || (ws && panel.tabsOf(ws).length > 0)) setPanelMounted(true);
  });
  createEffect(
    on(
      [() => st.review, () => st.review?.path],
      ([r]) => {
        if (!r) return;
        prefs.setReviewOpen(true);
        const ws = st.sessions[r.session]?.ws;
        if (ws) panel.activate(ws, DIFF);
      },
      { defer: true },
    ),
  );
  /** 盖着中间的插件侧栏页 */
  const page = createMemo(() => (st.page ? slots.page(st.page, "sidebar") : undefined));
  /** 没有会话开着时中间显示的工作区：选中的；没选时是方块图 */
  const stage = () => (st.selected ? st.workspaces[st.selected] : undefined);
  /** 选中了工作区、没有打开的会话：直接打字就在这里开一个新的。当成一个空会话画；发出去的第一条先画在里面，会话开好了接着是它 */
  const fresh = createMemo<SessionState | undefined>(() => {
    const w = stage();
    if (session() || !w || st.setup || w.process === "failed") return undefined;
    return { ...emptySession(`ws:${st.selected!}`, st.selected!), sending: w.sending };
  });
  const here = () => session() ?? fresh();
  // 侧栏、对话、右栏怎么摆（panel.ts 的 panelLayout，照 deepseek-harness）：看窗口宽、用户的侧栏设置、右栏开没开。
  // 三个并排放不下时侧栏让出来，当抽屉用（sideDrawer），用户的设置不动
  const [winW, setWinW] = createSignal(window.innerWidth);
  const onResize = () => setWinW(window.innerWidth);
  window.addEventListener("resize", onResize);
  onCleanup(() => window.removeEventListener("resize", onResize));
  const layout = createMemo(() =>
    panelLayout({ window: winW(), side: prefs.sidebarCollapsed() ? 0 : prefs.sidebarWidth(), want: prefs.reviewWidth(), open: changes.shown(), narrow: narrow() }),
  );
  const drawerMode = () => layout().sideDrawer;
  // 换档（并排 ↔ 盖满）时右栏的宽度过渡一下，对话像侧栏收起那样被挤掉；平时改窗口宽度不过渡，不然右栏跟不上窗口
  const [switching, setSwitching] = createSignal(false);
  let switchTimer: ReturnType<typeof setTimeout> | undefined;
  // 单独做成 memo：layout 每次都是新对象，on(() => layout().mode) 会在每次改宽度时都跑，
  // 拖宽右栏时 panel-switching 一直开着，宽度带着 0.2s 过渡追鼠标，拖起来发粘
  const mode = createMemo(() => layout().mode);
  createEffect(
    on(
      mode,
      () => {
        setSwitching(true);
        clearTimeout(switchTimer);
        switchTimer = setTimeout(() => setSwitching(false), 250);
      },
      { defer: true },
    ),
  );
  onCleanup(() => clearTimeout(switchTimer));
  const [drawer, setDrawer] = createSignal(false);
  const side: Side = {
    shown: () => (drawerMode() ? drawer() : !prefs.sidebarCollapsed()),
    toggle: () => (drawerMode() ? setDrawer(!drawer()) : prefs.setSidebarCollapsed(!prefs.sidebarCollapsed())),
  };
  // 侧栏、右栏正在滑（过渡 0.2 s）：这一会儿远处的对话不排版（styles.css 的 .sliding）
  const [sliding, setSliding] = createSignal(false);
  let slideTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    on(
      [() => side.shown(), () => changes.shown(), mode],
      () => {
        setSliding(true);
        clearTimeout(slideTimer);
        slideTimer = setTimeout(() => setSliding(false), 250);
      },
      { defer: true },
    ),
  );
  onCleanup(() => clearTimeout(slideTimer));
  // 窄窗口里选了会话、文件夹或插件侧栏页：抽屉收起来，让出地方
  createEffect(on([() => st.current, () => st.selected, () => st.page], () => setDrawer(false), { defer: true }));
  createEffect(on(drawerMode, () => setDrawer(false), { defer: true }));

  // 插件画的下拉（模型、设置里的选项）打开后也不伸到窗口外面
  const onMenu = () => document.querySelectorAll<HTMLElement>(".menu-pop").forEach(keepInView);
  window.addEventListener("click", onMenu);
  onCleanup(() => window.removeEventListener("click", onMenu));

  // 手机上返回键先收起的，从上到下：设置、侧栏、右栏、插件的页（定时任务）、子 Agent 的对话、轨迹
  const shown = () => (st.current ? st.sessions[st.current] : undefined);
  const covered = createMemo(() => narrow() && (!!st.settings || drawer() || changes.shown() || !!st.page || !!shown()?.watch || (!!shown() && !!viewOf(shown()!))));
  const layers = backCloses({
    open: covered,
    close: () => {
      if (st.settings) a.closeSettings();
      else if (drawer()) setDrawer(false);
      else if (changes.shown()) prefs.setReviewOpen(false);
      else if (st.page) a.showPage(undefined);
      else if (shown()?.watch) void a.unwatch(st.current!);
      else if (st.current) a.showView(st.current, "chat");
    },
  });
  createEffect(on(covered, layers.changed));
  onCleanup(layers.dispose);

  // 插件的键（keys@1）：现在看的工作区的 jade 登记了的才接；没人登记的 Ctrl+B 开关侧栏
  const onKey = (e: KeyboardEvent) => {
    // 终端里的键都给 shell（Ctrl+B 在 shell 里是左移一格）
    if (e.target instanceof Element && e.target.closest(".panel-term")) return;
    const spec = keySpec(e);
    const ws = a.currentWs();
    // 别的会话在等回答的不算
    if (!spec || shownDialog(st)) return;
    if (ws && st.workspaces[ws]?.keys?.includes(spec)) {
      e.preventDefault();
      void a.runKey(ws, spec);
    } else if (spec === "ctrl+b") {
      e.preventDefault();
      side.toggle();
    }
  };
  window.addEventListener("keydown", onKey);
  onCleanup(() => window.removeEventListener("keydown", onKey));

  // Markdown 里的链接（对话、预览）：WebView 里 target=_blank 什么也不做，交给系统浏览器；别的写法（相对路径、#锚点）不跳走窗口。
  // 看原样写的 href：界面跑在 http://127.0.0.1 上，link.href 会把相对路径、#锚点也解析成 http:// 的地址
  const openLink = props.host.openLink;
  if (openLink) {
    const onLink = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || !(e.target instanceof Element)) return;
      const link = e.target.closest<HTMLAnchorElement>("a[href]");
      if (!link?.closest(".md")) return;
      e.preventDefault();
      const raw = link.getAttribute("href")?.trim() ?? "";
      if (/^(https?:|mailto:)/i.test(raw)) openLink(link.href).catch((err) => console.warn(`cannot open ${link.href}`, err));
    };
    window.addEventListener("click", onLink);
    onCleanup(() => window.removeEventListener("click", onLink));
  }

  return (
    <div class={`shell ${side.shown() ? "side-shown" : "side-hidden"} ${narrow() ? "narrow" : ""} ${props.host.windowControls === false ? "no-controls" : ""} ${drawerMode() ? "side-drawer" : ""} panel-${layout().mode} ${changes.shown() ? "panel-open" : ""} ${switching() ? "panel-switching" : ""} ${sliding() ? "sliding" : ""}`}>
      <Sidebar app={a} choose={choose} side={side} openSettings={() => {
        setDrawer(false);
        a.openSettings();
      }} updates={desktopUpdates} outdated={<Outdated />} />
      <Show when={drawerMode() && drawer()}>
        <div class="drawer-mask" onClick={() => setDrawer(false)} />
      </Show>
      {/* 右边一块：最上面一行只有窗口的按钮（拖动窗口用），下面是对话和改动栏 */}
      <div class="work">
        <div class="window-bar" data-tauri-drag-region>
          {/* 侧栏收起时，侧栏顶部的更新入口挪到这一行的最左边（同一高度），图标和下面标题栏的吉祥物左对齐 */}
          <Show when={!side.shown()}>
            <Outdated />
            <Show when={desktopUpdates}>
              <UpdateIndicator updates={desktopUpdates!} onDetails={() => a.openSettings("about")} />
            </Show>
          </Show>
          <Show when={props.host.windowControls !== false}>
            <WindowControls />
          </Show>
        </div>
        <div class="work-body">
          <main>
            {/* 插件注册的侧栏页（例如 jade/schedule 的定时任务页）盖住会话和空白页 */}
            <Show when={page()}>
              {(p) => {
                return (
                  <>
                    <TopBar side={side} changes={changes} />
                    <SlotMount class="slot-page" plugin={p().plugin} key={`${p().plugin}:${p().id}`} context={() => createWebContext(a, p().plugin)} render={(el, ctx) => p().render(el, ctx)} />
                  </>
                );
              }}
            </Show>
            {/* 盖着时藏起来不拆：回来时不用把整个对话、输入框重画一遍 */}
            <div class={`chat ${page() ? "covered" : ""}`}>
              <Show when={session()} fallback={<TopBar side={side} changes={changes} />}>
                {(s) => <Header app={a} s={s()} side={side} changes={changes} />}
              </Show>
              <Show
                when={here()}
                fallback={
                  // 找不到 jade：先装上它
                  <Show when={!st.setup} fallback={<Setup app={a} setup={st.setup!} {...(props.host.openUrl ? { openUrl: props.host.openUrl } : {})} />}>
                    <Show when={stage()} fallback={<Overview app={a} choose={() => void choose()} />}>
                      {(w) => <Failure app={a} ws={st.selected!} w={w()} />}
                    </Show>
                  </Show>
                }
              >
                {(s) => (
                  // 空白页、刚开的空会话、有了消息的对话是同一块：换来换去时输入框一直是那一个，光标、写到一半的字、插件的按钮都不重来
                  <div class={blank(s()) ? "stage" : "talk"}>
                    <Show when={!blank(s())} fallback={<StageHead cwd={st.workspaces[s().ws]?.cwd ?? ""} />}>
                      {/* 占着对话的位置：不然下面的输入框先跳到上面再跳回来 */}
                      <Suspense fallback={<div class="conv-wrap" />}>
                        <Show when={viewOf(s())} keyed fallback={<Conversation app={a} s={s()} files={props.host.panel} />}>
                          {(v) => (
                            <SlotMount
                              class="session-view"
                              plugin={v.plugin}
                              key={`${v.plugin}:${v.id}:${s().id}`}
                              context={() => createWebContext(a, v.plugin, s().ws, s().id)}
                              render={(el, ctx) => v.render(el, ctx)}
                            />
                          )}
                        </Show>
                      </Suspense>
                    </Show>
                    {/* jade 还在起也能打字、发送：发送会等它起好 */}
                    <Show when={!session() && stage()?.process === "starting"}>
                      <p class="t-dim stage-wait">
                        <I.busy spin /> {m().starting}
                      </p>
                    </Show>
                    <Bottom app={a} s={session()} composer={!s().watch && !viewOf(s())} files={props.host.files} />
                  </div>
                )}
              </Show>
            </div>
            <Lost app={a} />
            <StatusBar app={a} />
          </main>
          {/* 右栏：改动、工作区文件、终端的 tab。首次打开或已有 tab 时才挂载，之后一直挂着，藏起来时 tab 都还在，终端不断 */}
          <Show when={panelMounted()}>
            <Suspense>
              <Panel app={a} {...(props.host.panel ? { host: props.host.panel } : {})} shown={changes.shown()} animateOnMount={!startedOpen} width={layout().width} overlay={layout().mode === "full"} openFile={props.host.openFile} onClose={changes.toggle} />
            </Suspense>
          </Show>
        </div>
      </div>
      <Show when={st.settings}>
        <Suspense>
          <Settings app={a} updates={desktopUpdates} canConceal={props.host.canConceal === true} remote={props.host.remote} />
        </Suspense>
      </Show>
      <Dialogs app={a} />
      <Toasts app={a} updates={props.host.updates} />
      <Viewer />
    </div>
  );
}

/**
 * 对话下面的一块：平时是输入框；jade 在这个会话里问用户时（ask_user 的问题、审批、/model 的提问）换成那张卡片，
 * 输入框藏起来不卸掉，写了一半的字和附件留着。轨迹视图、旁观的会话没有输入框，但卡片照样显示在这里
 */
function Bottom(props: { app: App; s: SessionState | undefined; composer: boolean; files?: Files }) {
  const asking = createMemo(() => {
    // 盖着插件的页时先不画：它接整个窗口的键
    if (props.app.state.page && slots.page(props.app.state.page, "sidebar")) return undefined;
    const d = inlineDialog(props.app.state);
    return d && d.session === props.s?.id ? d : undefined;
  });
  return (
    <>
      <Show when={asking()} keyed>
        {(d) => (
          <div class="composer">
            <Switch>
              <Match when={d.kind === "ask"}>
                <Ask app={props.app} key={d.key} p={d.params as AskParams} />
              </Match>
              <Match when={d.kind === "select"}>
                <DecideSelect app={props.app} key={d.key} p={d.params as SelectParams} />
              </Match>
              <Match when={d.kind === "input"}>
                <DecideInput app={props.app} key={d.key} p={d.params as InputParams} />
              </Match>
            </Switch>
          </div>
        )}
      </Show>
      <Show when={props.composer}>
        <div class="composer-slot" style={asking() ? { display: "none" } : {}}>
          <Composer app={props.app} s={props.s} files={props.files} />
        </div>
      </Show>
    </>
  );
}

/** 侧栏收起时标题栏最左边的按钮：平时是吉祥物，指上去变成侧栏的图标 */
function SideToggle(props: { side: Side }) {
  return (
    <Show when={!props.side.shown()}>
      <button class="icon-button side-toggle" title={m().showSidebar} onClick={props.side.toggle}>
        <img class="side-toggle-logo" src={mascot} alt="" />
        <I.sidebar class="side-toggle-icon" />
      </button>
    </Show>
  );
}

/** 没有会话时的标题栏：拖动窗口用，侧栏收起时有开侧栏的按钮 */
function TopBar(props: { side: Side; changes: Side; children?: JSX.Element }) {
  return (
    <header class="title bare" data-tauri-drag-region>
      <SideToggle side={props.side} />
      <span class="spacer" data-tauri-drag-region />
      <ChangesToggle changes={props.changes} />
    </header>
  );
}

/** 子 Agent 的标题栏里父会话的标题最多这么多字，完整的在提示里 */
const TITLE_CHARS = 10;
const short = (t: string) => {
  const chars = [...t];
  return chars.length > TITLE_CHARS ? `${chars.slice(0, TITLE_CHARS).join("")}…` : t;
};

/** 标题栏最右边：开关右栏 */
function ChangesToggle(props: { changes: Side }) {
  return (
    <button class={`icon-button changes-toggle ${props.changes.shown() ? "on" : ""}`} title={props.changes.shown() ? m().hideChanges : m().showChanges} onClick={props.changes.toggle}>
      <I.changes size={16} />
    </button>
  );
}

/** 会话标题栏上插件注册的工具栏按钮（toolbar 插槽） */
function ToolbarButtons(props: { app: App }) {
  return (
    <For each={slots.toolbar()}>
      {(act) => {
        const ctx = createWebContext(props.app, act.plugin);
        // 按钮随插件拿掉时清掉它 ctx.subscribe 留下的订阅
        onCleanup(() => ctx.disposeAll());
        const visible = () => {
          if (!act.when) return true;
          try {
            return act.when(ctx) !== false;
          } catch (e) {
            console.warn(`plugin ${act.plugin} toolbar.when failed:`, e);
            return false;
          }
        };
        const run = () => {
          Promise.resolve()
            .then(() => act.run?.(ctx))
            .catch((e: unknown) => props.app.toast(e instanceof Error ? e.message : String(e)));
        };
        return (
          <Show when={visible()}>
            <Show
              when={act.render}
              fallback={
                <button class="icon-button" title={resolveText(act.title, locale())} aria-label={resolveText(act.title, locale())} onClick={run}>
                  <SlotIcon name={act.icon} size={16} />
                </button>
              }
            >
              {(render) => (
                <SlotMount class="toolbar-slot" plugin={act.plugin} key={`${act.plugin}:${act.id}`} context={() => createWebContext(props.app, act.plugin)} render={(el, c) => render()(el, c)} />
              )}
            </Show>
          </Show>
        );
      }}
    </For>
  );
}

/** 复制会话 ID（jade --resume <ID>、找日志时用）：按钮变成对勾一会儿 */
function CopyId(props: { id: string }) {
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const copy = (e: MouseEvent) => {
    e.stopPropagation();
    void navigator.clipboard?.writeText(props.id).then(() => {
      setCopied(true);
      clearTimeout(timer);
      timer = setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };
  return (
    <button class="icon-button copy-id" title={copied() ? m().idCopied : m().copyId(props.id)} aria-label={m().copyId(props.id)} onClick={copy}>
      <Show when={copied()} fallback={<I.id size={13} />}>
        <I.done size={13} />
      </Show>
    </button>
  );
}

/** 会话现在看的插件视图（会话视图插槽，例如 jade/trace 的轨迹）；看对话、或那个视图的插件没了时 undefined */
const viewOf = (s: SessionState) => (s.view && s.view !== "chat" ? slots.view(s.view) : undefined);

/** 对话和插件的会话视图（例如轨迹）的切换：标题栏里的标签，选中的下面一道线；没有插件视图时不显示 */
function Views(props: { app: App; s: SessionState }) {
  const view = () => viewOf(props.s)?.id ?? "chat";
  const tab = (id: string, label: string, title: string | undefined) => (
    <button role="tab" aria-selected={view() === id} class={view() === id ? "on" : ""} title={title} onClick={() => props.app.showView(props.s.id, id)}>
      {label}
    </button>
  );
  return (
    <Show when={slots.views().length}>
      <nav class="view-tabs" role="tablist">
        {tab("chat", m().chat, m().conversation)}
        <For each={slots.views()}>{(v) => tab(v.id, resolveText(v.title, locale()), v.description ? resolveText(v.description, locale()) : undefined)}</For>
      </nav>
    </Show>
  );
}

/** 标题栏：会话的标题和文件夹，对话和轨迹的切换；子 Agent 的对话是"回到…"和它的说明 */
function Header(props: { app: App; s: SessionState; side: Side; changes: Side }) {
  const st = props.app.state;
  const titleOf = (id: string) => st.sessions[id]?.title ?? st.workspaces[st.sessions[id]?.ws ?? ""]?.sessions.find((x) => x.id === id)?.title ?? m().newSession;
  return (
    <header class="title" data-tauri-drag-region>
      <SideToggle side={props.side} />
      <Show
        when={props.s.watch}
        fallback={
          <>
            <span class="title-text" title={titleOf(props.s.id)} data-tauri-drag-region>
              {titleOf(props.s.id)}
            </span>
            <span class="t-dim where" data-tauri-drag-region>
              {baseName(st.workspaces[props.s.ws]?.cwd ?? "")}
            </span>
            <CopyId id={props.s.id} />
            <Views app={props.app} s={props.s} />
            <span class="spacer" data-tauri-drag-region />
            <ToolbarButtons app={props.app} />
            <ChangesToggle changes={props.changes} />
          </>
        }
      >
        {(w) => {
          // 子会话的忙不忙不发通知：看父会话里那次调用还在不在跑
          const running = () => st.sessions[w().parent]?.items.some((i) => i.kind === "tool" && i.child === props.s.id && i.state === "running");
          return (
            <>
              <button class="icon-button back" title={m().back} onClick={() => void props.app.unwatch(props.s.id)}>
                <I.back />
              </button>
              <I.subagent />
              <span class="title-text">{m().subagent}</span>
              <span class="t-dim where" title={titleOf(w().parent)}>
                {m().subOf(short(titleOf(w().parent)))}
              </span>
              <Show when={running()}>
                <span class="badge busy" title={m().working}>
                  <I.busy spin />
                </span>
              </Show>
              <CopyId id={props.s.id} />
              <Views app={props.app} s={props.s} />
              <span class="spacer" data-tauri-drag-region />
              <ChangesToggle changes={props.changes} />
            </>
          );
        }}
      </Show>
    </header>
  );
}

/** 和 jade --web 的连接断了：说一声，正在自己重连 */
/** 断了这么久还没连上才说：多半一下就接回来了 */
const LOST_MS = 1000;
/** 正在重连。浮在对话上面，不占地方：出现、消失时输入框不动 */
function Lost(props: { app: App }) {
  const ws = () => props.app.currentWs();
  const lost = createMemo(() => !!ws() && props.app.state.workspaces[ws()!]?.lost === true);
  const [late, setLate] = createSignal(false);
  createEffect(
    on(lost, (now) => {
      setLate(false);
      if (!now) return;
      const timer = setTimeout(() => setLate(true), LOST_MS);
      onCleanup(() => clearTimeout(timer));
    }),
  );
  return (
    <Show when={lost() && late()}>
      <div class="lost" role="status">
        <I.busy spin size={13} />
        <span>{m().lost}</span>
        <button onClick={() => props.app.retry(ws()!)}>{m().retryNow}</button>
      </div>
    </Show>
  );
}

function Failure(props: { app: App; ws: string; w: WorkspaceState }) {
  return (
    <div class="failure">
      <h2>{m().notRunningIn(baseName(props.w.cwd))}</h2>
      <pre>{props.w.failure}</pre>
      <div class="row">
        <button class="primary" onClick={() => props.app.retry(props.ws)}>
          {m().tryAgain}
        </button>
      </div>
    </div>
  );
}

/** 会话里还什么都没有：没在加载、没在跑、没有更早的项，看的是对话 */
const blank = (s: SessionState) =>
  !s.loading && !s.watch && !s.more && !s.busy && !s.sending && !s.live.length && !viewOf(s) && s.items.length === 0 && s.queued.length === 0;

/** 照 deepseek-harness：标志、问句和下面的输入框一起在中间 */
function StageHead(props: { cwd: string }) {
  return (
    <>
      <img class="logo" src={mascot} alt="" />
      <p class="stage-ask">{m().ask(baseName(props.cwd))}</p>
    </>
  );
}

/** 侧栏先列这么多个工作区 */
const FOLDERS = 8;

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? p;

/** 侧栏上工作区的名字：文件夹名；同名的加上上一层（"project · demo2"） */
function displayName(st: App["state"], ws: string): { name: string; parent?: string } {
  const cwd = st.workspaces[ws]?.cwd ?? ws;
  const name = baseName(cwd);
  const clash = Object.entries(st.workspaces).some(([k, w]) => k !== ws && baseName(w.cwd).toLowerCase() === name.toLowerCase());
  if (!clash) return { name };
  return { name, parent: cwd.replace(/[\\/]+$/, "").split(/[\\/]/).at(-2) };
}

function Sidebar(props: { app: App; choose: () => void; side: Side; openSettings: () => void; updates?: DesktopUpdateController | undefined; outdated?: JSX.Element }) {
  const st = props.app.state;
  const order = createMemo(() => shownWorkspaces(st));
  /** 先列这么多个工作区，"更多"再多列；现在看的那个排在后面也列出来 */
  const [folders, setFolders] = createSignal(FOLDERS);
  const shown = createMemo(() => {
    const first = order().slice(0, folders());
    const here = props.app.currentWs();
    return here && !first.includes(here) && order().includes(here) ? [...first, here] : first;
  });
  /** 新会话开在现在看的文件夹里；没选文件夹时先选一个 */
  const fresh = () => {
    const ws = props.app.currentWs();
    if (ws) void props.app.newSession(ws);
    else props.choose();
  };
  // 拖右边缘改宽窄
  const drag = createResize();
  const resize = (e: PointerEvent) => {
    const width = prefs.sidebarWidth();
    drag(e, (dx) => prefs.setSidebarWidth(width + dx));
  };
  return (
    <aside class="sidebar" style={{ "--side-w": `${prefs.sidebarWidth()}px` }} aria-hidden={!props.side.shown()}>
      {/* 最上面一行和右边的窗口按钮同高：拖动窗口用，有桌面版更新时放更新的入口 */}
      <div class="side-top" data-tauri-drag-region>
        {props.outdated}
        <Show when={props.updates}>{(u) => <UpdateIndicator updates={u()} onDetails={() => props.app.openSettings("about")} />}</Show>
      </div>
      <div class="brand" data-tauri-drag-region>
        {/* 点标志回到没选文件夹的页（方块图） */}
        <button class="brand-home" title={m().overview} onClick={() => props.app.showOverview()}>
          <img class="brand-logo" src={mascot} alt="" />
          <span class="brand-name">Jade</span>
        </button>
        <span class="spacer" data-tauri-drag-region />
        <button class="icon-button" title={m().hideSidebar} onClick={props.side.toggle}>
          <I.sidebar />
        </button>
      </div>
      <button class="new-session" onClick={fresh}>
        <I.newSession /> {m().newSession}
      </button>
      {/* 插件注册的侧栏页（例如 jade/schedule 的定时任务页）：在新会话下面、文件夹上面 */}
      <For each={slots.pages("sidebar")}>
        {(p) => (
          <button class={`nav-item side-nav ${st.page === p.id ? "on" : ""}`} onClick={() => props.app.showPage(p.id)}>
            <SlotIcon name={p.icon} /> <span>{resolveText(p.title, locale())}</span>
          </button>
        )}
      </For>
      <div class="sidebar-head">
        <span class="name">{m().workspaces}</span>
        <button class="icon-button" onClick={props.choose} title={m().addFolder}>
          <I.folderAdd />
        </button>
      </div>
      <div class="workspaces">
        {/* 第一次的列表还没到：几行占位在闪，不写字 */}
        <Show when={st.listing && order().length === 0}>
          <div class="skeleton" aria-label={m().loadingSessions}>
            <For each={[62, 80, 48, 70, 56]}>{(w) => <div class="skeleton-row" style={{ width: `${w}%` }} />}</For>
          </div>
        </Show>
        <For each={shown()}>{(ws) => <Workspace app={props.app} ws={ws} />}</For>
        <Show when={order().length > shown().length}>
          <button class="link more" onClick={() => setFolders(folders() + FOLDERS)}>
            {m().moreFolders}
          </button>
        </Show>
        {/* 插件注册的侧栏分节（sidebar 插槽） */}
        <For each={slots.sidebars()}>
          {(sec) => {
            return (
              <div class="sidebar-section">
                <Show when={sec.title}>
                  <div class="sidebar-head">
                    <span class="name">{resolveText(sec.title!, locale())}</span>
                  </div>
                </Show>
                <SlotMount plugin={sec.plugin} key={`${sec.plugin}:${sec.id}`} context={() => createWebContext(props.app, sec.plugin)} render={(el, ctx) => sec.render(el, ctx)} />
              </div>
            );
          }}
        </For>
      </div>
      <div class="sidebar-foot">
        <button class="nav-item" onClick={props.openSettings}>
          <I.settings /> <span>{m().settings}</span>
        </button>
      </div>
      <div class="resize-handle" onPointerDown={resize} title={m().dragResize} />
    </aside>
  );
}

function phaseOf(s: SessionState): Phase {
  if (s.attention) return "attention";
  if (s.busy) return "busy";
  for (let i = s.items.length - 1; i >= 0; i--) {
    const item = s.items[i]!;
    if (item.kind === "turn") return item.reason === "error" ? "failed" : "idle";
  }
  return "idle";
}
const phaseTitle = (p: Phase): string =>
  ({ attention: m().phaseAttention, busy: m().phaseBusy, failed: m().phaseFailed, idle: m().phaseIdle })[p];

/** 会话的标记：在等回答、在跑、跑完了还没看 */
function Marks(props: { attention?: boolean; busy?: boolean | string; unread?: boolean }) {
  return (
    <Switch>
      <Match when={props.attention}>
        <span class="badge attention" title={m().waitingAnswer}>
          <I.attention />
        </span>
      </Match>
      <Match when={props.busy}>
        <span class="badge busy-dot" title={typeof props.busy === "string" ? props.busy : m().working} />
      </Match>
      <Match when={props.unread}>
        <span class="badge unread-dot" role="img" aria-label={m().unread} title={m().unread} />
      </Match>
    </Switch>
  );
}

/** 侧栏里改名的输入框：出现时选中全部文字；回车、点到别处交出文字，Esc 交出 undefined */
function RenameInput(props: { initial: string; placeholder: string; onDone: (value: string | undefined) => void }) {
  let el!: HTMLInputElement;
  let done = false;
  const finish = (value: string | undefined) => {
    if (done) return;
    done = true;
    props.onDone(value);
  };
  onMount(() => {
    // 只在出现时填：列表换新时 initial 会再算一次，不能盖掉正在打的字
    el.value = props.initial;
    el.focus();
    el.select();
  });
  return (
    <input
      ref={el}
      class="session-rename"
      placeholder={props.placeholder}
      title={m().renameHint}
      maxLength={200}
      onClick={(e) => e.stopPropagation()}
      onDblClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        // 输入法正在选字
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") {
          e.preventDefault();
          finish(el.value);
        } else if (e.key === "Escape") {
          e.preventDefault();
          finish(undefined);
        }
      }}
      onBlur={() => finish(el.value)}
    />
  );
}

/** 侧栏一行的右边：点了删除、jade 还没删完 */
function Deleting() {
  return (
    <span class="deleting t-dim" role="status">
      <I.busy spin size={13} />
      {m().deleting}
    </span>
  );
}

function Workspace(props: { app: App; ws: string }) {
  const st = props.app.state;
  const w = () => st.workspaces[props.ws]!;
  /** 这个工作区在标签页里开着的会话（子 Agent 的对话不算，它不列在侧栏） */
  const mine = createMemo(() => Object.values(st.sessions).filter((s) => s.ws === props.ws && !s.watch));
  /** 别的设备上开着的（侧栏里看得到的：在索引里，或者有标题） */
  const elsewhere = createMemo(() => Object.entries(st.live).filter(([id, x]) => x.ws === props.ws && !st.sessions[id] && (x.title || w().sessions.some((r) => r.id === id))));
  /** 其中太早、没列出来的：也列上。内容没变就还是原来的，状态变了不重画各行（正在改名的输入框还在） */
  const unlisted = createMemo(
    () => elsewhere().filter(([id]) => !w().sessions.some((r) => r.id === id)).map(([id, x]) => ({ id, title: x.title! })),
    [],
    { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  );
  // 记着的（用户点过的、展开过的）照记着的，重新打开时就是关掉时的样子；没记过的：选中的、有会话开着的、用户加的展开
  const auto = createMemo(() => st.selected === props.ws || mine().length > 0 || elsewhere().length > 0 || w().pinned);
  const open = () => prefs.folderOpen(props.ws) ?? auto();
  createEffect(() => {
    if (auto() && prefs.folderOpen(props.ws) === undefined) prefs.setFolderOpen(props.ws, true);
  });
  /** 会话：索引里的，加上开着、还没进索引的（新会话发第一条消息之前） */
  const rows = createMemo(() => {
    const listed = new Set(w().sessions.map((x) => x.id));
    const fresh = mine()
      .filter((s) => !listed.has(s.id))
      .map((s) => ({ id: s.id, title: s.title ?? m().newSession, at: undefined as string | undefined, titledBy: undefined as "user" | "model" | undefined }));
    const others = unlisted().map((x) => ({ ...x, at: undefined, titledBy: undefined }));
    return [...fresh, ...others, ...w().sessions.map((x) => ({ id: x.id, title: x.title, at: x.at, titledBy: x.titledBy }))];
  });
  type Row = ReturnType<typeof rows>[number];
  const rowIds = createMemo(() => rows().map((r) => r.id));
  const byId = createMemo(() => new Map(rows().map((r) => [r.id, r])));
  /** 有哪个起着的 jade 能改名（会话索引是全局的，用哪个都行） */
  const canRename = () => Object.values(st.workspaces).some((x) => x.info?.services.rename);
  /** 正看着的会话：子 Agent 的对话算在打开它的会话上 */
  const viewing = () => {
    const s = st.current ? st.sessions[st.current] : undefined;
    return s?.watch ? s.watch.parent : st.current;
  };
  /** 列出会话、问用户都要一会儿：这期间再点一下不能又问一遍 */
  let asking = false;
  const removeFolder = async () => {
    if (asking) return;
    asking = true;
    const ws = props.ws;
    const { app } = props;
    const ids = rowIds();
    try {
      await app.deleteFolder(ws);
    } finally {
      asking = false;
    }
    // 真的删了的：没发出去的字、图片、正在传的文件也扔掉
    const left = st.workspaces[ws];
    for (const id of ids) if (!st.sessions[id] && !left?.sessions.some((x) => x.id === id)) dropDraft(id);
    if (!left) {
      dropDraft(`ws:${ws}`);
      prefs.setFolderOpen(ws, undefined);
    }
  };
  return (
    <div class="workspace">
      <div class={`workspace-row ${st.removing[props.ws] ? "removing" : ""} ${st.selected === props.ws && !st.current ? "current" : ""}`} title={w().cwd} onClick={() => prefs.setFolderOpen(props.ws, !open())}>
        {/* 平时是文件夹（展开时是打开的文件夹），指上去换成箭头 */}
        <span class={`twisty ${open() ? "open" : ""}`}>
          <Show when={open()} fallback={<I.folder size={14} class="folder" />}>
            <I.folderOpen size={14} class="folder" />
          </Show>
          <I.collapsed size={14} class="chev" />
        </span>
        <span class="name">
          {displayName(st, props.ws).name}
          <Show when={displayName(st, props.ws).parent}>{(p) => <span class="t-dim parent"> · {p()}</span>}</Show>
        </span>
        <Show when={!open()}>
          <Marks attention={mine().some((s) => s.attention) || elsewhere().some(([, x]) => x.phase === "attention")} busy={mine().some((s) => s.busy) || elsewhere().some(([, x]) => x.phase === "busy")} unread={rowIds().some((id) => st.unread[id])} />
        </Show>
        <Show when={w().process === "failed"}>
          <span class="badge failed" title={m().notRunning(w().failure ?? "")}>
            <I.error size={13} />
          </span>
        </Show>
        <Show when={!st.removing[props.ws]} fallback={<Deleting />}>
        <button
          class="icon-button"
          title={m().newInFolder}
          onClick={(e) => {
            e.stopPropagation();
            void props.app.newSession(props.ws);
          }}
        >
          <I.new />
        </button>
        <button
          class="icon-button"
          title={m().deleteFolder}
          onClick={(e) => {
            e.stopPropagation();
            void removeFolder();
          }}
        >
          <I.remove />
        </button>
        </Show>
      </div>
      <Show when={open()}>
        <div class="sessions">
          {/* 按 id 画：每轮结束侧栏的列表整份换新，行留着（正在改名的输入框也还在） */}
          <For each={rowIds()}>
            {(id) => {
              /** 这一行拿掉的那一刻还可能被读一次：用最后一次的 */
              const r = createMemo<Row>((was) => byId().get(id) ?? was!);
              const s = () => st.sessions[id];
              /** 点了删除、jade 还没删完：这一行变淡，不能点 */
              const removing = () => !!st.removing[id];
              /** 开着时在哪一步：自己开的看自己的，别的设备开的看 jade --web 报告的 */
              const phase = () => (removing() ? undefined : s() ? phaseOf(s()!) : st.live[id]?.phase);
              /** 又在跑、在等回答时先显示那个 */
              const unread = () => !!st.unread[id] && !removing() && phase() !== "busy" && phase() !== "attention";
              const title = () => s()?.title ?? r().title;
              // 改名：标题换成输入框，回车或点到别处保存，Esc 取消；用户起过名字时框里是它，否则空着（占位文字是现在的标题）
              const [editing, setEditing] = createSignal(false);
              const rename = () => {
                if (canRename()) setEditing(true);
              };
              const remove = () =>
                void props.app.deleteSession(props.ws, id).then(() => {
                  // 真的删了（没点取消、没被留下）：没发出去的字和图片也扔掉
                  if (!st.sessions[id] && !st.workspaces[props.ws]?.sessions.some((x) => x.id === id)) dropDraft(id);
                });
              return (
                <div
                  class={`session ${viewing() === id ? "current" : ""} ${phase() ? `open ${phase()}` : ""} ${editing() ? "editing" : ""} ${removing() ? "removing" : ""} ${unread() ? "unread" : ""}`}
                  title={editing() ? undefined : unread() ? m().unread : phase() ? phaseTitle(phase()!) : undefined}
                  onClick={() => {
                    if (!editing() && !removing()) void props.app.openSession(props.ws, id);
                  }}
                >
                  <Show when={editing()} fallback={<span class="session-title" onDblClick={(e) => (e.stopPropagation(), !removing() && rename())}>{title()}</span>}>
                    <RenameInput
                      initial={r().titledBy === "user" ? title() : ""}
                      placeholder={title()}
                      onDone={(value) => {
                        setEditing(false);
                        if (value !== undefined && value.trim() !== (r().titledBy === "user" ? title() : "")) void props.app.renameSession(props.ws, id, value);
                      }}
                    />
                  </Show>
                  <Show when={removing()}>
                    <Deleting />
                  </Show>
                  <Show when={!editing() && !removing()}>
                  <Show when={phase() !== "attention" && phase() !== "busy"}>
                    <span class="when t-dim">{ago(r().at)}</span>
                  </Show>
                  {/* 在跑：左边的点在闪，不再加转圈 */}
                  <Marks attention={phase() === "attention"} unread={unread()} />
                  <Show
                    when={!touch()}
                    fallback={
                      /* 触屏：几个按钮收进一个菜单，标题才放得下，也不容易按错。点它不算点这一行 */
                      <span class="session-menu-box" onClick={(e) => e.stopPropagation()}>
                        <Menu
                          class="session-menu"
                          align="right"
                          title={m().sessionActions}
                          button={<I.more size={16} />}
                          onOpen={() => setTimeout(() => document.querySelector(".session-menu .menu-pop")?.scrollIntoView({ block: "nearest" }))}
                        >
                          {(close) => {
                            const item = (icon: JSX.Element, label: string, run: () => void) => (
                              <button class="menu-item" onClick={() => (close(), run())}>
                                {icon} {label}
                              </button>
                            );
                            return (
                              <div class="menu-list">
                                <Show when={canRename()}>{item(<I.pencil size={14} />, m().rename, rename)}</Show>
                                {item(<I.id size={14} />, m().copyIdShort, () => void navigator.clipboard?.writeText(id).then(() => props.app.toast(m().idCopied, "info")).catch(() => {}))}
                                <Show when={s()}>{item(<I.close size={14} />, m().closeSession, () => void props.app.closeSession(id))}</Show>
                                {item(<I.remove size={14} />, m().deleteSession, remove)}
                              </div>
                            );
                          }}
                        </Menu>
                      </span>
                    }
                  >
                  <Show when={canRename()}>
                    <button
                      class="icon-button"
                      title={m().renameSession}
                      onClick={(e) => {
                        e.stopPropagation();
                        rename();
                      }}
                    >
                      <I.pencil />
                    </button>
                  </Show>
                  <CopyId id={id} />
                  <button
                    class="icon-button"
                    title={m().deleteSession}
                    onClick={(e) => {
                      e.stopPropagation();
                      remove();
                    }}
                  >
                    <I.remove />
                  </button>
                  <Show when={s()}>
                    <button
                      class="icon-button close"
                      title={m().closeSession}
                      onClick={(e) => {
                        e.stopPropagation();
                        void props.app.closeSession(id);
                      }}
                    >
                      <I.close />
                    </button>
                  </Show>
                  </Show>
                  </Show>
                </div>
              );
            }}
          </For>
          <Show when={rows().length === 0}>
            <div class="session t-dim">{m().noSessions}</div>
          </Show>
          <Show when={w().more}>
            <button class="link more" onClick={() => void props.app.showMore(props.ws)}>
              {m().showMore}
            </button>
          </Show>
        </div>
      </Show>
    </div>
  );
}

/**
 * 状态栏放不下时先收起来的顺序（小的先收）：压缩 10、分支 20、花费 40，别的插件的文字段 100（要求 keep 的不收）；
 * 插件的 status 插槽里带 data-status-part 的元素按它的 data-status-order（默认 100），例如 jade/cost 的输入输出 30、速度 50、缓存 60
 */
const HOST_ORDER: Record<string, number> = { compact: 10, branch: 20, money: 40 };
const TEXT_ORDER = 100;
/** 状态栏插槽里可以收起的元素 */
const SLOT_PARTS = ".status-slot [data-status-part]";
const slotKey = (el: HTMLElement) => `part:${el.dataset.statusPart}`;
const TONES = ["ok", "warn", "error", "accent"] as const;

/** 放回来时留的余量：速度、token 的文字宽一点窄一点时不至于收起来又放回去 */
const SLACK = 8;

type StatusPart = { text: string; tone?: StatusSegment["tone"] };

function StatusBar(props: { app: App }) {
  const st = props.app.state;
  const s = () => (st.current ? st.sessions[st.current] : undefined);
  const ws = () => s()?.ws ?? st.selected;
  const w = () => (ws() ? st.workspaces[ws()!] : undefined);
  const statusKeys = () => Object.keys(s()?.status ?? {});
  const compactPlugin = () => statusKeys().find((p) => s()?.status[p]?.role === "compact");
  const costPlugin = () => statusKeys().find((p) => s()?.status[p]?.role === "cost");
  const statusKey = (plugin: string) => (plugin === compactPlugin() ? "compact" : plugin === costPlugin() ? "money" : `status:${plugin}`);
  /** 花费那段：role === "cost" 的 short 只是金额，前面的"花费"按界面语言写；没有 short 时照原文 */
  const statusText = (seg: StatusSegment) => (seg.role === "cost" && seg.short ? m().spentMoney(seg.short) : hostText(seg.text));
  /** 一段现在文字是什么；没有这一段时 undefined（也用来判断该不该收起） */
  const part = (key: string): StatusPart | undefined => {
    const statusOf = (plugin: string): StatusPart | undefined => {
      const seg = s()?.status[plugin];
      return seg ? { text: statusText(seg), ...(seg.tone ? { tone: seg.tone } : {}) } : undefined;
    };
    switch (key) {
      case "branch": {
        const b = w()?.info?.branch;
        return b ? { text: b } : undefined;
      }
      case "compact": {
        const p = compactPlugin();
        return p ? statusOf(p) : undefined;
      }
      case "money": {
        const p = costPlugin();
        return p ? statusOf(p) : undefined;
      }
      default: {
        if (key.startsWith("status:")) return statusOf(key.slice(7));
        if (!key.startsWith("part:")) return undefined;
        slotVer();
        const el = slotEls().find((x) => slotKey(x) === key);
        const text = el?.textContent?.trim();
        if (!el || !text) return undefined;
        const tone = TONES.find((t) => el.classList.contains(`t-${t}`));
        return { text, ...(tone ? { tone } : {}) };
      }
    }
  };
  let bar: HTMLElement | undefined;
  /** 插件插槽里的元素变了（重画、换文字）：重新量 */
  const [slotVer, setSlotVer] = createSignal(0);
  const slotEls = (): HTMLElement[] => (bar ? [...bar.querySelectorAll<HTMLElement>(SLOT_PARTS)] : []);
  /** 可以收起的段，先收的在前（同样的顺序值按出现的先后） */
  const collapsible = () => {
    const keys: { key: string; order: number }[] = Object.entries(HOST_ORDER).map(([key, order]) => ({ key, order }));
    for (const plugin of statusKeys()) {
      const seg = s()?.status[plugin];
      if (plugin === compactPlugin() || plugin === costPlugin() || seg?.keep) continue;
      keys.push({ key: `status:${plugin}`, order: TEXT_ORDER });
    }
    slotVer();
    for (const el of slotEls()) {
      const key = slotKey(el);
      if (keys.some((k) => k.key === key)) continue;
      const order = Number(el.dataset.statusOrder);
      keys.push({ key, order: Number.isFinite(order) ? order : TEXT_ORDER });
    }
    return keys
      .map((k, i) => ({ ...k, i }))
      .sort((a, b) => a.order - b.order || a.i - b.i)
      .map((k) => k.key)
      .filter((key) => part(key) !== undefined);
  };
  const [collapsed, setCollapsed] = createSignal<ReadonlySet<string>>(new Set());
  const hidden = (key: string) => collapsed().has(key);
  const hiddenParts = createMemo(() =>
    collapsible().flatMap((key) => {
      const p = hidden(key) ? part(key) : undefined;
      return p ? [p] : [];
    }),
  );
  /** 一行放不下就按 collapsible 的顺序一段一段收起来，收下的放进 ⋯ 的菜单 */
  let raf = 0;
  const over = (slack = 0) => {
    if (!bar || !bar.clientWidth) return false;
    const cs = getComputedStyle(bar);
    const room = bar.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    const gap = parseFloat(cs.columnGap) || 0;
    const widths = [...bar.children]
      .filter((el) => getComputedStyle(el).display !== "none")
      .map((el) => el.getBoundingClientRect().width);
    return widths.reduce((a, b) => a + b, 0) + gap * Math.max(0, widths.length - 1) > room - slack + 0.5;
  };
  /** 一段的元素（按 data-sk）；收起时也留在 DOM 里 */
  const elsOf = (key: string) => [...(bar?.querySelectorAll<HTMLElement>("[data-sk]") ?? [])].filter((el) => el.dataset.sk === key).concat(slotEls().filter((el) => slotKey(el) === key));
  /** 集合没变就不写：每个 rAF 都写一次会让“更多状态”的菜单跟着重新算 */
  const commit = (next: ReadonlySet<string>, was: ReadonlySet<string>) => {
    if (next.size === was.size && [...next].every((key) => was.has(key))) return;
    setCollapsed(next);
  };
  const fit = () => {
    if (!bar) return;
    const order = collapsible();
    const before = collapsed();
    const current = new Set([...before].filter((key) => order.includes(key)));
    commit(new Set(current), before);
    // 放不下：按顺序再收起来一段
    for (const key of order) {
      if (!over()) break;
      if (current.has(key)) continue;
      current.add(key);
      setCollapsed(new Set(current));
    }
    // 放得下：从最重要的收起项开始试着放回来。先只动 DOM 量，不走 collapsed：
    // 中途写进信号会让“更多状态”的菜单跟着卸掉重建，正展开着也会被收起来
    if (!over()) {
      for (let i = order.length - 1; i >= 0; i--) {
        const key = order[i]!;
        if (!current.has(key)) continue;
        const els = elsOf(key);
        for (const el of els) el.classList.remove("status-hidden");
        if (over(SLACK)) {
          for (const el of els) el.classList.add("status-hidden");
          break;
        }
        current.delete(key);
      }
      commit(new Set(current), collapsed());
    }
  };
  const scheduleFit = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      fit();
    });
  };
  createEffect(() => {
    collapsible();
    slots.version();
    void m().moreStatus;
    scheduleFit();
  });
  // 插件插槽里收起的元素：宿主画的段由 classList 跟着 collapsed，插件画的在这里跟（插件重画了也照样）
  createEffect(() => {
    slotVer();
    const c = collapsed();
    for (const el of slotEls()) el.classList.toggle("status-hidden", c.has(slotKey(el)));
  });
  onMount(() => {
    // 第一次先同步量一次，避免先画出一行溢出的再收起来
    fit();
    const ro = new ResizeObserver(scheduleFit);
    ro.observe(bar!);
    // 插件画的段变了：重新认一遍哪些能收、文字是什么。只看插件插槽里的变化（⋯ 菜单自己的 DOM 也在状态栏里，算进来会和它互相触发、停不下来），
    // 收起时自己加的 status-hidden 不算（只看那两个属性和内容），能收的段和文字都没变时也不算
    let pending = false;
    let seen = "";
    const cleanClass = (el: HTMLElement) => el.className.replace(/\bstatus-hidden\b/g, "").replace(/\s+/g, " ").trim();
    const signature = () =>
      slotEls()
        .map((el) => `${slotKey(el)}\u0000${el.dataset.statusOrder ?? ""}\u0000${cleanClass(el)}\u0000${el.textContent ?? ""}`)
        .join("\u0001") +
      "\u0002" +
      [...bar!.querySelectorAll<HTMLElement>(".status-slot")].map((s) => s.textContent ?? "").join("\u0001");
    const inSlot = (n: Node) => (n instanceof Element ? n : n.parentElement)?.closest(".status-slot") != null;
    const mo = new MutationObserver((records) => {
      if (pending || !records.some((r) => inSlot(r.target))) return;
      pending = true;
      queueMicrotask(() => {
        pending = false;
        // 插件重画插槽（replaceChildren）时新节点还没有 status-hidden：就算文字没变也要先补回，免得已折叠的段弹出溢出
        const c = collapsed();
        for (const el of slotEls()) el.classList.toggle("status-hidden", c.has(slotKey(el)));
        const now = signature();
        if (now === seen) return;
        seen = now;
        setSlotVer((v) => v + 1);
      });
    });
    mo.observe(bar!, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["data-status-part", "data-status-order", "class"] });
    scheduleFit();
    onCleanup(() => {
      mo.disconnect();
      ro.disconnect();
      cancelAnimationFrame(raf);
      raf = 0;
    });
  });
  return (
    <footer class="statusbar" ref={bar}>
      <div class="statusbar-side">
        <Show when={w()?.info?.branch}>
          <span title={m().gitBranch} data-sk="branch" classList={{ "status-hidden": hidden("branch") }}>
            <I.branch /> {w()!.info!.branch}
          </span>
        </Show>
        <Jobs app={props.app} session={st.current} />
        <For each={slots.status("left")}>
          {(it) => (
            <SlotMount
              class="status-slot"
              plugin={it.plugin}
              key={`${it.plugin}:${it.id}`}
              context={() => createWebContext(props.app, it.plugin)}
              render={(el, ctx) => it.render(el, ctx)}
            />
          )}
        </For>
      </div>
      <For each={slots.status("right").filter((it) => (it.order ?? 0) < 0)}>
        {(it) => (
          <SlotMount
            class="status-slot"
            plugin={it.plugin}
            key={`${it.plugin}:${it.id}`}
            context={() => createWebContext(props.app, it.plugin)}
            render={(el, ctx) => it.render(el, ctx)}
          />
        )}
      </For>
      <For each={statusKeys()}>
        {(plugin) => (
          <Show when={s()?.status[plugin]}>
            {(seg) => (
              <span class={seg().tone ? `t-${seg().tone}` : undefined} data-sk={statusKey(plugin)} classList={{ "status-hidden": hidden(statusKey(plugin)) }}>
                {statusText(seg())}
              </span>
            )}
          </Show>
        )}
      </For>
      <For each={slots.status("right").filter((it) => (it.order ?? 0) >= 0)}>
        {(it) => (
          <SlotMount
            class="status-slot"
            plugin={it.plugin}
            key={`${it.plugin}:${it.id}`}
            context={() => createWebContext(props.app, it.plugin)}
            render={(el, ctx) => it.render(el, ctx)}
          />
        )}
      </For>
      <Show when={hiddenParts().length > 0}>
        <Menu class="status-more" align="right" up title={m().moreStatus} button={<I.more size={14} />}>
          {() => (
            <div class="status-more-list">
              <For each={hiddenParts()}>
                {(it) => <div class={it.tone ? `status-more-row t-${it.tone}` : "status-more-row"}>{it.text}</div>}
              </For>
            </div>
          )}
        </Menu>
      </Show>
    </footer>
  );
}

/** 提示：输入框上方居中的一条小胶囊，最多三条，过一会儿自己消失；鼠标停在上面时不消失，点一下就关 */
function Toasts(props: { app: App; updates?: Updates | undefined }) {
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  const [hover, setHover] = createSignal(false);
  const life = (t: { level: string; link?: unknown }) => (t.link ? 20_000 : t.level === "info" ? 4000 : 8000);
  createEffect(() => {
    const list = props.app.state.toasts;
    const keep = new Set(list.map((t) => t.key));
    for (const [k, timer] of timers) if (!keep.has(k)) (clearTimeout(timer), timers.delete(k));
    if (hover()) return;
    for (const t of list) {
      if (timers.has(t.key)) continue;
      timers.set(
        t.key,
        setTimeout(() => {
          timers.delete(t.key);
          props.app.dismiss(t.key);
        }, life(t)),
      );
    }
  });
  // 停在上面：先不走，移开后重新计时
  createEffect(
    on(hover, (h) => {
      if (!h) return;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    }),
  );
  onCleanup(() => timers.forEach(clearTimeout));
  return (
    <div class="toasts" style={{ "--side-w": `${prefs.sidebarWidth()}px` }} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <For each={props.app.state.toasts.slice(-3)}>
        {(t) => (
          <div class={`toast ${t.level}`} role={t.level === "error" ? "alert" : "status"} onClick={() => props.app.dismiss(t.key)}>
            <Txt t={hostText(t.message)} />
            <Show when={t.link && (t.link.run || props.updates) ? t.link : undefined}>
              {(l) => (
                <button
                  class="toast-link"
                  onClick={(e) => {
                    e.stopPropagation();
                    const { run, url } = l();
                    if (run) run();
                    else if (url) void props.updates!.open(url).catch(() => {});
                    props.app.dismiss(t.key);
                  }}
                >
                  {l().label}
                </button>
              )}
            </Show>
          </div>
        )}
      </For>
    </div>
  );
}
