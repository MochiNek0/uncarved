// 保存过的模型：$JADE_HOME/models.json。同一个服务（类型、地址、密钥都相同）只存一份，下面是在它上面用过的模型，
// 每个模型带自己的设置（输出上限、思考力度、上下文窗口、openai-compat 的额外请求参数等）。用过的全部记在这里，/model 可以切回去；
// 当前的模型（新会话的默认）是写着 current 的那个服务上的那个模型。
//
// 密钥不在这个文件里：服务的 key 是它在 .credentials.json（ctx.secrets）里的名字，读出来时填进 env，写回时再拿出来。
// 手写在 env 里的密钥也认，启动时、写这个文件时搬过去。

import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { Secrets } from "@uncarved/jade-api";
import { locked, readText, writeAtomic } from "./home-files.ts";
import { readPrice, type ModelPrice } from "./price.ts";
import { isBuiltinKind, KEY_KEY, MODEL_KEY, providerInfo, providerKind, URL_KEY, type ProviderKind } from "./provider.ts";
import { serviceId } from "./ref.ts";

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
  /** 当前的模型在这个服务上时，它的名字；最多一个服务有 */
  current?: string;
  /** 服务的变量：JADE_PROVIDER、地址、密钥等 */
  env: Record<string, string>;
  /** 密钥在 ctx.secrets 里的名字：只在那里没有这个密钥时才留着，有时密钥已经填进 env */
  key?: string;
  /** 最近用过的在前 */
  models: SavedModel[];
}

const strings = (v: unknown): Record<string, string> =>
  typeof v === "object" && v !== null ? (Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string")) as Record<string, string>) : {};

/** models.json 的内容，密钥还没填进去；格式不对时返回空数组 */
export function parseSavedServices(text: string): SavedService[] {
  try {
    const data = JSON.parse(text) as { services?: unknown };
    if (!Array.isArray(data.services)) return [];
    return data.services.flatMap((raw: unknown) => {
      const s = raw as { name?: unknown; current?: unknown; key?: unknown; env?: unknown; models?: unknown } | null;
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
      const current = typeof s.current === "string" && s.current ? { current: s.current } : {};
      const key = typeof s.key === "string" && s.key ? { key: s.key } : {};
      return models.length ? [{ ...label, ...current, env, ...key, models }] : [];
    });
  } catch {
    return [];
  }
}

function isSavedServices(text: string): boolean {
  try {
    return Array.isArray((JSON.parse(text) as { services?: unknown } | null)?.services);
  } catch {
    return false;
  }
}

/** 服务的密钥是哪个变量；不认识的服务没有 */
const keyVar = (s: SavedService): string | undefined => {
  const kind = providerKind(s.env);
  return isBuiltinKind(kind) ? KEY_KEY[kind] : undefined;
};

/** 按名字填上密钥；env 里已经有的（手写的）以它为准，找不到的留着名字 */
function fillKey(s: SavedService, value: string | undefined): void {
  const k = keyVar(s);
  if (!s.key || !k) return;
  if (!s.env[k]) {
    if (!value) return;
    s.env[k] = value;
  }
  delete s.key;
}

export class SavedStore {
  readonly file: string;
  readonly #secrets: Secrets;
  readonly #onKeys: (() => void) | undefined;
  /** 读到过的密钥：名字 → 值。改密钥时总是换新的名字，所以不会过时 */
  readonly #keys = new Map<string, string>();
  #seen: { mtime: number; services: SavedService[]; missing: boolean } | undefined;
  #loading: Promise<void> | undefined;

  /** onKeys：now() 当时还缺的密钥后来读到了 */
  constructor(file: string, secrets: Secrets, onKeys?: () => void) {
    this.file = file;
    this.#secrets = secrets;
    this.#onKeys = onKeys;
  }

  /** 只用来看：读不了或格式不对时返回空数组，读不到密钥的服务没有密钥。要改时用 update，不要把这里读到的写回去 */
  async read(): Promise<SavedService[]> {
    const services = parseSavedServices(await readFile(this.file, "utf8").catch(() => ""));
    await Promise.all(services.map(async (s) => s.key && fillKey(s, await this.#key(s.key).catch(() => undefined))));
    return services;
  }

  /**
   * 同 read，同步的：按文件的修改时间缓存（别的进程、手改文件也看得到）。别的进程刚加的服务，密钥要等一下才读到（见 ready）
   */
  now(): SavedService[] {
    let mtime: number;
    try {
      mtime = statSync(this.file).mtimeMs;
      if (this.#seen?.mtime !== mtime) {
        const services = parseSavedServices(readFileSync(this.file, "utf8"));
        for (const s of services) if (s.key) fillKey(s, this.#keys.get(s.key));
        const missing = services.some((s) => s.key);
        this.#seen = { mtime, services, missing };
        if (missing) this.#load();
      }
    } catch {
      return [];
    }
    return this.#seen!.services;
  }

  /** now() 缺的密钥读完（发请求之前等一下） */
  async ready(): Promise<void> {
    this.now();
    await this.#loading;
  }

  #load(): void {
    const known = this.#keys.size;
    this.#loading ??= this.read().then(() => {
      this.#loading = undefined;
      if (this.#keys.size === known) return;
      this.#seen = undefined;
      this.#onKeys?.();
    });
  }

  async #key(name: string): Promise<string | undefined> {
    const value = await this.#secrets.get(name);
    if (value) this.#keys.set(name, value);
    return value;
  }

  /** 把手写在 models.json 里的密钥搬进 ctx.secrets；没有时不碰文件 */
  async moveKeys(): Promise<void> {
    const services = parseSavedServices((await readText(this.file)) ?? "");
    if (services.some((s) => s.env[keyVar(s) ?? ""])) await this.update(() => {});
  }

  /**
   * 在锁里读出保存过的服务交给 fn，fn 直接改这个数组，改了就写回；返回 fn 的返回值，fn 抛错时不写。
   * models.json 或密钥读不了、不是这个格式时抛出、不动文件：当成空的写回去，用户保存过的服务和密钥就全没了。
   * 先存新的密钥，再写 models.json，最后删没人用的密钥：中途退出时不会有服务找不到密钥
   */
  update<T>(fn: (services: SavedService[]) => T): Promise<T> {
    return locked(`${this.file}.lock`, async () => {
      const text = await readText(this.file);
      if (text !== undefined && !isSavedServices(text)) throw new Error(`${this.file} is not a valid model list; fix it, or delete it to start over`);
      const services = text === undefined ? [] : parseSavedServices(text);
      // 密钥 → 它现在的名字
      const names = new Map<string, string>();
      // 手写在 env 里的密钥：没有别的改动也要写回，搬走它
      const inline = services.some((s) => s.env[keyVar(s) ?? ""]);
      for (const s of services) {
        if (!s.key) continue;
        const value = await this.#key(s.key);
        if (value) names.set(value, s.key);
        fillKey(s, value);
      }
      const before = JSON.stringify(services);
      const out = fn(services);
      if (!inline && JSON.stringify(services) === before) return out;

      const added: string[] = [];
      const used = new Set<string>();
      try {
        const saved: object[] = [];
        for (const { name, current, env, key: lost, models } of services) {
          const k = keyVar({ env, models });
          const { [k ?? ""]: value, ...rest } = env;
          let key = value ? names.get(value) : lost;
          if (value && !key) {
            key = newKeyName(env);
            added.push(key);
            await this.#secrets.set(key, value);
            if ((await this.#key(key)) !== value) throw new Error("an API key could not be saved");
            names.set(value, key);
          }
          if (key) used.add(key);
          saved.push({ ...(name ? { name } : {}), ...(current ? { current } : {}), env: rest, ...(key ? { key } : {}), models });
        }
        await writeAtomic(this.file, JSON.stringify({ services: saved }, null, 2) + "\n");
      } catch (e) {
        for (const key of added) await this.#secrets.set(key, undefined).catch(() => {});
        throw e;
      }
      this.#seen = undefined;
      for (const key of names.values()) if (!used.has(key)) await this.#secrets.set(key, undefined).catch(() => {});
      return out;
    });
  }
}

/** 新密钥的名字：主机名，好认；后面的随机数让每个密钥的名字都不同 */
function newKeyName(env: Env): string {
  const i = providerInfo(env);
  let host = i.kind === "anthropic" ? "api.anthropic.com" : "service";
  try {
    if (i.baseURL) host = new URL(i.baseURL).host;
  } catch {}
  return `${host}-${randomBytes(4).toString("hex")}`;
}

/** 一个服务包含的变量（不含模型名） */
export const serviceKeys = (kind: ProviderKind) => ["JADE_PROVIDER", URL_KEY[kind], KEY_KEY[kind]];

export const pick = (env: Env, keys: string[]) => {
  const out: Record<string, string> = {};
  for (const k of keys) if (env[k] !== undefined) out[k] = env[k]!;
  return out;
};

/** 描述一个模型的全部变量：三种服务的地址、密钥、模型名，和模型的设置 */
export const MODEL_VARS = ["JADE_PROVIDER", ...(["anthropic", "openai", "openai-compat"] as const).flatMap((k) => [URL_KEY[k], KEY_KEY[k], MODEL_KEY[k]]), ...MODEL_SETTINGS];

/** 当前的模型（新会话的默认）的变量；还没有时 undefined */
export function currentEnv(services: SavedService[]): Record<string, string> | undefined {
  const s = services.find((x) => x.current);
  const kind = s && providerKind(s.env);
  if (!s || !kind || !isBuiltinKind(kind)) return undefined;
  const m = s.models.find((x) => x.name === s.current) ?? s.models[0]!;
  return { ...s.env, ...m.settings, JADE_PROVIDER: kind, [MODEL_KEY[kind]]: m.name };
}

/**
 * 把 env 里的服务和模型记进 all，都放到最前面，保留它原来的名字和单价。
 * replacing：换了密钥的那个服务原来的 id，它下面的模型归到新的密钥下。
 * use：记成当前的模型；"if-none" 是还没有当前的模型时才记
 */
export function rememberModel(all: SavedService[], env: Env, { replacing, use }: { replacing?: string; use?: true | "if-none" } = {}): void {
  const id = serviceId(env);
  const model = providerInfo(env).model;
  const kind = providerKind(env);
  if (!id || !model || !isBuiltinKind(kind)) return;
  const old = all.filter((s) => {
    const sid = serviceId(s.env);
    return sid !== undefined && (sid === id || (replacing !== undefined && sid === replacing));
  });
  const models = old.flatMap((s) => s.models).filter((m, i, list) => m.name !== model && list.findIndex((x) => x.name === m.name) === i);
  const price = old.flatMap((s) => s.models).find((m) => m.name === model)?.price;
  const name = old.find((s) => s.name)?.name;
  const becomes = use === true || (use === "if-none" && !all.some((s) => s.current));
  const current = becomes ? model : old.find((s) => s.current)?.current;
  if (becomes) for (const s of all) delete s.current;
  const service: SavedService = {
    ...(name ? { name } : {}),
    ...(current ? { current } : {}),
    env: { ...pick(env, serviceKeys(kind)), JADE_PROVIDER: kind },
    models: [{ name: model, settings: pick(env, MODEL_SETTINGS), ...(price ? { price } : {}) }, ...models],
  };
  // 其他的原样留着，认不出的服务也是，不然它和它的密钥就丢了
  all.splice(0, all.length, service, ...all.filter((s) => !old.includes(s)));
}
