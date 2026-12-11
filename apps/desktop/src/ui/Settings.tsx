// 设置（侧栏底部的齿轮打开）：窗口的外观、模型和服务、插件、权限模式、版本。每一页同一种样子：
// 分节的标题和说明，下面一张圆角的卡片，一行一项（名字和说明在左，控件在右）。
// 外观记在窗口里（prefs.ts）；模型、插件、权限模式是 jade 的，经协议改，所有文件夹共用（都在 JADE_HOME 里）。
// 问的是现在看的文件夹的 jade；没有时是起着的任意一个，都没起时是用户目录的（它停了就再起来）

import { createEffect, createSignal, For, type JSX, onCleanup, onMount, Show } from "solid-js";
import type { App } from "../app.ts";
import { messages } from "../i18n.ts";
import { type FontSize, type Language, prefs, type Theme } from "../prefs.ts";
import type { SettingsPage } from "../store.ts";
import type { Install } from "../protocol.ts";
import { isNewer } from "../updates.ts";
import type { DesktopUpdateStatus } from "../desktop-updates.ts";
import type { Release } from "../updates.ts";
import { I } from "./icons.tsx";
import { ModelsPage } from "./Models.tsx";
import { PluginsPage } from "./Plugins.tsx";

const m = messages(
  {
    settings: "Settings",
    close: "Close (Esc)",
    general: "General",
    models: "Models",
    plugins: "Plugins",
    permissions: "Permissions",
    about: "About",
    system: "System",
    light: "Light",
    dark: "Dark",
    small: "Small",
    default: "Default",
    large: "Large",
    openFolder: "Open a folder first.",
    starting: "Starting jade…",
    notRunning: (why: string) => `jade is not running: ${why}`,
    appearance: "Appearance",
    language: "Language",
    theme: "Theme",
    textSize: "Text size",
    showSidebar: "Show the sidebar",
    sidebarKeys: "shows or hides it.",
    hideCapture: "Hide from screen capture during computer use",
    hideCaptureHint: "While jade is using the computer, its screenshots don't show this window and it can't click it (nor can your own screenshots or screen sharing at that moment). The rest of the time the window can be captured as usual.",
    permissionMode: "Permission mode",
    permissionModeHint: "What jade may do without asking. The same choice is under the message box.",
    noModes: "This jade has no permission modes.",
    jadeNotRunning: "not running",
    protocol: "Protocol",
    jadeHome: "Jade home",
    jadeHomeHint: "Sessions, models, keys and plugin settings live here.",
    desktop: "Jade Desktop",
    updating: "Updating…",
    restarting: "Restarting…",
    jadeInstalled: (v: string) => `Jade ${v} is installed. Restart this workspace to use it; other workspaces will use it next time they start.`,
    restartWorkspace: "Restart workspace",
    jadeUpdateSkipped: (why: string) => `Update skipped: ${why}`,
    jadeDev: "This jade runs from a checkout or npm link. Update it with git or reinstall the global package.",
    jadeUpdateUnsupported: "This jade cannot check for updates inside the desktop app. Update jade, then reopen this page.",
    checkNow: "Check for updates",
    checking: "Checking…",
    upToDate: "Up to date",
    available: (v: string) => `${v} is available`,
    update: "Update",
    download: "Download",
    downloading: (v: string, pct?: number) => `Downloading ${v}…${pct === undefined ? "" : ` ${pct}%`}`,
    ready: (v: string) => `${v} is downloaded and installs when you quit`,
    restart: "Restart now",
    downloadFailed: (why: string) => `Couldn't update: ${why}`,
    checkFailed: (why: string) => `Couldn't check: ${why}`,
    updateFailedLog: "Update failed; see the log:",
    autoCheck: "Update automatically",
    autoCheckHint: "Checks every 6 hours and installs updates in the background. This controls both Jade Desktop and the jade/update plugin.",
    updateChannel: "Release channel",
    stable: "Stable",
    prerelease: "Prerelease",
    channelHint: "Prerelease uses GitHub prereleases and the npm next tag; it may be less reliable.",
    lastChecked: "Last checked",
    neverChecked: "Never",
    viewLog: "View log",
    hideLog: "Hide log",
    logFailed: (why: string) => `Couldn't read the update log: ${why}`,
  },
  {
    settings: "设置",
    close: "关闭 (Esc)",
    general: "通用",
    models: "模型",
    plugins: "插件",
    permissions: "权限",
    about: "关于",
    system: "跟随系统",
    light: "浅色",
    dark: "深色",
    small: "小",
    default: "默认",
    large: "大",
    openFolder: "先打开一个文件夹。",
    starting: "正在启动 jade…",
    notRunning: (why) => `jade 没有在运行：${why}`,
    appearance: "外观",
    language: "语言",
    theme: "主题",
    textSize: "字号",
    showSidebar: "显示侧栏",
    sidebarKeys: "显示或隐藏侧栏。",
    hideCapture: "操作电脑时不出现在截图里",
    hideCaptureHint: "jade 操作电脑（computer use）期间，它的截图里没有这个窗口，也点不到它（这时你自己截图、共享屏幕也看不到它）。其余时间可以照常截到这个窗口。",
    permissionMode: "权限模式",
    permissionModeHint: "jade 不用问就能做哪些事。输入框下面也能选。",
    noModes: "这个 jade 没有权限模式。",
    jadeNotRunning: "没有在运行",
    protocol: "协议",
    jadeHome: "Jade 主目录",
    jadeHomeHint: "会话、模型、密钥和插件设置都在这里。",
    desktop: "Jade 桌面版",
    updating: "正在更新…",
    restarting: "正在重启…",
    jadeInstalled: (v) => `Jade ${v} 已安装。重启当前工作区后生效；其他工作区下次启动时使用新版本。`,
    restartWorkspace: "重启工作区",
    jadeUpdateSkipped: (why) => `暂时没有更新：${why}`,
    jadeDev: "这个 Jade 来自代码仓库或 npm link，请用 git 更新，或重新安装全局包。",
    jadeUpdateUnsupported: "当前 Jade 不支持在桌面版内检查更新。请先升级 Jade，再重新打开此页。",
    checkNow: "检查更新",
    checking: "正在检查…",
    upToDate: "已是最新版本",
    available: (v) => `有新版本 ${v}`,
    update: "更新",
    download: "下载",
    downloading: (v, pct) => `正在下载 ${v}…${pct === undefined ? "" : ` ${pct}%`}`,
    ready: (v) => `${v} 已下载，退出时安装`,
    restart: "立即重启",
    downloadFailed: (why) => `更新失败：${why}`,
    checkFailed: (why) => `检查失败：${why}`,
    updateFailedLog: "更新失败，日志：",
    autoCheck: "自动更新",
    autoCheckHint: "每 6 小时检查一次，并在后台安装更新。此开关同时控制 Jade 桌面版和 jade/update 插件。",
    updateChannel: "更新通道",
    stable: "稳定版",
    prerelease: "预发布",
    channelHint: "预发布使用 GitHub prerelease 和 npm next 标签，稳定性可能较低。",
    lastChecked: "上次检查",
    neverChecked: "尚未检查",
    viewLog: "查看日志",
    hideLog: "收起日志",
    logFailed: (why) => `读取更新日志失败：${why}`,
  },
);

const PAGES: { key: SettingsPage; label: () => string; icon: () => JSX.Element }[] = [
  { key: "general", label: () => m().general, icon: () => <I.settings /> },
  { key: "models", label: () => m().models, icon: () => <I.model /> },
  { key: "plugins", label: () => m().plugins, icon: () => <I.plugin /> },
  { key: "permissions", label: () => m().permissions, icon: () => <I.mode /> },
  { key: "about", label: () => m().about, icon: () => <I.info /> },
];

const THEMES: { key: Theme; label: () => string; icon: () => JSX.Element }[] = [
  { key: "system", label: () => m().system, icon: () => <I.system /> },
  { key: "light", label: () => m().light, icon: () => <I.light /> },
  { key: "dark", label: () => m().dark, icon: () => <I.dark /> },
];

const SIZES: { key: FontSize; label: () => string }[] = [
  { key: "small", label: () => m().small },
  { key: "default", label: () => m().default },
  { key: "large", label: () => m().large },
];

/** 语言的名字用它自己的写法，不跟着界面变 */
const LANGUAGES: { key: Language; label: () => string }[] = [
  { key: "system", label: () => m().system },
  { key: "en", label: () => "English" },
  { key: "zh", label: () => "中文" },
];

/** 开关：设置里布尔值的样子（外观、插件的开关都用它） */
export function Toggle(props: { checked: boolean; disabled?: boolean; label?: string; onChange: (v: boolean) => void }) {
  return (
    <button
      class={`switch ${props.checked ? "on" : ""}`}
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.checked)}
    >
      <span class="switch-knob" />
    </button>
  );
}

/** 一行设置：名字、说明在左，控件在右 */
function Row(props: { title: string; hint?: JSX.Element; children: JSX.Element }) {
  return (
    <div class="set-item">
      <div class="set-row-text">
        <div class="set-row-title">{props.title}</div>
        <Show when={props.hint}>
          <div class="set-row-hint">{props.hint}</div>
        </Show>
      </div>
      {props.children}
    </div>
  );
}

type DesktopUpdates = ReturnType<typeof import("../desktop-updates.ts")["createDesktopUpdates"]>;

/** 开关和通道是用户级设置：同步到当前及所有正在运行的工作区 */
async function syncJadeUpdates(app: App, ws: string | undefined, patch: Record<string, boolean | string>) {
  const targets = new Set([...(ws ? [ws] : []), ...app.running()]);
  const results: Awaited<ReturnType<App["setPlugin"]>>[] = [];
  for (const target of [...targets].filter((target) => app.state.workspaces[target]?.info?.services.update)) {
    results.push(await app.setPlugin(target, "jade/update", Object.keys(patch)[0]!, Object.values(patch)[0]!));
  }
  const error = results.find((r) => "error" in r);
  if (error && "error" in error) app.toast(error.error);
}

const timeText = (at: number | undefined) => at === undefined ? m().neverChecked : new Date(at).toLocaleString();

/** 关于页里桌面版的版本和更新：窗口共享后台下载的进度和待安装状态，重开设置不用再下载一次 */
function DesktopVersion(props: { app: App; ws: string | undefined; updates: DesktopUpdates }) {
  const status = () => props.updates.status() as DesktopUpdateStatus;
  onMount(() => void (async () => {
    if (props.ws) await syncJadeUpdates(props.app, props.ws, { enabled: prefs.checkUpdates() });
    await syncJadeUpdates(props.app, props.ws, { channel: prefs.updateChannel() });
  })());
  const page = (release: Release) => (
    <button class="link" onClick={() => void props.updates.open(release.url).catch(() => {})}>
      {m().download}
    </button>
  );
  const hint = () => {
    const s = status();
    if (s.kind === "checking") return m().checking;
    if (s.kind === "current") return m().upToDate;
    if (s.kind === "downloading") return m().downloading(s.release.version, s.fraction === undefined ? undefined : Math.round(s.fraction * 100));
    if (s.kind === "newer")
      return (
        <>
          {m().available(s.release.version)} ·{" "}
          <button class="link" onClick={() => void props.updates.download()}>
            {m().update}
          </button>
        </>
      );
    if (s.kind === "ready")
      return (
        <>
          {s.warning ?? m().ready(s.release.version)} ·{" "}
          <button class="link" onClick={() => void props.updates.install()}>
            {m().restart}
          </button>
        </>
      );
    if (s.kind === "failed")
      return (
        <>
          {s.release ? m().downloadFailed(s.why) : m().checkFailed(s.why)}
          {s.release ? <> · <button class="link" onClick={() => void props.updates.download()}>{m().update}</button> · {page(s.release)}</> : <> · <button class="link" onClick={() => void props.updates.check()}>{m().checkNow}</button></>}
        </>
      );
    return undefined;
  };
  const busy = () => status().kind === "checking" || status().kind === "downloading";
  const setChannel = (channel: "stable" | "prerelease") => {
    prefs.setUpdateChannel(channel);
    void syncJadeUpdates(props.app, props.ws, { channel });
    void props.updates.check();
  };
  return (
    <>
      <Row title={`${m().desktop} ${props.updates.version}`} hint={hint()}>
        <button class="small" disabled={busy()} onClick={() => void props.updates.check()}>
          {m().checkNow}
        </button>
      </Row>
      <Row title={m().lastChecked}><span class="set-value">{timeText(props.updates.lastChecked())}</span></Row>
      <Row title={m().autoCheck} hint={m().autoCheckHint}>
        <Toggle checked={prefs.checkUpdates()} label={m().autoCheck} onChange={(v) => {
          prefs.setCheckUpdates(v);
          void syncJadeUpdates(props.app, props.ws, { enabled: v });
        }} />
      </Row>
      <Row title={m().updateChannel} hint={m().channelHint}>
        <div class="segmented">
          <button class={prefs.updateChannel() === "stable" ? "on" : ""} onClick={() => setChannel("stable")}>{m().stable}</button>
          <button class={prefs.updateChannel() === "prerelease" ? "on" : ""} onClick={() => setChannel("prerelease")}>{m().prerelease}</button>
        </div>
      </Row>
    </>
  );
}

/** Jade 本身的检查、后台安装和重启：安装记录持久化，重开设置也能看到待重启版本 */
function JadeVersion(props: { app: App; ws: string; supported: boolean }) {
  type Status =
    | { kind: "idle" }
    | { kind: "checking" }
    | { kind: "current" }
    | { kind: "newer"; latest: string; install: Install["kind"] }
    | { kind: "installing"; latest: string }
    | { kind: "installed"; latest: string }
    | { kind: "restarting" }
    | { kind: "failed"; why: string; latest?: string; install?: Install["kind"] };
  const [status, setStatus] = createSignal<Status>({ kind: "idle" });
  const [lastChecked, setLastChecked] = createSignal<number | undefined>();
  const [log, setLog] = createSignal<string[] | undefined>();
  const [logError, setLogError] = createSignal<string | undefined>();
  const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const current = () => props.app.state.workspaces[props.ws]?.info?.jade ?? "";
  const restore = async () => {
    if (!props.supported) return;
    try {
      const r = await props.app.jadeUpdateStatus(props.ws);
      setLastChecked(r.checkedAt);
      if (r.attempt?.ok && isNewer(r.attempt.version, current())) setStatus({ kind: "installed", latest: r.attempt.version });
      else if (r.busy) setStatus({ kind: "installing", latest: r.attempt?.version ?? "" });
    } catch {
      // 旧版没有状态方法时仍可手动检查
    }
  };
  onMount(() => void restore());
  const check = async () => {
    setStatus({ kind: "checking" });
    setLog(undefined);
    try {
      const r = await props.app.checkJadeUpdate(props.ws, prefs.updateChannel());
      setStatus(r.latest ? { kind: "newer", latest: r.latest, install: r.install } : { kind: "current" });
      void props.app.jadeUpdateStatus(props.ws).then((s) => setLastChecked(s.checkedAt)).catch(() => {});
    } catch (e) {
      setStatus({ kind: "failed", why: why(e) });
    }
  };
  const update = async (latest: string, install: Install["kind"]) => {
    if (install === "dev") return setStatus({ kind: "failed", why: m().jadeDev, latest, install });
    setStatus({ kind: "installing", latest });
    try {
      const r = await props.app.installJadeUpdate(props.ws, latest);
      if (r.status === "installed") setStatus({ kind: "installed", latest });
      else if (r.status === "failed") setStatus({ kind: "failed", why: m().updateFailedLog, latest, install });
      else if (r.status === "skipped" && r.why === "installed") setStatus({ kind: "installed", latest });
      else setStatus({ kind: "failed", why: m().jadeUpdateSkipped(r.why), latest, install });
    } catch (e) {
      setStatus({ kind: "failed", why: why(e), latest, install });
    }
  };
  const restart = async () => {
    setStatus({ kind: "restarting" });
    try {
      await props.app.restartWorkspace(props.ws);
      setStatus({ kind: "idle" });
      setLastChecked(undefined);
    } catch (e) {
      setStatus({ kind: "failed", why: why(e) });
    }
  };
  const viewLog = async () => {
    if (log()) return setLog(undefined);
    setLogError(undefined);
    try {
      setLog((await props.app.jadeUpdateLog(props.ws)).lines);
    } catch (e) {
      setLogError(why(e));
    }
  };
  const hint = () => {
    if (!props.supported) return m().jadeUpdateUnsupported;
    const s = status();
    if (s.kind === "checking") return m().checking;
    if (s.kind === "current") return m().upToDate;
    if (s.kind === "newer")
      return (
        <>
          {m().available(s.latest)} ·{" "}
          <button class="link" disabled={s.install === "dev"} onClick={() => void update(s.latest, s.install)}>
            {m().update}
          </button>
          {s.install === "dev" ? <> · {m().jadeDev}</> : null}
        </>
      );
    if (s.kind === "installing") return m().updating;
    if (s.kind === "installed")
      return (
        <>
          {m().jadeInstalled(s.latest)} ·{" "}
          <button class="link" onClick={() => void restart()}>
            {m().restartWorkspace}
          </button>
        </>
      );
    if (s.kind === "restarting") return m().restarting;
    if (s.kind === "failed")
      return (
        <>
          {s.why} ·{" "}
          <button class="link" onClick={() => s.latest && s.install ? void update(s.latest, s.install) : void check()}>{s.latest && s.install ? m().update : m().checkNow}</button> ·{" "}
          <button class="link" onClick={() => void viewLog()}>{log() ? m().hideLog : m().viewLog}</button>
          <Show when={logError()}>{(e) => <div class="form-error">{m().logFailed(e())}</div>}</Show>
          <Show when={log()}>{(lines) => <pre class="update-log">{lines().join("\n") || "—"}</pre>}</Show>
        </>
      );
    return <>{m().lastChecked}: {timeText(lastChecked())} · <button class="link" onClick={() => void viewLog()}>{log() ? m().hideLog : m().viewLog}</button><Show when={log()}>{(lines) => <pre class="update-log">{lines().join("\n") || "—"}</pre>}</Show></>;
  };
  const busy = () => ["checking", "installing", "restarting"].includes(status().kind);
  return (
    <Row title={`Jade ${current() || m().jadeNotRunning}`} hint={hint()}>
      <button class="small" disabled={!props.supported || busy()} onClick={() => void check()}>
        {m().checkNow}
      </button>
    </Row>
  );
}

export function Settings(props: { app: App; updates?: DesktopUpdates }) {
  const st = props.app.state;
  const page = () => st.settings ?? "general";
  const setPage = (p: SettingsPage) => props.app.openSettings(p);
  const close = () => props.app.closeSettings();
  const ws = () => props.app.settingsWs();
  const w = () => (ws() ? st.workspaces[ws()!] : undefined);
  // 模型、插件和权限模式要问 jade：停了的再起来（失败的不自动重试，页上有原因）
  createEffect(() => {
    if (page() !== "general" && w()?.process === "stopped") props.app.retry(ws()!);
  });
  /** jade 起好了才显示的部分；在起时转圈，失败时说原因 */
  const Ready = (p: { children: JSX.Element }) => (
    <Show when={w()} fallback={<p class="t-dim">{m().openFolder}</p>}>
      {(wk) => (
        <Show
          when={wk().process === "ready"}
          fallback={
            <Show
              when={wk().process === "failed"}
              fallback={
                <div class="t-dim set-loading">
                  <I.busy spin /> {m().starting}
                </div>
              }
            >
              <div class="form-error">
                <I.error size={14} /> <span>{m().notRunning(wk().failure ?? "")}</span>
              </div>
            </Show>
          }
        >
          {p.children}
        </Show>
      )}
    </Show>
  );
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && !st.dialogs.length) {
      e.preventDefault();
      close();
    }
  };
  document.addEventListener("keydown", onKey);
  onCleanup(() => document.removeEventListener("keydown", onKey));

  return (
    <div class="overlay" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div class="settings" role="dialog" aria-label={m().settings}>
        <nav class="settings-nav">
          <div class="settings-title">{m().settings}</div>
          <For each={PAGES}>
            {(p) => (
              <button class={`nav-item ${page() === p.key ? "on" : ""}`} onClick={() => setPage(p.key)}>
                {p.icon()} <span>{p.label()}</span>
              </button>
            )}
          </For>
        </nav>
        <div class="settings-page">
          <button class="icon-button settings-close" title={m().close} onClick={close}>
            <I.close />
          </button>
          <Show when={page() === "general"}>
            <h2>{m().general}</h2>
            <section class="set-section">
              <div class="set-head">
                <div class="set-title">{m().appearance}</div>
              </div>
              <div class="list-card">
                <Row title={m().language}>
                  <div class="segmented">
                    <For each={LANGUAGES}>
                      {(l) => (
                        <button class={prefs.language() === l.key ? "on" : ""} onClick={() => prefs.setLanguage(l.key)}>
                          {l.label()}
                        </button>
                      )}
                    </For>
                  </div>
                </Row>
                <Row title={m().theme}>
                  <div class="segmented">
                    <For each={THEMES}>
                      {(t) => (
                        <button class={prefs.theme() === t.key ? "on" : ""} onClick={() => prefs.setTheme(t.key)}>
                          {t.icon()} {t.label()}
                        </button>
                      )}
                    </For>
                  </div>
                </Row>
                <Row title={m().textSize}>
                  <div class="segmented">
                    <For each={SIZES}>
                      {(t) => (
                        <button class={prefs.fontSize() === t.key ? "on" : ""} onClick={() => prefs.setFontSize(t.key)}>
                          {t.label()}
                        </button>
                      )}
                    </For>
                  </div>
                </Row>
                <Row
                  title={m().showSidebar}
                  hint={
                    <>
                      <kbd>Ctrl</kbd>+<kbd>B</kbd> {m().sidebarKeys}
                    </>
                  }
                >
                  <Toggle checked={!prefs.sidebarCollapsed()} label={m().showSidebar} onChange={(v) => prefs.setSidebarCollapsed(!v)} />
                </Row>
                <Row title={m().hideCapture} hint={m().hideCaptureHint}>
                  <Toggle checked={prefs.hideFromCapture()} label={m().hideCapture} onChange={(v) => prefs.setHideFromCapture(v)} />
                </Row>
              </div>
            </section>
          </Show>
          <Show when={page() === "models"}>
            <h2>{m().models}</h2>
            <Ready>
              <ModelsPage app={props.app} ws={ws()!} />
            </Ready>
          </Show>
          <Show when={page() === "plugins"}>
            <h2>{m().plugins}</h2>
            <Ready>
              <PluginsPage app={props.app} ws={ws()!} />
            </Ready>
          </Show>
          <Show when={page() === "permissions"}>
            <h2>{m().permissions}</h2>
            <Ready>
              <section class="set-section">
                <div class="set-head">
                  <div>
                    <div class="set-title">{m().permissionMode}</div>
                    <div class="set-row-hint">{m().permissionModeHint}</div>
                  </div>
                </div>
                <Show when={w()!.modes?.length} fallback={<div class="set-empty">{m().noModes}</div>}>
                  <div class="list-card" role="radiogroup">
                    <For each={w()!.modes}>
                      {(m) => (
                        <button class={`set-item option ${w()!.mode === m.name ? "on" : ""}`} role="radio" aria-checked={w()!.mode === m.name} onClick={() => void props.app.setMode(ws()!, m.name)}>
                          <span class="radio" />
                          <span class="set-row-text">
                            <span class="set-row-title">{m.name}</span>
                            <span class="set-row-hint">{m.description}</span>
                          </span>
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
              </section>
            </Ready>
          </Show>
          <Show when={page() === "about"}>
            <h2>{m().about}</h2>
            <section class="set-section">
              <div class="list-card">
                <Show when={ws()} keyed fallback={<p class="t-dim">{m().openFolder}</p>}>
                  {(workspace) => (
                    <Ready>
                      <JadeVersion app={props.app} ws={workspace} supported={w()?.info?.services.update === true} />
                    </Ready>
                  )}
                </Show>
                <Row title={m().protocol}>
                  <span class="set-value">{w()?.info?.protocol ?? "—"}</span>
                </Row>
                <Row title={m().jadeHome} hint={m().jadeHomeHint}>
                  <span class="set-value mono">{w()?.info?.home ?? "—"}</span>
                </Row>
              </div>
            </section>
            <Show when={props.updates}>
              {(u) => (
                <section class="set-section">
                  <div class="list-card">
                    <DesktopVersion app={props.app} ws={ws()} updates={u()} />
                  </div>
                </section>
              )}
            </Show>
          </Show>
        </div>
      </div>
    </div>
  );
}
