// jade/renderers：工具调用和插件事件在对话里怎么显示的注册表。前端查这里；没有登记的用前端的默认显示。
// 显示的文字是 jade-api 的 Text（带语义样式的片段，也可以是普通字符串），怎么画由前端决定；
// 前端负责过滤掉字符串里颜色之外的控制序列。
// 事件渲染器可以声明它的事件是用户说的话（as: "user"）：项目层插件的这个声明不算数，和 steer@1、withdraw@1 一样，
// 它们不能替用户说话。

import { definePlugin } from "@uncarved/jade-api";
import type { EventRenderer, Renderers, ToolRenderer } from "@uncarved/jade-api/services";

const tools = new Map<string, { renderer: ToolRenderer; plugin: string }>();
const events = new Map<string, { renderer: EventRenderer; plugin: string }>();

function add<T>(map: Map<string, { renderer: T; plugin: string }>, key: string, renderer: T, plugin: string, what: string, onDispose: (d: () => void) => void, report: (m: string) => void): () => void {
  // 重名时先登记的留下，后来的跳过并报告（同 commands@1）
  const taken = map.get(key);
  if (taken) {
    report(`the renderer for ${what} ${key} from ${plugin} was skipped: ${taken.plugin} already registered one`);
    return () => {};
  }
  const entry = { renderer, plugin };
  map.set(key, entry);
  const revoke = () => {
    if (map.get(key) === entry) map.delete(key);
  };
  onDispose(revoke);
  return revoke;
}

export default definePlugin({
  process(ctx) {
    ctx.provide("renderers@1", (caller): Renderers => ({
      tool(renderer) {
        if (typeof renderer?.tool !== "string" || !renderer.tool) throw new Error("a tool renderer needs the tool name");
        return add(tools, renderer.tool, renderer, caller.plugin, "tool", caller.onDispose, ctx.report);
      },
      event(renderer) {
        if (typeof renderer?.event !== "string" || !renderer.event || typeof renderer.render !== "function") throw new Error("an event renderer needs the event type and render");
        // 拷一份：登记之后插件再改 as 不算数
        const { event, render, as } = renderer;
        const user = as === "user" && caller.layer !== "project";
        if (as === "user" && !user) ctx.report(`the renderer for ${caller.plugin}/${event} says its events are the user's words; a project plugin cannot say that, so they show as plugin events`);
        const entry: EventRenderer = { event, render: (data) => render.call(renderer, data), ...(user ? { as: "user" as const } : {}) };
        return add(events, `${caller.plugin}/${event}`, entry, caller.plugin, "event", caller.onDispose, ctx.report);
      },
      forTool: (tool) => tools.get(tool),
      forEvent: (type) => events.get(type),
    }));
  },
});
