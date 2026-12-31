// 浏览器一侧的插槽注册表和插件加载器（docs/design/web.md 第 6 节）。
// 纯状态 + 规则，不依赖 DOM：单元测试直接跑在 Bun 里。
//
// 优先级规则（6.2）：同一个 id（或 block.type、strings 的 locale+key）只留一个：
// 用户层 > bundled；同层按 plugin.json 的 replaces；其余先登记的胜。
// 撤销胜者时，排在后面的备选自动顶上。
// 事务性（6.1）：插件的 export default function(web) 抛错时，撤销它已经登记的全部插槽，界面照常。

import type {
  WebAPI,
  WebBlockRenderer,
  WebComposerAction,
  WebDisposer,
  WebMessageAction,
  WebOverviewCard,
  WebPage,
  WebPanelKind,
  WebPlugin,
  WebSessionView,
  WebSidebarSection,
  WebStatusItem,
  WebStrings,
  WebText,
  WebTheme,
  WebToolbarAction,
} from "@uncarved/jade-api/web";
import { createRoot, createSignal } from "solid-js";

export interface PluginMeta {
  id: string;
  layer: "bundled" | "user";
  replaces?: readonly string[];
}

/** 清单声明的静态页元数据：首屏不下载 client.js，打开对应页面时再按需加载 */
export interface ClientPageDescriptor {
  id: string;
  where?: "sidebar" | "settings";
  title: string | Readonly<Record<string, string>>;
  icon?: string;
  order?: number;
  commands?: readonly string[];
}

/** /api/plugins 返回的一项 */
export interface ClientPluginDescriptor extends PluginMeta {
  url: string;
  pages?: readonly ClientPageDescriptor[];
}

export type Registered<T> = T & { readonly plugin: string; readonly layer: "bundled" | "user" };

interface Entry<T> {
  meta: PluginMeta;
  item: T;
  seq: number;
  registered: Registered<T>;
}

const LAYER_RANK: Record<"bundled" | "user", number> = { bundled: 0, user: 1 };

/** candidate 能不能胜过 current */
export function beats(candidate: PluginMeta, current: PluginMeta): boolean {
  const rank = LAYER_RANK[candidate.layer] - LAYER_RANK[current.layer];
  if (rank !== 0) return rank > 0;
  const cReplaces = candidate.replaces?.includes(current.id) ?? false;
  const curReplaces = current.replaces?.includes(candidate.id) ?? false;
  return cReplaces && !curReplaces;
}

function resolveSingle<T>(entries: readonly Entry<T>[], keyOf: (item: T) => string): Entry<T>[] {
  const winners = new Map<string, Entry<T>>();
  const keys: string[] = [];
  for (const e of entries) {
    const k = keyOf(e.item);
    const prev = winners.get(k);
    if (!prev) {
      winners.set(k, e);
      keys.push(k);
    } else if (beats(e.meta, prev.meta)) {
      winners.set(k, e);
    }
  }
  return keys.map((k) => winners.get(k)!);
}

const byOrder = <T extends { order?: number }>(list: Entry<T>[]): Registered<T>[] =>
  [...list]
    .sort((a, b) => (a.item.order ?? 0) - (b.item.order ?? 0) || a.seq - b.seq)
    .map((e) => e.registered);

const CSS_VAR_NAME = /^--[a-z0-9-]+$/i;
const BAD_CSS_VALUE = /[;{}\\]|(?:url|image-set|src)\s*\(|@import|expression\s*\(/i;

/** 主题只收合法的 CSS 自定义属性（--*）和安全的值，防注入任意 CSS（web.md 6.2） */
export function sanitizeThemeVars(vars: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    if (!CSS_VAR_NAME.test(k) || typeof v !== "string") continue;
    const trimmed = v.trim();
    if (!trimmed || BAD_CSS_VALUE.test(trimmed)) continue;
    out[k] = trimmed;
  }
  return out;
}

export function resolveText(text: WebText, loc: string): string {
  return typeof text === "function" ? text(loc) : text;
}

export function createSlotRegistry() {
  return createRoot(() => {
    const [ver, setVer] = createSignal(0);
    const bump = () => setVer((n) => n + 1);
    let seq = 0;

    const pages: Entry<WebPage>[] = [];
    const sidebars: Entry<WebSidebarSection>[] = [];
    const toolbars: Entry<WebToolbarAction>[] = [];
    const panels: Entry<WebPanelKind>[] = [];
    const blocks: Entry<WebBlockRenderer>[] = [];
    const themes: Entry<WebTheme>[] = [];
    const strings: Entry<WebStrings>[] = [];
    const composers: Entry<WebComposerAction>[] = [];
    const statuses: Entry<WebStatusItem>[] = [];
    const overviews: Entry<WebOverviewCard>[] = [];
    const views: Entry<WebSessionView>[] = [];
    const messageActions: Entry<WebMessageAction>[] = [];

    /** loadClientPlugins 按清单登记的占位页；同一插件之后登记的同 id 真实页沿用它的 seq，换下占位页时在导航里的位置不变 */
    const placeholders = new Set<Entry<WebPage>>();

    function push<T>(list: Entry<T>[], meta: PluginMeta, item: T, onEntry?: (e: Entry<T>) => void, keepSeq?: number): WebDisposer {
      // 保留稳定引用，避免无关插槽变动导致 SolidJS <For> 销毁重挂全部侧栏/工具栏插件
      const registered: Registered<T> = { ...item, plugin: meta.id, layer: meta.layer };
      const entry: Entry<T> = { meta, item, seq: keepSeq ?? ++seq, registered };
      list.push(entry);
      onEntry?.(entry);
      bump();
      let done = false;
      return () => {
        if (done) return;
        done = true;
        const i = list.indexOf(entry);
        if (i !== -1) {
          list.splice(i, 1);
          bump();
        }
      };
    }

    function addPage(meta: PluginMeta, spec: WebPage, placeholder = false): WebDisposer {
      reqId(spec?.id, "page");
      if (typeof spec.render !== "function") throw new Error(`page ${spec.id}: render must be a function`);
      const where = spec.where ?? "sidebar";
      if (!placeholder) {
        const stub = [...placeholders].find((e) => e.meta.id === meta.id && e.item.id === spec.id && e.item.where === where);
        return push(pages, meta, { ...spec, where }, undefined, stub?.seq);
      }
      const mine: Entry<WebPage>[] = [];
      const dispose = push(pages, meta, { ...spec, where }, (e) => {
        mine.push(e);
        placeholders.add(e);
      });
      return () => {
        for (const e of mine) placeholders.delete(e);
        dispose();
      };
    }

    const reqId = (id: unknown, kind: string) => {
      if (typeof id !== "string" || !id.trim()) throw new Error(`${kind}: id must be a non-empty string`);
    };

    const registry = {
      version: ver,
      addPage(meta: PluginMeta, spec: WebPage): WebDisposer {
        return addPage(meta, spec);
      },
      /** loadClientPlugins 用：按清单登记占位页，等真实页接管 */
      addPlaceholderPage(meta: PluginMeta, spec: WebPage): WebDisposer {
        return addPage(meta, spec, true);
      },
      addSidebar(meta: PluginMeta, spec: WebSidebarSection): WebDisposer {
        reqId(spec?.id, "sidebar");
        if (typeof spec.render !== "function") throw new Error(`sidebar ${spec.id}: render must be a function`);
        return push(sidebars, meta, spec);
      },
      addToolbar(meta: PluginMeta, spec: WebToolbarAction): WebDisposer {
        reqId(spec?.id, "toolbar");
        if (typeof spec.run !== "function" && typeof spec.render !== "function") throw new Error(`toolbar ${spec.id}: run or render must be a function`);
        return push(toolbars, meta, spec);
      },
      addPanel(meta: PluginMeta, spec: WebPanelKind): WebDisposer {
        reqId(spec?.id, "panel");
        if (typeof spec.render !== "function") throw new Error(`panel ${spec.id}: render must be a function`);
        return push(panels, meta, spec);
      },
      addBlock(meta: PluginMeta, spec: WebBlockRenderer): WebDisposer {
        reqId(spec?.type, "block");
        if (typeof spec.render !== "function") throw new Error(`block ${spec.type}: render must be a function`);
        return push(blocks, meta, spec);
      },
      addTheme(meta: PluginMeta, spec: WebTheme): WebDisposer {
        reqId(spec?.id, "theme");
        if (spec.scheme !== "light" && spec.scheme !== "dark") throw new Error(`theme ${spec.id}: scheme must be "light" or "dark"`);
        if (!spec.vars || typeof spec.vars !== "object") throw new Error(`theme ${spec.id}: vars must be an object`);
        return push(themes, meta, { ...spec, vars: sanitizeThemeVars(spec.vars) });
      },
      addStrings(meta: PluginMeta, spec: WebStrings): WebDisposer {
        reqId(spec?.locale, "strings");
        if (!spec.messages || typeof spec.messages !== "object") throw new Error(`strings ${spec.locale}: messages must be an object`);
        return push(strings, meta, spec);
      },
      addComposer(meta: PluginMeta, spec: WebComposerAction): WebDisposer {
        reqId(spec?.id, "composer");
        if (typeof spec.run !== "function" && typeof spec.render !== "function") throw new Error(`composer ${spec.id}: run or render must be a function`);
        return push(composers, meta, { ...spec, align: spec.align ?? "left" });
      },
      addStatus(meta: PluginMeta, spec: WebStatusItem): WebDisposer {
        reqId(spec?.id, "status");
        if (typeof spec.render !== "function") throw new Error(`status ${spec.id}: render must be a function`);
        return push(statuses, meta, { ...spec, align: spec.align ?? "right" });
      },
      addOverview(meta: PluginMeta, spec: WebOverviewCard): WebDisposer {
        reqId(spec?.id, "overview");
        if (typeof spec.render !== "function") throw new Error(`overview ${spec.id}: render must be a function`);
        return push(overviews, meta, spec);
      },
      addView(meta: PluginMeta, spec: WebSessionView): WebDisposer {
        reqId(spec?.id, "view");
        if (spec.id === "chat") throw new Error(`view chat: the id "chat" is the conversation itself`);
        if (typeof spec.render !== "function") throw new Error(`view ${spec.id}: render must be a function`);
        return push(views, meta, spec);
      },
      addMessageAction(meta: PluginMeta, spec: WebMessageAction): WebDisposer {
        reqId(spec?.id, "messageAction");
        if (typeof spec.run !== "function") throw new Error(`messageAction ${spec.id}: run must be a function`);
        return push(messageActions, meta, { ...spec, role: spec.role ?? "assistant" });
      },

      /** 全部胜出的页（可选按 sidebar / settings 筛） */
      pages(where?: "sidebar" | "settings"): Registered<WebPage>[] {
        ver();
        const resolved = resolveSingle(pages, (p) => `${p.where ?? "sidebar"}:${p.id}`);
        return byOrder(where ? resolved.filter((e) => (e.item.where ?? "sidebar") === where) : resolved);
      },
      page(id: string, where: "sidebar" | "settings" = "sidebar"): Registered<WebPage> | undefined {
        return registry.pages(where).find((p) => p.id === id);
      },
      sidebars(): Registered<WebSidebarSection>[] {
        ver();
        return byOrder(resolveSingle(sidebars, (s) => s.id));
      },
      toolbar(): Registered<WebToolbarAction>[] {
        ver();
        return byOrder(resolveSingle(toolbars, (t) => t.id));
      },
      panels(): Registered<WebPanelKind>[] {
        ver();
        return byOrder(resolveSingle(panels, (p) => p.id));
      },
      /** 用户能自己打开的 tab 种类（"+"菜单、右栏空白页）：看一轮改动的只从对话里打开，画文件预览的（files）要有文件 */
      openablePanels(): Registered<WebPanelKind>[] {
        return registry.panels().filter((p) => !p.turnChanges && !p.files);
      },
      panel(id: string): Registered<WebPanelKind> | undefined {
        return registry.panels().find((p) => p.id === id);
      },
      block(type: string): Registered<WebBlockRenderer> | undefined {
        ver();
        return resolveSingle(blocks, (b) => b.type).find((e) => e.item.type === type)?.registered;
      },
      themes(): Registered<WebTheme>[] {
        ver();
        return resolveSingle(themes, (t) => t.id).map((e) => e.registered);
      },
      theme(id: string): Registered<WebTheme> | undefined {
        return registry.themes().find((t) => t.id === id);
      },
      composer(align?: WebComposerAction["align"]): Registered<WebComposerAction>[] {
        ver();
        const resolved = resolveSingle(composers, (c) => c.id);
        return byOrder(align ? resolved.filter((e) => (e.item.align ?? "left") === align) : resolved);
      },
      status(align?: "left" | "right"): Registered<WebStatusItem>[] {
        ver();
        const resolved = resolveSingle(statuses, (s) => s.id);
        return byOrder(align ? resolved.filter((e) => (e.item.align ?? "right") === align) : resolved);
      },
      overview(): Registered<WebOverviewCard>[] {
        ver();
        return byOrder(resolveSingle(overviews, (o) => o.id));
      },
      views(): Registered<WebSessionView>[] {
        ver();
        return byOrder(resolveSingle(views, (v) => v.id));
      },
      view(id: string): Registered<WebSessionView> | undefined {
        return registry.views().find((v) => v.id === id);
      },
      messageActions(role?: "user" | "assistant"): Registered<WebMessageAction>[] {
        ver();
        const resolved = resolveSingle(messageActions, (a) => a.id);
        return byOrder(role ? resolved.filter((e) => (e.item.role ?? "assistant") === role || e.item.role === "both") : resolved);
      },
      /** 按 locale 查登记过的文案（高优先级插件的键胜） */
      string(loc: string, key: string): string | undefined {
        ver();
        let winner: { meta: PluginMeta; value: string } | undefined;
        for (const e of strings) {
          if (e.item.locale !== loc) continue;
          if (!Object.hasOwn(e.item.messages, key)) continue;
          const value = e.item.messages[key];
          if (typeof value !== "string") continue;
          if (!winner || beats(e.meta, winner.meta)) winner = { meta: e.meta, value };
        }
        return winner?.value;
      },
      /** 插件新增的语言（带 label 的，用于设置里的语言选择） */
      locales(): { key: string; label: string }[] {
        ver();
        const map = new Map<string, { meta: PluginMeta; label: string }>();
        for (const e of strings) {
          if (!e.item.label) continue;
          const prev = map.get(e.item.locale);
          if (!prev || beats(e.meta, prev.meta)) map.set(e.item.locale, { meta: e.meta, label: e.item.label });
        }
        return [...map.entries()].map(([key, { label }]) => ({ key, label }));
      },
      /** 已登记的页、输入框控件、状态栏段声明替代了的斜杠命令名；命令自己说的（CommandInfo.page）见 replacesCommand */
      hiddenCommands(): Set<string> {
        const out = new Set<string>();
        for (const p of registry.pages()) {
          for (const c of p.commands ?? []) out.add(c);
        }
        for (const x of registry.status()) {
          for (const c of x.commands ?? []) out.add(c);
        }
        for (const x of registry.composer()) {
          for (const c of x.commands ?? []) out.add(c);
        }
        return out;
      },
      /** 界面里有做同一件事的地方，"/" 列表里不用列这条命令 */
      replacesCommand(c: { name: string; page?: string }): boolean {
        return registry.hiddenCommands().has(c.name) || (c.page !== undefined && (registry.page(c.page, "settings") ?? registry.page(c.page, "sidebar")) !== undefined);
      },
      /** 以事务方式激活一个插件的浏览器入口；抛错时回滚它已登记的全部插槽 */
      /**
       * 跑一个插件的 setup。抛错或超过 timeoutMs 时撤掉它已经登记的全部插槽；超时之后它再登记的也马上撤掉
       * （setup 还在跑，但这个插件已经算加载失败了，不能留下一半的东西）
       */
      async activate(meta: PluginMeta, setup: WebPlugin, timeoutMs?: number): Promise<WebDisposer> {
        const disposers: WebDisposer[] = [];
        let dead = false;
        const track = (d: WebDisposer) => {
          if (dead) {
            d();
            return () => {};
          }
          disposers.push(d);
          return d;
        };
        const api: WebAPI = {
          plugin: meta.id,
          page: (spec) => track(registry.addPage(meta, spec)),
          sidebar: (spec) => track(registry.addSidebar(meta, spec)),
          toolbar: (spec) => track(registry.addToolbar(meta, spec)),
          panel: (spec) => track(registry.addPanel(meta, spec)),
          block: (spec) => track(registry.addBlock(meta, spec)),
          theme: (spec) => track(registry.addTheme(meta, spec)),
          strings: (spec) => track(registry.addStrings(meta, spec)),
          composer: (spec) => track(registry.addComposer(meta, spec)),
          status: (spec) => track(registry.addStatus(meta, spec)),
          overview: (spec) => track(registry.addOverview(meta, spec)),
          view: (spec) => track(registry.addView(meta, spec)),
          messageAction: (spec) => track(registry.addMessageAction(meta, spec)),
        };
        try {
          const run = Promise.resolve().then(() => setup(api));
          await (timeoutMs === undefined ? run : withTimeout(run, timeoutMs, meta.id));
        } catch (e) {
          dead = true;
          for (const d of disposers.reverse()) d();
          throw e;
        }
        return () => {
          for (const d of disposers.reverse()) d();
        };
      },
      /** 测试用：清空全部插槽 */
      reset() {
        pages.length = 0;
        sidebars.length = 0;
        toolbars.length = 0;
        panels.length = 0;
        blocks.length = 0;
        themes.length = 0;
        strings.length = 0;
        composers.length = 0;
        statuses.length = 0;
        overviews.length = 0;
        views.length = 0;
        messageActions.length = 0;
        placeholders.clear();
        bump();
      },
    };
    return registry;
  });
}

export type SlotRegistry = ReturnType<typeof createSlotRegistry>;

/** 浏览器窗口全局唯一的插槽注册表 */
export const slots = createSlotRegistry();

/** 单个插件浏览器入口的加载超时：防卡死启动画面 */
const CLIENT_LOAD_MS = 10_000;

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

function titleOf(raw: string | Readonly<Record<string, string>>): WebText {
  if (typeof raw === "string") return raw;
  return (loc: string) => raw[loc] ?? raw[loc.split("-")[0]!] ?? raw.en ?? Object.values(raw)[0] ?? "";
}

/**
 * 逐个加载 jade/webui 列出的插件浏览器模块（web.md 6.1）：
 * - 清单里声明了 `pages` 的插件首屏不下载 `client.js`，先按清单注册轻量占位页（保留侧栏/设置项、排序、replaces 与隐藏命令）；
 *   等用户首次打开该页时再动态 import 并无缝切换为真实页面。
 * - 未声明 `pages` 的插件（如注册侧栏节、工具栏、主题、文案或第三方旧插件）照常在启动时加载。
 * - 任何一个插件加载或执行抛错/超时只跳过它（回滚它已经登记的插槽），界面照常。
 */
export async function loadClientPlugins(
  list: readonly ClientPluginDescriptor[],
  importer: (url: string) => Promise<{ default?: unknown }> = (url) => import(/* @vite-ignore */ url),
  registry: SlotRegistry = slots,
  timeoutMs = CLIENT_LOAD_MS,
): Promise<{ loaded: string[]; failed: { id: string; error: string }[] }> {
  const loaded: string[] = [];
  const failed: { id: string; error: string }[] = [];
  const wanted = list.filter((p) => p.layer === "bundled" || p.layer === "user");
  const eager = wanted.filter((p) => !p.pages?.length);
  const lazyList = wanted.filter((p) => p.pages?.length);

  // 先为清单声明了 pages 的插件登记轻量占位页（不触发网络请求与模块解析）
  for (const p of lazyList) {
    const stubDisposers: WebDisposer[] = [];
    let activating: Promise<void> | undefined;
    let activated = false;
    const ensureLoaded = (): Promise<void> => {
      if (activated) return Promise.resolve();
      if (activating) return activating;
      activating = (async () => {
        const mod = await withTimeout(importer(p.url), timeoutMs, p.id);
        if (typeof mod?.default !== "function") throw new Error(`client module must default-export a function`);
        await registry.activate(p, mod.default as WebPlugin, timeoutMs);
        activated = true;
        // 真实页已登记，撤掉占位页（同 id 下真实页立即接管，不闪烁）
        for (const d of stubDisposers.splice(0)) d();
      })().catch((e) => {
        activating = undefined;
        throw e;
      });
      return activating;
    };
    for (const page of p.pages!) {
      const where = page.where ?? "sidebar";
      const d = registry.addPlaceholderPage(p, {
        id: page.id,
        where,
        title: titleOf(page.title),
        ...(page.icon ? { icon: page.icon } : {}),
        ...(page.order !== undefined ? { order: page.order } : {}),
        ...(page.commands?.length ? { commands: page.commands } : {}),
        render(el, ctx) {
          let gone = false;
          let realCleanup: (() => void) | undefined;
          let spinTimer: ReturnType<typeof setTimeout> | undefined;
          // 超过 120ms 仍在加载才展示提示，本地 10ms 加载完时无闪动
          spinTimer = setTimeout(() => {
            if (gone || activated) return;
            el.textContent = "";
            const note = el.ownerDocument.createElement("div");
            note.className = "slot-loading t-dim";
            note.textContent = ctx.locale.startsWith("zh") ? "正在加载…" : "Loading…";
            el.append(note);
          }, 120);
          const fail = (e: unknown, what: string) => {
            clearTimeout(spinTimer);
            if (gone) return;
            const err = e instanceof Error ? e.message : String(e);
            el.textContent = "";
            const box = el.ownerDocument.createElement("div");
            box.className = "slot-error t-error";
            box.textContent = `${p.id}: ${err}`;
            el.append(box);
            console.warn(`jade: browser client for plugin ${p.id} ${what}: ${err}`);
          };
          void ensureLoaded().then(
            () => {
              clearTimeout(spinTimer);
              if (gone) return;
              el.textContent = "";
              const real = registry.page(page.id, where);
              if (!real || real.plugin !== p.id) return;
              // 真实页的 render 同步抛错：和加载失败一样画 .slot-error（不然成了没人接的 rejection 和一块空白）
              let c: ReturnType<typeof real.render>;
              try {
                c = real.render(el, ctx);
              } catch (e) {
                fail(e, `page ${page.id} failed to render`);
                return;
              }
              if (typeof c === "function") {
                if (gone) c();
                else realCleanup = c;
              }
            },
            (e: unknown) => fail(e, "failed to load"),
          );
          return () => {
            gone = true;
            clearTimeout(spinTimer);
            realCleanup?.();
          };
        },
      });
      stubDisposers.push(d);
    }
    loaded.push(p.id);
  }

  // 未声明 pages 的插件：模块一起取，再按清单顺序逐个 setup（插槽同层裁决与登记顺序有关）
  const mods = eager.map((p) => withTimeout(importer(p.url), timeoutMs, p.id));
  for (const m of mods) m.catch(() => {});
  for (const [i, p] of eager.entries()) {
    try {
      const mod = await mods[i]!;
      if (typeof mod?.default !== "function") throw new Error(`client module must default-export a function`);
      await registry.activate(p, mod.default as WebPlugin, timeoutMs);
      loaded.push(p.id);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      failed.push({ id: p.id, error });
      console.warn(`jade: browser client for plugin ${p.id} failed to load: ${error}`);
    }
  }
  return { loaded, failed };
}
