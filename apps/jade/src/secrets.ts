// 密钥（第 8 节）：全部在 $JADE_HOME/.credentials.json，形状是 { "<插件 id>": { "<名字>": "<密钥>" } }。
// 以前每个插件一个文件（state/secrets/<id>.json）：照样读得到，那个插件下次写密钥时并进来。
//
// 只有插件自己的 ctx.secrets 能读写这一份；核心不把密钥放进配置，也不放进给进程外插件的环境变量。
// 文件写 0600（POSIX 上有效；Windows 上 chmod 只管理只读位），写入先落临时文件再改名。
// 是明文，不是加密：把密钥和其他配置分开，看、分享 models.json、config.json 时不会带出去。

import { chmod, rm } from "node:fs/promises";
import path from "node:path";
import { StaleContext, type Secrets } from "./api.ts";
import { locked, readText, writeAtomic } from "./home-files.ts";

export const CREDENTIALS_FILE = ".credentials.json";

/** 一个密钥名最多这么长；值是字符串，最多 1 MB */
const KEY_MAX = 256;
const VALUE_MAX = 1024 * 1024;

/** 每个插件的密钥存储；同一个 id 始终拿到同一个实例 */
export class SecretsStore {
  readonly #home: string;
  readonly #plugins = new Map<string, Secrets>();

  constructor(home: string) {
    this.#home = home;
  }

  for(plugin: string): Secrets {
    if (!plugin) throw new Error("secrets: plugin id is empty");
    let secrets = this.#plugins.get(plugin);
    if (!secrets) {
      secrets = new PluginSecrets(this.#home, plugin);
      this.#plugins.set(plugin, secrets);
    }
    return secrets;
  }
}

/**
 * 一个作用域里的 ctx.secrets：作用域关闭后再用旧 ctx 读写，抛 StaleContext，
 * 和从旧 ctx 里拿到的服务一样（4.1）
 */
export function scopedSecrets(base: Secrets, closed: () => boolean, plugin: string): Secrets {
  return {
    async get(key) {
      if (closed()) throw new StaleContext(plugin);
      return base.get(key);
    },
    async set(key, value) {
      if (closed()) throw new StaleContext(plugin);
      return base.set(key, value);
    },
  };
}

class PluginSecrets implements Secrets {
  readonly #file: string;
  readonly #legacy: string;
  readonly #plugin: string;

  constructor(home: string, plugin: string) {
    this.#file = path.join(home, CREDENTIALS_FILE);
    this.#legacy = path.join(home, "state", "secrets", `${encodeURIComponent(plugin)}.json`);
    this.#plugin = plugin;
  }

  async get(key: string): Promise<string | undefined> {
    checkKey(key);
    return (await this.#load()).mine[key];
  }

  async set(key: string, value: string | undefined): Promise<void> {
    checkKey(key);
    if (value !== undefined) {
      if (typeof value !== "string") throw new Error("secrets: value must be a string");
      if (value.length > VALUE_MAX) throw new Error(`secrets: value is longer than ${VALUE_MAX} characters`);
    }
    // 读、改、写在锁里：别的插件、别的 jade 进程写的都不会丢
    await locked(`${this.#file}.lock`, async () => {
      const { all, mine } = await this.#load();
      if (value === undefined) delete mine[key];
      else mine[key] = value;
      if (Object.keys(mine).length > 0) all[this.#plugin] = mine;
      else delete all[this.#plugin];
      await writeAtomic(this.#file, `${JSON.stringify(all, null, 2)}\n`);
      await chmod(this.#file, 0o600).catch(() => {});
      // 旧文件里的已经并进来了
      await rm(this.#legacy, { force: true }).catch(() => {});
    });
  }

  /** all 是整个文件（别的插件的原样留着），mine 是这个插件的（旧文件里还没并进来的也算） */
  async #load(): Promise<{ all: Record<string, unknown>; mine: Record<string, string> }> {
    const all = await this.#read(this.#file);
    const section = all[this.#plugin];
    if (section !== undefined && !isObject(section)) throw this.#error(this.#file, "expected a JSON object");
    const mine = Object.create(null) as Record<string, string>;
    for (const [key, value] of Object.entries({ ...(await this.#read(this.#legacy)), ...section })) if (typeof value === "string") mine[key] = value;
    return { all, mine };
  }

  async #read(file: string): Promise<Record<string, unknown>> {
    let raw: unknown;
    try {
      raw = JSON.parse((await readText(file)) ?? "{}");
    } catch (e) {
      throw this.#error(file, e instanceof Error ? e.message : String(e));
    }
    if (!isObject(raw)) throw this.#error(file, "expected a JSON object");
    // 用无原型对象：名字写成 __proto__ 也不会碰到原型
    return Object.assign(Object.create(null) as Record<string, unknown>, raw);
  }

  #error(file: string, message: string): Error {
    return new Error(`secrets for ${this.#plugin} at ${file}: ${message}`);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function checkKey(key: string): void {
  if (typeof key !== "string" || key.length === 0) throw new Error("secrets: key must be a non-empty string");
  if (key.length > KEY_MAX) throw new Error(`secrets: key is longer than ${KEY_MAX} characters`);
  if (key.includes("\0")) throw new Error("secrets: key must not contain NUL");
}
