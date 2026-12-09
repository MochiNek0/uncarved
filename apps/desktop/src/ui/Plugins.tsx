// 设置里的"插件"页（照 dsh 的插件面板）：上面是登记了设置的插件（settings@1），一个一张卡片，照插件给的字段画：
// 开关、选择、密钥、按钮、说明；改了马上经 plugins/set、plugins/run 存，结果和插件存的是同一份（/suggest、/computer、/search 也改它）。
// 下面列出这次启动的全部插件和它们的状态，可以搜。窗口不认识任何具体插件

import { createMemo, createSignal, For, Match, onMount, Show, Switch } from "solid-js";
import type { App } from "../app.ts";
import { messages } from "../i18n.ts";
import type { PluginInfo, SettingField } from "../protocol.ts";
import { I } from "./icons.tsx";
import { Menu } from "./Menu.tsx";
import { Toggle } from "./Settings.tsx";
import { Txt } from "./Txt.tsx";

const m = messages(
  {
    loading: "Loading",
    retry: "Retry",
    pluginSettings: "Plugin settings",
    pluginSettingsHint: "Changes are saved at once, in the jade home folder, and apply in every folder.",
    noSettings: "No plugin has settings.",
    allPlugins: "All plugins",
    loaded: (n: number, inactive: number) => `${n} loaded this time${inactive ? ` · ${inactive} not active` : ""}`,
    search: "Search plugins",
    noMatch: "No plugin matches.",
    saved: "saved",
    remove: "Remove",
    save: "Save",
  },
  {
    loading: "加载中",
    retry: "重试",
    pluginSettings: "插件设置",
    pluginSettingsHint: "改动马上保存在 jade 主目录里，所有文件夹都生效。",
    noSettings: "没有插件有设置项。",
    allPlugins: "全部插件",
    loaded: (n, inactive) => `这次加载了 ${n} 个${inactive ? ` · ${inactive} 个未启用` : ""}`,
    search: "搜索插件",
    noMatch: "没有匹配的插件。",
    saved: "已保存",
    remove: "删除",
    save: "保存",
  },
);

export function PluginsPage(props: { app: App; ws: string }) {
  const [plugins, setPlugins] = createSignal<PluginInfo[]>();
  const [failed, setFailed] = createSignal<string>();
  const [query, setQuery] = createSignal("");
  const load = () =>
    props.app.pluginList(props.ws).then(
      (p) => {
        setFailed(undefined);
        setPlugins(p);
      },
      (e: unknown) => setFailed(e instanceof Error ? e.message : String(e)),
    );
  onMount(load);
  const configurable = () => (plugins() ?? []).filter((p) => p.settings);
  const name = (p: PluginInfo) => p.id ?? p.dir.split(/[\\/]/).at(-1) ?? p.dir;
  const shown = createMemo(() => {
    const q = query().trim().toLowerCase();
    const all = [...(plugins() ?? [])].sort((a, b) => Number(a.state === "active") - Number(b.state === "active") || name(a).localeCompare(name(b)));
    return q ? all.filter((p) => name(p).toLowerCase().includes(q) || p.state.includes(q)) : all;
  });
  const inactive = () => (plugins() ?? []).filter((p) => p.state !== "active").length;

  return (
    <Show
      when={plugins()}
      fallback={
        <Show
          when={failed()}
          fallback={
            <div class="t-dim set-loading">
              <I.busy spin /> {m().loading}
            </div>
          }
        >
          <p class="t-error">
            {failed()}{" "}
            <button class="link" onClick={() => void load()}>
              {m().retry}
            </button>
          </p>
        </Show>
      }
    >
      <section class="set-section">
        <div class="set-head">
          <div>
            <div class="set-title">{m().pluginSettings}</div>
            <div class="set-row-hint">{m().pluginSettingsHint}</div>
          </div>
        </div>
        <Show when={configurable().length} fallback={<div class="set-empty">{m().noSettings}</div>}>
          <div class="plugin-cards">
            <For each={configurable()}>{(p) => <PluginCard app={props.app} ws={props.ws} plugin={p} />}</For>
          </div>
        </Show>
      </section>
      <section class="set-section">
        <div class="set-head">
          <div>
            <div class="set-title">{m().allPlugins}</div>
            <div class="set-row-hint">
              {m().loaded(plugins()!.length, inactive())}
            </div>
          </div>
          <label class="search-field">
            <I.search size={14} />
            <input value={query()} placeholder={m().search} spellcheck={false} onInput={(e) => setQuery(e.currentTarget.value)} />
          </label>
        </div>
        <div class="list-card">
          <For each={shown()} fallback={<div class="plugin-row t-dim">{m().noMatch}</div>}>
            {(p) => (
              <div class="plugin-row" title={p.dir}>
                <span class={`state-dot ${p.state === "active" ? "ok" : "off"}`} />
                <span class="plugin-row-text">
                  <span class="plugin-name mono">{name(p)}</span>
                  <Show when={p.reason}>
                    <span class="set-row-hint">{p.reason}</span>
                  </Show>
                </span>
                <Show when={p.layer !== "bundled"}>
                  <span class="tag">{p.layer}</span>
                </Show>
                <Show when={p.state !== "active"}>
                  <span class="tag warn">{p.state}</span>
                </Show>
                <span class="t-dim plugin-version">{p.version ? `v${p.version}` : ""}</span>
              </div>
            )}
          </For>
        </div>
      </section>
    </Show>
  );
}

/** 一个插件的设置卡片：字段改了就存，存好后换成插件给的新字段；被拒绝时原因留在卡片上 */
function PluginCard(props: { app: App; ws: string; plugin: PluginInfo }) {
  const id = props.plugin.id!;
  const [fields, setFields] = createSignal<SettingField[]>(props.plugin.settings!.fields);
  const [error, setError] = createSignal<string | undefined>(props.plugin.settings!.error);
  /** 正在存的那一项 */
  const [busy, setBusy] = createSignal<string>();
  const done = (r: { message?: string; fields: SettingField[] } | { error: string }) => {
    setBusy(undefined);
    if ("error" in r) return setError(r.error);
    setError(undefined);
    setFields(r.fields);
    if (r.message) props.app.toast(r.message, "info");
  };
  const set = async (key: string, value: boolean | string) => {
    setBusy(key);
    done(await props.app.setPlugin(props.ws, id, key, value));
  };
  const run = async (key: string) => {
    setBusy(key);
    done(await props.app.runPlugin(props.ws, id, key));
  };
  const progress = () => props.app.state.pluginProgress[id];
  return (
    <div class="plugin-card">
      <div class="plugin-card-head">
        <I.plugin size={16} />
        <span class="plugin-card-title">{props.plugin.settings!.title}</span>
        <span class="tag mono">{id}</span>
      </div>
      <Show when={props.plugin.settings!.description}>
        <div class="set-row-hint plugin-card-desc">{props.plugin.settings!.description}</div>
      </Show>
      <div class="plugin-fields">
        <For each={fields()}>
          {(f) => (
            <Switch>
              <Match when={f.kind === "note" && f}>
                {(n) => (
                  <div class={`field-note ${n().tone ?? ""}`}>
                    <Show when={n().tone === "ok"} fallback={<Show when={n().tone} fallback={<I.info size={14} />}><I.warning size={14} /></Show>}>
                      <I.done size={14} />
                    </Show>
                    <span>{n().text}</span>
                  </div>
                )}
              </Match>
              <Match when={f.kind !== "note" && f}>
                {(x) => {
                  const field = x() as Exclude<SettingField, { kind: "note" }>;
                  return (
                    <div class={`plugin-field ${field.kind === "text" ? "stacked" : ""}`} title={field.disabled}>
                      <div class="set-row-text">
                        <div class="set-row-title">{field.label}</div>
                        <Show when={field.hint}>
                          <div class="set-row-hint">{field.hint}</div>
                        </Show>
                      </div>
                      <Switch>
                        <Match when={field.kind === "toggle" && field}>
                          {(t) => <Toggle checked={t().value} disabled={!!t().disabled || busy() === t().key} label={t().label} onChange={(v) => void set(t().key, v)} />}
                        </Match>
                        <Match when={field.kind === "choice" && field}>{(c) => <ChoiceMenu field={c()} busy={busy() === c().key} set={(v) => void set(c().key, v)} />}</Match>
                        <Match when={field.kind === "text" && field}>{(t) => <TextField field={t()} busy={busy() === t().key} set={(v) => void set(t().key, v)} />}</Match>
                        <Match when={field.kind === "action" && field}>
                          {(a) => (
                            <button class="small" disabled={!!a().disabled || !!busy()} onClick={() => void run(a().key)}>
                              <Show when={busy() === a().key} fallback={<Show when={a().disabled} fallback={<I.download size={13} />}><I.done size={13} /></Show>}>
                                <I.busy spin size={13} />
                              </Show>
                              {a().button}
                            </button>
                          )}
                        </Match>
                      </Switch>
                    </div>
                  );
                }}
              </Match>
            </Switch>
          )}
        </For>
      </div>
      <Show when={busy() && progress()}>
        <div class="field-note">
          <I.busy spin size={14} />
          <span>
            <Txt t={progress()!} />
          </span>
        </div>
      </Show>
      <Show when={error()}>
        <div class="form-error">
          <I.error size={14} /> <span>{error()}</span>
        </div>
      </Show>
    </div>
  );
}

/** 选择：和别处一样的弹出菜单 */
function ChoiceMenu(props: { field: Extract<SettingField, { kind: "choice" }>; busy: boolean; set: (v: string) => void }) {
  const current = () => props.field.options.find((o) => o.value === props.field.value);
  return (
    <Menu
      class="select-menu"
      align="right"
      title={props.field.disabled ?? props.field.label}
      button={
        <>
          <span class="label">{current()?.label ?? props.field.value}</span>
          <Show when={props.busy} fallback={<I.menu size={13} />}>
            <I.busy spin size={13} />
          </Show>
        </>
      }
    >
      {(close) => (
        <div class="menu-list">
          <For each={props.field.options}>
            {(o) => (
              <button
                class={`menu-item ${o.value === props.field.value ? "on" : ""}`}
                disabled={!!props.field.disabled}
                onClick={() => {
                  close();
                  if (o.value !== props.field.value) props.set(o.value);
                }}
              >
                <span class="check">
                  <Show when={o.value === props.field.value}>
                    <I.done />
                  </Show>
                </span>
                <span class="menu-text">
                  <span>{o.label}</span>
                  <Show when={o.hint}>
                    <span class="hint">{o.hint}</span>
                  </Show>
                </span>
              </button>
            )}
          </For>
        </div>
      )}
    </Menu>
  );
}

/** 文字（密钥）：打了字才有"保存"；存着的密钥只显示"已保存"，可以删 */
function TextField(props: { field: Extract<SettingField, { kind: "text" }>; busy: boolean; set: (v: string) => void }) {
  const [draft, setDraft] = createSignal<string>();
  const save = () => {
    const v = draft();
    if (v === undefined) return;
    setDraft(undefined);
    props.set(v);
  };
  return (
    <div class="key-field">
      <Show when={props.field.saved && draft() === undefined}>
        <span class="key-saved">
          <span class="key-dot ok" /> {m().saved}
        </span>
      </Show>
      <input
        type={props.field.secret ? "password" : "text"}
        value={draft() ?? (props.field.secret ? "" : props.field.value)}
        placeholder={props.field.placeholder ?? ""}
        disabled={!!props.field.disabled}
        autocomplete="off"
        spellcheck={false}
        onInput={(e) => setDraft(e.currentTarget.value)}
        onKeyDown={(e) => e.key === "Enter" && save()}
      />
      <Show
        when={draft() !== undefined}
        fallback={
          <Show when={props.field.saved && !props.field.disabled}>
            <button class="link danger" disabled={props.busy} onClick={() => props.set("")}>
              {m().remove}
            </button>
          </Show>
        }
      >
        <button class="primary small" disabled={props.busy} onClick={save}>
          <Show when={props.busy}>
            <I.busy spin size={13} />
          </Show>
          {m().save}
        </button>
      </Show>
    </div>
  );
}
