// jade/settings：插件设置的注册表（settings@1）。插件登记自己的设置怎么显示、怎么改，前端（桌面版设置里的"插件"页）照着画。
// 只登记，不保存：值存在哪里、怎么生效由插件自己管。一个插件一份；调用方关闭时它登记的自动撤销。

import { definePlugin } from "@uncarved/jade-api";
import type { Settings, SettingsPanel } from "@uncarved/jade-api/services";

const registry = new Map<string, SettingsPanel>();

export default definePlugin({
  process(ctx) {
    ctx.provide("settings@1", (caller): Settings => ({
      register(panel) {
        if (typeof panel?.title !== "string" || !panel.title.trim()) throw new Error("a settings panel needs a title");
        if (typeof panel.fields !== "function" || typeof panel.set !== "function") throw new Error("a settings panel needs fields() and set()");
        registry.set(caller.plugin, panel);
        const revoke = () => {
          if (registry.get(caller.plugin) === panel) registry.delete(caller.plugin);
        };
        caller.onDispose(revoke);
        return revoke;
      },
      list: () => [...registry].sort(([a], [b]) => a.localeCompare(b)).map(([plugin, panel]) => ({ plugin, panel })),
    }));
  },
});
