// 设置（侧栏底部的齿轮打开）：窗口的外观、模型和服务、插件、权限模式、版本。每一页同一种样子：
// 分节的标题和说明，下面一张圆角的卡片，一行一项（名字和说明在左，控件在右）。
// 外观记在窗口里（prefs.ts）；模型、插件、权限模式是 jade 的，经协议改，所有文件夹共用（都在 JADE_HOME 里）。
// 问的是现在看的文件夹的 jade；没有时是起着的任意一个，都没起时是用户目录的（它停了就再起来）

import { createEffect, For, type JSX, onCleanup, Show } from "solid-js";
import type { App } from "../app.ts";
import { type FontSize, prefs, type Theme } from "../prefs.ts";
import type { SettingsPage } from "../store.ts";
import { I } from "./icons.tsx";
import { ModelsPage } from "./Models.tsx";
import { PluginsPage } from "./Plugins.tsx";

const PAGES: { key: SettingsPage; label: string; icon: () => JSX.Element }[] = [
  { key: "general", label: "General", icon: () => <I.settings /> },
  { key: "models", label: "Models", icon: () => <I.model /> },
  { key: "plugins", label: "Plugins", icon: () => <I.plugin /> },
  { key: "permissions", label: "Permissions", icon: () => <I.mode /> },
  { key: "about", label: "About", icon: () => <I.info /> },
];

const THEMES: { key: Theme; label: string; icon: () => JSX.Element }[] = [
  { key: "system", label: "System", icon: () => <I.system /> },
  { key: "light", label: "Light", icon: () => <I.light /> },
  { key: "dark", label: "Dark", icon: () => <I.dark /> },
];

const SIZES: { key: FontSize; label: string }[] = [
  { key: "small", label: "Small" },
  { key: "default", label: "Default" },
  { key: "large", label: "Large" },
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

export function Settings(props: { app: App }) {
  const st = props.app.state;
  const page = () => st.settings ?? "general";
  const setPage = (p: SettingsPage) => props.app.openSettings(p);
  const close = () => props.app.closeSettings();
  const ws = () => props.app.settingsWs();
  const w = () => (ws() ? st.workspaces[ws()!] : undefined);
  // 模型、插件和权限模式要问 jade：停了的再起来（失败的不自动重试，页上有原因）
  createEffect(() => {
    if (page() !== "general" && page() !== "about" && w()?.process === "stopped") props.app.retry(ws()!);
  });
  /** jade 起好了才显示的部分；在起时转圈，失败时说原因 */
  const Ready = (p: { children: JSX.Element }) => (
    <Show when={w()} fallback={<p class="t-dim">Open a folder first.</p>}>
      {(wk) => (
        <Show
          when={wk().process === "ready"}
          fallback={
            <Show
              when={wk().process === "failed"}
              fallback={
                <div class="t-dim set-loading">
                  <I.busy spin /> Starting jade…
                </div>
              }
            >
              <div class="form-error">
                <I.error size={14} /> <span>jade is not running: {wk().failure}</span>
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
      <div class="settings" role="dialog" aria-label="Settings">
        <nav class="settings-nav">
          <div class="settings-title">Settings</div>
          <For each={PAGES}>
            {(p) => (
              <button class={`nav-item ${page() === p.key ? "on" : ""}`} onClick={() => setPage(p.key)}>
                {p.icon()} <span>{p.label}</span>
              </button>
            )}
          </For>
        </nav>
        <div class="settings-page">
          <button class="icon-button settings-close" title="Close (Esc)" onClick={close}>
            <I.close />
          </button>
          <Show when={page() === "general"}>
            <h2>General</h2>
            <section class="set-section">
              <div class="set-head">
                <div class="set-title">Appearance</div>
              </div>
              <div class="list-card">
                <Row title="Theme">
                  <div class="segmented">
                    <For each={THEMES}>
                      {(t) => (
                        <button class={prefs.theme() === t.key ? "on" : ""} onClick={() => prefs.setTheme(t.key)}>
                          {t.icon()} {t.label}
                        </button>
                      )}
                    </For>
                  </div>
                </Row>
                <Row title="Text size">
                  <div class="segmented">
                    <For each={SIZES}>
                      {(t) => (
                        <button class={prefs.fontSize() === t.key ? "on" : ""} onClick={() => prefs.setFontSize(t.key)}>
                          {t.label}
                        </button>
                      )}
                    </For>
                  </div>
                </Row>
                <Row
                  title="Show the sidebar"
                  hint={
                    <>
                      <kbd>Ctrl</kbd>+<kbd>B</kbd> shows or hides it.
                    </>
                  }
                >
                  <Toggle checked={!prefs.sidebarCollapsed()} label="Show the sidebar" onChange={(v) => prefs.setSidebarCollapsed(!v)} />
                </Row>
                <Row title="Hide from screen capture" hint="Computer use can't see or click this window. Screenshots and screen sharing don't show it either; turn it off to capture it.">
                  <Toggle checked={prefs.hideFromCapture()} label="Hide from screen capture" onChange={(v) => prefs.setHideFromCapture(v)} />
                </Row>
              </div>
            </section>
          </Show>
          <Show when={page() === "models"}>
            <h2>Models</h2>
            <Ready>
              <ModelsPage app={props.app} ws={ws()!} />
            </Ready>
          </Show>
          <Show when={page() === "plugins"}>
            <h2>Plugins</h2>
            <Ready>
              <PluginsPage app={props.app} ws={ws()!} />
            </Ready>
          </Show>
          <Show when={page() === "permissions"}>
            <h2>Permissions</h2>
            <Ready>
              <section class="set-section">
                <div class="set-head">
                  <div>
                    <div class="set-title">Permission mode</div>
                    <div class="set-row-hint">What jade may do without asking. The same choice is under the message box.</div>
                  </div>
                </div>
                <Show when={w()!.modes?.length} fallback={<div class="set-empty">This jade has no permission modes.</div>}>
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
            <h2>About</h2>
            <section class="set-section">
              <div class="list-card">
                <Row title="Jade">
                  <span class="set-value">{w()?.info?.jade ?? "not running"}</span>
                </Row>
                <Row title="Protocol">
                  <span class="set-value">{w()?.info?.protocol ?? "—"}</span>
                </Row>
                <Row title="Jade home" hint="Sessions, models, keys and plugin settings live here.">
                  <span class="set-value mono">{w()?.info?.home ?? "—"}</span>
                </Row>
              </div>
            </section>
          </Show>
        </div>
      </div>
    </div>
  );
}
