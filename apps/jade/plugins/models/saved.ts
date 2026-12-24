// 保存过的模型：$JADE_HOME/models.json。同一个服务（类型、地址、密钥都相同）只存一份，下面是在它上面用过的模型，
// 每个模型带自己的设置（输出上限、思考力度、上下文窗口、openai-compat 的额外请求参数等）。.env 里始终是当前用的那一个，这里记着用过的全部，
// /model 可以切回去。

import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { readPrice, type ModelPrice } from "./price.ts";

export type Env = Record<string, string | undefined>;

/** 每个模型自己的设置：切换模型时一起换掉 */
export const MODEL_SETTINGS = ["JADE_MAX_TOKENS", "JADE_EFFORT", "JADE_CONTEXT_WINDOW", "JADE_RPM", "JADE_VISION", "JADE_PDF", "JADE_VIDEO", "JADE_FALLBACKS", "JADE_THINKING", "JADE_TOOL_IMAGES", "OPENAI_COMPAT_EXTRA_BODY"];

export interface SavedModel {
  name: string;
  /** 这个模型自己的设置变量 */
  settings: Record<string, string>;
  /** 用户填的单价（jade/cost 经 models@1.price 用） */
  price?: ModelPrice;
}

export interface SavedService {
  /** 用户给服务起的名字，/model 里按它分组；没有时显示地址的主机名 */
  name?: string;
  /** 服务的变量：JADE_PROVIDER、地址、密钥等 */
  env: Record<string, string>;
  /** 最近用过的在前 */
  models: SavedModel[];
}

const strings = (v: unknown): Record<string, string> =>
  typeof v === "object" && v !== null ? (Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string")) as Record<string, string>) : {};

/** 只用来看：读不了或格式不对时返回空数组。要改它时用 updateSavedServices，不要把这里读到的写回去 */
export async function readSavedServices(file: string): Promise<SavedService[]> {
  try {
    return parseSavedServices(await readFile(file, "utf8"));
  } catch {
    return [];
  }
}

/** models.json 的内容；格式不对时返回空数组 */
export function parseSavedServices(text: string): SavedService[] {
  try {
    const data = JSON.parse(text) as { services?: unknown };
    if (!Array.isArray(data.services)) return [];
    return data.services.flatMap((raw: unknown) => {
      const s = raw as { name?: unknown; env?: unknown; models?: unknown } | null;
      if (!s || !Array.isArray(s.models)) return [];
      // 以前额外请求参数存在服务上：分给它下面没有自己那份的模型
      const { OPENAI_COMPAT_EXTRA_BODY: extraBody, ...env } = strings(s.env);
      const models = s.models.flatMap((m: unknown) => {
        const name = (m as { name?: unknown } | null)?.name;
        const settings = strings((m as { settings?: unknown }).settings);
        if (extraBody && settings.OPENAI_COMPAT_EXTRA_BODY === undefined) settings.OPENAI_COMPAT_EXTRA_BODY = extraBody;
        const price = readPrice((m as { price?: unknown }).price);
        return typeof name === "string" && name ? [{ name, settings, ...(price ? { price } : {}) }] : [];
      });
      const label = typeof s.name === "string" && s.name.trim() ? { name: s.name.trim() } : {};
      return models.length ? [{ ...label, env, models }] : [];
    });
  } catch {
    return [];
  }
}

/**
 * 在锁里读出保存过的服务交给 fn，fn 直接改这个数组，改了就写回；返回 fn 的返回值，fn 抛错时不写。
 * 文件读不了或者不是这个格式时抛出、不动文件：当成空的写回去，用户保存过的服务和密钥就全没了
 */
export function updateSavedServices<T>(file: string, fn: (services: SavedService[]) => T): Promise<T> {
  return locked(`${file}.lock`, async () => {
    const text = await readText(file);
    if (text !== undefined && !isSavedServices(text)) throw new Error(`${file} is not a valid model list; fix it, or delete it to start over`);
    const services = text === undefined ? [] : parseSavedServices(text);
    const before = JSON.stringify(services);
    const out = fn(services);
    if (JSON.stringify(services) !== before) await writeAtomic(file, JSON.stringify({ services }, null, 2) + "\n");
    return out;
  });
}

function isSavedServices(text: string): boolean {
  try {
    return Array.isArray((JSON.parse(text) as { services?: unknown } | null)?.services);
  } catch {
    return false;
  }
}

/** 锁超过这么久没释放，当作持有它的进程已经不在了（正常只持有几毫秒） */
const STALE_MS = 10_000;
const WAIT_MS = 15_000;

/** 几个 jade 进程（终端、桌面版）会同时改同一个文件：读、改、写在一把锁文件里做，不互相盖掉 */
async function locked<T>(lock: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + WAIT_MS;
  // 释放时只删自己的锁：持有太久被别人当成过期删掉、重新上了锁时，不去删别人的
  const mine = randomBytes(8).toString("hex");
  for (;;) {
    try {
      await writeFile(lock, mine, { flag: "wx" });
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      // Windows 上锁文件正在被删掉时是 EPERM 这几个，不是 EEXIST
      if (code !== "EEXIST" && !(process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code))) throw e;
      if (Date.now() > deadline) throw code === "EEXIST" ? new Error(`${lock} is held by another jade; remove it if no jade is running`) : e;
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > STALE_MS) await rm(lock, { force: true }).catch(() => {});
      else await new Promise((r) => setTimeout(r, 10 + Math.random() * 20));
    }
  }
  try {
    return await fn();
  } finally {
    const owner = await readFile(lock, "utf8").catch(() => undefined);
    if (owner === mine) await rm(lock, { force: true, maxRetries: 5 }).catch(() => {});
  }
}

/** 文件的内容；文件不存在时是 undefined。其他的读取错误照样抛出：当成空的，写回时里面的密钥就没了 */
export async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/**
 * 先写临时文件再改名：别的 jade 进程任何时候读到的都是完整的旧内容或新内容（直接写会先清空文件）。
 * 文件是符号链接时换掉它指向的那个，已有的权限保留；新文件只有自己能读（里面有密钥）
 */
export async function writeAtomic(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const target = await realpath(file).catch(() => file);
  const mode = await stat(target).then((s) => s.mode & 0o777, () => 0o600);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, text, { mode });
    for (let attempt = 1; ; attempt++) {
      try {
        await rename(tmp, target);
        return;
      } catch (e) {
        // Windows 上别的程序（另一个 jade、杀毒软件）正开着这个文件时改不了名，多半等一下就好
        if (!["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
        if (attempt >= 8) break;
        await new Promise((r) => setTimeout(r, 10 * attempt));
      }
    }
    // 一直开着（例如在 Zed 里打开着 .env）：原地写
    await overwrite(target, text);
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

/** 原地写：先写新内容再截短，不像 writeFile 那样先清空，别的进程不会读到空文件 */
async function overwrite(file: string, text: string): Promise<void> {
  const data = Buffer.from(text);
  const f = await open(file, "r+");
  try {
    for (let at = 0; at < data.length; ) at += (await f.write(data, at, data.length - at, at)).bytesWritten;
    await f.truncate(data.length);
  } finally {
    await f.close();
  }
}

/**
 * 改写配置文件里的变量：已有的行原地替换，没有的追加在末尾，值为 undefined 的删除；注释和其他行保持不变。
 * 同时更新 env，让改动在本次运行中生效
 */
export async function updateEnvFile(file: string, updates: Env, env: Env): Promise<void> {
  const text = (await readText(file)) ?? "";
  const lines = text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
  const out: string[] = [];
  const written = new Set<string>();
  for (const raw of lines) {
    const key = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(raw)?.[1];
    if (!key || !(key in updates)) {
      out.push(raw);
      continue;
    }
    // 同一个键出现多次时只保留第一处
    const value = updates[key];
    if (value !== undefined && !written.has(key)) out.push(format(key, value));
    written.add(key);
  }
  for (const [key, value] of Object.entries(updates)) {
    if (value !== undefined && !written.has(key)) out.push(format(key, value));
  }
  await writeAtomic(file, out.join("\n") + "\n");
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
}

function format(key: string, value: string): string {
  if (!/[\s#"']/.test(value)) return `${key}=${value}`;
  // 单引号里的内容原样读回（引号、反斜杠都不转义）；只有换行要用双引号里的 \n
  return value.includes("\n") ? `${key}="${value.replaceAll("\n", "\\n")}"` : `${key}='${value}'`;
}
