// 标题栏里的更新入口：只显示一个小状态，不自动弹 Toast；点开才看进度和操作。

import { createSignal, Show } from "solid-js";
import type { DesktopUpdateController, DesktopUpdateStatus } from "../desktop-updates.ts";
import { messages } from "../i18n.ts";
import { I } from "./icons.tsx";

const m = messages(
  {
    available: "Update available",
    downloading: (v: string, pct?: number) => `Downloading ${v}${pct === undefined ? "" : ` · ${pct}%`}`,
    ready: (v: string) => `${v} is ready`,
    failed: "Update failed",
    checking: "Checking for updates…",
    update: "Update",
    retry: "Retry",
    restart: "Restart now",
    details: "Details",
    close: "Close update hint",
  },
  {
    available: "有可用更新",
    downloading: (v, pct) => `正在下载 ${v}${pct === undefined ? "" : ` · ${pct}%`}`,
    ready: (v) => `${v} 已就绪`,
    failed: "更新失败",
    checking: "正在检查更新…",
    update: "更新",
    retry: "重试",
    restart: "立即重启",
    details: "查看详情",
    close: "关闭更新提示",
  },
);

const keyOf = (s: DesktopUpdateStatus) => s.kind === "newer" || s.kind === "downloading" || s.kind === "ready" || s.kind === "failed"
  ? `${s.kind}:${s.kind === "failed" ? s.release?.version ?? "" : s.release.version}:${s.kind === "ready" ? s.warning ?? "" : ""}`
  : s.kind;

export function UpdateIndicator(props: { updates: DesktopUpdateController; onDetails: () => void }) {
  const [open, setOpen] = createSignal(false);
  const [dismissed, setDismissed] = createSignal<string | undefined>();
  const status = () => props.updates.status();
  const key = () => keyOf(status());
  const visible = () => ["checking", "newer", "downloading", "ready", "failed"].includes(status().kind) && dismissed() !== key();
  const label = () => {
    const s = status();
    if (s.kind === "checking") return m().checking;
    if (s.kind === "newer") return m().available;
    if (s.kind === "downloading") return m().downloading(s.release.version, s.fraction === undefined ? undefined : Math.round(s.fraction * 100));
    if (s.kind === "ready") return s.warning ? m().failed : m().ready(s.release.version);
    if (s.kind === "failed") return m().failed;
    return "";
  };
  const tone = () => {
    const s = status();
    return s.kind === "failed" || (s.kind === "ready" && s.warning) ? "error" : s.kind === "ready" ? "ready" : "";
  };
  const detail = () => {
    const s = status();
    if (s.kind === "downloading") return m().downloading(s.release.version, s.fraction === undefined ? undefined : Math.round(s.fraction * 100));
    if (s.kind === "ready") return s.warning ?? m().ready(s.release.version);
    if (s.kind === "failed") return s.why;
    if (s.kind === "newer") return m().available;
    return m().checking;
  };
  const primary = () => {
    const s = status();
    if (s.kind === "newer") return { label: m().update, run: () => void props.updates.download() };
    if (s.kind === "failed") return s.release ? { label: m().retry, run: () => void props.updates.download() } : { label: m().retry, run: () => void props.updates.check() };
    if (s.kind === "ready") return { label: m().restart, run: () => void props.updates.install() };
    return undefined;
  };
  return (
    <Show when={visible()}>
      <div class="update-indicator">
        <button class={`update-indicator-button ${tone()}`} title={label()} onClick={() => setOpen(!open())}>
          <Show when={status().kind === "downloading" || status().kind === "checking"} fallback={<I.download size={13} />}>
            <I.busy class="spin" size={13} />
          </Show>
          <span>{label()}</span>
        </button>
        <Show when={open()}>
          <div class="update-indicator-panel" role="status">
            <div class="update-indicator-head">
              <strong>{label()}</strong>
              <button class="icon-button" title={m().close} onClick={() => { setOpen(false); setDismissed(key()); }}><I.close size={13} /></button>
            </div>
            <p>{detail()}</p>
            <div class="update-indicator-actions">
              <Show when={primary()}>{(action) => <button class="small" onClick={action().run}>{action().label}</button>}</Show>
              <button class="small" onClick={() => { setOpen(false); props.onDetails(); }}>{m().details}</button>
            </div>
          </div>
        </Show>
      </div>
    </Show>
  );
}
