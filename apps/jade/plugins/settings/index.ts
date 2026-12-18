// jade/settings：插件设置的注册表（settings@1）与设置里的"插件"页（client.ts）。
// 插件登记自己的设置怎么显示、怎么改，前端经 plugin/call 调 settings@1 照着画。
// 只登记，不保存：值存在哪里、怎么生效由插件自己管。一个插件一份；调用方关闭时它登记的自动撤销。

import { definePlugin, type Jade } from "@uncarved/jade-api";
import type { PluginSettingEntry, SettingActionResult, Settings, SettingsPanel } from "./types.ts";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const notFound = (msg: string) => Object.assign(new Error(msg), { name: "PluginCallNotFound" });

export default definePlugin({
  process(ctx) {
    const registry = new Map<string, SettingsPanel>();
    const progressMap = new Map<string, { token: symbol; line: string }>();
    /** 每个插件最新开始的那次 run */
    const latest = new Map<string, symbol>();
    const jade = () => ctx.service<Jade>("jade@1");

    const panelOf = (plugin: string): SettingsPanel => {
      if (typeof plugin !== "string" || !plugin) throw new Error('"plugin" must be a non-empty string');
      const panel = registry.get(plugin);
      if (!panel) throw notFound(`${plugin} has no settings`);
      return panel;
    };

    const plugins = async (): Promise<PluginSettingEntry[]> => {
      const list = jade()?.plugins() ?? [];
      return Promise.all(
        list.map(async (x) => {
          const panel = x.id ? registry.get(x.id) : undefined;
          let fields: Awaited<ReturnType<NonNullable<typeof panel>["fields"]>> | undefined;
          let error: string | undefined;
          if (panel) {
            try {
              fields = await panel.fields();
            } catch (e) {
              error = errText(e);
            }
          }
          return {
            ...(x.id ? { id: x.id } : {}),
            ...(x.version ? { version: x.version } : {}),
            layer: x.layer,
            dir: x.dir,
            state: x.state,
            ...(x.reason ? { reason: x.reason } : {}),
            ...(panel
              ? {
                  settings: {
                    title: panel.title,
                    ...(panel.description ? { description: panel.description } : {}),
                    fields: fields ?? [],
                    actions: panel.run !== undefined,
                    ...(error ? { error } : {}),
                  },
                }
              : {}),
          };
        }),
      );
    };

    const set = async (plugin: string, key: string, value: boolean | string): Promise<SettingActionResult> => {
      const panel = panelOf(plugin);
      if (typeof key !== "string" || !key) throw new Error('"key" must be a non-empty string');
      if (typeof value !== "boolean" && typeof value !== "string") throw new Error('"value" must be a boolean or a string');
      const message = await panel.set(key, value);
      return { ...(message ? { message } : {}), fields: await panel.fields() };
    };

    const run = async (plugin: string, key: string): Promise<SettingActionResult> => {
      const panel = panelOf(plugin);
      if (typeof key !== "string" || !key) throw new Error('"key" must be a non-empty string');
      if (!panel.run) throw notFound(`${plugin} has no actions`);
      // 同一个插件同时跑两次（例如开着两个窗口）时，进度只显示最新开始的那次；旧的那次再报进度不覆盖它
      const token = Symbol(plugin);
      latest.set(plugin, token);
      progressMap.delete(plugin);
      try {
        const message = await panel.run(key, {
          signal: ctx.signal,
          progress: (line) => {
            if (latest.get(plugin) === token) progressMap.set(plugin, { token, line });
          },
        });
        return { ...(message ? { message } : {}), fields: await panel.fields() };
      } finally {
        if (latest.get(plugin) === token) {
          latest.delete(plugin);
          progressMap.delete(plugin);
        }
      }
    };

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
      plugins,
      set,
      run,
      progress: (plugin) => progressMap.get(plugin)?.line,
    }));
  },
});
