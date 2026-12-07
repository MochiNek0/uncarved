// 设置（侧栏底部的齿轮打开）：窗口的外观、模型和服务、现在这个文件夹的 jade 的权限模式、文件夹列表、版本。
// 外观记在窗口里（prefs.ts）；模型、权限模式是 jade 的，经协议改，和输入框下面的两个菜单是同一回事。
// 没有选文件夹时经用户目录的 jade 改；它停了（闲着结束了）就再起来

import { createEffect, For, type JSX, onCleanup, Show } from "solid-js";
import type { App } from "../app.ts";
import { type FontSize, prefs, type Theme } from "../prefs.ts";
import type { SettingsPage } from "../store.ts";
import { I } from "./icons.tsx";
import { ModelsPage } from "./Models.tsx";

const PAGES: { key: SettingsPage; label: string; icon: () => JSX.Element }[] = [
  { key: "general", label: "General", icon: () => <I.settings /> },
  { key: "models", label: "Models", icon: () => <I.model /> },
  { key: "permissions", label: "Permissions", icon: () => <I.mode /> },
  { key: "folders", label: "Folders", icon: () => <I.folder /> },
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

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? p;

export function Settings(props: { app: App; addFolder: () => void }) {
  const st = props.app.state;
  const page = () => st.settings ?? "general";
  const setPage = (p: SettingsPage) => props.app.openSettings(p);
  const close = () => props.app.closeSettings();
  const ws = () => props.app.currentWs();
  const w = () => (ws() ? st.workspaces[ws()!] : undefined);
  // 模型和权限模式要问 jade：停了的再起来（失败的不自动重试，页上有原因）
  createEffect(() => {
    if (w()?.process === "stopped") props.app.retry(ws()!);
  });
  /** jade 起好了才显示的部分；在起时转圈，失败时说原因 */
  const Ready = (p: { children: JSX.Element }) => (
    <Show when={w()} fallback={<p class="t-dim">Open a folder first.</p>}>
      {(wk) => (
        <Show
          when={wk().process === "ready"}
          fallback={
            <Show when={wk().process === "failed"} fallback={<p class="t-dim"><I.busy spin /> Starting jade…</p>}>
              <p class="t-error">jade is not running: {wk().failure}</p>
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
            <div class="field">
              <div class="field-label">Theme</div>
              <div class="segmented">
                <For each={THEMES}>
                  {(t) => (
                    <button class={prefs.theme() === t.key ? "on" : ""} onClick={() => prefs.setTheme(t.key)}>
                      {t.icon()} {t.label}
                    </button>
                  )}
                </For>
              </div>
            </div>
            <div class="field">
              <div class="field-label">Text size</div>
              <div class="segmented">
                <For each={SIZES}>
                  {(t) => (
                    <button class={prefs.fontSize() === t.key ? "on" : ""} onClick={() => prefs.setFontSize(t.key)}>
                      {t.label}
                    </button>
                  )}
                </For>
              </div>
            </div>
            <div class="field">
              <div class="field-label">Sidebar</div>
              <label class="check-row">
                <input type="checkbox" checked={!prefs.sidebarCollapsed()} onChange={(e) => prefs.setSidebarCollapsed(!e.currentTarget.checked)} />
                Show the sidebar <kbd>Ctrl</kbd>+<kbd>B</kbd>
              </label>
            </div>
          </Show>
          <Show when={page() === "models"}>
            <h2>Models</h2>
            <Ready>
              <ModelsPage app={props.app} ws={ws()!} />
            </Ready>
          </Show>
          <Show when={page() === "permissions"}>
            <h2>Permissions</h2>
            <Ready>
              <p class="t-dim">For jade in {baseName(w()!.cwd)}. The same choice is under the message box.</p>
              <Show when={w()!.modes?.length} fallback={<p class="t-dim">This jade has no permission modes.</p>}>
                <div class="field">
                  <div class="field-label">Permission mode</div>
                  <div class="choices">
                    <For each={w()!.modes}>
                      {(m) => (
                        <label class={`choice ${w()!.mode === m.name ? "on" : ""}`}>
                          <input type="radio" name="mode" checked={w()!.mode === m.name} onChange={() => void props.app.setMode(ws()!, m.name)} />
                          <span class="choice-text">
                            <span>{m.name}</span>
                            <span class="hint">{m.description}</span>
                          </span>
                        </label>
                      )}
                    </For>
                  </div>
                </div>
              </Show>
            </Ready>
          </Show>
          <Show when={page() === "folders"}>
            <h2>Folders</h2>
            <p class="t-dim">Folders you added stay in the sidebar. Folders that only have past sessions are listed after them.</p>
            <div class="folder-list">
              <For each={st.folders.filter((k) => st.workspaces[k])} fallback={<div class="t-dim">No folders added yet.</div>}>
                {(k) => (
                  <div class="folder-row">
                    <I.folder />
                    <span class="path" title={st.workspaces[k]!.cwd}>
                      {st.workspaces[k]!.cwd}
                    </span>
                    <button class="icon-button" title="Remove from the list" onClick={() => void props.app.removeFolder(k)}>
                      <I.remove />
                    </button>
                  </div>
                )}
              </For>
            </div>
            <button onClick={props.addFolder}>
              <I.folderAdd /> Add folder…
            </button>
          </Show>
          <Show when={page() === "about"}>
            <h2>About</h2>
            <dl class="meta">
              <dt>Jade</dt>
              <dd>{w()?.info?.jade ?? "not running"}</dd>
              <dt>Protocol</dt>
              <dd>{w()?.info?.protocol ?? "—"}</dd>
              <dt>Jade home</dt>
              <dd>{w()?.info?.home ?? "—"}</dd>
              <dt>Folder</dt>
              <dd>{w()?.cwd ?? "—"}</dd>
            </dl>
          </Show>
        </div>
      </div>
    </div>
  );
}
