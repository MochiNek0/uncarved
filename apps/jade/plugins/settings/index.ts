// jade/settings：插件设置的注册表（settings@1）与设置里的"插件"页（client.ts）。
// 插件登记自己的设置怎么显示、怎么改，前端经 plugin/call 调 settings@1 照着画。
// 只登记，不保存：值存在哪里、怎么生效由插件自己管。一个插件一份；调用方关闭时它登记的自动撤销。

import { definePlugin, type Jade } from "@uncarved/jade-api";
import type { InstalledPlugin, ManageOptions, Plugins } from "../plugins/types.ts";
import type { ManageAction, ManageResult, PluginSettingEntry, SettingActionResult, Settings, SettingsPanel } from "./types.ts";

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
      const service = ctx.service<Plugins>("plugins@1");
      // 读不出（例如安装记录坏了）时照样列出加载了的，不知道来源；真的去改时会说出原因
      const loaded = (): InstalledPlugin[] =>
        list.flatMap((p) => (p.layer !== "bundled" && p.id ? [{ id: p.id, ...(p.version ? { version: p.version } : {}), layer: p.layer, dir: p.dir, enabled: p.state !== "disabled" }] : []));
      const installed = service ? await service.installed().catch(loaded) : [];
      const byDir = new Map<string, InstalledPlugin>(installed.map((p) => [p.dir, p]));
      const entries = await Promise.all(
        list.map(async (x): Promise<PluginSettingEntry> => {
          const mine = byDir.get(x.dir);
          byDir.delete(x.dir);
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
            ...(mine ? { installed: mine } : {}),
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
      // 这次启动之后装的：还没加载，重启后才有状态
      for (const p of byDir.values()) entries.push({ id: p.id, ...(p.version ? { version: p.version } : {}), layer: p.layer, dir: p.dir, state: "added", installed: p });
      return entries;
    };

    let managing: { line?: string } | undefined;
    const manage = async (action: ManageAction): Promise<ManageResult> => {
      const service = ctx.service<Plugins>("plugins@1");
      if (!service) throw notFound("no plugin provides plugins@1");
      // 参数来自浏览器：类型不可信，id 和来源由 plugins@1 检查
      const a = action as Partial<{ do: string; id: string; source: string; project: boolean; force: boolean }> | undefined;
      const now: { line?: string } = {};
      managing = now;
      const opts: ManageOptions = { project: a?.project === true, log: (line) => void (now.line = line) };
      try {
        let updates: ManageResult["updates"];
        if (a?.do === "add") await service.add(a.source!, opts);
        else if (a?.do === "update") updates = await service.update(a.id === undefined ? [] : [a.id], { ...opts, force: a.force === true });
        else if (a?.do === "remove") await service.remove(a.id!, opts);
        else if (a?.do === "enable" || a?.do === "disable") await service[a.do](a.id!);
        else throw new Error(`unknown action ${JSON.stringify(a?.do)}`);
        return { ...(updates ? { updates } : {}), plugins: await plugins() };
      } finally {
        if (managing === now) managing = undefined;
      }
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
      manage,
      manageProgress: () => managing?.line,
    }));
  },
});
