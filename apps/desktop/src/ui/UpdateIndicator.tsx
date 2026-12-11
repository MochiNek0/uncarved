// 侧栏最上面一行（和窗口按钮同高；侧栏收起时在窗口按钮那一行的最左边）的桌面版更新入口：平时不出现；有更新时一行图标加文字，点开是一行说明和操作，不弹提示。

import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import type { DesktopUpdateController, DesktopUpdateStatus } from "../desktop-updates.ts";
import { messages } from "../i18n.ts";
import { I } from "./icons.tsx";

const m = messages(
  {
    // 标签：一眼看懂现在要做什么
    checking: "Checking for updates…",
    available: "New desktop version",
    downloading: (pct?: number) => (pct === undefined ? "Downloading desktop update…" : `Downloading desktop update ${pct}%`),
    ready: "Restart to update desktop",
    failed: "Desktop update failed",
    // 面板的一行：说清楚是哪个版本、接下来会怎样
    availableLine: (v: string) => `Jade Desktop ${v} is available`,
    downloadingLine: (v: string) => `Downloading Jade Desktop ${v}`,
    readyLine: (v: string) => `Version ${v} is downloaded and installs when you quit`,
    failedLine: "Couldn't update. Check your network and retry",
    installFailedLine: "Couldn't install. Retry, or see details",
    update: "Update",
    retry: "Retry",
    restart: "Restart",
    details: "Details",
    later: "Later",
  },
  {
    checking: "正在检查更新…",
    available: "桌面版有新版本",
    downloading: (pct) => (pct === undefined ? "正在下载桌面版…" : `正在下载桌面版 ${pct}%`),
    ready: "重启以更新桌面版",
    failed: "桌面版更新失败",
    availableLine: (v) => `桌面版 ${v} 可以更新`,
    downloadingLine: (v) => `正在下载桌面版 ${v}`,
    readyLine: (v) => `新版本 ${v} 已下载，退出时自动安装`,
    failedLine: "更新失败，请检查网络后重试",
    installFailedLine: "安装失败，可以重试或查看详情",
    update: "更新",
    retry: "重试",
    restart: "重启",
    details: "详情",
    later: "稍后",
  },
);

const keyOf = (s: DesktopUpdateStatus) =>
  s.kind === "newer" || s.kind === "downloading" || s.kind === "ready" || s.kind === "failed"
    ? `${s.kind}:${s.kind === "failed" ? s.release?.version ?? "" : s.release.version}:${s.kind === "ready" ? s.warning ?? "" : ""}`
    : s.kind;
const pctOf = (f: number | undefined) => (f === undefined ? undefined : Math.round(f * 100));

export function UpdateIndicator(props: { updates: DesktopUpdateController; onDetails: () => void }) {
  const [open, setOpen] = createSignal(false);
  const [dismissed, setDismissed] = createSignal<string | undefined>();
  const status = () => props.updates.status();
  const key = () => keyOf(status());
  const visible = () => ["checking", "newer", "downloading", "ready", "failed"].includes(status().kind) && dismissed() !== key();
  const failed = () => {
    const s = status();
    return s.kind === "failed" || (s.kind === "ready" && s.warning !== undefined);
  };
  const label = () => {
    const s = status();
    if (s.kind === "checking") return m().checking;
    if (s.kind === "newer") return m().available;
    if (s.kind === "downloading") return m().downloading(pctOf(s.fraction));
    if (s.kind === "ready") return s.warning ? m().failed : m().ready;
    if (s.kind === "failed") return m().failed;
    return "";
  };
  const line = () => {
    const s = status();
    if (s.kind === "newer") return m().availableLine(s.release.version);
    if (s.kind === "downloading") return m().downloadingLine(s.release.version);
    if (s.kind === "ready") return s.warning ? m().installFailedLine : m().readyLine(s.release.version);
    if (s.kind === "failed") return m().failedLine;
    return m().checking;
  };
  /** 原始的错误原因放在悬停提示里，详情页也有 */
  const why = () => {
    const s = status();
    return s.kind === "failed" ? s.why : s.kind === "ready" ? s.warning : undefined;
  };
  const primary = () => {
    const s = status();
    if (s.kind === "newer") return { label: m().update, run: () => void props.updates.download() };
    if (s.kind === "failed") return { label: m().retry, run: () => void (s.release ? props.updates.download() : props.updates.check()) };
    if (s.kind === "ready") return { label: s.warning ? m().retry : m().restart, run: () => void props.updates.install() };
    return undefined;
  };
  // 点面板外面、按 Esc 收起
  let root: HTMLDivElement | undefined;
  createEffect(() => {
    if (!open()) return;
    const away = (e: PointerEvent) => {
      if (root && !root.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", esc);
    onCleanup(() => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", esc);
    });
  });
  const busy = () => status().kind === "downloading" || status().kind === "checking";
  return (
    <Show when={visible()}>
      <div class="update-entry" ref={root}>
        <button
          class="update-pill"
          classList={{ ready: (status().kind === "ready" || status().kind === "newer") && !failed(), error: failed() }}
          title={why() ?? line()}
          onClick={() => setOpen(!open())}
        >
          <Show when={busy()} fallback={failed() ? <I.warning size={13} /> : status().kind === "newer" ? <I.download size={13} /> : <I.update size={13} />}>
            <I.busy class="spin" size={13} />
          </Show>
          <span>{label()}</span>
        </button>
        <Show when={open()}>
          <div class="update-panel" role="status">
            <p title={why()}>{line()}</p>
            <div class="update-panel-actions">
              <button class="small" onClick={() => { setOpen(false); setDismissed(key()); }}>{m().later}</button>
              <button class="small" onClick={() => { setOpen(false); props.onDetails(); }}>{m().details}</button>
              <Show when={primary()}>{(action) => <button class="small primary" onClick={() => { setOpen(false); action().run(); }}>{action().label}</button>}</Show>
            </div>
          </div>
        </Show>
      </div>
    </Show>
  );
}
