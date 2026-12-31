// 浏览器插槽的 SolidJS 挂载组件和 WebContext 构造（docs/design/web.md 6.2）。
// 隔离插件的 render/cleanup 抛错，不让一个坏插件把整个界面弄崩。

import type { WebCleanup, WebContext } from "@uncarved/jade-api/web";
import { createEffect, createMemo, createRoot, createSignal, type JSX, onCleanup, Show, untrack } from "solid-js";
import { Dynamic, render as solidRender } from "solid-js/web";
import type { App } from "../app.ts";
import type { CardBlock, FileChange } from "../protocol.ts";
import { intlLocale, locale } from "../i18n.ts";
import { panel } from "../panel.ts";
import { prefs } from "../prefs.ts";
import { slots } from "../slots.ts";
import { shownWorkspaces } from "../store.ts";
import { I } from "./icons.tsx";
import { keepInView } from "./Menu.tsx";

const ICONS = I as Record<string, (props: { size?: number; class?: string; spin?: boolean; title?: string }) => JSX.Element>;

/** 按名字画宿主内置图标，不认识的用拼图图标兜底 */
export function SlotIcon(props: { name?: string; size?: number; spin?: boolean; class?: string }) {
  const Comp = () => (props.name && Object.hasOwn(ICONS, props.name) ? ICONS[props.name]! : I.plugin);
  return (
    <Dynamic
      component={Comp()}
      {...(props.size !== undefined ? { size: props.size } : {})}
      {...(props.spin ? { spin: true } : {})}
      {...(props.class ? { class: props.class } : {})}
    />
  );
}

/** 给非 SolidJS 插件（DOM 渲染）创建一份宿主风格的图标元素 */
export function iconElement(name: string, opts?: { size?: number; spin?: boolean }): HTMLElement {
  const key = `${name}:${opts?.size ?? ""}:${opts?.spin ? 1 : ""}`;
  let el = drawnIcons.get(key);
  if (!el) drawnIcons.set(key, (el = drawIcon(name, opts)));
  return el.cloneNode(true) as HTMLElement;
}
/** 画过的图标：轨迹这样的列表一次要几百个，克隆比每次画快得多。名字有限，不清 */
const drawnIcons = new Map<string, HTMLElement>();
function drawIcon(name: string, opts?: { size?: number; spin?: boolean }): HTMLElement {
  const tmp = document.createElement("span");
  const Comp = Object.hasOwn(ICONS, name) ? ICONS[name]! : I.plugin;
  const dispose = solidRender(() => <Comp {...(opts?.size !== undefined ? { size: opts.size } : {})} {...(opts?.spin ? { spin: true } : {})} />, tmp);
  const el = tmp.firstElementChild?.cloneNode(true) as HTMLElement | undefined;
  dispose();
  return el ?? document.createElement("span");
}

/** 弹出的面板会被裁掉的那一层：最近的不让内容溢出的祖先，没有就是窗口（同 Menu.tsx） */
function clipOf(el: HTMLElement): DOMRect {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p);
    if (o.overflowX !== "visible" || o.overflowY !== "visible") return p.getBoundingClientRect();
  }
  return new DOMRect(0, 0, window.innerWidth, window.innerHeight);
}

/** WebContext.menu：宿主风格的下拉面板（和 Menu.tsx 同样的类、翻边、点外面和 Esc 收起），插件的 render 抛错时不弹出 */
function openMenu(
  plugin: string,
  anchor: HTMLElement,
  render: (el: HTMLElement, close: () => void) => WebCleanup,
  opts: { align?: "left" | "right"; up?: boolean; class?: string; onEscape?: () => boolean; onClose?: () => void } = {},
): () => void {
  anchor.classList.add("menu");
  const pop = document.createElement("div");
  const right = opts.align === "right";
  pop.className = ["menu-pop", right ? "right" : "", opts.up ? "up" : "", opts.class ?? ""].filter(Boolean).join(" ");
  pop.style.visibility = "hidden";
  anchor.append(pop);
  let closed = false;
  let cleanup: WebCleanup;
  const outside = (e: MouseEvent) => {
    if (!anchor.contains(e.target as Node)) close();
  };
  const esc = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    let handled = false;
    try {
      handled = opts.onEscape?.() === true;
    } catch (err) {
      console.warn(`plugin ${plugin} menu onEscape failed:`, err);
    }
    if (!handled) close();
  };
  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener("pointerdown", outside);
    document.removeEventListener("keydown", esc, true);
    try {
      if (typeof cleanup === "function") cleanup();
    } catch (err) {
      console.warn(`plugin ${plugin} menu cleanup failed:`, err);
    }
    pop.remove();
    try {
      opts.onClose?.();
    } catch (err) {
      console.warn(`plugin ${plugin} menu onClose failed:`, err);
    }
  }
  try {
    cleanup = render(pop, close);
  } catch (err) {
    close();
    throw err;
  }
  if (closed) return close;
  // 照 align 摆会被裁掉时换到另一边；量完再显示，第一帧不在错位上闪一下
  const r = pop.getBoundingClientRect();
  const clip = clipOf(anchor);
  if (r.right > clip.right - 4 || r.left < clip.left + 4) pop.classList.toggle("right", !right);
  // 下面放不下、上面放得下：往上弹
  if (!opts.up && r.bottom > Math.min(clip.bottom, window.innerHeight) - 4) {
    pop.classList.add("up");
    if (pop.getBoundingClientRect().top < Math.max(clip.top, 0) + 4) pop.classList.remove("up");
  }
  keepInView(pop);
  pop.style.visibility = "";
  // pointerdown：iOS 上点在不能点的地方没有 mousedown（同 Menu.tsx）
  document.addEventListener("pointerdown", outside);
  document.addEventListener("keydown", esc, true);
  return close;
}

/** 加载好的块的画法（renderBlock） */
let blocks: typeof import("./Blocks.tsx") | undefined;

/** WebContext 带上它创建的 subscribe 的清理函数，SlotMount 卸载时一并清掉（插件忘了 unsub 也不泄漏） */
export interface HostWebContext extends WebContext {
  disposeAll(): void;
}

/**
 * 为某个插件构造它专属的 WebContext（call 自动带上本插件 id）。
 * 给了 ws 时（右栏里某个工作区的 tab）cwd、call、send 固定在那个工作区，不跟着当前工作区变
 */
/** ws：固定的工作区（右栏 tab）；session：固定的会话（会话视图） */
export function createWebContext(app: App, plugin: string, ws?: string, session?: string): HostWebContext {
  const subs = new Set<() => void>();
  const pinnedCwd = () => (ws ? app.state.workspaces[ws]?.cwd : undefined);
  const ctx: HostWebContext = {
    plugin,
    get locale() {
      return locale();
    },
    get intlLocale() {
      return intlLocale();
    },
    get folders() {
      return shownWorkspaces(app.state).map((k) => app.state.workspaces[k]!.cwd);
    },
    get cwd() {
      if (ws) return pinnedCwd();
      const cur = app.currentWs();
      return cur ? app.state.workspaces[cur]?.cwd : undefined;
    },
    get session() {
      return session ?? app.state.current;
    },
    call: <T = unknown>(service: string, method: string, args: readonly unknown[] = [], opts?: { cwd?: string; start?: boolean }) =>
      app.pluginCall<T>(plugin, service, method, args, opts?.cwd ?? pinnedCwd(), opts?.start !== false),
    send: (text, opts) => {
      const cwd = opts?.cwd ?? pinnedCwd();
      return app.sendIn(text, { ...opts, ...(cwd ? { cwd } : {}) });
    },
    insertDraft: (text) => app.insertDraft(text),
    newDraft: (text, opts) => app.newDraft(text, opts?.cwd ?? pinnedCwd()),
    ...(app.onHoldKey
      ? {
          onHoldKey: (key: "ControlRight", fn: (state: "down" | "up" | "cancel") => void) => {
            const stop = app.onHoldKey!(key, fn);
            const off = () => {
              if (subs.delete(off)) stop();
            };
            subs.add(off);
            return off;
          },
        }
      : {}),
    ...(app.screenNote ? { screenNote: (text: string | undefined) => app.screenNote!(text) } : {}),
    toast: (message, level = "info") => app.toast(message, level),
    // 设置里的页在设置窗口里打开，侧栏页占中间区域（同时收起设置窗口，免得盖住）
    openPage: (id) => {
      if (id !== undefined && !slots.page(id) && slots.page(id, "settings")) return app.openSettings(id);
      if (id !== undefined) app.closeSettings();
      app.showPage(id);
    },
    openSession: (id, opts) => {
      const open = app.state.sessions[id];
      if (open) return void app.openSession(open.ws, id);
      if (opts?.cwd) return void app.openIn(opts.cwd, id);
      const from = session ?? app.state.current;
      if (from) void app.watch(from, id);
    },
    openPanel: (id, args) => {
      const target = ws ?? app.currentWs();
      const kind = slots.panel(id);
      if (!target || !kind) return;
      // 看一轮改动的 tab 跟着会话走（AppState.review），不是工作区的普通 tab
      if (kind.turnChanges) {
        const r = args as { session?: unknown; turn?: unknown; path?: unknown; changes?: unknown } | undefined;
        if (typeof r?.session === "string" && typeof r.turn === "string" && typeof r.path === "string") app.openReview(r.session, r.turn, r.path, Array.isArray(r.changes) ? (r.changes as FileChange[]) : undefined);
        return;
      }
      panel.openPlugin(target, id, args);
      prefs.setReviewOpen(true);
    },
    // 块的画法（高亮、Markdown）不在首屏的包里：用到时才加载
    renderBlock: (el, block, opts) => {
      const b = block as CardBlock;
      let dispose: (() => void) | undefined;
      let gone = false;
      const off = () => {
        if (gone) return;
        gone = true;
        subs.delete(off);
        dispose?.();
      };
      subs.add(off);
      const draw = ({ Blocks, Diff }: typeof import("./Blocks.tsx")) => {
        if (gone) return;
        dispose = solidRender(() => (b.type === "diff" ? <Diff path={b.path} added={b.added} removed={b.removed} patch={b.patch} split={opts?.split ?? false} wrap={opts?.wrap ?? false} head={opts?.head ?? true} /> : <Blocks app={app} blocks={[b]} />), el);
      };
      const failed = (e: unknown) => console.warn(`plugin ${plugin} renderBlock failed:`, e);
      // 加载过了就马上画：等一下的话先空一帧
      if (blocks) {
        try {
          draw(blocks);
        } catch (e) {
          failed(e);
        }
      } else void import("./Blocks.tsx").then((x) => draw((blocks = x))).catch(failed);
      return off;
    },
    ...(app.openWith
      ? {
          openWithDefault: (path: string) => {
            const target = ws ?? app.currentWs();
            return target ? app.openWith!(target, path) : Promise.reject(new Error("no workspace"));
          },
        }
      : {}),
    on: <T = unknown>(service: string, fn: (data: T | undefined) => void) => {
      let disposed = false;
      // 跟着上下文的工作区：固定的 ws，否则设置用的那个（当前工作区）；memo 稳住工作区字符串，别的连接变动不重订
      const dispose = createRoot((d) => {
        const target = createMemo(() => ws ?? app.settingsWs());
        createEffect(() => {
          const cur = target();
          if (!cur) return;
          const off = untrack(() =>
            app.pluginSubscribe(cur, plugin, service, (data) => {
              try {
                fn(data as T | undefined);
              } catch (e) {
                console.warn(`plugin ${plugin} ${service} event listener failed:`, e);
              }
            }),
          );
          onCleanup(off);
        });
        return d;
      });
      const off = () => {
        if (disposed) return;
        disposed = true;
        subs.delete(off);
        dispose();
      };
      subs.add(off);
      return off;
    },
    menu: (anchor, render, opts) => {
      let off = () => {};
      let closed = false;
      const close = openMenu(plugin, anchor, render, {
        ...opts,
        onClose: () => {
          closed = true;
          subs.delete(off);
          opts?.onClose?.();
        },
      });
      off = close;
      if (!closed) subs.add(off);
      return close;
    },
    t: (key, fallback) => slots.string(locale(), key) ?? slots.string("en", key) ?? fallback ?? key,
    icon: (name, opts) => iconElement(name, opts),
    restart: async () => {
      const target = ws ?? app.settingsWs();
      return target ? app.restart(target) : false;
    },
    restarts: app.restarts,
    disposeAll() {
      for (const d of [...subs]) d();
      subs.clear();
    },
    subscribe(fn) {
      let disposed = false;
      const dispose = createRoot((d) => {
        let first = true;
        createEffect(() => {
          // 订阅上下文的几个响应源
          locale();
          shownWorkspaces(app.state).map((k) => app.state.workspaces[k]?.cwd);
          app.currentWs();
          const cur = app.state.current;
          // 首次打开历史会话时先显示 loading，session/open 完成后 loading 消失，通知插件刷新该会话的模型、用量等
          if (cur) void app.state.sessions[cur]?.loading;
          const sws = ws ?? app.settingsWs();
          // 工作区断开、重启、重连也通知
          if (sws) void [app.state.workspaces[sws]?.process, app.state.workspaces[sws]?.lost];
          slots.version();
          if (first) {
            first = false;
            return;
          }
          try {
            untrack(fn);
          } catch (e) {
            console.warn(`plugin ${plugin} subscriber failed:`, e);
          }
        });
        return d;
      });
      const off = () => {
        if (disposed) return;
        disposed = true;
        subs.delete(off);
        dispose();
      };
      subs.add(off);
      return off;
    },
  };
  return ctx;
}

/**
 * 把插件的 render(el, ctx) 挂进一个 DOM 容器，抛错时只显示错误不崩整个界面。
 * render 在 untrack 里跑：插件读 ctx.locale / ctx.cwd 等不会让后台状态变化把整页重挂（丢掉未保存的表单）；
 * 只有 key 变了才重挂。ctx 给了时卸载顺带清掉它的全部 subscribe
 */
/**
 * 挂一个插件画的元素。context 在每次挂载时调用、卸载时 disposeAll：同一个位置换成别的插件（key 变了）时
 * 拿到的是新插件自己的 WebContext，不会沿用上一个插件的（否则 ctx.call 会以上一个插件的名义发出去）
 */
export function SlotMount(props: { class?: string; plugin: string; key?: unknown; context: () => HostWebContext; render: (el: HTMLElement, ctx: HostWebContext) => WebCleanup }) {
  let host!: HTMLDivElement;
  const [error, setError] = createSignal<string>();
  createEffect(() => {
    void props.key;
    if (!host) return;
    untrack(() => {
      host.textContent = "";
      setError(undefined);
    });
    const fn = untrack(() => props.render);
    const ctx = untrack(() => props.context());
    let cleanup: WebCleanup;
    try {
      cleanup = untrack(() => fn(host, ctx));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      console.warn(`plugin ${props.plugin} render failed:`, e);
    }
    onCleanup(() => {
      try {
        if (typeof cleanup === "function") cleanup();
      } catch (e) {
        console.warn(`plugin ${props.plugin} cleanup failed:`, e);
      }
      ctx.disposeAll();
      host.textContent = "";
    });
  });
  return (
    <>
      <Show when={error()}>
        <div class="slot-error t-error">
          {props.plugin}: {error()}
        </div>
      </Show>
      <div class={props.class} ref={host} style={error() ? { display: "none" } : undefined} />
    </>
  );
}
