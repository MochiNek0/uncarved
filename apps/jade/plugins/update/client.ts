// jade/update 的浏览器一半（decoupling.md 4.2）：设置里的"更新"页，原来是界面"关于"页里的 Jade 一行（Settings.tsx 的 JadeVersion），
// 自动检查、自动安装、通道原来跟着桌面版自己的开关同步过来，现在就在这一页改（同插件页的 Jade updates）。
// 经 ctx.call("updates@1", …) 检查、安装、读日志和设置；装好后经 ctx.restart() 重启，重启多大范围由宿主定（ctx.restarts）。
// 停用 jade/update 时这一页自然不在。

import type { AutoUpdateResult, UpdateChannel, UpdateLog } from "@uncarved/jade-api";
import type { WebAPI, WebContext } from "@uncarved/jade-api/web";
import type { JadeUpdateCheck, UpdateSetting, UpdateState } from "./types.ts";

const EN = {
  title: "Updates",
  jade: "Jade",
  loading: "Loading",
  retry: "Retry",
  checkNow: "Check for updates",
  checking: "Checking…",
  upToDate: "Up to date",
  available: (v: string) => `${v} is available`,
  update: "Update",
  updating: "Updating…",
  restarting: "Restarting…",
  installedWorkspace: (v: string) => `Jade ${v} is installed. Restart this workspace to run its sessions on it; other workspaces will use it next time they start. This window (jade --web) keeps running the old version until you restart jade --web.`,
  restartWorkspace: "Restart workspace",
  installedApp: (v: string) => `Jade ${v} is installed. Restart Jade to use it: the window reloads and every workspace restarts.`,
  restartJade: "Restart Jade",
  busy: "Another jade is installing an update. Try again when it finishes.",
  unsupportedInstall: "This jade can't update itself: the package manager it was installed with wasn't found.",
  failedRecently: "This version failed to install recently.",
  dev: "This jade runs from a checkout or npm link. Update it with git or reinstall the global package.",
  failedLog: "Update failed; see the log:",
  lastChecked: "Last checked",
  never: "Never",
  viewLog: "View log",
  hideLog: "Hide log",
  logFailed: (why: string) => `Couldn't read the update log: ${why}`,
  enabled: "Check automatically",
  enabledHint: "Checks every 6 hours while jade is running.",
  auto: "Install automatically",
  autoHint: "Installs a newer jade in the background; it takes effect the next time jade starts. Off: only tells you about it.",
  channel: "Release channel",
  channelHint: "Prerelease also gets betas (npm next) as well as every stable release.",
  stable: "Stable",
  prerelease: "Prerelease",
};

const ZH: typeof EN = {
  title: "更新",
  jade: "Jade",
  loading: "加载中",
  retry: "重试",
  checkNow: "检查更新",
  checking: "正在检查…",
  upToDate: "已是最新版本",
  available: (v) => `有新版本 ${v}`,
  update: "更新",
  updating: "正在更新…",
  restarting: "正在重启…",
  installedWorkspace: (v) => `Jade ${v} 已安装。重启当前工作区后它的会话改用新版本；其他工作区下次启动时使用新版本。这个窗口本身（jade --web）仍在运行旧版本，重启 jade --web 后才完全生效。`,
  restartWorkspace: "重启工作区",
  installedApp: (v) => `Jade ${v} 已安装。重启 Jade 后生效：窗口会重新加载，所有工作区都会重启。`,
  restartJade: "重启 Jade",
  busy: "另一个 Jade 正在安装更新，完成后再试。",
  unsupportedInstall: "这个 Jade 不能自动更新：找不到安装它的包管理器。",
  failedRecently: "这个版本最近安装失败过。",
  dev: "这个 Jade 来自代码仓库或 npm link，请用 git 更新，或重新安装全局包。",
  failedLog: "更新失败，日志：",
  lastChecked: "上次检查",
  never: "尚未检查",
  viewLog: "查看日志",
  hideLog: "收起日志",
  logFailed: (why) => `读取更新日志失败：${why}`,
  enabled: "自动检查",
  enabledHint: "jade 运行期间每 6 小时检查一次。",
  auto: "自动安装",
  autoHint: "在后台装好新版本，下次启动 jade 时生效。关掉时只提示。",
  channel: "更新通道",
  channelHint: "预发布除了所有正式版，还会收到测试版（npm next）。",
  stable: "稳定版",
  prerelease: "预发布",
};

const msg = (loc: string) => (loc === "zh" ? ZH : EN);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

type Child = Node | string | undefined | false;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: { className?: string; text?: string; title?: string }, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs?.className) el.className = attrs.className;
  if (attrs?.text !== undefined) el.textContent = attrs.text;
  if (attrs?.title) el.title = attrs.title;
  for (const c of children) if (c) el.append(typeof c === "string" ? document.createTextNode(c) : c);
  return el;
}

/** 重画以后，变了的开关、单选从原来的样子滑过去：元素是新的，不这样过渡放不出来 */
function redrawMoving(root: HTMLElement, draw: () => void): void {
  const all = () => [...root.querySelectorAll<HTMLElement>('[role="switch"], [role="radio"]')];
  const before = all().map((el) => el.getAttribute("aria-checked"));
  draw();
  const now = all();
  if (now.length !== before.length) return;
  const moved = now.filter((el, i) => el.getAttribute("aria-checked") !== before[i]);
  for (const el of moved) el.classList.toggle("on");
  if (moved.length) void root.offsetWidth;
  for (const el of moved) el.classList.toggle("on");
}

function button(className: string, text: string, onClick: () => void, disabled = false): HTMLButtonElement {
  const b = h("button", { className, text });
  b.disabled = disabled;
  b.addEventListener("click", onClick);
  return b;
}

/** 一行设置：名字、说明在左，控件在右（同宿主设置页的 Row） */
function row(title: string, hint: Child | Child[], control: Node): HTMLElement {
  const hints = Array.isArray(hint) ? hint : [hint];
  return h(
    "div",
    { className: "set-item" },
    h("div", { className: "set-row-text" }, h("div", { className: "set-row-title", text: title }), hints.some(Boolean) && h("div", { className: "set-row-hint" }, ...hints)),
    control,
  );
}

function toggle(checked: boolean, label: string, onChange: (v: boolean) => void): HTMLButtonElement {
  const b = h("button", { className: `switch ${checked ? "on" : ""}` }, h("span", { className: "switch-knob" }));
  b.setAttribute("role", "switch");
  b.setAttribute("aria-checked", String(checked));
  b.setAttribute("aria-label", label);
  b.addEventListener("click", () => onChange(!checked));
  return b;
}

/** 页上这次操作的状态；idle 时显示上次检查时间 */
type Status =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "current" }
  | { kind: "newer"; latest: string }
  | { kind: "installing" }
  | { kind: "installed"; latest: string }
  | { kind: "restarting" }
  | { kind: "failed"; why: string; latest?: string; log?: true };

function renderPage(root: HTMLElement, ctx: WebContext): () => void {
  let data: UpdateState | undefined;
  let loadError: string | undefined;
  let status: Status = { kind: "idle" };
  let log: string[] | undefined;
  let logError: string | undefined;
  let disposed = false;
  let seq = 0;
  /** 别的 jade（或后台）正在装时每隔几秒再看一次，装完显示结果 */
  let poll: ReturnType<typeof setTimeout> | undefined;

  const set = (s: Status) => {
    status = s;
    draw();
  };

  let opSeq = 0;
  let manualInstalling = false;

  const load = async () => {
    clearTimeout(poll);
    const mine = ++seq;
    try {
      const s = await ctx.call<UpdateState>("updates@1", "state");
      if (disposed || mine !== seq) return;
      data = s;
      loadError = undefined;
      // 手动操作进行中时只更新数据，不改状态
      if (!manualInstalling && (status.kind === "idle" || status.kind === "installing")) {
        if (s.busy) {
          status = { kind: "installing" };
          poll = setTimeout(() => void load(), 3000);
        } else if (s.installed) status = { kind: "installed", latest: s.installed };
        else if (status.kind === "installing") status = s.failed ? { kind: "failed", why: msg(ctx.locale).failedLog, log: true } : { kind: "idle" };
      }
    } catch (e) {
      if (disposed || mine !== seq) return;
      loadError = errMsg(e);
    }
    draw();
  };

  const check = async () => {
    const mine = ++opSeq;
    set({ kind: "checking" });
    log = undefined;
    try {
      const r = await ctx.call<JadeUpdateCheck>("updates@1", "check");
      if (disposed || mine !== opSeq) return;
      set(r.latest ? { kind: "newer", latest: r.latest } : { kind: "current" });
      void load();
    } catch (e) {
      if (!disposed && mine === opSeq) set({ kind: "failed", why: errMsg(e) });
    }
  };

  const install = async (latest: string) => {
    const m = msg(ctx.locale);
    if (data?.install === "dev") return set({ kind: "failed", why: m.dev, latest });
    const mine = ++opSeq;
    manualInstalling = true;
    set({ kind: "installing" });
    try {
      const r = await ctx.call<AutoUpdateResult>("updates@1", "install", [latest]);
      if (disposed || mine !== opSeq) return;
      if (r.status === "installed" || (r.status === "skipped" && r.why === "installed")) set({ kind: "installed", latest });
      else if (r.status === "failed") set({ kind: "failed", why: m.failedLog, latest, log: true });
      else set({ kind: "failed", why: r.why === "busy" ? m.busy : r.why === "unsupported" ? m.unsupportedInstall : m.failedRecently, latest });
    } catch (e) {
      if (!disposed && mine === opSeq) set({ kind: "failed", why: errMsg(e), latest });
    } finally {
      if (mine === opSeq) manualInstalling = false;
    }
  };

  // 只重启工作区时这一页可能随工作区切换留着（浏览器多工作区），重置状态并重拉；桌面版窗口会重新加载
  const restart = async (latest: string) => {
    const mine = ++opSeq;
    set({ kind: "restarting" });
    try {
      const ok = await ctx.restart();
      if (disposed || mine !== opSeq) return;
      if (!ok) set({ kind: "installed", latest });
      else if (ctx.restarts === "workspace") {
        set({ kind: "idle" });
        void load();
      }
    } catch (e) {
      if (!disposed && mine === opSeq) set({ kind: "failed", why: errMsg(e), latest });
    }
  };

  const toggleLog = async () => {
    if (log) {
      log = undefined;
      return draw();
    }
    logError = undefined;
    try {
      log = (await ctx.call<UpdateLog>("updates@1", "log", [80])).lines;
    } catch (e) {
      logError = errMsg(e);
    }
    if (!disposed) draw();
  };

  const configure = async (key: UpdateSetting["key"], value: UpdateSetting["value"]) => {
    try {
      await ctx.call("updates@1", "configure", [key, value]);
      if (disposed) return;
      if (data) data = { ...data, [key]: value };
      // 换了通道：上次检查时间是那个通道的，查到的新版本也不算了（并作废进行中的 check）
      if (key === "channel") {
        ++opSeq;
        status = { kind: "idle" };
      }
      redrawMoving(root, draw);
      if (key === "channel") void load();
    } catch (e) {
      if (!disposed) ctx.toast(errMsg(e), "error");
    }
  };

  const timeText = (at: number | undefined) => (at === undefined ? msg(ctx.locale).never : new Date(at).toLocaleString(ctx.intlLocale));

  const hint = (): Child[] => {
    const m = msg(ctx.locale);
    const s = status;
    const logLink = button("link", log ? m.hideLog : m.viewLog, () => void toggleLog());
    const logBlock = [logError && h("div", { className: "form-error", text: m.logFailed(logError) }), log && h("pre", { className: "update-log", text: log.join("\n") || "—" })];
    if (s.kind === "checking") return [m.checking];
    if (s.kind === "current") return [m.upToDate];
    if (s.kind === "newer")
      return data?.install === "dev" ? [`${m.available(s.latest)} · ${m.dev}`] : [`${m.available(s.latest)} · `, button("link", m.update, () => void install(s.latest))];
    if (s.kind === "installing") return [m.updating];
    if (s.kind === "restarting") return [m.restarting];
    if (s.kind === "installed") {
      const app = ctx.restarts === "app";
      return [`${app ? m.installedApp(s.latest) : m.installedWorkspace(s.latest)} · `, button("link", app ? m.restartJade : m.restartWorkspace, () => void restart(s.latest))];
    }
    if (s.kind === "failed") {
      const again = s.latest ? button("link", m.update, () => void install(s.latest!)) : button("link", m.checkNow, () => void check());
      return [`${s.why} · `, again, " · ", logLink, ...logBlock];
    }
    return [`${m.lastChecked}: ${timeText(data?.checkedAt)} · `, logLink, ...logBlock];
  };

  const draw = () => {
    if (disposed) return;
    root.textContent = "";
    const m = msg(ctx.locale);
    if (!data) {
      const section = h("section", { className: "set-section" });
      if (loadError) section.append(h("p", { className: "t-error" }, `${loadError} `, button("link", m.retry, () => void load())));
      else section.append(h("div", { className: "t-dim set-loading" }, ctx.icon("busy", { spin: true }), ` ${m.loading}`));
      root.append(section);
      return;
    }
    const d = data;
    const busy = ["checking", "installing", "restarting"].includes(status.kind);
    const channel = h("div", { className: "segmented" });
    for (const c of ["stable", "prerelease"] as UpdateChannel[]) {
      channel.append(button(d.channel === c ? "on" : "", c === "stable" ? m.stable : m.prerelease, () => void (d.channel !== c && configure("channel", c))));
    }
    root.append(
      h("section", { className: "set-section" }, h("div", { className: "list-card" }, row(`${m.jade} ${d.version}`, hint(), button("small", m.checkNow, () => void check(), busy)))),
      h(
        "section",
        { className: "set-section" },
        h(
          "div",
          { className: "list-card" },
          row(m.enabled, m.enabledHint, toggle(d.enabled, m.enabled, (v) => void configure("enabled", v))),
          row(m.auto, m.autoHint, toggle(d.auto, m.auto, (v) => void configure("auto", v))),
          row(m.channel, m.channelHint, channel),
        ),
      ),
    );
  };

  // 换了语言、工作区（问的是另一个 jade）
  const unsub = ctx.subscribe(() => {
    if (disposed) return;
    draw();
    void load();
  });

  draw();
  void load();

  return () => {
    disposed = true;
    clearTimeout(poll);
    unsub();
  };
}

export default function (web: WebAPI) {
  web.page({
    id: "updates",
    where: "settings",
    title: (loc) => msg(loc).title,
    icon: "update",
    order: 90,
    render: renderPage,
  });
}
