// 设置（侧栏底部的齿轮打开）：窗口的外观、版本，加上插件登记的页（模型和服务、插件、权限模式、Jade 更新）。每一页同一种样子：
// 分节的标题和说明，下面一张圆角的卡片，一行一项（名字和说明在左，控件在右）。
// 外观记在窗口里（prefs.ts）；模型、插件、权限模式是 jade 的，经协议改，所有文件夹共用（都在 JADE_HOME 里）。
// 问的是现在看的文件夹的 jade；没有时是起着的任意一个，都没起时是用户目录的（它停了就再起来）

import { createEffect, For, type JSX, onCleanup, Show } from "solid-js";
import type { App } from "../app.ts";
import { intlLocale, locale, messages } from "../i18n.ts";
import { type FontSize, type Language, narrow, prefs, type Theme } from "../prefs.ts";
import { resolveText, slots } from "../slots.ts";
import { overlayDialog, type SettingsPage } from "../store.ts";
import type { DesktopUpdateController } from "../desktop-updates.ts";
import type { Release } from "../updates.ts";
import { I } from "./icons.tsx";
import { type RemoteHost, RemotePage, remoteTitle } from "./Remote.tsx";
import { createWebContext, SlotIcon, SlotMount } from "./Slots.tsx";

const m = messages(
  {
    settings: "Settings",
    close: "Close (Esc)",
    general: "General",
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
    jadeNotRunning: "not running",
    protocol: "Protocol",
    jadeHome: "Jade home",
    jadeHomeHint: "Sessions, models, keys and plugin settings live here.",
    desktop: "Jade Desktop",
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
    autoCheck: "Update automatically",
    autoCheckHint: "Checks every 6 hours and gets Jade Desktop updates ready in the background. Jade's own updates are under Updates.",
    updateChannel: "Release channel",
    stable: "Stable",
    prerelease: "Prerelease",
    channelHint: "Prerelease also gets betas (GitHub prereleases) as well as every stable release.",
    lastChecked: "Last checked",
    neverChecked: "Never",
  },
  {
    settings: "设置",
    close: "关闭 (Esc)",
    general: "通用",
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
    jadeNotRunning: "没有在运行",
    protocol: "协议",
    jadeHome: "Jade 主目录",
    jadeHomeHint: "会话、模型、密钥和插件设置都在这里。",
    desktop: "Jade 桌面版",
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
    autoCheck: "自动更新",
    autoCheckHint: "每 6 小时检查一次，在后台准备好桌面版的更新。Jade 本身的更新在“更新”页。",
    updateChannel: "更新通道",
    stable: "稳定版",
    prerelease: "预发布",
    channelHint: "预发布除了所有正式版，还会收到测试版（GitHub prerelease）。",
    lastChecked: "上次检查",
    neverChecked: "尚未检查",
  },
);

const HOST_PAGES: { key: SettingsPage; label: () => string; icon: () => JSX.Element }[] = [
  { key: "general", label: () => m().general, icon: () => <I.settings /> },
  { key: "about", label: () => m().about, icon: () => <I.info /> },
];
const REMOTE_PAGE: (typeof HOST_PAGES)[number] = { key: "remote", label: remoteTitle, icon: () => <I.remote /> };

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

const timeText = (at: number | undefined) => at === undefined ? m().neverChecked : new Date(at).toLocaleString(intlLocale());

/** 关于页里桌面版的版本和更新：窗口共享后台下载的进度和待安装状态，重开设置不用再下载一次 */
function DesktopVersion(props: { updates: DesktopUpdateController }) {
  const status = () => props.updates.status();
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
    if (channel === prefs.updateChannel()) return;
    prefs.setUpdateChannel(channel);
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
        <Toggle checked={prefs.checkUpdates()} label={m().autoCheck} onChange={(v) => prefs.setCheckUpdates(v)} />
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

export function Settings(props: { app: App; updates?: DesktopUpdateController | undefined; canConceal?: boolean; remote?: RemoteHost | undefined }) {
  const st = props.app.state;
  const page = () => st.settings ?? "general";
  const setPage = (p: SettingsPage) => props.app.openSettings(p);
  const close = () => props.app.closeSettings();
  const ws = () => props.app.settingsWs();
  const w = () => (ws() ? st.workspaces[ws()!] : undefined);
  const customPage = () => pluginPages().find((p) => p.id === activePage());
  // 模型、插件、权限模式或插件覆写的通用页要问 jade：停了的再起来（失败的不自动重试，页上有原因）
  createEffect(() => {
    if ((!(page() === "general" || page() === "remote") || customPage()) && w()?.process === "stopped") props.app.retry(ws()!);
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
    if (e.key === "Escape" && !overlayDialog(st)) {
      e.preventDefault();
      close();
    }
  };
  document.addEventListener("keydown", onKey);
  onCleanup(() => document.removeEventListener("keydown", onKey));

  const pluginPages = () => slots.pages("settings");
  const extraPages = () => {
    const builtIn = new Set<string>([...HOST_PAGES, REMOTE_PAGE].map((p) => p.key));
    return pluginPages().filter((p) => !builtIn.has(p.id));
  };
  const activePage = () => {
    const p = page();
    if (p === "general" || p === "about" || (p === "remote" && props.remote) || pluginPages().some((x) => x.id === p)) return p;
    return "general";
  };
  const allLanguages = () => {
    const builtIn = new Set<string>(LANGUAGES.map((l) => l.key));
    return [...LANGUAGES, ...slots.locales().filter((l) => !builtIn.has(l.key)).map((l) => ({ key: l.key as Language, label: () => l.label }))];
  };
  const allThemes = () => {
    const builtIn = new Set<string>(THEMES.map((t) => t.key));
    return [
      ...THEMES,
      ...slots
        .themes()
        .filter((t) => !builtIn.has(t.id))
        .map((t) => ({ key: t.id as Theme, label: () => resolveText(t.label, locale()), icon: () => (t.scheme === "dark" ? <I.dark /> : <I.light />) })),
    ];
  };

  const navHost = (p: (typeof HOST_PAGES)[number]) => {
    const override = () => pluginPages().find((x) => x.id === p.key);
    return (
      <button class={`nav-item ${activePage() === p.key ? "on" : ""}`} onClick={() => setPage(p.key)}>
        <Show when={override()?.icon} fallback={p.icon()}>
          {(ic) => <SlotIcon name={ic()} />}
        </Show>{" "}
        <span>{override() ? resolveText(override()!.title, locale()) : p.label()}</span>
      </button>
    );
  };

  let tabs!: HTMLDivElement;
  // 手机上页名排成一行，放不下时横着滑：选中的总看得到
  createEffect(() => {
    activePage();
    if (narrow()) queueMicrotask(() => tabs.querySelector(".on")?.scrollIntoView({ inline: "center", block: "nearest" }));
  });

  return (
    // on: 直接听在这个元素上，iOS 才当它能点；Solid 的 onMouseDown 听在 document 上，那里收不到
    <div class="overlay" on:mousedown={(e: MouseEvent) => e.target === e.currentTarget && close()}>
      <div class="settings" role="dialog" aria-label={m().settings}>
        <nav class="settings-nav">
          <div class="settings-title">{m().settings}</div>
          <div class="settings-tabs" ref={tabs}>
            {navHost(HOST_PAGES[0]!)}
            <For each={extraPages()}>
              {(p) => (
                <button class={`nav-item ${activePage() === p.id ? "on" : ""}`} onClick={() => setPage(p.id)}>
                  <SlotIcon name={p.icon} /> <span>{resolveText(p.title, locale())}</span>
                </button>
              )}
            </For>
            <Show when={props.remote}>{navHost(REMOTE_PAGE)}</Show>
            {navHost(HOST_PAGES[1]!)}
          </div>
        </nav>
        <div class="settings-page">
          <button class="icon-button settings-close" title={m().close} onClick={close}>
            <I.close />
          </button>
          <Show
            when={customPage()}
            fallback={
              <>
          <Show when={activePage() === "general"}>
            <h2>{m().general}</h2>
            <section class="set-section">
              <div class="set-head">
                <div class="set-title">{m().appearance}</div>
              </div>
              <div class="list-card">
                <Row title={m().language}>
                  <div class="segmented">
                    <For each={allLanguages()}>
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
                    <For each={allThemes()}>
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
                {/* 窄窗口里侧栏是抽屉，不看这个设置 */}
                <Show when={!narrow()}>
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
                </Show>
                <Show when={props.canConceal}>
                  <Row title={m().hideCapture} hint={m().hideCaptureHint}>
                    <Toggle checked={prefs.hideFromCapture()} label={m().hideCapture} onChange={(v) => prefs.setHideFromCapture(v)} />
                  </Row>
                </Show>
              </div>
            </section>
          </Show>
          <Show when={activePage() === "remote" && props.remote}>{(r) => <RemotePage host={r()} toast={(t) => props.app.toast(t)} />}</Show>
          <Show when={activePage() === "about"}>
            <h2>{m().about}</h2>
            <section class="set-section">
              <div class="list-card">
                <Row title="Jade">
                  <span class="set-value">{w()?.info?.jade ?? m().jadeNotRunning}</span>
                </Row>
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
                    <DesktopVersion updates={u()} />
                  </div>
                </section>
              )}
            </Show>
          </Show>
              </>
            }
          >
            {(p) => {
              return (
                <>
                  <h2>{resolveText(p().title, locale())}</h2>
                  <Ready>
                    <SlotMount plugin={p().plugin} key={`${p().plugin}:${p().id}`} context={() => createWebContext(props.app, p().plugin)} render={(el, ctx) => p().render(el, ctx)} />
                  </Ready>
                </>
              );
            }}
          </Show>
        </div>
      </div>
    </div>
  );
}
