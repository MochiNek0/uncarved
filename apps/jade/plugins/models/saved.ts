// 保存过的模型：$JADE_HOME/models.json。同一个服务（类型、地址、密钥都相同）只存一份，下面是在它上面用过的模型，
// 每个模型带自己的设置（输出上限、思考力度、上下文窗口、openai-compat 的额外请求参数等）。用过的全部记在这里，/model 可以切回去；
// 当前的模型（新会话的默认）是写着 current 的那个服务上的那个模型。
//
// 每个服务有一个 ID（不重复）。密钥不在这个文件里：服务的 key 是它在 .credentials.json（ctx.secrets）里的名字，
// 总是 <大写的 ID>_API_KEY（见 keyName），读出来时填进 env，写回时再拿出来。
// 手写在 env 里的密钥、没有 ID 的服务、别的密钥名也认，启动时、写这个文件时改成上面的样子。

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
  /** 服务的 ID：小写字母、数字和连字符，不重复；只有没保存的服务是空的 */
  id: string;
  /** 显示名，/model 里按它分组；没有时显示 ID */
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

const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** 服务的密钥在 ctx.secrets 里的名字：ID 只有小写字母、数字和连字符，所以不同的 ID 名字一定不同 */
export const keyName = (id: string): string => `${id.toUpperCase().replaceAll("-", "_")}_API_KEY`;

/** ID 哪里不对（taken 是别的服务用着的），没问题时 undefined */
export function idProblem(id: string, taken: readonly string[]): string | undefined {
  if (!id) return "the service needs an ID, for example deepseek";
  if (!ID.test(id)) return `the ID ${JSON.stringify(id)} is not valid: use letters, digits and single hyphens, for example my-service`;
  return taken.includes(id) ? `the ID ${id} is already used by another service` : undefined;
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** 没有 ID 的服务用什么：显示名，不行时是地址里的域名（api.deepseek.com 是 deepseek），再不行是类型；和 taken 重复时加上序号 */
export function suggestId(env: Env, taken: readonly string[], name = ""): string {
  let base = slug(name);
  if (!base) {
    let host = "";
    try {
      host = new URL(providerInfo(env).baseURL ?? "").hostname;
    } catch {}
    const labels = host.split(".");
    if (labels.length > 1 && !/^[\d.]+$/.test(host)) {
      labels.pop();
      if (labels.length > 1 && /^(com|net|org|co|gov|edu|ac)$/.test(labels.at(-1)!)) labels.pop();
      host = labels.at(-1)!;
    }
    base = slug(host) || slug(env.JADE_PROVIDER ?? "") || "service";
  }
  let id = base;
  for (let n = 2; taken.includes(id); n++) id = `${base}-${n}`;
  return id;
}

/** models.json 的内容，密钥还没填进去；格式不对时返回空数组 */
export const parseSavedServices = (text: string): SavedService[] => parse(text).services;

/** tidy：文件里已经是现在的写法（都有 ID、密钥名对、密钥不在里面），不用改写 */
function parse(text: string): { services: SavedService[]; tidy: boolean } {
  const services = parseServices(text);
  let tidy = true;
  const taken: string[] = [];
  const missing: SavedService[] = [];
  for (const s of services) {
    if (idProblem(s.id, taken)) missing.push(s);
    else taken.push(s.id);
  }
  // 写着的 ID 先占住，再给没有的补上
  for (const s of missing) {
    s.id = suggestId(s.env, taken, s.name);
    taken.push(s.id);
    tidy = false;
  }
  for (const s of services) {
    if (s.name === s.id) {
      delete s.name;
      tidy = false;
    }
    const k = keyVar(s);
    if (k && (s.env[k] || (s.key && s.key !== keyName(s.id)))) tidy = false;
  }
  return { services, tidy };
}

function parseServices(text: string): SavedService[] {
  try {
    const data = JSON.parse(text) as { services?: unknown };
    if (!Array.isArray(data.services)) return [];
    return data.services.flatMap((raw: unknown) => {
      const s = raw as { id?: unknown; name?: unknown; current?: unknown; key?: unknown; env?: unknown; models?: unknown } | null;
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
      return models.length ? [{ id: typeof s.id === "string" ? s.id : "", ...label, ...current, env, ...key, models }] : [];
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
  /** 读到过的密钥：名字 → 值。换了密钥名字不变，所以 models.json 变了就要重读（改密钥的一定也改写 models.json） */
  readonly #keys = new Map<string, string>();
  /** #keys 每变一次加一 */
  #version = 0;
  #seen: { mtime: number; version: number; services: SavedService[] } | undefined;
  #loading: Promise<void> | undefined;

  /** onKeys：now() 当时还缺的、或者过时了的密钥后来读到了 */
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
   * 同 read，同步的：按文件的修改时间缓存（别的进程、手改文件也看得到）。别的进程刚加的服务、刚换的密钥，要等一下才读到（见 ready）
   */
  now(): SavedService[] {
    let mtime: number;
    try {
      mtime = statSync(this.file).mtimeMs;
      if (this.#seen?.mtime !== mtime || this.#seen.version !== this.#version) {
        const changed = this.#seen?.mtime !== mtime;
        const services = parseSavedServices(readFileSync(this.file, "utf8"));
        const keyed = services.some((s) => s.key);
        for (const s of services) if (s.key) fillKey(s, this.#keys.get(s.key));
        this.#seen = { mtime, version: this.#version, services };
        if (changed && keyed) this.#load();
      }
    } catch {
      return [];
    }
    return this.#seen!.services;
  }

  /** now() 的密钥读完（发请求之前等一下） */
  async ready(): Promise<void> {
    this.now();
    await this.#loading;
  }

  #load(): void {
    // 正在读的可能是文件变之前的密钥：排在它后面再读一次
    const mine: Promise<void> = (this.#loading ?? Promise.resolve()).then(async () => {
      const before = this.#version;
      await this.read();
      if (this.#loading === mine) this.#loading = undefined;
      if (this.#version !== before) this.#onKeys?.();
    });
    this.#loading = mine;
  }

  async #key(name: string): Promise<string | undefined> {
    const value = await this.#secrets.get(name);
    if (this.#keys.get(name) !== value) {
      if (value) this.#keys.set(name, value);
      else this.#keys.delete(name);
      this.#version++;
    }
    return value;
  }

  /** 把 models.json 改成现在的写法：补上 ID，手写在里面的密钥搬进 ctx.secrets，密钥名按 ID 来；已经是时不碰文件 */
  async moveKeys(): Promise<void> {
    if (!parse((await readText(this.file)) ?? "").tidy) await this.update(() => {});
  }

  /**
   * 在锁里读出保存过的服务交给 fn，fn 直接改这个数组，改了就写回；返回 fn 的返回值，fn 抛错时不写。
   * models.json 或密钥读不了、不是这个格式时抛出、不动文件：当成空的写回去，用户保存过的服务和密钥就全没了。
   * ID 不对或重复时也抛出：密钥的名字从它来，重复了会互相盖掉。
   * 先存新的密钥，再写 models.json，最后删没人用的密钥：中途退出时不会有服务找不到密钥
   */
  update<T>(fn: (services: SavedService[]) => T): Promise<T> {
    return locked(`${this.file}.lock`, async () => {
      const text = await readText(this.file);
      if (text !== undefined && !isSavedServices(text)) throw new Error(`${this.file} is not a valid model list; fix it, or delete it to start over`);
      const { services, tidy } = parse(text ?? "");
      // 这些服务现在存着的密钥：名字 → 值
      const held = new Map<string, string>();
      for (const s of services) {
        if (!s.key) continue;
        const value = await this.#key(s.key);
        if (value) held.set(s.key, value);
        fillKey(s, value);
      }
      const before = JSON.stringify(services);
      const out = fn(services);
      if ((tidy || text === undefined) && JSON.stringify(services) === before) return out;
      for (const [i, s] of services.entries()) {
        const problem = idProblem(s.id, services.slice(0, i).map((x) => x.id));
        if (problem) throw new Error(problem);
      }

      /** 改过的密钥原来的值：没存成时放回去 */
      const undo = new Map<string, string | undefined>();
      const used = new Set<string>();
      try {
        const saved: object[] = [];
        for (const { id, name, current, env, key: lost, models } of services) {
          const k = keyVar({ id, env, models });
          const { [k ?? ""]: value, ...rest } = env;
          // 不认识的服务的 key 原样留着；认识的、但密钥丢了的，也指向它该在的名字
          const key = k ? (value || lost ? keyName(id) : undefined) : lost;
          if (key) used.add(key);
          if (key && value && held.get(key) !== value) {
            undo.set(key, await this.#secrets.get(key));
            await this.#secrets.set(key, value);
            if ((await this.#key(key)) !== value) throw new Error("an API key could not be saved");
          }
          saved.push({ id, ...(name ? { name } : {}), ...(current ? { current } : {}), env: rest, ...(key ? { key } : {}), models });
        }
        await writeAtomic(this.file, JSON.stringify({ services: saved }, null, 2) + "\n");
      } catch (e) {
        for (const [key, value] of undo) {
          await this.#secrets.set(key, value).catch(() => {});
          await this.#key(key).catch(() => {});
        }
        throw e;
      }
      this.#seen = undefined;
      for (const key of held.keys()) if (!used.has(key)) await this.#secrets.set(key, undefined).catch(() => {});
      return out;
    });
  }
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
 * 每个服务只留下 keep 给出的模型，没有模型了的服务删掉。删掉的是当前的模型时（别的 jade 换过去的，这个进程不知道）
 * 换一个当前的：env 里正在用的，没保存时是剩下的第一个；不然下次启动就没有模型了
 */
export function removeModels(all: SavedService[], keep: (s: SavedService) => SavedModel[], env: Env): void {
  const had = all.some((s) => s.current);
  const rest = all.flatMap((s) => {
    const models = keep(s);
    if (models.length === s.models.length) return [s];
    const { current, ...other } = s;
    return models.length ? [{ ...other, ...(current && models.some((m) => m.name === current) ? { current } : {}), models }] : [];
  });
  if (had && !rest.some((s) => s.current)) {
    const id = serviceId(env);
    const model = id === undefined ? undefined : providerInfo(env).model;
    const mine = rest.find((s) => id !== undefined && serviceId(s.env) === id && s.models.some((m) => m.name === model));
    const next = mine ?? rest.find((s) => serviceId(s.env) !== undefined);
    if (next) next.current = mine ? model! : next.models[0]!.name;
  }
  all.splice(0, all.length, ...rest);
}

/**
 * 把 env 里的服务和模型记进 all，都放到最前面，保留它原来的名字和单价。
 * replacing：换了密钥的那个服务原来的 id，它下面的模型归到新的密钥下。
 * id：新的服务的 ID，不给时按地址取一个；保存过的服务的 ID 不变。
 * use：记成当前的模型；"if-none" 是还没有当前的模型时才记
 */
export function rememberModel(all: SavedService[], env: Env, { replacing, id: newId, use }: { replacing?: string; id?: string; use?: true | "if-none" } = {}): void {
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
    id: old[0]?.id ?? newId ?? suggestId(env, all.map((s) => s.id)),
    ...(name ? { name } : {}),
    ...(current ? { current } : {}),
    env: { ...pick(env, serviceKeys(kind)), JADE_PROVIDER: kind },
    models: [{ name: model, settings: pick(env, MODEL_SETTINGS), ...(price ? { price } : {}) }, ...models],
  };
  // 其他的原样留着，认不出的服务也是，不然它和它的密钥就丢了
  all.splice(0, all.length, service, ...all.filter((s) => !old.includes(s)));
}
