// 发现插件、读取并校验 plugin.json：不执行插件代码（原则 4）。

import { realpath, readdir, readFile, readlink, stat } from "node:fs/promises";
import path from "node:path";
import type { ClientPageManifest, ConfigKey, Manifest, PluginActivation, PluginLayer, PluginSource } from "./api.ts";

export interface LayerRoot {
  layer: PluginLayer;
  /** 这个目录下的每个子目录是一个插件 */
  root: string;
}

/** 读不出清单的插件目录 */
export interface BrokenSource {
  dir: string;
  layer: PluginLayer;
  error: string;
}

const SERVICE = /^[a-z0-9][\w.\-/]*@\d+$/i;
/**
 * 核心自己的身份（调用方 id、交给内核的插件 id，例如 jade/core、子会话的 jade/core/delegation），插件不能用。
 * jade/core/ 下面整个留给核心：以后加的核心插件不会和已经装上的插件撞名。不分大小写（ID 也不分）
 */
function reservedId(id: string): boolean {
  const lower = id.toLowerCase();
  return lower === "jade" || lower === "jade/core" || lower.startsWith("jade/core/");
}
const ID = /^[a-z0-9][\w.\-]*(\/[a-z0-9][\w.\-]*)*$/i;

/** 插件 id 的形状；救援 CLI 用它拒绝带路径分隔符或 .. 的 id */
export function isPluginId(value: string): boolean {
  return ID.test(value);
}

/**
 * --link 装的插件，链接指向的目录被删了（例如源码仓库里挪走了）：说清楚是链接坏了，并给出删掉它的命令。
 * 不是这种情况时返回 undefined
 */
async function danglingLink(dir: string, name: string, layer: PluginLayer, err: Error): Promise<string | undefined> {
  if ((err as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  const target = await readlink(dir).catch(() => undefined);
  if (target === undefined) return undefined;
  // Windows 的 junction 读出来带 \\?\ 前缀和结尾的分隔符
  const shown = path.resolve(path.dirname(dir), target.replace(/^\\\\\?\\/, ""));
  // 目录名是 id 里的 / 换成 __（install.ts 的 installDir）
  const id = name.replaceAll("__", "/");
  return `a link to ${shown}, which no longer exists; run "jade plugins remove ${id}${layer === "project" ? " --project" : ""}"`;
}

/** 读一个插件目录的清单；link 是符号链接（--link 装的），指向的不是目录时返回 undefined */
async function readSource(layer: PluginLayer, root: string, name: string, link: boolean): Promise<PluginSource | BrokenSource | undefined> {
  const dir = path.resolve(root, name);
  if (link) {
    const info = await stat(dir).catch((e: unknown) => e as Error);
    if (info instanceof Error) return { dir, layer, error: (await danglingLink(dir, name, layer, info)) ?? `not a readable directory: ${info.message}` };
    if (!info.isDirectory()) return undefined;
  }
  try {
    const raw: unknown = JSON.parse(await readFile(path.join(dir, "plugin.json"), "utf8"));
    return { manifest: parseManifest(raw), dir, layer };
  } catch (e) {
    return { dir, layer, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 按层级顺序发现插件；层级内按目录名排序，结果稳定 */
export async function discover(roots: LayerRoot[]): Promise<{ sources: PluginSource[]; broken: BrokenSource[] }> {
  const sources: PluginSource[] = [];
  const broken: BrokenSource[] = [];
  const seen = new Set<string>();
  for (const { layer, root } of roots) {
    // 在主目录里打开 jade 时，项目层（<目录>/.jade/plugins）就是用户层的目录：只算前面的那一层，不把每个插件再列一遍
    const real = await realpath(root).catch(() => undefined);
    if (real === undefined) continue; // 层级目录不存在：没有插件
    if (seen.has(real)) continue;
    seen.add(real);
    let names: string[];
    const links = new Set<string>();
    try {
      const entries = await readdir(root, { withFileTypes: true });
      // . 开头的是安装时的临时目录（.staging-*、.old-*），不是插件。
      // --link 装的是符号链接/junction，Dirent 里不算目录，用 stat 跟过去再判断。
      names = entries.filter((e) => !e.name.startsWith(".") && (e.isDirectory() || e.isSymbolicLink())).map((e) => e.name).sort();
      for (const e of entries) if (!e.isDirectory()) links.add(e.name);
    } catch {
      continue; // 层级目录不存在：没有插件
    }
    // 几十个小文件一起读，结果仍按目录名的顺序放
    const found = await Promise.all(names.map((name) => readSource(layer, root, name, links.has(name))));
    for (const f of found) {
      if (f && "error" in f) broken.push(f);
      else if (f) sources.push(f);
    }
  }
  return { sources, broken };
}

/** 校验清单的形状，出错时抛出说明哪个字段不对的错误 */
export function parseManifest(raw: unknown): Manifest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("plugin.json: expected an object");
  const m = raw as Record<string, unknown>;
  const str = (k: string) => {
    if (typeof m[k] !== "string" || m[k] === "") throw new Error(`plugin.json: "${k}" must be a non-empty string`);
    return m[k] as string;
  };
  const services = (k: string) => {
    const v = m[k];
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.some((s) => typeof s !== "string" || !SERVICE.test(s))) {
      throw new Error(`plugin.json: "${k}" must be a list of services like "commands@1"`);
    }
    return v as string[];
  };
  const id = str("id");
  if (!ID.test(id)) throw new Error(`plugin.json: invalid id "${id}"`);
  if (reservedId(id)) throw new Error(`plugin.json: id "${id}" is reserved for the core`);
  const manifest: Manifest = { id, version: str("version"), api: str("api") };
  if (parseCaret(manifest.api) === undefined) throw new Error(`plugin.json: "api" must be a ^ range like "^2", got "${manifest.api}"`);

  if ((m.entry === undefined) === (m.runtime === undefined)) throw new Error(`plugin.json: exactly one of "entry" and "runtime" is required`);
  if (m.entry !== undefined) manifest.entry = str("entry");
  if (m.runtime !== undefined) {
    const r = m.runtime as Record<string, unknown> | null;
    if (typeof r !== "object" || r === null || typeof r.command !== "string" || (r.args !== undefined && !(Array.isArray(r.args) && r.args.every((a) => typeof a === "string")))) {
      throw new Error(`plugin.json: "runtime" must be { command: string, args?: string[] }`);
    }
    manifest.runtime = { command: r.command, ...(r.args ? { args: r.args as string[] } : {}) };
  }
  if (m.client !== undefined) manifest.client = str("client");
  if (m.clientPages !== undefined) {
    if (!Array.isArray(m.clientPages)) throw new Error(`plugin.json: "clientPages" must be a list of page descriptors`);
    const pages: ClientPageManifest[] = [];
    for (const rawPage of m.clientPages) {
      if (typeof rawPage !== "object" || rawPage === null || Array.isArray(rawPage)) {
        throw new Error(`plugin.json: each entry in "clientPages" must be an object`);
      }
      const p = rawPage as Record<string, unknown>;
      if (typeof p.id !== "string" || !p.id.trim()) throw new Error(`plugin.json: "clientPages[].id" must be a non-empty string`);
      if (p.where !== undefined && p.where !== "sidebar" && p.where !== "settings") {
        throw new Error(`plugin.json: "clientPages[].where" must be "sidebar" or "settings"`);
      }
      let title: string | Record<string, string>;
      if (typeof p.title === "string" && p.title.length > 0) {
        title = p.title;
      } else if (typeof p.title === "object" && p.title !== null && !Array.isArray(p.title) && Object.values(p.title).every((v) => typeof v === "string")) {
        title = { ...(p.title as Record<string, string>) };
      } else {
        throw new Error(`plugin.json: "clientPages[].title" must be a string or locale map`);
      }
      if (p.icon !== undefined && typeof p.icon !== "string") throw new Error(`plugin.json: "clientPages[].icon" must be a string`);
      if (p.order !== undefined && (typeof p.order !== "number" || !Number.isFinite(p.order))) {
        throw new Error(`plugin.json: "clientPages[].order" must be a number`);
      }
      if (p.commands !== undefined && (!Array.isArray(p.commands) || p.commands.some((c) => typeof c !== "string" || !c))) {
        throw new Error(`plugin.json: "clientPages[].commands" must be a list of strings`);
      }
      pages.push({
        id: p.id,
        ...(p.where ? { where: p.where } : {}),
        title,
        ...(p.icon ? { icon: p.icon } : {}),
        ...(p.order !== undefined ? { order: p.order } : {}),
        ...(p.commands ? { commands: [...(p.commands as string[])] } : {}),
      });
    }
    manifest.clientPages = pages;
  }

  for (const k of ["provides", "requires", "optional"] as const) {
    const v = services(k);
    if (v) manifest[k] = v;
  }
  if (m.exposes !== undefined) {
    const e = m.exposes as Record<string, unknown> | null;
    if (typeof e !== "object" || e === null || Array.isArray(e)) throw new Error(`plugin.json: "exposes" must be { "<service>": ["method", …] }`);
    const exposes: Record<string, string[]> = {};
    for (const [service, methods] of Object.entries(e)) {
      if (!manifest.provides?.includes(service)) throw new Error(`plugin.json: "exposes" names ${service}, which is not in "provides"`);
      if (!Array.isArray(methods) || methods.some((x) => typeof x !== "string" || !/^[A-Za-z_$][\w$]*$/.test(x) || Object.prototype.hasOwnProperty.call(Object.prototype, x))) {
        throw new Error(`plugin.json: "exposes.${service}" must be a list of method names`);
      }
      exposes[service] = [...(methods as string[])];
    }
    manifest.exposes = exposes;
  }
  if (m.replaces !== undefined) {
    if (!Array.isArray(m.replaces) || m.replaces.some((s) => typeof s !== "string")) throw new Error(`plugin.json: "replaces" must be a list of plugin ids`);
    manifest.replaces = m.replaces as string[];
  }
  if (m.activation !== undefined) {
    if (m.activation !== "eager" && m.activation !== "session" && m.activation !== "on-demand") {
      throw new Error(`plugin.json: "activation" must be "eager", "session", or "on-demand"`);
    }
    manifest.activation = m.activation as PluginActivation;
  }
  if (m.frontend !== undefined) {
    const f = m.frontend as Record<string, unknown> | null;
    if (
      typeof f !== "object" ||
      f === null ||
      typeof f.name !== "string" ||
      (f.default !== undefined && typeof f.default !== "boolean") ||
      (f.flag !== undefined && typeof f.flag !== "string") ||
      (f.sessions !== undefined && typeof f.sessions !== "boolean")
    ) {
      throw new Error(`plugin.json: "frontend" must be { name: string, default?: boolean, flag?: string, sessions?: boolean }`);
    }
    manifest.frontend = {
      name: f.name,
      ...(f.default !== undefined ? { default: f.default as boolean } : {}),
      ...(f.flag !== undefined ? { flag: f.flag as string } : {}),
      ...(f.sessions !== undefined ? { sessions: f.sessions as boolean } : {}),
    };
  }
  if (m.config !== undefined) {
    const c = m.config as Record<string, unknown> | null;
    const bad = (k: string) => new Error(`plugin.json: "config.${k}" must be { default?, description?: string, project?: boolean }`);
    if (typeof c !== "object" || c === null || Array.isArray(c)) throw new Error(`plugin.json: "config" must be an object of keys`);
    manifest.config = {};
    for (const [k, raw] of Object.entries(c)) {
      const v = raw as Record<string, unknown> | null;
      if (typeof v !== "object" || v === null || Array.isArray(v)) throw bad(k);
      if ((v.description !== undefined && typeof v.description !== "string") || (v.project !== undefined && typeof v.project !== "boolean")) throw bad(k);
      manifest.config[k] = { ...v } as ConfigKey;
    }
  }
  return manifest;
}

/** "^1"、"^1.2"、"^0.3.1" → 数字列表；格式不对返回 undefined */
function parseCaret(range: string): number[] | undefined {
  const m = /^\^(\d+)(?:\.(\d+)(?:\.(\d+))?)?$/.exec(range);
  return m ? m.slice(1).filter((x) => x !== undefined).map(Number) : undefined;
}

/** semver 的 ^ 规则，和内核的 satisfiesCaret 一致：第一个非零位（未写出的位不算）不变，且不低于范围本身 */
export function satisfiesCaret(range: string, version: string): boolean {
  const want = parseCaret(range);
  if (!want) return false;
  const have = version.split(".").map(Number);
  const fixed = want.findIndex((x) => x !== 0);
  const last = fixed === -1 ? want.length - 1 : fixed;
  for (let i = 0; i <= last; i++) if (have[i] !== want[i]) return false;
  for (let i = last + 1; i < 3; i++) {
    const h = have[i] ?? 0;
    const w = want[i] ?? 0;
    if (h !== w) return h > w;
  }
  return true;
}
