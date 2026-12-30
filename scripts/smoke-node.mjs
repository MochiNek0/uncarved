// 用纯 Node 跑发布产物（dist）：bun test 只覆盖源码和 bun 导入条件，覆盖不到 Node 用户实际加载的代码。
// 先 bun run build，再 node scripts/smoke-node.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { KERNEL_VERSION, MemoryTrustStore, Runtime, loadProjectPlugin, readAll } from "uncarved";
import { JsonlLogStore } from "@uncarved/store-jsonl";
import "@uncarved/plugin-stdio";
import "@uncarved/provider-anthropic";
import "@uncarved/provider-openai-compat";
import "@uncarved/provider-openai-responses";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = await mkdtemp(path.join(tmpdir(), "uncarved-smoke-"));
// 项目插件要放在仓库里，"uncarved" 才能解析到内核
const pluginDir = path.join(repo, `.tmp-smoke-plugin-${process.pid}`);
try {
  // 跑一轮对话，日志写进 JSONL
  const store = new JsonlLogStore(tmp);
  const provider = {
    id: "stub",
    async complete() {
      return {
        model: "stub-1",
        content: [{ kind: "text", text: "hi", origin: { by: "model", provider: "stub", model: "stub-1" }, trust: "trusted" }],
        stopReason: "end_turn",
      };
    },
  };
  const rt = await Runtime.create({ store, provider, plugins: [] });
  await rt.send({ kind: "message", content: [{ kind: "text", text: "hello", origin: { by: "user" }, trust: "trusted" }] });
  await rt.close();
  const events = await readAll(new JsonlLogStore(tmp), rt.state.sessionId);
  assert.ok(events.some((e) => e.type === "model.responded"));

  // 项目插件从内核导入值：内核只声明了 import 条件，按 require 规则会解析失败
  await mkdir(pluginDir);
  await writeFile(
    path.join(pluginDir, "index.js"),
    `import { KERNEL_VERSION } from "uncarved";\nexport default { id: "smoke", version: "1.0.0", kernel: "^" + KERNEL_VERSION };\n`,
  );
  const loaded = await loadProjectPlugin(pluginDir, { trust: new MemoryTrustStore(), confirm: async () => true, entry: "index.js" });
  assert.equal(loaded.kernel, `^${KERNEL_VERSION}`);

  // jade 在 Node 下用编译好的内置插件（plugins-dist）：每个都要能激活
  const jade = spawnSync(process.execPath, [path.join(repo, "apps", "jade", "bin", "jade.js"), "--help"], {
    cwd: tmp,
    env: { ...process.env, JADE_HOME: path.join(tmp, "jade-home"), JADE_UPDATE_CHECK: "off" },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(jade.status, 0, jade.stderr);
  assert.doesNotMatch(jade.stderr, /failed to activate|no frontend plugin/, jade.stderr);

  // Node 下发布产物必须带上 webui 页面、插件浏览器模块、@uncarved/jade/plugins/*/types 与契约检查
  await access(path.join(repo, "apps", "jade", "plugins-dist", "webui", "ui", "web.html"));
  for (const p of ["activity", "cost", "documents", "models", "modes", "roles", "schedule", "settings", "trace", "undo", "update", "voice"]) {
    await access(path.join(repo, "apps", "jade", "plugins-dist", p, "client.js"));
  }
  // 写 Office 文件的 skill：模型的脚本在 Node 下导入它的入口，库都打包在里面
  const office = await import(pathToFileURL(path.join(repo, "apps", "jade", "plugins-dist", "documents", "skills", "office-files", "office.mjs")).href);
  const book = await office.newBook();
  book.sheet(0).cell("A1").value("x");
  await office.saveBook(book, path.join(tmp, "a.xlsx"));
  assert.equal((await office.openBook(path.join(tmp, "a.xlsx"))).sheet(0).cell("A1").value(), "x");
  await access(path.join(repo, "apps", "jade", "plugins-dist", "models", "types.d.ts"));
  await import(pathToFileURL(path.join(repo, "apps", "jade", "plugins-dist", "models", "types.js")).href);
  await access(path.join(repo, "apps", "jade", "dist", "contracts", "ui.d.ts"));
  const uiContract = await import(pathToFileURL(path.join(repo, "apps", "jade", "dist", "contracts", "ui.js")).href);
  assert.equal(typeof uiContract.default, "function");
  await access(path.join(repo, "apps", "jade", "plugins-dist", "commands", "contract.d.ts"));
  const cmdContract = await import(pathToFileURL(path.join(repo, "apps", "jade", "plugins-dist", "commands", "contract.js")).href);
  assert.equal(typeof cmdContract.default, "function");
} finally {
  await rm(tmp, { recursive: true, force: true });
  await rm(pluginDir, { recursive: true, force: true });
}
console.log("node smoke ok");
