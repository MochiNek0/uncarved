// 不执行代码的检查：试运行之前先看一遍写插件时常犯、而报错又看不出原因的错。
// 清单的完整校验由核心做（试运行时），这里不重复一遍。

import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import path from "node:path";

export interface Manifest {
  id: string;
  version: string;
  entry?: string;
  runtime?: { command: string; args?: string[] };
  client?: string;
  clientPages?: { id: string }[];
  provides?: string[];
  replaces?: string[];
  config?: Record<string, unknown>;
}

export interface Checked {
  manifest?: Manifest;
  /** 不改就跑不起来 */
  errors: string[];
  /** 现在能跑，装好以后可能出问题 */
  warnings: string[];
}

const MAX_FILES = 200;

/** 保留到运行时的 import（import type、export type 除外） */
export function runtimeImports(src: string): string[] {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const out = new Set<string>();
  for (const m of code.matchAll(/^\s*(?:import|export)\s+(?!type\b)(?:[^;"'()]*?\sfrom\s*)?["']([^"']+)["']/gm)) out.add(m[1]!);
  for (const m of code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.add(m[1]!);
  return [...out];
}

const packageOf = (spec: string) => spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");

/** 目录里的符号链接。它们的内容不在哈希里（treeHash 只记指向哪里）：试过、问过用户之后还能从外面换掉 */
async function links(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (e.name === ".git" || e.name === "node_modules") continue;
      const full = path.join(d, e.name);
      if (e.isSymbolicLink()) out.push(path.relative(dir, full).split(path.sep).join("/"));
      else if (e.isDirectory()) await walk(full);
    }
  };
  await walk(dir);
  return out;
}

async function sources(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (out.length >= MAX_FILES || e.name.startsWith(".") || e.name === "node_modules" || e.name === "skills" || e.name === "test") continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile() && /\.[cm]?[jt]s$/.test(e.name) && !/\.(d|test)\.[cm]?[jt]s$/.test(e.name)) out.push(full);
    }
  };
  await walk(dir);
  return out;
}

export async function checkPlugin(dir: string): Promise<Checked> {
  const errors: string[] = [];
  const warnings: string[] = [];
  let m: Manifest;
  try {
    m = JSON.parse(await readFile(path.join(dir, "plugin.json"), "utf8")) as Manifest;
  } catch (e) {
    return { errors: [`plugin.json: ${(e as NodeJS.ErrnoException).code === "ENOENT" ? `there is none in ${dir}` : e instanceof Error ? e.message : String(e)}`], warnings };
  }
  if (typeof m !== "object" || m === null || typeof m.id !== "string") return { errors: ['plugin.json: needs an "id"'], warnings };
  if (m.id.startsWith("jade/")) errors.push(`plugin.json: ids that start with "jade/" are for the plugins that come with jade; use your own prefix, and "replaces" to take the place of one`);
  if (typeof m.entry === "string" && !existsSync(path.join(dir, m.entry))) errors.push(`plugin.json: entry ${m.entry} does not exist`);
  if (typeof m.client === "string") {
    if (!/\.m?js$/.test(m.client)) errors.push(`plugin.json: client ${m.client} must be a .js file: the browser loads it as it is, without compiling`);
    else if (!existsSync(path.join(dir, m.client))) errors.push(`plugin.json: client ${m.client} does not exist`);
  }

  for (const l of await links(dir)) errors.push(`${l} is a symbolic link; a plugin has to contain its files itself, so copy the target there`);

  let deps: Record<string, string> = {};
  try {
    deps = (JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")) as { dependencies?: Record<string, string> }).dependencies ?? {};
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") errors.push(`package.json: ${e instanceof Error ? e.message : String(e)}`);
  }
  const client = typeof m.client === "string" ? path.resolve(dir, m.client) : undefined;
  for (const file of m.entry || client ? await sources(dir) : []) {
    const name = path.relative(dir, file).split(path.sep).join("/");
    const src = await readFile(file, "utf8");
    if (/\.[cm]?ts$/.test(file) && /^\s*(?:export\s+)?(?:const\s+)?(?:enum|namespace)\s+\w+\s*\{/m.test(src)) errors.push(`${name}: enum and namespace do not work here (types are only stripped, not compiled); use a union type or an object`);
    for (const spec of runtimeImports(src)) {
      if (file === client) {
        if (!/^(\.|\/|https?:|data:)/.test(spec)) errors.push(`${name}: a browser cannot import ${JSON.stringify(spec)}; bundle it into the client file, or do without it`);
        continue;
      }
      if (spec.startsWith(".")) {
        if (!existsSync(path.resolve(path.dirname(file), spec))) errors.push(`${name}: ${spec} does not exist (write the file extension, for example ./store.ts)`);
        continue;
      }
      if (isBuiltin(spec) || path.isAbsolute(spec) || spec.startsWith("file:")) continue;
      const pkg = packageOf(spec);
      if (pkg === "@uncarved/jade") errors.push(`${name}: ${spec} can only be used with "import type"; at run time take everything from ctx`);
      else if (!deps[pkg]) warnings.push(`${name}: ${pkg} is not in the dependencies of package.json, so it will be missing once the plugin is installed`);
      else if (!existsSync(path.join(dir, "node_modules", pkg))) errors.push(`${name}: ${pkg} is not installed; run npm install in ${dir}`);
    }
  }
  return { manifest: m, errors, warnings };
}
