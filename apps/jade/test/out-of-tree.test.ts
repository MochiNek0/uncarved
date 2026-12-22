// 树外插件验收的后一半（docs/design/decoupling.md 第 3 节）：scripts/out-of-tree.mjs 把 jade/schedule、jade/todo 复制到仓库外，
// 只用打包出来的包装好依赖、做完类型检查，再设 JADE_OUT_OF_TREE 跑这里：用 jade plugins add 装进一个 JADE_HOME，
// 它们以 oot/schedule、oot/todo 顶替内置的那两个，经 jade --desktop 的协议照常工作。没设 JADE_OUT_OF_TREE 时跳过。

import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import path from "node:path";
import { BIN, cleanup, desktop } from "./desktop-harness.ts";

const ROOT = process.env.JADE_OUT_OF_TREE;

afterEach(cleanup);

/** 照用户的做法装：jade plugins add <目录> */
async function install(home: string) {
  for (const name of ["schedule", "todo"]) {
    // 每次安装用空的 bun 缓存：要发的 uncarved 新版本还不在 npm 上时，前一次安装缓存的 uncarved 清单里没有它，
    // bun 按这份缓存解析 jade-api 的 peer（^新版本）会一直卡住，不报错
    const cache = mkdtempSync(path.join(home, "bun-cache-"));
    const r = spawnSync(process.execPath, [BIN, "plugins", "add", path.join(ROOT!, name)], { env: { ...process.env, JADE_HOME: home, JADE_UPDATE_CHECK: "off", BUN_INSTALL_CACHE_DIR: cache }, encoding: "utf8", timeout: 120_000 });
    if (r.status !== 0) throw new Error(`jade plugins add ${name} failed:\n${r.stdout}\n${r.stderr}`);
  }
  listed = spawnSync(process.execPath, [BIN, "plugins", "list"], { env: { ...process.env, JADE_HOME: home, JADE_UPDATE_CHECK: "off" }, encoding: "utf8", timeout: 60_000 }).stdout;
}
let listed = "";

test.skipIf(!ROOT)("plugins built outside the repo from the packed packages replace the bundled ones and work over the protocol", async () => {
  const d = await desktop([{ tool: { name: "todo_write", input: { todos: [{ content: "write it", status: "completed" }] } } }, { say: "done" }], [], undefined, [], install);
  const info = await d.call("initialize", { protocol: 3, client: { name: "test", version: "0" } });
  expect(info.providers).toMatchObject({ "schedule@1": "oot/schedule" });
  const s = (await d.call("session/open")).session as string;
  // 两个都装在用户层、在用，内置的让位
  for (const name of ["schedule", "todo"]) {
    expect(listed).toMatch(new RegExp(`^oot/${name}@\\S+\\s+user\\s+active`, "m"));
    expect(listed).toMatch(new RegExp(`^jade/${name}@\\S+\\s+bundled\\s+replaced\\s+replaced by oot/${name}`, "m"));
  }

  // schedule@1 由树外的 oot/schedule 提供，内置的 jade/schedule 让位了
  const callSched = (plugin: string, method: string, args: unknown[] = []) => d.call("plugin/call", { plugin, service: "schedule@1", method, args });
  expect(await callSched("oot/schedule", "list")).toEqual({ result: [] });
  const { result: task } = await callSched("oot/schedule", "create", [{ prompt: "summarize the commits", cron: "0 9 * * 1-5", cwd: d.cwd, title: "Commits" }]);
  expect(task).toMatchObject({ title: "Commits", recurring: true, status: "active" });
  expect((await callSched("oot/schedule", "list")).result).toHaveLength(1);
  expect(await callSched("jade/schedule", "list")).toMatchObject({ error: { code: -32601 } });

  // oot/todo 的工具和它的卡片（renderers@1，类型来自 @uncarved/jade/plugins/renderers/types）
  await d.call("session/submit", { session: s, text: "plan it" });
  await d.turnEnded(s);
  const tool = d.items(s).find((i) => i.kind === "tool" && i.name === "todo_write");
  expect(tool).toMatchObject({ state: "done" });
  expect(tool.card).toBeDefined();
  expect(JSON.stringify(tool.card)).toContain("write it");

  d.end();
  expect(await d.exited).toBe(0);
  expect(d.stderr()).not.toMatch(/failed to activate|error/i);
}, 180_000);
