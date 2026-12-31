// jade/plugins：/plugins 列出每个插件的状态和原因、每个服务的提供者；数据来自核心的 jade@1 服务。
// 装、更新、停用、删除第三方插件（plugins@1，经 settings@1.manage 给设置里的"插件"页用）。

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PluginHost } from "../src/index.ts";
import type { CommandContext, Commands } from "../plugins/commands/types.ts";
import type { PluginStatus, UI } from "../src/api.ts";
import pluginsPlugin from "../plugins/plugins/index.ts";
import { compare } from "../plugins/plugins/manage.ts";
import { BIN, cleanup, desktop } from "./desktop-harness.ts";

const BUNDLED = path.resolve(import.meta.dir, "../plugins");
/** 这些测试要用的 bundled 插件；其余的停用 */
const KEEP = new Set(["commands", "plugins"]);

const ARGV1 = process.argv[1]!;

let tmp: string[] = [];
afterEach(async () => {
  for (const d of tmp.splice(0)) await rm(d, { recursive: true, force: true });
});

const ui: UI = { interactive: true, notify: () => {}, select: async () => undefined, input: async () => undefined };

test("/plugins lists every plugin's state, why it is not active, and who provides each service", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "jade-plugins-"));
  tmp.push(home);
  const plugin = async (name: string, manifest: object, code: string) => {
    const dir = path.join(home, "plugins", name);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "plugin.json"), JSON.stringify({ version: "1.0.0", api: "^2", entry: "index.mjs", ...manifest }));
    await writeFile(path.join(dir, "index.mjs"), code);
  };
  await plugin("bad", { id: "test/bad" }, `export default { process() { throw new Error("oops"); } };`);
  await plugin("elsewhere", { id: "test/elsewhere", requires: ["nothing@1"] }, `export default {};`);
  const disabled: string[] = [];
  for (const name of await readdir(BUNDLED)) {
    if (KEEP.has(name)) continue;
    try {
      disabled.push((JSON.parse(await readFile(path.join(BUNDLED, name, "plugin.json"), "utf8")) as { id: string }).id);
    } catch {
      // 别处正在写的插件目录
    }
  }
  await writeFile(path.join(home, "plugins.json"), JSON.stringify({ disabled }));

  const host = await PluginHost.start({
    roots: [
      { layer: "bundled", root: BUNDLED },
      { layer: "user", root: path.join(home, "plugins") },
    ],
    home,
    report: () => {},
  });
  try {
    const ctx: CommandContext = { signal: new AbortController().signal, ui, sessions: host.sessions, print: () => {} };
    const command = host.service<Commands>("commands@1")!.get("plugins")!.command;
    // 命令另起一个 jade：测试进程的入口不是 jade
    process.argv[1] = BIN;

    const list = (await command.run("", ctx)) as string;
    expect(list).toMatch(/jade\/commands@\d+\.\d+\.\d+ {2}bundled {2}active/);
    expect(list).toMatch(/jade\/plugins@\d+\.\d+\.\d+ {2}bundled {2}active/);
    expect(list).toContain("test/bad@1.0.0  user  failed  oops");
    expect(list).toContain("test/elsewhere@1.0.0  user  skipped  requires nothing@1, which no plugin provides");
    expect(list).toContain("services:");
    expect(list).toContain("  commands@1  jade/commands");
    expect(list).toContain("  jade@1  jade");

    // 单个插件：状态、原因和目录
    const one = (await command.run("bad", ctx)) as string;
    expect(one).toContain("test/bad@1.0.0  user  failed  oops");
    expect(one).toContain(path.join(home, "plugins", "bad"));

    expect(await command.run("nope", ctx)).toContain("No plugin matches nope");
  } finally {
    process.argv[1] = ARGV1;
    await host.close();
  }
}, 60_000);

describe("managing installed plugins", () => {
  afterEach(cleanup);
  const plugin = async (dir: string, version: string) => {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "plugin.json"), JSON.stringify({ id: "test/mine", version, api: "^2", entry: "index.mjs" }));
    await writeFile(path.join(dir, "index.mjs"), "export default {};");
  };

  test("the Plugins page installs, updates, disables and removes a plugin, and says what waits for a restart", async () => {
    const d = await desktop([]);
    const src = path.join(d.cwd, "mine");
    await plugin(src, "1.0.0");
    await d.call("initialize", { protocol: 4, client: { name: "test", version: "0" } });
    const call = (method: string, args: unknown[] = []) => d.call("plugin/call", { plugin: "jade/settings", service: "settings@1", method, args });
    const manage = async (action: object) => {
      const r = await call("manage", [action]);
      if (r.error) throw new Error(r.error.message);
      return { updates: r.result.updates, mine: r.result.plugins.find((p: { id?: string }) => p.id === "test/mine") };
    };

    expect((await manage({ do: "add", source: src })).mine).toMatchObject({ state: "added", installed: { source: src, kind: "local", version: "1.0.0", enabled: true, change: "added" } });
    // 已经装着：原因原样给用户
    expect(await call("manage", [{ do: "add", source: src }])).toMatchObject({ error: { code: 1007, message: expect.stringContaining("already installed") } });

    expect((await manage({ do: "update", id: "test/mine" })).updates).toMatchObject([{ status: "current" }]);
    await plugin(src, "1.1.0");
    const up = await manage({ do: "update" });
    expect(up.updates).toMatchObject([{ id: "test/mine", status: "updated", from: "1.0.0", to: "1.1.0" }]);
    expect(up.mine.installed.version).toBe("1.1.0");

    // 装好后手动改过的不覆盖，除非 force
    const installed = path.join(d.home, "plugins", "test__mine");
    await writeFile(path.join(installed, "index.mjs"), "export default { edited: 1 };");
    await plugin(src, "1.2.0");
    expect((await manage({ do: "update", id: "test/mine" })).updates).toMatchObject([{ status: "modified" }]);
    expect((await manage({ do: "update", id: "test/mine", force: true })).updates).toMatchObject([{ status: "updated", to: "1.2.0" }]);

    expect((await manage({ do: "disable", id: "test/mine" })).mine.installed.enabled).toBe(false);
    expect((await manage({ do: "enable", id: "test/mine" })).mine.installed.enabled).toBe(true);
    expect((await manage({ do: "remove", id: "test/mine" })).mine).toBeUndefined();
    expect(existsSync(installed)).toBe(false);
    expect(existsSync(src)).toBe(true);

    for (const bad of [{ do: "add", source: "--link" }, { do: "add" }, { do: "remove", id: "../x" }, { do: "remove" }, { do: "explode" }]) expect(await call("manage", [bad])).toMatchObject({ error: { code: 1007 } });
    d.end();
    expect(await d.exited).toBe(0);
  }, 90_000);

  test("compared with what this jade loaded, each installed plugin says what waits for a restart", () => {
    const listed = { id: "test/mine", version: "1.0.0", layer: "user" as const, dir: "/p/test__mine", enabled: true };
    const was = { ...listed, state: "active" } as PluginStatus;
    const off = { ...was, state: "disabled", reason: "disabled in plugins.json" } as PluginStatus;
    const change = (now: object, before: PluginStatus = was) => compare([{ ...listed, ...now }], [before], 1000)[0]!.change;
    expect(change({})).toBeUndefined();
    expect(change({ version: "1.0.1" })).toBe("updated");
    // 版本号没变的更新（git 的新提交）
    expect(change({ changedAt: new Date(2000).toISOString() })).toBe("updated");
    expect(change({ changedAt: new Date(500).toISOString() })).toBeUndefined();
    expect(change({ enabled: false })).toBe("disabled");
    expect(change({ enabled: false }, off)).toBeUndefined();
    expect(change({}, off)).toBe("enabled");
    // 安全模式停用的不是用户停用的
    expect(change({}, { ...off, reason: "safe mode" })).toBeUndefined();
    expect(compare([listed], [], 1000)).toMatchObject([{ change: "added" }]);
    expect(compare([], [was], 1000)).toMatchObject([{ id: "test/mine", change: "removed" }]);
    expect(compare([{ ...listed, layer: "bundled" }], [{ ...was, layer: "bundled" }], 1000)).toEqual([]);
  });

  test("/plugins remove asks first; /plugins add and remove run jade plugins", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "jade plugins-"));
    tmp.push(home);
    const src = path.join(home, "my source");
    await plugin(src, "1.0.0");
    let command: { run(args: string, c: unknown): Promise<string> } | undefined;
    const services: Record<string, unknown> = {
      "commands@1": { register: (c: typeof command) => void (command = c) },
      "jade@1": { plugins: () => [], services: () => [] },
    };
    await (pluginsPlugin as unknown as { process(ctx: unknown): unknown }).process({ home, cwd: home, signal: new AbortController().signal, require: (s: string) => services[s], provide: () => {} });
    let answer = "no";
    const c = { signal: new AbortController().signal, ui: { ...ui, select: async () => answer }, print: () => {} };
    process.argv[1] = BIN;
    try {
      const dir = path.join(home, "plugins", "test__mine");
      expect(await command!.run(`add "${src}"`, c)).toContain("installed test/mine@1.0.0");
      expect(await command!.run("", c)).toContain(`test/mine@1.0.0  user  from ${src}  added, after a restart`);
      expect(await command!.run("remove test/mine", c)).toBe("Nothing was removed.");
      expect(existsSync(dir)).toBe(true);
      answer = "yes";
      expect(await command!.run("remove test/mine", c)).toContain("Restart jade");
      expect(existsSync(dir)).toBe(false);
      // 不用 expect(…).rejects：Bun 等它的时候收不到子进程的输出，会一直卡着
      expect(await command!.run("remove test/mine", c).catch((e: Error) => e.message)).toContain("not installed");
    } finally {
      process.argv[1] = ARGV1;
    }
  }, 60_000);
});

test("every service a bundled plugin looks up is declared in its plugin.json", async () => {
  // 没声明的服务只在第一次真的去取时报错（例如 jade/models 建 provider 时），端到端测试换掉了模型插件，跑不到那里
  const missing: string[] = [];
  for (const dir of await readdir(BUNDLED, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const root = path.join(BUNDLED, dir.name);
    const files = await readdir(root, { recursive: true });
    const declaredIn = new Map<string, Set<string>>();
    for (const file of files.filter((f) => path.basename(f) === "plugin.json")) {
      const manifest = JSON.parse(await readFile(path.join(root, file), "utf8")) as Record<string, string[] | undefined>;
      declaredIn.set(path.dirname(file), new Set([...(manifest.requires ?? []), ...(manifest.optional ?? []), ...(manifest.provides ?? [])]));
    }
    for (const file of files) {
      if (!file.endsWith(".ts")) continue;
      // 离它最近的清单：jade/create 里面还有试运行用的插件和模板，各有各的
      let owner = path.dirname(file);
      while (!declaredIn.has(owner) && owner !== ".") owner = path.dirname(owner);
      const declared = declaredIn.get(owner)!;
      const source = await readFile(path.join(root, file), "utf8");
      for (const m of source.matchAll(/ctx\.(?:service|require)(?:<[^>]*>)?\("([^"]+)"\)/g)) {
        if (!declared.has(m[1]!)) missing.push(`${dir.name}/${file}: ${m[1]}`);
      }
    }
  }
  expect(missing).toEqual([]);
});
