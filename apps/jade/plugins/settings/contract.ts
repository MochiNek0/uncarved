// settings@1 的约定一致性检查（decoupling.md 第 5 节）：jade/settings 和 replaces 它的插件都要通过。
// 不依赖测试框架，违反约定时抛 AssertionError。登记一个检查用的面板，检查完撤销。

import assert from "node:assert/strict";
import type { SettingField, Settings } from "./types.ts";

export default async function checkSettings(settings: Settings): Promise<void> {
  assert.equal(typeof settings.register, "function", "settings.register is a function");
  assert.equal(typeof settings.list, "function", "settings.list is a function");
  for (const m of ["plugins", "set", "run", "progress", "manage", "manageProgress"] as const) assert.ok(settings[m] === undefined || typeof settings[m] === "function", `settings.${m} is a function when present`);
  assert.throws(() => settings.register({ title: "", fields: () => [], set: () => {} }), "a panel needs a title");

  let on = false;
  const fields = (): SettingField[] => [
    { kind: "toggle", key: "on", label: "On", value: on },
    { kind: "action", key: "go", label: "Go", button: "Go" },
  ];
  const off = settings.register({
    title: "Contract check",
    fields,
    set: (key, value) => {
      if (key !== "on" || typeof value !== "boolean") throw new Error(`unknown setting ${key}`);
      on = value;
      return on ? "on" : "off";
    },
    run: async (key, { progress }) => {
      progress(`running ${key}`);
      return "went";
    },
  });
  try {
    assert.equal(typeof off, "function", "register returns a revoke function");
    const mine = settings.list().filter((x) => x.panel.title === "Contract check");
    assert.equal(mine.length, 1, "list includes a registered panel");
    const plugin = mine[0]!.plugin;
    assert.equal(typeof plugin, "string", "an entry names the plugin that registered it");
    const ids = settings.list().map((x) => x.plugin);
    assert.deepEqual(ids, [...ids].sort(), "list is sorted by plugin id");

    if (settings.set) {
      const r = await settings.set(plugin, "on", true);
      assert.equal(r.message, "on", "set passes on what the panel says");
      assert.deepEqual(r.fields, fields(), "set returns the panel's fields after the change");
      assert.equal(on, true);
      await assert.rejects(() => settings.set!(plugin, "nope", true), "set passes on the panel's rejection");
      await assert.rejects(() => settings.set!("jade-contract-check/none", "on", true), "set for a plugin without settings rejects");
    }
    if (settings.run) {
      const r = await settings.run(plugin, "go");
      assert.equal(r.message, "went", "run passes on what the action says");
      assert.ok(Array.isArray(r.fields));
    }
    if (settings.progress) assert.equal(settings.progress(plugin), undefined, "no progress when nothing is running");
    if (settings.plugins) {
      const all = await settings.plugins();
      const entry = all.find((p) => p.id === plugin);
      assert.ok(entry, "plugins lists the plugin that registered a panel");
      assert.equal(entry.settings?.title, "Contract check", "a plugin with a panel carries its settings");
      assert.equal(entry.settings?.actions, true, "a panel with run has actions");
      for (const p of all) assert.equal(typeof p.state, "string", "each plugin has its state");
    }
    off();
    assert.equal(settings.list().filter((x) => x.panel.title === "Contract check").length, 0, "a revoked panel is gone");
    off();
  } finally {
    off();
  }
}
