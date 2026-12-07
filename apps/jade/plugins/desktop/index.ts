// jade/desktop：jade --desktop，桌面版外壳的前端。提供 frontend@1 和 ui@1；协议见 docs/design/desktop.md。
// 命令、显示方式、补全、快捷键都来自注册表插件，这里不认识任何具体功能。

import { definePlugin } from "@uncarved/jade-api";
import type { Commands, Completions, Keys, Models, Modes, Renderers, SessionIndex, Steer, Withdraw } from "@uncarved/jade-api/services";
import { desktopFrontend } from "./frontend.ts";
import { DesktopUI } from "./ui.ts";

const ui = new DesktopUI();

export default definePlugin({
  process(ctx) {
    // 按调用方给 ui@1：caller.session 是发问的会话
    ctx.provide("ui@1", (caller) => ui.forCaller(caller));
    ctx.provide(
      "frontend@1",
      desktopFrontend({
        cwd: ctx.cwd,
        home: ctx.home,
        ui,
        commands: ctx.require<Commands>("commands@1"),
        renderers: ctx.require<Renderers>("renderers@1"),
        ...optional("models", ctx.service<Models>("models@1")),
        modes: () => ctx.service<Modes>("modes@1"),
        ...optional("completions", ctx.service<Completions>("completions@1")),
        ...optional("keys", ctx.service<Keys>("keys@1")),
        ...optional("index", ctx.service<SessionIndex>("sessions@1")),
        ...optional("steer", ctx.service<Steer>("steer@1")),
        ...optional("withdraw", ctx.service<Withdraw>("withdraw@1")),
      }),
    );
  },

  // 子会话（子 Agent）里的问题要放进它的顶层会话的标签页：记下父会话
  session(ctx) {
    const parent = ctx.session.parent?.sessionId;
    if (!parent) return;
    const forget = ui.child(ctx.session.id, parent);
    ctx.signal.addEventListener("abort", forget, { once: true });
  },
});

const optional = <K extends string, T>(k: K, v: T | undefined) => (v === undefined ? {} : ({ [k]: v } as { [P in K]: T }));
