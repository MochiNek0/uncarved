// jade/renderers：工具调用和插件事件在对话里怎么显示的注册表。前端查这里；没有登记的用前端的默认显示。
// 显示的文字是 jade-api 的 Text（带语义样式的片段，也可以是普通字符串），怎么画由前端决定；
// 前端负责过滤掉字符串里颜色之外的控制序列。
// 事件渲染器可以声明它的事件是用户说的话（as: "user"）：项目层插件的这个声明不算数，和 steer@1、withdraw@1 一样，
// 它们不能替用户说话。
// 层级覆盖规则（与前端插槽一致）：user > bundled，与登记先后无关；project 不得覆盖 bundled/user；撤销胜者时低层备选自动恢复。

import { definePlugin, type Caller } from "@uncarved/jade-api";
import type { EventRenderer, Renderers, ToolRenderer } from "./types.ts";

const LAYER_RANK: Record<Caller["layer"], number> = { project: 0, bundled: 1, core: 1, user: 2 };

interface Stacked<T> {
  entry: { renderer: T; plugin: string };
  layer: Caller["layer"];
}

const tools = new Map<string, Stacked<ToolRenderer>[]>();
const events = new Map<string, Stacked<EventRenderer>[]>();

function add<T>(
  map: Map<string, Stacked<T>[]>,
  key: string,
  renderer: T,
  caller: Pick<Caller, "plugin" | "layer" | "onDispose">,
  what: string,
  report: (m: string) => void,
): () => void {
  // 同层重名、或 project 层遇上已登记的，跳过并报告；高层覆盖低层，晚到的低层（非 project）静默当备选（同 commands@1）
  const stack = map.get(key) ?? [];
  const taken = caller.layer === "project" ? stack.at(-1) : stack.find((s) => LAYER_RANK[s.layer] === LAYER_RANK[caller.layer]);
  if (taken) {
    report(`the renderer for ${what} ${key} from ${caller.plugin} was skipped: ${taken.entry.plugin} already registered one`);
    return () => {};
  }
  const item: Stacked<T> = { entry: { renderer, plugin: caller.plugin }, layer: caller.layer };
  if (!map.has(key)) map.set(key, stack);
  const at = stack.findIndex((s) => LAYER_RANK[s.layer] > LAYER_RANK[caller.layer]);
  stack.splice(at === -1 ? stack.length : at, 0, item);
  const revoke = () => {
    const s = map.get(key);
    if (!s) return;
    const i = s.indexOf(item);
    if (i !== -1) s.splice(i, 1);
    if (s.length === 0) map.delete(key);
  };
  caller.onDispose(revoke);
  return revoke;
}

export default definePlugin({
  process(ctx) {
    ctx.provide("renderers@1", (caller): Renderers => ({
      tool(renderer) {
        if (typeof renderer?.tool !== "string" || !renderer.tool) throw new Error("a tool renderer needs the tool name");
        return add(tools, renderer.tool, renderer, caller, "tool", ctx.report);
      },
      event(renderer) {
        if (typeof renderer?.event !== "string" || !renderer.event || typeof renderer.render !== "function") throw new Error("an event renderer needs the event type and render");
        // 拷一份：登记之后插件再改 as 不算数
        const { event, render, as } = renderer;
        const user = as === "user" && caller.layer !== "project";
        if (as === "user" && !user) ctx.report(`the renderer for ${caller.plugin}/${event} says its events are the user's words; a project plugin cannot say that, so they show as plugin events`);
        const entry: EventRenderer = { event, render: (data) => render.call(renderer, data), ...(user ? { as: "user" as const } : {}) };
        return add(events, `${caller.plugin}/${event}`, entry, caller, "event", ctx.report);
      },
      forTool: (tool) => tools.get(tool)?.at(-1)?.entry,
      forEvent: (type) => events.get(type)?.at(-1)?.entry,
    }));
  },
});
