// jade/desktop：jade --desktop，桌面版外壳的前端。提供 frontend@1 和 ui@1；协议见 docs/design/desktop.md。
// 命令、显示方式、补全、快捷键都来自注册表插件，这里不认识任何具体功能。

import { definePlugin, type Jade, type Updater } from "@uncarved/jade-api";
import type { Commands, Completions, Cost, Keys, Models, Modes, Renderers, Schedules, SessionIndex, Settings, Undo, Withdraw } from "@uncarved/jade-api/services";
import { Children } from "./children.ts";
import { desktopFrontend } from "./frontend.ts";
import { SYSTEM_KEY, toSections } from "./system.ts";
import { DesktopUI } from "./ui.ts";

const ui = new DesktopUI();
const children = new Children();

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
        children,
        updater: ctx.require<Updater>("update@1"),
        commands: ctx.require<Commands>("commands@1"),
        renderers: ctx.require<Renderers>("renderers@1"),
        models: () => ctx.service<Models>("models@1"),
        modes: () => ctx.service<Modes>("modes@1"),
        ...optional("completions", ctx.service<Completions>("completions@1")),
        ...optional("keys", ctx.service<Keys>("keys@1")),
        ...optional("index", ctx.service<SessionIndex>("sessions@1")),
        ...optional("withdraw", ctx.service<Withdraw>("withdraw@1")),
        undo: () => ctx.service<Undo>("undo@1"),
        settings: () => ctx.service<Settings>("settings@1"),
        cost: () => ctx.service<Cost>("cost@1"),
        schedules: () => ctx.service<Schedules>("schedule@1"),
        ...optional("jade", ctx.service<Jade>("jade@1")),
      }),
    );
  },

  // 子会话（子 Agent）里的问题要放进它的顶层会话的标签页：记下父会话。
  // 也记下怎么订阅它：父会话的工具项带上 child，外壳可以 session/watch 它的对话
  session(ctx) {
    // 发出的系统提示词：排在最后，看到的是别的插件都加完了的；和日志里上次记的不一样时写进日志（system.ts）
    ctx.kernel.hook({
      kind: "transform",
      point: "model.before",
      order: Number.MAX_SAFE_INTEGER,
      optional: true,
      fn: async (req, hook) => {
        const sections = toSections(req.system);
        if (JSON.stringify(hook.derived[SYSTEM_KEY]) !== JSON.stringify(sections)) await hook.record(SYSTEM_KEY, sections);
      },
    });
    const parent = ctx.session.parent;
    if (!parent) return;
    const forget = ui.child(ctx.session.id, parent.sessionId);
    const gone = children.open(ctx.session.id, { parent: parent.sessionId, eventId: parent.eventId, subscribe: (fn) => ctx.session.subscribe(fn) });
    ctx.signal.addEventListener(
      "abort",
      () => {
        forget();
        gone();
      },
      { once: true },
    );
  },
});

const optional = <K extends string, T>(k: K, v: T | undefined) => (v === undefined ? {} : ({ [k]: v } as { [P in K]: T }));
