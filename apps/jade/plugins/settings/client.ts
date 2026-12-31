// jade/settings 的浏览器一半（docs/design/web.md 第 6、9 节）：
// 经 web.page 登记设置里的"插件"页，经 ctx.call("settings@1", …) 读取全部插件状态和设置面板、修改设置、执行按钮。
// 停用 jade/settings 时这一页自然不存在。

import type { WebAPI, WebContext } from "@uncarved/jade-api/web";
import type { PluginSettingEntry, SettingActionResult, SettingField } from "./types.ts";
import { settingField, settingText } from "./zh.ts";

const EN = {
  title: "Plugins",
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
  layers: {} as Record<string, string>,
  states: {} as Record<string, string>,
};

const ZH: typeof EN = {
  title: "插件",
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
  layers: { user: "用户", project: "项目" },
  states: { disabled: "已停用", duplicate: "重复", incompatible: "不兼容", replaced: "被替换", conflict: "冲突", skipped: "已跳过", broken: "损坏", failed: "启动失败", untrusted: "未信任", quarantined: "已隔离" },
};

const msg = (loc: string) => (loc === "zh" ? ZH : EN);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const nameOf = (p: PluginSettingEntry) => p.id ?? p.dir.split(/[\\/]/).at(-1) ?? p.dir;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: { className?: string; title?: string; text?: string; disabled?: boolean; type?: string; role?: string; ariaChecked?: string; ariaLabel?: string },
  ...children: (Node | string | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs?.className) el.className = attrs.className;
  if (attrs?.title !== undefined) el.title = attrs.title;
  if (attrs?.text !== undefined) el.textContent = attrs.text;
  if (attrs?.disabled && "disabled" in el) (el as HTMLButtonElement).disabled = true;
  if (attrs?.type && "type" in el) (el as HTMLInputElement).type = attrs.type;
  if (attrs?.role) el.setAttribute("role", attrs.role);
  if (attrs?.ariaChecked !== undefined) el.setAttribute("aria-checked", attrs.ariaChecked);
  if (attrs?.ariaLabel !== undefined) el.setAttribute("aria-label", attrs.ariaLabel);
  for (const c of children) {
    if (!c) continue;
    el.append(typeof c === "string" ? document.createTextNode(c) : c);
  }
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

/** 简单的弹出菜单，点击外面或按 Esc 关闭 */
function createChoiceMenu(
  field: Extract<SettingField, { kind: "choice" }>,
  busy: boolean,
  ctx: WebContext,
  cleanups: (() => void)[],
  onSelect: (v: string) => void,
): HTMLElement {
  const wrap = h("div", { className: "menu select-menu" });
  const current = field.options.find((o) => o.value === field.value);
  const btn = h(
    "button",
    { className: "menu-button", title: field.disabled ?? field.label, disabled: Boolean(field.disabled) || busy },
    h("span", { className: "label", text: current?.label ?? field.value }),
    busy ? ctx.icon("busy", { size: 13, spin: true }) : ctx.icon("menu", { size: 13 }),
  );
  btn.setAttribute("aria-haspopup", "menu");
  btn.setAttribute("aria-expanded", "false");
  let pop: HTMLElement | undefined;

  const close = () => {
    if (!pop) return;
    pop.remove();
    pop = undefined;
    btn.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", onOut);
    document.removeEventListener("keydown", onKey, true);
  };
  const onOut = (e: MouseEvent) => {
    if (!wrap.contains(e.target as Node)) close();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  cleanups.push(close);

  btn.addEventListener("click", () => {
    if (field.disabled || busy) return;
    if (pop) return close();
    const list = h("div", { className: "menu-list" });
    for (const o of field.options) {
      const item = h(
        "button",
        { className: `menu-item ${o.value === field.value ? "on" : ""}`, disabled: Boolean(field.disabled) || busy },
        h("span", { className: "check" }, o.value === field.value ? ctx.icon("done") : undefined),
        h("span", { className: "menu-text" }, h("span", { text: o.label }), o.hint ? h("span", { className: "hint", text: o.hint }) : undefined),
      );
      item.addEventListener("click", () => {
        close();
        if (o.value !== field.value) onSelect(o.value);
      });
      list.append(item);
    }
    pop = h("div", { className: "menu-pop right" }, list);
    wrap.append(pop);
    btn.setAttribute("aria-expanded", "true");
    // pointerdown：iOS 上点在不能点的地方没有 mousedown（同宿主的菜单）
    document.addEventListener("pointerdown", onOut);
    document.addEventListener("keydown", onKey, true);
  });

  wrap.append(btn);
  return wrap;
}

/** 改一项这么久还没好，才把整张卡画成在忙 */
const BUSY_MS = 200;

function renderPluginCard(
  plugin: PluginSettingEntry,
  ctx: WebContext,
  pageCleanups: (() => void)[],
  onUpdate: (fields: SettingField[]) => void,
): HTMLElement {
  const id = plugin.id!;
  const meta = plugin.settings!;
  let fields: SettingField[] = meta.fields;
  let error: string | undefined = meta.error;
  let busyKey: string | undefined;
  let progressText: string | undefined;
  let disposed = false;
  let poll: ReturnType<typeof setInterval> | undefined;
  const drafts = new Map<string, string>();
  let cardCleanups: (() => void)[] = [];
  let progressRow: HTMLElement | undefined;
  let progressSpan: HTMLElement | undefined;
  /** 重画前焦点在哪个文本框：draw() 整张卡重建，保存时（Enter）那个框又被 disable，保存完再把焦点还回去 */
  let focusKey: string | undefined;

  const clearCard = () => {
    for (const fn of cardCleanups) fn();
    cardCleanups = [];
  };
  pageCleanups.push(() => {
    disposed = true;
    clearInterval(poll);
    poll = undefined;
    clearCard();
  });

  const card = h("div", { className: "plugin-card" });

  const syncProgress = () => {
    if (!progressRow || !progressSpan) return;
    progressSpan.textContent = progressText ?? "";
    progressRow.style.display = busyKey && progressText ? "" : "none";
  };

  const applyResult = (r: SettingActionResult) => {
    error = undefined;
    fields = r.fields;
    onUpdate(r.fields);
    if (r.message) ctx.toast(settingText(ctx.locale, r.message), "info");
  };

  const setVal = async (key: string, value: boolean | string) => {
    if (busyKey) return;
    busyKey = key;
    // 多半十几毫秒就好：整张卡先灰一下再亮看着在闪，久了才画成在忙。文本框马上不能改（见下面 input）
    const slow = typeof value === "string" && drafts.has(key) ? void draw() : setTimeout(draw, BUSY_MS);
    try {
      const r = await ctx.call<SettingActionResult>("settings@1", "set", [id, key, value]);
      if (disposed) return;
      if (drafts.get(key) === value) drafts.delete(key);
      applyResult(r);
    } catch (e) {
      if (disposed) return;
      error = errMsg(e);
    } finally {
      clearTimeout(slow);
      if (!disposed) {
        busyKey = undefined;
        redrawMoving(card, draw);
      }
    }
  };

  const runAction = async (key: string) => {
    if (busyKey) return;
    busyKey = key;
    progressText = undefined;
    draw();
    clearInterval(poll);
    poll = setInterval(() => {
      void ctx
        .call<string | undefined>("settings@1", "progress", [id])
        .then((line) => {
          if (disposed || busyKey !== key) return;
          if (line && line !== progressText) {
            progressText = line;
            syncProgress();
          }
        })
        .catch(() => {});
    }, 350);
    try {
      const r = await ctx.call<SettingActionResult>("settings@1", "run", [id, key]);
      if (disposed) return;
      applyResult(r);
    } catch (e) {
      if (disposed) return;
      error = errMsg(e);
    } finally {
      clearInterval(poll);
      poll = undefined;
      if (!disposed) {
        busyKey = undefined;
        progressText = undefined;
        draw();
      }
    }
  };

  const draw = () => {
    const active = card.ownerDocument.activeElement;
    if (active instanceof HTMLInputElement && card.contains(active) && active.dataset.field) focusKey = active.dataset.field;
    clearCard();
    card.textContent = "";
    const m = msg(ctx.locale);

    card.append(
      h("div", { className: "plugin-card-head" }, ctx.icon("plugin", { size: 16 }), h("span", { className: "plugin-card-title", text: settingText(ctx.locale, meta.title) }), h("span", { className: "tag mono", text: id })),
    );
    if (meta.description) card.append(h("div", { className: "set-row-hint plugin-card-desc", text: settingText(ctx.locale, meta.description) }));

    const list = h("div", { className: "plugin-fields" });
    for (const raw of fields) {
      const f = settingField(ctx.locale, raw);
      if (f.kind === "note") {
        const iconName = f.tone === "ok" ? "done" : f.tone ? "warning" : "info";
        list.append(h("div", { className: `field-note ${f.tone ?? ""}` }, ctx.icon(iconName, { size: 14 }), h("span", { text: f.text })));
        continue;
      }

      const row = h(
        "div",
        { className: `plugin-field ${f.kind === "text" ? "stacked" : ""}`, title: f.disabled },
        h("div", { className: "set-row-text" }, h("div", { className: "set-row-title", text: f.label }), f.hint ? h("div", { className: "set-row-hint", text: f.hint }) : undefined),
      );

      if (f.kind === "toggle") {
        const sw = h(
          "button",
          {
            className: `switch ${f.value ? "on" : ""}`,
            role: "switch",
            ariaChecked: String(f.value),
            ariaLabel: f.label,
            disabled: Boolean(f.disabled) || Boolean(busyKey),
          },
          h("span", { className: "switch-knob" }),
        );
        sw.addEventListener("click", () => void setVal(f.key, !f.value));
        row.append(sw);
      } else if (f.kind === "choice") {
        row.append(createChoiceMenu(f, Boolean(busyKey), ctx, cardCleanups, (v) => void setVal(f.key, v)));
      } else if (f.kind === "text") {
        const wrap = h("div", { className: "key-field" });
        const draft = drafts.get(f.key);
        const savedEl = h("span", { className: "key-saved" }, h("span", { className: "key-dot ok" }), ` ${m.saved}`);
        // 保存中和别的控件一样不能改：不然保存时改的字和返回的结果对不上
        const input = h("input", { type: f.secret ? "password" : "text", disabled: Boolean(f.disabled) || Boolean(busyKey) });
        input.dataset.field = f.key;
        input.value = draft ?? (f.secret ? "" : f.value);
        input.placeholder = f.placeholder ?? "";
        input.autocomplete = "off";
        input.spellcheck = false;

        const actionSlot = h("span");
        const saveNow = () => {
          if (busyKey) return;
          const v = drafts.get(f.key);
          if (v === undefined) return;
          void setVal(f.key, v);
        };
        const syncActions = () => {
          const hasDraft = drafts.has(f.key);
          savedEl.style.display = f.saved && !hasDraft ? "" : "none";
          actionSlot.textContent = "";
          if (hasDraft) {
            const btn = h(
              "button",
              { className: "primary small", disabled: Boolean(busyKey) },
              busyKey === f.key ? ctx.icon("busy", { size: 13, spin: true }) : undefined,
              m.save,
            );
            btn.addEventListener("click", saveNow);
            actionSlot.append(btn);
            actionSlot.style.display = "";
          } else if (f.saved && !f.disabled) {
            const btn = h("button", { className: "link danger", disabled: Boolean(busyKey), text: m.remove });
            btn.addEventListener("click", () => void setVal(f.key, ""));
            actionSlot.append(btn);
            actionSlot.style.display = "";
          } else {
            actionSlot.style.display = "none";
          }
        };
        input.addEventListener("input", () => {
          drafts.set(f.key, input.value);
          syncActions();
        });
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") saveNow();
        });
        syncActions();
        wrap.append(savedEl, input, actionSlot);
        row.append(wrap);
      } else if (f.kind === "action") {
        const iconEl =
          busyKey === f.key
            ? ctx.icon("busy", { size: 13, spin: true })
            : f.disabled
              ? ctx.icon("done", { size: 13 })
              : ctx.icon("download", { size: 13 });
        const btn = h("button", { className: "small", disabled: Boolean(f.disabled) || Boolean(busyKey) }, iconEl, f.button);
        btn.addEventListener("click", () => void runAction(f.key));
        row.append(btn);
      }

      list.append(row);
    }
    card.append(list);
    if (focusKey) {
      const el = list.querySelector<HTMLInputElement>(`input[data-field="${CSS.escape(focusKey)}"]`);
      if (el && !el.disabled) {
        el.focus();
        focusKey = undefined;
      } else if (!busyKey) focusKey = undefined;
    }

    progressSpan = h("span");
    progressRow = h("div", { className: "field-note" }, ctx.icon("busy", { size: 14, spin: true }), progressSpan);
    syncProgress();
    card.append(progressRow);
    if (error) {
      card.append(h("div", { className: "form-error" }, ctx.icon("error", { size: 14 }), " ", h("span", { text: settingText(ctx.locale, error) })));
    }
  };

  draw();
  return card;
}

function renderPluginsPage(root: HTMLElement, ctx: WebContext): () => void {
  let plugins: PluginSettingEntry[] | undefined;
  let failed: string | undefined;
  let query = "";
  let disposed = false;
  let subCleanups: (() => void)[] = [];

  const clearSubs = () => {
    for (const fn of subCleanups) fn();
    subCleanups = [];
  };

  const load = () =>
    ctx
      .call<PluginSettingEntry[]>("settings@1", "plugins")
      .then((list) => {
        if (disposed) return;
        failed = undefined;
        plugins = list;
        draw();
      })
      .catch((e: unknown) => {
        if (disposed) return;
        failed = errMsg(e);
        draw();
      });

  const drawList = (container: HTMLElement, list: PluginSettingEntry[]) => {
    const m = msg(ctx.locale);
    container.textContent = "";
    const q = query.trim().toLowerCase();
    const all = [...list].sort((a, b) => Number(a.state === "active") - Number(b.state === "active") || nameOf(a).localeCompare(nameOf(b)));
    const shown = q ? all.filter((p) => nameOf(p).toLowerCase().includes(q) || p.state.includes(q)) : all;
    if (shown.length === 0) {
      container.append(h("div", { className: "plugin-row t-dim", text: m.noMatch }));
      return;
    }
    for (const p of shown) {
      container.append(
        h(
          "div",
          { className: "plugin-row", title: p.dir },
          h("span", { className: `state-dot ${p.state === "active" ? "ok" : "off"}` }),
          h(
            "span",
            { className: "plugin-row-text" },
            h("span", { className: "plugin-name mono", text: nameOf(p) }),
            p.reason ? h("span", { className: "set-row-hint", text: p.reason }) : undefined,
          ),
          p.layer !== "bundled" ? h("span", { className: "tag", text: m.layers[p.layer] ?? p.layer }) : undefined,
          p.state !== "active" ? h("span", { className: "tag warn", text: m.states[p.state] ?? p.state }) : undefined,
          h("span", { className: "t-dim plugin-version", text: p.version ? `v${p.version}` : "" }),
        ),
      );
    }
  };

  const draw = () => {
    clearSubs();
    root.textContent = "";
    const m = msg(ctx.locale);

    if (!plugins) {
      if (failed) {
        const retry = h("button", { className: "link", text: m.retry });
        retry.addEventListener("click", () => void load());
        root.append(h("p", { className: "t-error" }, `${failed} `, retry));
      } else {
        root.append(h("div", { className: "t-dim set-loading" }, ctx.icon("busy", { spin: true }), ` ${m.loading}`));
      }
      return;
    }

    const configurable = plugins.filter((p) => p.settings && p.id);
    const settingsSection = h(
      "section",
      { className: "set-section" },
      h("div", { className: "set-head" }, h("div", undefined, h("div", { className: "set-title", text: m.pluginSettings }), h("div", { className: "set-row-hint", text: m.pluginSettingsHint }))),
    );
    if (configurable.length === 0) {
      settingsSection.append(h("div", { className: "set-empty", text: m.noSettings }));
    } else {
      const cards = h("div", { className: "plugin-cards" });
      for (const p of configurable) {
        cards.append(
          renderPluginCard(p, ctx, subCleanups, (nextFields) => {
            if (p.settings) p.settings = { ...p.settings, fields: nextFields, error: undefined };
          }),
        );
      }
      settingsSection.append(cards);
    }
    root.append(settingsSection);

    const inactive = plugins.filter((p) => p.state !== "active").length;
    const searchInput = h("input");
    searchInput.value = query;
    searchInput.placeholder = m.search;
    searchInput.spellcheck = false;
    const listCard = h("div", { className: "list-card" });
    searchInput.addEventListener("input", () => {
      query = searchInput.value;
      if (plugins) drawList(listCard, plugins);
    });
    drawList(listCard, plugins);

    root.append(
      h(
        "section",
        { className: "set-section" },
        h(
          "div",
          { className: "set-head" },
          h("div", undefined, h("div", { className: "set-title", text: m.allPlugins }), h("div", { className: "set-row-hint", text: m.loaded(plugins.length, inactive) })),
          h("label", { className: "search-field" }, ctx.icon("search", { size: 14 }), searchInput),
        ),
        listCard,
      ),
    );
  };

  let lastLocale = ctx.locale;
  const unsub = ctx.subscribe(() => {
    if (disposed) return;
    if (ctx.locale !== lastLocale) {
      lastLocale = ctx.locale;
      draw();
    }
  });

  draw();
  void load();

  return () => {
    disposed = true;
    unsub();
    clearSubs();
  };
}

export default function (web: WebAPI) {
  web.page({
    id: "plugins",
    where: "settings",
    order: 20,
    icon: "plugin",
    title: (loc) => msg(loc).title,
    commands: ["plugins", "suggest", "computer", "search"],
    render: renderPluginsPage,
  });
}
