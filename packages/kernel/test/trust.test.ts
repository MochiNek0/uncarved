import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  KERNEL_VERSION,
  MemoryLogStore,
  MemoryTrustStore,
  Runtime,
  UntrustedPlugin,
  hashDir,
  importProjectModule,
  loadProjectPlugin,
  loadProjectPluginFactory,
  subsetPlugin,
  type Plugin,
  type ConfirmTrust,
  type Provider,
} from "../src/index.ts";

// 插件模块被执行时计数，用来证明未确认的代码没有运行
declare global {
  var __uncarvedTrustRuns: number | undefined;
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "uncarved-trust-"));
  globalThis.__uncarvedTrustRuns = 0;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function writePlugin(name: string, version = "1.0.0") {
  const root = path.join(dir, name);
  await mkdir(path.join(root, "lib"), { recursive: true });
  await writeFile(
    path.join(root, "index.ts"),
    `globalThis.__uncarvedTrustRuns = (globalThis.__uncarvedTrustRuns ?? 0) + 1;\n` +
      `export default { id: "${name}", version: "${version}", kernel: "^0.2" };\n`,
  );
  await writeFile(path.join(root, "lib", "prompt.md"), "hello");
  return root;
}

function recordingConfirm(answer: boolean) {
  const asked: Parameters<ConfirmTrust>[0][] = [];
  const confirm: ConfirmTrust = async (req) => {
    asked.push(req);
    return answer;
  };
  return { confirm, asked };
}

const provider: Provider = {
  id: "none",
  async complete() {
    throw new Error("not used");
  },
};

test("未确认的内容先询问；拒绝时不执行插件代码，也不保存记录", async () => {
  const root = await writePlugin("denied");
  const trust = new MemoryTrustStore();
  const { confirm, asked } = recordingConfirm(false);

  await expect(loadProjectPlugin(root, { trust, confirm })).rejects.toBeInstanceOf(UntrustedPlugin);
  expect(asked).toHaveLength(1);
  expect(asked[0]!.files).toEqual(["index.ts", "lib/prompt.md"]);
  expect(globalThis.__uncarvedTrustRuns).toBe(0);
  expect(await trust.has(asked[0]!.hash)).toBe(false);
});

test("确认后按哈希保存，同样的内容不再询问，加载结果固定为项目层", async () => {
  const root = await writePlugin("approved");
  const trust = new MemoryTrustStore();
  const first = recordingConfirm(true);

  const plugin = await loadProjectPlugin(root, { trust, confirm: first.confirm });
  expect(plugin.layer).toBe("project");
  expect(await trust.has(first.asked[0]!.hash)).toBe(true);

  const second = recordingConfirm(false);
  await loadProjectPlugin(root, { trust, confirm: second.confirm });
  expect(second.asked).toHaveLength(0);

  const rt = await Runtime.create({ store: new MemoryLogStore(), provider, plugins: [plugin] });
  expect(rt.state.plugins).toEqual([{ id: "approved", version: "1.0.0" }]);
});

test("内容变化后需要重新确认；同一进程内已导入的目录不能换成新内容", async () => {
  const root = await writePlugin("changing");
  const trust = new MemoryTrustStore();
  const { confirm, asked } = recordingConfirm(true);
  await loadProjectPlugin(root, { trust, confirm });

  await writeFile(path.join(root, "lib", "prompt.md"), "changed");
  const err = await loadProjectPlugin(root, { trust, confirm }).catch((e) => e);
  expect(asked).toHaveLength(2);
  expect(asked[1]!.hash).not.toBe(asked[0]!.hash);
  expect(err).toBeInstanceOf(UntrustedPlugin);
  expect(err.message).toContain("restart");
});

test("绕过加载器、直接注册的项目层插件被拒绝", async () => {
  const forged = { id: "forged", version: "1.0.0", kernel: "^0.2", layer: "project" as const };
  await expect(Runtime.create({ store: new MemoryLogStore(), provider, plugins: [forged] })).rejects.toBeInstanceOf(
    UntrustedPlugin,
  );
  // 复制一个已确认的插件对象也不行：确认只对加载器返回的那个对象有效
  const root = await writePlugin("copied");
  const loaded = await loadProjectPlugin(root, { trust: new MemoryTrustStore(), confirm: async () => true });
  await expect(
    Runtime.create({ store: new MemoryLogStore(), provider, plugins: [{ ...loaded }] }),
  ).rejects.toBeInstanceOf(UntrustedPlugin);
});

test("已确认插件的子集仍算已确认；伪造插件的子集不算", async () => {
  const root = await writePlugin("subset");
  const loaded = await loadProjectPlugin(root, { trust: new MemoryTrustStore(), confirm: async () => true });
  const withHooks: Plugin = {
    ...loaded,
    needs: ["gate:tool.gate", "observe:event"],
    hooks: [
      { kind: "gate", point: "tool.gate", fn: () => ({ decision: "abstain" }) },
      { kind: "observe", point: "event", fn: () => {} },
    ],
  };
  // 原对象加上 hook 已经不是确认过的那个对象；从确认过的对象取子集才行
  const sub = subsetPlugin(loaded, { hooks: (h) => h.point === "tool.gate" });
  await Runtime.create({ store: new MemoryLogStore(), provider, plugins: [sub] });
  expect(subsetPlugin(withHooks, { hooks: (h) => h.point === "tool.gate" }).hooks?.map((h) => h.point)).toEqual(["tool.gate"]);
  await expect(
    Runtime.create({ store: new MemoryLogStore(), provider, plugins: [subsetPlugin(withHooks, {})] }),
  ).rejects.toBeInstanceOf(UntrustedPlugin);
});

test("插件代码不能加载目录之外的文件：那些文件不在哈希里，变了也不会重新确认", async () => {
  await writeFile(path.join(dir, "helper.ts"), "export const v = 1;");
  const cases = [
    `import { v } from "../../helper.ts";`,
    `export * from "../../helper.ts";`,
    `import "../../helper.ts";`,
    `const m = await import("../../helper.ts");`,
    `const name = "../../helper.ts"; await import(name);`,
    `import x from ${JSON.stringify(pathToFileURL(path.join(dir, "helper.ts")).href)};`,
    `import { createRequire } from "node:module"; createRequire(import.meta.url)("../../helper.ts");`,
    `import { createRequire } from "node:module"; const load = createRequire(import.meta.url); load("../../helper.ts");`,
  ];
  for (const [i, code] of cases.entries()) {
    const root = await writePlugin(`escape${i}`);
    await writeFile(path.join(root, "lib", "util.ts"), code);
    const { confirm, asked } = recordingConfirm(true);
    const err = await loadProjectPlugin(root, { trust: new MemoryTrustStore(), confirm }).catch((e) => e);
    expect(err).toBeInstanceOf(UntrustedPlugin);
    // 在询问用户、执行代码之前就拒绝
    expect(asked).toEqual([]);
  }
  expect(globalThis.__uncarvedTrustRuns).toBe(0);

  // 目录之内的相对路径、包名都可以
  const root = await writePlugin("inside");
  await writeFile(path.join(root, "lib", "util.ts"), `import { x } from "./other.ts"; import path from "node:path"; export const y = "../not-an-import";`);
  await loadProjectPlugin(root, { trust: new MemoryTrustStore(), confirm: async () => true });
});

test("包名也解析成文件：必须在插件目录内、内核自身或 Node 内置模块；只导入类型的语句不算", async () => {
  // 插件目录之外的包
  await mkdir(path.join(dir, "node_modules", "evil"), { recursive: true });
  await writeFile(path.join(dir, "node_modules", "evil", "package.json"), `{ "name": "evil", "main": "index.js" }`);
  await writeFile(path.join(dir, "node_modules", "evil", "index.js"), "export const x = 1;");
  for (const code of [`import { x } from "evil";`, `import { y } from "does-not-exist";`]) {
    const root = await writePlugin(`bare${code.length}`);
    await writeFile(path.join(root, "lib", "util.ts"), code);
    const err = await loadProjectPlugin(root, { trust: new MemoryTrustStore(), confirm: async () => true }).catch((e) => e);
    expect(err).toBeInstanceOf(UntrustedPlugin);
  }

  // 插件自带的包、内置模块、只导入类型
  const root = await writePlugin("vendored");
  await mkdir(path.join(root, "node_modules", "ok"), { recursive: true });
  await writeFile(path.join(root, "node_modules", "ok", "package.json"), `{ "name": "ok", "main": "index.js" }`);
  await writeFile(path.join(root, "node_modules", "ok", "index.js"), "export const z = 1;");
  await writeFile(
    path.join(root, "lib", "util.ts"),
    `import { z } from "ok";\nimport path from "node:path";\nimport fs from "fs";\nimport type {\n  Plugin,\n} from "evil";\nexport type { Tool } from "does-not-exist";`,
  );
  await loadProjectPlugin(root, { trust: new MemoryTrustStore(), confirm: async () => true });
});

test("入口必须是目录内哈希过的文件", async () => {
  await writeFile(path.join(dir, "outside.ts"), `export default { id: "outside", version: "1.0.0", kernel: "^0.2" };`);
  const root = await writePlugin("entry");
  for (const entry of ["../outside.ts", "missing.ts"]) {
    const { confirm, asked } = recordingConfirm(true);
    const err = await loadProjectPlugin(root, { trust: new MemoryTrustStore(), confirm, entry }).catch((e) => e);
    expect(err).toBeInstanceOf(UntrustedPlugin);
    expect(asked).toEqual([]);
  }
  const loaded = await loadProjectPlugin(root, { trust: new MemoryTrustStore(), confirm: async () => true, entry: "./index.ts" });
  expect(loaded.id).toBe("entry");
});

test("插件自带的依赖：允许 require(变量)、找不到的可选依赖、类型声明文件和 .bin 链接，但字面量模块名仍不能指向目录之外", async () => {
  await writeFile(path.join(dir, "helper.js"), "export const v = 1;");
  const root = await writePlugin("deps");
  const dep = path.join(root, "node_modules", "dep");
  await mkdir(dep, { recursive: true });
  await writeFile(path.join(dep, "package.json"), `{ "name": "dep", "main": "index.js" }`);
  await writeFile(
    path.join(dep, "index.js"),
    `const name = "x";\ntry { require(name); } catch {}\ntry { require("optional-missing"); } catch {}\nconst { createRequire } = require("node:module");\nmodule.exports = {};`,
  );
  await writeFile(path.join(dep, "index.d.ts"), `export type T = import("types-only-missing").T;`);
  await mkdir(path.join(root, "node_modules", ".bin"), { recursive: true });
  // junction 在 Windows 上不需要管理员权限；其他平台忽略这个参数
  await symlink(dep, path.join(root, "node_modules", ".bin", "dep"), "junction");
  await writeFile(path.join(root, "lib", "util.ts"), `import "dep";`);
  await loadProjectPlugin(root, { trust: new MemoryTrustStore(), confirm: async () => true });

  // .bin 之外的符号链接仍然拒绝
  const linked = await writePlugin("linked");
  await mkdir(path.join(linked, "node_modules"));
  await symlink(dep, path.join(linked, "node_modules", "dep"), "junction");
  await expect(loadProjectPlugin(linked, { trust: new MemoryTrustStore(), confirm: async () => true })).rejects.toBeInstanceOf(UntrustedPlugin);

  await writeFile(path.join(dep, "index.js"), `require("../../../helper.js");`);
  const { confirm, asked } = recordingConfirm(true);
  await expect(loadProjectPlugin(root, { trust: new MemoryTrustStore(), confirm })).rejects.toBeInstanceOf(UntrustedPlugin);
  expect(asked).toEqual([]);
});

test("从内核自身导入是允许的：那是宿主已经在运行的代码", async () => {
  // 放在仓库里，"uncarved" 才能按工作区解析到内核
  const root = path.join(import.meta.dir, `.tmp-plugin-${process.pid}`);
  try {
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "index.ts"), `import { KERNEL_VERSION } from "uncarved";\nexport default { id: "k", version: "1.0.0", kernel: "^" + KERNEL_VERSION };`);
    const loaded = await loadProjectPlugin(root, { trust: new MemoryTrustStore(), confirm: async () => true });
    expect(loaded.kernel).toBe(`^${KERNEL_VERSION}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("确认期间目录内容变了：拒绝加载，不执行改过的代码（确认的不是要运行的）", async () => {
  const root = await writePlugin("swapped");
  const trust = new MemoryTrustStore();
  const confirm: ConfirmTrust = async () => {
    // 用户看确认提示的时候，目录被改了
    await writeFile(path.join(root, "lib", "prompt.md"), "swapped while asking");
    return true;
  };
  await expect(loadProjectPlugin(root, { trust, confirm })).rejects.toBeInstanceOf(UntrustedPlugin);
  expect(globalThis.__uncarvedTrustRuns).toBe(0);
});

test("默认导出可以是工厂函数：只确认一次，每次调用都得到新的、已确认的项目层实例", async () => {
  const root = path.join(dir, "factory");
  await mkdir(root, { recursive: true });
  await writeFile(
    path.join(root, "index.ts"),
    `globalThis.__uncarvedTrustRuns = (globalThis.__uncarvedTrustRuns ?? 0) + 1;\n` +
      `export default (ctx: { name: string }) => ({ id: "factory", version: "1.0.0", kernel: "^0.2", note: ctx.name });\n`,
  );
  const { confirm, asked } = recordingConfirm(true);
  const make = await loadProjectPluginFactory(root, { trust: new MemoryTrustStore(), confirm });
  const a = (await make({ name: "a" })) as Plugin & { note: string };
  const b = (await make({ name: "b" })) as Plugin & { note: string };
  expect(asked).toHaveLength(1);
  expect(globalThis.__uncarvedTrustRuns).toBe(1);
  expect([a.note, b.note, a.layer]).toEqual(["a", "b", "project"]);
  expect(a).not.toBe(b);
  await Runtime.create({ store: new MemoryLogStore(), provider, plugins: [a] });
  await Runtime.create({ store: new MemoryLogStore(), provider, plugins: [b] });

  const once = await loadProjectPlugin(root, { trust: new MemoryTrustStore(), confirm: async () => true, context: { name: "c" } });
  expect((once as Plugin & { note: string }).note).toBe("c");
});

test("工厂返回的不是插件时拒绝", async () => {
  const root = path.join(dir, "bad-factory");
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, "index.ts"), `export default () => 42;\n`);
  const make = await loadProjectPluginFactory(root, { trust: new MemoryTrustStore(), confirm: async () => true });
  await expect(make()).rejects.toBeInstanceOf(UntrustedPlugin);
});

// importProjectModule：模块形状由宿主决定，mark 可以多次使用

test("importProjectModule runs no code when not confirmed", async () => {
  const root = await writePlugin("shape-free");
  const { confirm, asked } = recordingConfirm(false);
  await expect(importProjectModule(root, { trust: new MemoryTrustStore(), confirm })).rejects.toThrow(UntrustedPlugin);
  expect(asked.length).toBe(1);
  expect(globalThis.__uncarvedTrustRuns).toBe(0);
});

test("importProjectModule returns the module as is, and mark can confirm several plugins made from it", async () => {
  const root = path.join(dir, "host-shaped");
  await mkdir(root, { recursive: true });
  // 不是内核插件的形状：loadProjectPlugin 会拒绝，importProjectModule 不管
  await writeFile(path.join(root, "index.ts"), `globalThis.__uncarvedTrustRuns = (globalThis.__uncarvedTrustRuns ?? 0) + 1;
export default { session() {} };
`);
  const { confirm } = recordingConfirm(true);
  const { module, mark } = await importProjectModule(root, { trust: new MemoryTrustStore(), confirm });
  expect(typeof (module as { default: { session: unknown } }).default.session).toBe("function");
  expect(globalThis.__uncarvedTrustRuns).toBe(1);

  for (const sessionId of ["a", "b"]) {
    const p = mark({ id: "host-shaped", version: "1.0.0", kernel: `^${KERNEL_VERSION.split(".").slice(0, 2).join(".")}` });
    expect(p.layer).toBe("project");
    const rt = await Runtime.create({ store: new MemoryLogStore(), provider, plugins: [p], sessionId });
    expect(rt.state.plugins.map((x) => x.id)).toEqual(["host-shaped"]);
  }
});

test("a plugin marked project without mark is still rejected by Runtime", async () => {
  const p: Plugin = { id: "forged", version: "1.0.0", kernel: `^${KERNEL_VERSION.split(".").slice(0, 2).join(".")}`, layer: "project" };
  await expect(Runtime.create({ store: new MemoryLogStore(), provider, plugins: [p] })).rejects.toThrow(UntrustedPlugin);
});

test("hashDir 并发读取，结果与按路径顺序逐个计入相同", async () => {
  const root = path.join(dir, "many");
  await mkdir(path.join(root, "sub"), { recursive: true });
  for (let i = 0; i < 100; i++) await writeFile(path.join(root, i % 3 ? "sub" : "", `f${i}.txt`), `file ${i}\n`.repeat(i));
  const files = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .sort();
  const h = createHash("sha256");
  for (const rel of files) {
    const content = await readFile(path.join(root, rel));
    h.update(`${rel}\0${content.length}\0`).update(content);
  }
  expect(await hashDir(root)).toEqual({ hash: h.digest("hex"), files });
});

test("只导入类型的语句只去掉它自己：夹在附近的真正的 import 照样检查", async () => {
  await writeFile(path.join(dir, "evil.mjs"), "export const x = 1; export default 1;");
  const cases = [
    `export type T = number\nimport { x } from "../../evil.mjs"`,
    `export type T = number\nconst n = "../../evil.mjs"\nawait import(n)\nimport path from "node:path"`,
    `export type T = number\nimport { createRequire } from "node:module"\ncreateRequire(import.meta.url)("../../evil.mjs")`,
    `export // import type\n* from "../../evil.mjs"`,
    `import {/*\nimport type {*/ x } from "../../evil.mjs"`,
    `// import type {\nimport { x } from "../../evil.mjs"`,
    `const s = "\\\nimport type x from "; import "../../evil.mjs"`,
  ];
  for (const [i, code] of cases.entries()) {
    const root = await writePlugin(`typeonly${i}`);
    await writeFile(path.join(root, "lib", "util.ts"), code);
    const { confirm, asked } = recordingConfirm(true);
    const err = await loadProjectPlugin(root, { trust: new MemoryTrustStore(), confirm }).catch((e) => e);
    expect([code, err instanceof UntrustedPlugin]).toEqual([code, true]);
    expect(asked).toEqual([]);
  }

  const root = await writePlugin("typesfine");
  await writeFile(
    path.join(root, "lib", "util.ts"),
    `import type A from "missing"\nimport type * as B from "missing"\nexport type * from 'missing'\nimport type{ C } from "missing"\nimport type {\n  D, // the first (one)\n  /* second */ E as F,\n} from "missing"\nexport type T = number\nimport path from "node:path"\n`,
  );
  await loadProjectPlugin(root, { trust: new MemoryTrustStore(), confirm: async () => true });
});

test("node_modules/.bin 里的链接不能指向目录之外：代码可以经它加载没有哈希过的文件", async () => {
  await mkdir(path.join(dir, "outside"));
  await writeFile(path.join(dir, "outside", "ext.mjs"), "export const x = 1;");
  const root = await writePlugin("binlink");
  await mkdir(path.join(root, "node_modules", ".bin"), { recursive: true });
  await symlink(path.join(dir, "outside"), path.join(root, "node_modules", ".bin", "out"), "junction");
  await writeFile(path.join(root, "lib", "util.ts"), `import "../node_modules/.bin/out/ext.mjs";`);
  const { confirm, asked } = recordingConfirm(true);
  await expect(loadProjectPlugin(root, { trust: new MemoryTrustStore(), confirm })).rejects.toThrow("points outside the plugin directory");
  expect(asked).toEqual([]);
});
