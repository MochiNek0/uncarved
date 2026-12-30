// 没有特权接口（jade.md 原则 2、3.5；web.md 第 7 节）：内置插件不 import 核心的模块。类型和 definePlugin 来自 @uncarved/jade-api，
// 别家服务的类型来自对方目录的 types.ts（第三方插件通过 @uncarved/jade/plugins/<name>/types 拿到同一份），运行时用到的都经 ctx 和服务拿。

import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { API_VERSION } from "../src/index.ts";

const transpiler = new Bun.Transpiler({ loader: "ts" });

/** @uncarved/jade 里插件能用的只有这个：别家插件的 types（package.json 的 exports） */
const PUBLIC_TYPES = /^@uncarved\/jade\/plugins\/[a-z0-9-]+\/types$/;

test("bundled plugins import nothing from the core", async () => {
  const root = path.resolve(import.meta.dir, "../plugins");
  const bad: string[] = [];
  for (const e of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || !e.name.endsWith(".ts")) continue;
    const file = path.join(e.parentPath, e.name);
    const src = await readFile(file, "utf8");
    for (const m of src.matchAll(/(?:from|import\()\s*(["'])((?:\.\.\/)+(?:src|dist)\/[^"']*|@uncarved\/jade(?:\/[^"']*)?)\1/g)) {
      // 第三方插件拿别家服务类型的公开出口（type-only，下面的 scanImports 查运行时 import）：树外验收的插件就这样写
      if (PUBLIC_TYPES.test(m[2]!)) continue;
      bad.push(`${path.relative(root, file)}: ${m[2]}`);
    }
    for (const imp of transpiler.scanImports(src)) {
      if (imp.path === "@uncarved/jade" || imp.path.startsWith("@uncarved/jade/")) {
        bad.push(`${path.relative(root, file)}: ${imp.path} (runtime import)`);
      }
    }
  }
  expect(bad).toEqual([]);
});

// 服务的类型在各自插件的 types.ts（web.md 第 7 节）：内置插件之间只允许 type-only import 别的插件的 types.ts，不允许任何运行时跨插件依赖
test("bundled plugins only import types.ts from other bundled plugins", async () => {
  const root = path.resolve(import.meta.dir, "../plugins");
  const bad: string[] = [];
  for (const e of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || !e.name.endsWith(".ts")) continue;
    const file = path.join(e.parentPath, e.name);
    const own = path.relative(root, file).split(path.sep)[0]!;
    const src = await readFile(file, "utf8");
    // 1. 任何保留到运行时的跨插件相对 import（含动态 import()、值 import / export）一律禁止
    for (const imp of transpiler.scanImports(src)) {
      const spec = imp.path;
      if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
      if (spec.endsWith("package.json")) continue;
      const rel = path.relative(root, path.resolve(path.dirname(file), spec)).split(path.sep);
      if (rel[0] !== own) bad.push(`${path.relative(root, file)}: ${spec} (runtime import)`);
    }
    // 2. 连 type-only 的跨插件相对 import 也只能指向对方的 types.ts，不能碰对方的内部文件
    for (const m of src.matchAll(/(?:from|import\()\s*(["'])(\.\.?\/[^"']*)\1/g)) {
      const spec = m[2]!;
      if (spec.endsWith("package.json")) continue;
      const rel = path.relative(root, path.resolve(path.dirname(file), spec)).split(path.sep);
      if (rel[0] === own) continue;
      const isPluginTypes = rel.length === 2 && rel[0] !== ".." && rel[1] === "types.ts";
      if (!isPluginTypes) bad.push(`${path.relative(root, file)}: ${spec}`);
    }
  }
  expect(bad).toEqual([]);
});

test("plugins/*/types.ts are types-only and never reference non-exported internal files", async () => {
  const root = path.resolve(import.meta.dir, "../plugins");
  const bad: string[] = [];
  for (const e of await readdir(root, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const file = path.join(root, e.name, "types.ts");
    let src: string;
    try {
      src = await readFile(file, "utf8");
    } catch {
      continue;
    }
    const out = transpiler.transformSync(src).trim();
    if (out !== "" && out !== "export {};") {
      bad.push(`${e.name}/types.ts emits runtime code: ${out.slice(0, 120)}`);
    }
    for (const m of src.matchAll(/(?:from|import\()\s*(["'])(\.\.?\/[^"']*)\1/g)) {
      const spec = m[2]!;
      const rel = path.relative(root, path.resolve(path.dirname(file), spec)).split(path.sep);
      const isPluginTypes = rel.length === 2 && rel[0] !== ".." && rel[1] === "types.ts";
      if (!isPluginTypes) bad.push(`${e.name}/types.ts references internal file ${spec}`);
    }
  }
  expect(bad).toEqual([]);
});

test("bundled plugins and webui do not import deprecated @uncarved/jade-api subpaths", async () => {
  const pluginsRoot = path.resolve(import.meta.dir, "../plugins");
  const webuiRoot = path.resolve(import.meta.dir, "../webui/src");
  const bad: string[] = [];
  for (const e of await readdir(pluginsRoot, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || !e.name.endsWith(".ts")) continue;
    const file = path.join(e.parentPath, e.name);
    for (const m of (await readFile(file, "utf8")).matchAll(/(?:from|import\()\s*(["'])(@uncarved\/jade-api\/(?:services|usage|diff|frontend))\1/g)) {
      bad.push(`plugins/${path.relative(pluginsRoot, file)}: ${m[2]}`);
    }
  }
  for (const e of await readdir(webuiRoot, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || (!e.name.endsWith(".ts") && !e.name.endsWith(".tsx"))) continue;
    const file = path.join(e.parentPath, e.name);
    for (const m of (await readFile(file, "utf8")).matchAll(/(?:from|import\()\s*(["'])(@uncarved\/jade-api\/(?:services|usage|diff|frontend))\1/g)) {
      bad.push(`webui/src/${path.relative(webuiRoot, file)}: ${m[2]}`);
    }
  }
  expect(bad).toEqual([]);
});

test("the core imports nothing from bundled plugins", async () => {
  const root = path.resolve(import.meta.dir, "../src");
  const bad: string[] = [];
  for (const e of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || !e.name.endsWith(".ts")) continue;
    const file = path.join(e.parentPath, e.name);
    for (const m of (await readFile(file, "utf8")).matchAll(/(?:from|import\()\s*(["'])((?:\.\.\/)+plugins\/[^"']*)\1/g)) {
      bad.push(`src/${path.relative(root, file)}: ${m[2]}`);
    }
  }
  expect(bad).toEqual([]);
});

// 界面只负责画，不知道有哪些功能（decoupling.md 4.2）：连插件的类型也不 import，协议里的形状自己写一份
test("the web interface imports nothing from bundled plugins", async () => {
  const root = path.resolve(import.meta.dir, "../webui/src");
  const bad: string[] = [];
  for (const e of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || !/\.tsx?$/.test(e.name)) continue;
    const file = path.join(e.parentPath, e.name);
    for (const m of (await readFile(file, "utf8")).matchAll(/(?:from|import\()\s*(["'])((?:\.\.\/)+plugins\/[^"']*|@uncarved\/jade\/plugins\/[^"']*)\1/g)) {
      bad.push(`webui/src/${path.relative(root, file).replaceAll("\\", "/")}: ${m[2]}`);
    }
  }
  expect(bad).toEqual([]);
});

/**
 * 不 import 也能耦合：按别家插件的 id 判断、认它的事件名、自己去读会话日志的文件。换掉那个插件或日志存储时不报错，只是悄悄不对。
 * 要认的是消息的用途时用 purposeOf，要读日志时用 jade@1 的 logs、history。下面是已有的，新的不要加，去掉了一处就从这里删掉
 */
const KNOWN_IDS: Record<string, string[]> = {
  // 日志里别家记的事件：对话压缩过（缓存为什么没命中）、撤回了的消息
  "cost/cache.ts": ["jade/compact"],
  "sessions/index.ts": ["jade/withdraw"],
  // 试插件用的临时 jade 的配置；给用户看的帮助
  "create/try.ts": ["jade/approval"],
  "serve/index.ts": ["jade/approval"],
};
const KNOWN_LOG_PATHS = ["undo/index.ts"];

test("bundled plugins do not name other plugins or find session logs by path", async () => {
  const root = path.resolve(import.meta.dir, "../plugins");
  const ids: Record<string, string[]> = {};
  const logs: string[] = [];
  for (const e of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || !e.name.endsWith(".ts")) continue;
    const file = path.relative(root, path.join(e.parentPath, e.name)).replaceAll("\\", "/");
    const own = `jade/${file.split("/")[0]}`;
    // 转成 js：注释和 type-only import 都没了，剩下的才是代码
    const js = transpiler.transformSync(await readFile(path.join(root, file), "utf8"));
    const named = new Set([...js.matchAll(/["'`]jade\/[a-z][a-z-]*/g)].map((m) => m[0].slice(1)).filter((id) => id !== own && id !== "jade/core"));
    if (named.size) ids[file] = [...named].sort();
    if (/\.join\([^()]*["'`]sessions["'`]/.test(js)) logs.push(file);
  }
  expect(ids).toEqual(KNOWN_IDS);
  expect(logs.sort()).toEqual(KNOWN_LOG_PATHS);
});

test("the API version the core checks plugins against is the version of @uncarved/jade-api", async () => {
  const pkg = JSON.parse(await readFile(path.resolve(import.meta.dir, "../../../packages/jade-api/package.json"), "utf8"));
  expect(pkg.version).toBe(API_VERSION);
});
