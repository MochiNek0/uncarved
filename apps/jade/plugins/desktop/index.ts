// jade/desktop：jade --desktop，桌面版外壳的前端。提供 frontend@1 和 ui@1；协议见 docs/design/desktop.md。
// 命令、显示方式、补全、快捷键都来自注册表插件，这里不认识任何具体功能。

import { definePlugin, type Jade, type Updater } from "@uncarved/jade-api";
import type { Commands } from "../commands/types.ts";
import type { Completions } from "../completions/types.ts";
import type { Cost } from "../cost/types.ts";
import type { Keys } from "../keys/types.ts";
import type { Models } from "../models/types.ts";
import type { Modes } from "../modes/types.ts";
import type { Prompts } from "../prompts/types.ts";
import type { Renderers } from "../renderers/types.ts";
import type { SessionIndex } from "../sessions/types.ts";
import type { Settings } from "../settings/types.ts";
import type { Undo } from "../undo/types.ts";
import type { Withdraw } from "../withdraw/types.ts";
import { Children } from "./children.ts";
import { desktopFrontend } from "./frontend.ts";
import { SYSTEM_KEY, toSections } from "./system.ts";
import { DesktopUI } from "./ui.ts";

/**
 * 只给顶层会话（用户在窗口里看的）：窗口把回复里本地文件的 Markdown 链接画成可点的链接，在右栏预览、跳到那一行，
 * 所以请模型把提到的文件写成链接，不写纯文本的 path:line（同 DeepSeek Harness 的提示词）。工作区外的文件（依赖包的源码）右栏也只读地预览
 */
export const FILE_LINKS =
  "- The user reads your replies in Jade Desktop, which renders Markdown and opens links to local files in a side preview at the given line. " +
  "So instead of plain path:line, outside code blocks and commands, link every mention of an existing local file, repeats and tables included: " +
  "[app.ts:42](</absolute/path/to/app.ts#L42>), with #L42-L50 for a range and no line part when none applies. " +
  "Label a link with the file name (add parent directories only to tell files apart) and keep the full absolute path in the target.";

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
    if (!parent) {
      ctx.service<Prompts>("prompts@1")?.add({ text: FILE_LINKS });
      return;
    }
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
