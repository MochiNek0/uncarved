// 浏览器插槽的 SolidJS 挂载组件和 WebContext 构造（docs/design/web.md 6.2）。
// 隔离插件的 render/cleanup 抛错，不让一个坏插件把整个界面弄崩。

import type { WebCleanup, WebContext } from "@uncarved/jade-api/web";
import { createEffect, createRoot, createSignal, type JSX, onCleanup, Show } from "solid-js";
import { Dynamic, render as solidRender } from "solid-js/web";
import type { App } from "../app.ts";
import { intlLocale, locale } from "../i18n.ts";
import { panel } from "../panel.ts";
import { prefs } from "../prefs.ts";
import { slots } from "../slots.ts";
import { shownWorkspaces } from "../store.ts";
import { I } from "./icons.tsx";

const ICONS = I as Record<string, (props: { size?: number; class?: string; spin?: boolean; title?: string }) => JSX.Element>;

/** 按名字画宿主内置图标，不认识的用拼图图标兜底 */
export function SlotIcon(props: { name?: string; size?: number; spin?: boolean; class?: string }) {
  const Comp = () => (props.name && ICONS[props.name]) || I.plugin;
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
  const tmp = document.createElement("span");
  const Comp = ICONS[name] ?? I.plugin;
  const dispose = solidRender(() => <Comp {...(opts?.size !== undefined ? { size: opts.size } : {})} {...(opts?.spin ? { spin: true } : {})} />, tmp);
  const el = tmp.firstElementChild?.cloneNode(true) as HTMLElement | undefined;
  dispose();
  return el ?? document.createElement("span");
}

/** 为某个插件构造它专属的 WebContext（call 自动带上本插件 id） */
export function createWebContext(app: App, plugin: string): WebContext {
  const ctx: WebContext = {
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
      const ws = app.currentWs();
      return ws ? app.state.workspaces[ws]?.cwd : undefined;
    },
    get session() {
      return app.state.current;
    },
    call: <T = unknown>(service: string, method: string, args: readonly unknown[] = [], opts?: { cwd?: string }) =>
      app.pluginCall<T>(plugin, service, method, args, opts?.cwd),
    send: (text, opts) => app.sendIn(text, opts),
    toast: (message, level = "info") => app.toast(message, level),
    openPage: (id) => app.showPage(id),
    openPanel: (id) => {
      const ws = app.currentWs();
      if (!ws) return;
      panel.openPlugin(ws, id);
      prefs.setReviewOpen(true);
    },
    t: (key, fallback) => slots.string(locale(), key) ?? slots.string("en", key) ?? fallback ?? key,
    icon: (name, opts) => iconElement(name, opts),
    subscribe(fn) {
      let disposed = false;
      const dispose = createRoot((d) => {
        let first = true;
        createEffect(() => {
          // 订阅上下文的几个响应源
          locale();
          shownWorkspaces(app.state).map((k) => app.state.workspaces[k]?.cwd);
          app.currentWs();
          void app.state.current;
          const sws = app.settingsWs();
          if (sws) {
            void app.state.workspaces[sws]?.model;
            void app.state.workspaces[sws]?.mode;
          }
          slots.version();
          if (first) {
            first = false;
            return;
          }
          try {
            fn();
          } catch (e) {
            console.warn(`plugin ${plugin} subscriber failed:`, e);
          }
        });
        return d;
      });
      return () => {
        if (disposed) return;
        disposed = true;
        dispose();
      };
    },
  };
  return ctx;
}

/** 把插件的 render(el, ctx) 挂进一个 DOM 容器，抛错时只显示错误不崩整个界面 */
export function SlotMount(props: { class?: string; plugin: string; key?: unknown; render: (el: HTMLElement) => WebCleanup }) {
  let host!: HTMLDivElement;
  const [error, setError] = createSignal<string>();
  createEffect(() => {
    void props.key;
    const fn = props.render;
    if (!host) return;
    host.textContent = "";
    setError(undefined);
    let cleanup: WebCleanup;
    try {
      cleanup = fn(host);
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
