// 公开接口快照（docs/design/decoupling.md 4.3、第 5 节）：每个发布的包从 package.json 的 exports 入口出发，
// 用 tsc 只输出声明，顺着相对 import 收集用得到的 .d.ts，连同 @uncarved/jade 的 plugins/*/types.ts，写成 api/<包>.api.md。
// 快照提交进仓库：公开接口的任何改动都要连同快照一起改，在 diff 里显式出现（packages/jade-api/test/public-api.test.ts 比对）。
//
//   node scripts/public-api.mjs           生成到临时目录，和 api/ 比，不同就列出来、退出码 1
//   node scripts/public-api.mjs --update  重写 api/

import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT = path.join(repo, "api");

/** 发布的包：目录 → 快照文件名 */
async function packages() {
  const dirs = [...(await readdir(path.join(repo, "packages"))).map((d) => `packages/${d}`), "apps/jade"];
  const out = [];
  for (const dir of dirs) {
    let pkg;
    try {
      pkg = JSON.parse(await readFile(path.join(repo, dir, "package.json"), "utf8"));
    } catch {
      continue;
    }
    if (pkg.private || !pkg.exports) continue;
    out.push({ dir, name: pkg.name, exports: pkg.exports });
  }
  return out;
}

const tsPkg = createRequire(path.join(repo, "package.json")).resolve("typescript/package.json");
const tsc = path.join(path.dirname(tsPkg), JSON.parse(await readFile(tsPkg, "utf8")).bin.tsc);

/** 去掉每次生成都可能不同、或和接口无关的部分 */
const normalize = (text) => text.replace(/\r\n/g, "\n").replace(/^\/\/# sourceMappingURL=.*$/gm, "").trimEnd() + "\n";

/** 从一个 .d.ts 出发，顺着相对 import / export ... from / import("…") 收集；返回 相对路径 → 内容 */
async function reachable(root, entries) {
  const seen = new Map();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.shift();
    const rel = path.relative(root, file).replaceAll("\\", "/");
    if (seen.has(rel)) continue;
    let text;
    try {
      text = await readFile(file, "utf8");
    } catch {
      throw new Error(`${rel}: not emitted (an export points at a file tsc did not produce)`);
    }
    seen.set(rel, normalize(text));
    for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
      const spec = m[1].replace(/\.(m?js|ts)$/, "");
      queue.push(path.resolve(path.dirname(file), `${spec}.d.ts`));
    }
  }
  return seen;
}

// exports 里每个入口的 types（不是 .d.ts 的跳过；带 * 的 plugins/<name>/types 另外收）
function typeEntries(exportsField) {
  const out = [];
  for (const [key, value] of Object.entries(exportsField)) {
    const types = typeof value === "string" ? value : value?.types;
    if (typeof types === "string" && types.endsWith(".d.ts") && !key.includes("*")) out.push({ key, types });
  }
  return out;
}

async function snapshot(pkg, work) {
  const outDir = path.join(work, pkg.name.replaceAll("/", "__"));
  const r = spawnSync(process.execPath, [tsc, "-p", path.join(repo, pkg.dir, "tsconfig.build.json"), "--emitDeclarationOnly", "--customConditions", "bun", "--outDir", outDir, "--sourceMap", "false", "--declarationMap", "false"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`tsc for ${pkg.name} failed:\n${r.stdout}${r.stderr}`);
  const entries = typeEntries(pkg.exports);
  // 带 * 的、声明在 dist 里的入口（@uncarved/jade 的 ./contracts/*）：展开成输出目录里实际有的文件
  for (const [key, value] of Object.entries(pkg.exports)) {
    const types = typeof value === "string" ? value : value?.types;
    if (!key.includes("*") || typeof types !== "string" || !types.startsWith("./dist/")) continue;
    const pattern = types.replace(/^\.\/dist\//, "");
    const dir = path.dirname(pattern);
    let names = [];
    try {
      names = await readdir(path.join(outDir, dir));
    } catch {
      continue;
    }
    const [before, after] = path.basename(pattern).split("*");
    for (const n of names.sort()) {
      if (n.startsWith(before) && n.endsWith(after)) entries.push({ key: key.replace("*", n.slice(before.length, n.length - after.length)), types: `./dist/${dir}/${n}` });
    }
  }
  // dist/x.d.ts → 输出目录里的 x.d.ts（tsconfig.build.json 都是 rootDir src、outDir dist）
  const files = await reachable(outDir, entries.map((e) => path.join(outDir, e.types.replace(/^\.\/dist\//, ""))));
  let md = `# ${pkg.name} 的公开接口\n\n由 \`node scripts/public-api.mjs --update\` 生成，不要手改。入口：${entries.map((e) => `\`${e.key}\``).join("、")}。\n`;
  for (const [rel, text] of [...files].sort(([a], [b]) => a.localeCompare(b))) md += `\n## ${rel}\n\n\`\`\`ts\n${text}\`\`\`\n`;
  // @uncarved/jade/plugins/*/types：插件之间的约定，第三方插件经它拿
  if (Object.keys(pkg.exports).some((k) => k === "./plugins/*/types")) {
    const plugins = path.join(repo, pkg.dir, "plugins");
    for (const name of (await readdir(plugins)).sort()) {
      let text;
      try {
        text = await readFile(path.join(plugins, name, "types.ts"), "utf8");
      } catch {
        continue;
      }
      md += `\n## plugins/${name}/types.ts\n\n\`\`\`ts\n${normalize(text)}\`\`\`\n`;
    }
  }
  // @uncarved/jade/plugins/*/contract：每个内置插件服务的约定一致性检查（build-plugins.ts 生成同名 .d.ts）
  if (Object.keys(pkg.exports).some((k) => k === "./plugins/*/contract")) {
    const plugins = path.join(repo, pkg.dir, "plugins");
    const contracts = [];
    for (const name of (await readdir(plugins)).sort()) {
      try {
        await readFile(path.join(plugins, name, "contract.ts"), "utf8");
        contracts.push(name);
      } catch {
        continue;
      }
    }
    if (contracts.length) {
      md += `\n## plugins/*/contract\n\n每个导出默认函数 \`(service: unknown) => Promise<void>\`：${contracts.map((n) => `\`./plugins/${n}/contract\``).join("、")}。\n`;
    }
  }
  return md;
}

/** 生成全部快照：文件名 → 内容 */
export async function generate() {
  // 不放系统的临时目录：仓库目录在 Windows 上带低完整性标签时（有的沙箱工具会加），从 node_modules 起的 tsc.exe 只能写同样带标签的目录
  const cache = path.join(repo, "node_modules", ".cache");
  await mkdir(cache, { recursive: true });
  const work = await mkdtemp(path.join(cache, "public-api-"));
  try {
    const out = new Map();
    for (const pkg of await packages()) out.set(`${pkg.name.replace(/^@uncarved\//, "")}.api.md`, await snapshot(pkg, work));
    return out;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** 和 api/ 比：返回不同的文件名（多了、少了、内容变了） */
export async function compare(generated) {
  const diff = [];
  let existing = [];
  try {
    existing = (await readdir(OUT)).filter((f) => f.endsWith(".api.md"));
  } catch {
    // 还没有
  }
  for (const f of existing) if (!generated.has(f)) diff.push(`${f} (no longer generated)`);
  for (const [f, text] of generated) {
    let old;
    try {
      old = await readFile(path.join(OUT, f), "utf8");
    } catch {
      diff.push(`${f} (new)`);
      continue;
    }
    if (old.replace(/\r\n/g, "\n") !== text) diff.push(f);
  }
  return diff;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const generated = await generate();
  if (process.argv.includes("--update")) {
    await mkdir(OUT, { recursive: true });
    for (const f of (await readdir(OUT)).filter((f) => f.endsWith(".api.md") && !generated.has(f))) await rm(path.join(OUT, f));
    for (const [f, text] of generated) await writeFile(path.join(OUT, f), text);
    console.log(`wrote ${generated.size} snapshots to api/`);
  } else {
    const diff = await compare(generated);
    if (diff.length) {
      console.error(`public API differs from api/: ${diff.join(", ")}\nIf the change is intended, run: bun run api:update`);
      process.exit(1);
    }
    console.log("public API matches api/");
  }
}
