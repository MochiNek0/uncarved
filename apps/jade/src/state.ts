// $JADE_HOME 下的两份状态：plugins.json（用户停用的插件）和 state/faults.json（连续崩溃的记录，5.4）。

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { TrustRecord, TrustStore } from "uncarved";
import { locked, writeAtomic } from "./home-files.ts";

/** 连续几次启动出故障后自动停用 */
export const FAULT_LIMIT = 3;

export interface PluginsConfig {
  disabled: string[];
}

export interface Faults {
  /** 插件 id → 连续出故障的启动次数和最近一次的原因 */
  streaks: Record<string, { count: number; last: string }>;
  /** 因连续崩溃被自动停用的插件 */
  autoDisabled: string[];
  /** 归不到任何插件的错误，最近的若干条（5.3） */
  unattributed: { at: string; error: string }[];
}

const UNATTRIBUTED_KEEP = 20;

export const pluginsPath = (home: string) => path.join(home, "plugins.json");
export const faultsPath = (home: string) => path.join(home, "state", "faults.json");

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const writeJson = (file: string, value: unknown) => writeAtomic(file, JSON.stringify(value, null, 2) + "\n");

const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export async function readPluginsConfig(home: string): Promise<PluginsConfig> {
  const raw = (await readJson(pluginsPath(home))) as Record<string, unknown> | undefined;
  return { disabled: strings(raw?.disabled) };
}

export async function writePluginsConfig(home: string, config: PluginsConfig): Promise<void> {
  await writeJson(pluginsPath(home), config);
}

/** 读出 plugins.json、改、写回，加锁：几个 jade plugins 命令同时跑时不互相盖掉。返回改之前的 */
export async function updatePluginsConfig(home: string, change: (c: PluginsConfig) => PluginsConfig): Promise<PluginsConfig> {
  return locked(`${pluginsPath(home)}.lock`, async () => {
    const before = await readPluginsConfig(home);
    const after = change(before);
    if (after !== before) await writePluginsConfig(home, after);
    return before;
  });
}

export async function readFaults(home: string): Promise<Faults> {
  return parseFaults(await readJson(faultsPath(home)));
}

function parseFaults(value: unknown): Faults {
  const raw = value as Partial<Faults> | undefined;
  return {
    streaks: raw?.streaks && typeof raw.streaks === "object" ? raw.streaks : {},
    autoDisabled: strings(raw?.autoDisabled),
    unattributed: Array.isArray(raw?.unattributed) ? raw.unattributed.slice(-UNATTRIBUTED_KEEP) : [],
  };
}

export async function writeFaults(home: string, faults: Faults): Promise<void> {
  faults.unattributed = faults.unattributed.slice(-UNATTRIBUTED_KEEP);
  await writeJson(faultsPath(home), faults);
}

/**
 * 读出 faults.json、改、写回（5.4）。别的进程、`jade plugins enable` 在这期间改过的记录不会被一份旧的拷贝盖掉。
 * 读不出（文件坏了）时从 fallback 改起
 */
export async function updateFaults(home: string, change: (f: Faults) => void, fallback: () => Faults): Promise<void> {
  let faults: Faults;
  try {
    faults = await readFaults(home);
  } catch {
    faults = fallback();
  }
  change(faults);
  await writeFaults(home, faults);
}

/** 同上，同步：进程退出（process 的 exit 事件）时用，那时不能再等异步的写 */
export function updateFaultsSync(home: string, change: (f: Faults) => void, fallback: () => Faults): void {
  const file = faultsPath(home);
  let faults: Faults;
  try {
    faults = parseFaults(JSON.parse(readFileSync(file, "utf8")));
  } catch (e) {
    faults = (e as NodeJS.ErrnoException).code === "ENOENT" ? parseFaults(undefined) : fallback();
  }
  change(faults);
  faults.unattributed = faults.unattributed.slice(-UNATTRIBUTED_KEEP);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(faults, null, 2) + "\n");
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(tmp, file);
        break;
      } catch (e) {
        // Windows 上别的进程正开着它：等一下再试（见 home-files.ts 的 writeAtomic）
        if (attempt >= 5 || !["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * attempt);
      }
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** 记一次故障；本次启动里同一个插件只记一次。达到上限时自动停用，返回 true */
export function countFault(faults: Faults, id: string, reason: string): boolean {
  const s = faults.streaks[id] ?? { count: 0, last: "" };
  s.count += 1;
  s.last = reason;
  faults.streaks[id] = s;
  if (s.count >= FAULT_LIMIT && !faults.autoDisabled.includes(id)) {
    faults.autoDisabled.push(id);
    return true;
  }
  return false;
}

/** 清掉一个插件的连续崩溃记录（更新后给它一次干净的机会），不动 plugins.json 里的停用记录 */
export async function forgetFaults(home: string, id: string): Promise<void> {
  const faults = await readFaults(home);
  let changed = false;
  if (faults.streaks[id]) {
    delete faults.streaks[id];
    changed = true;
  }
  if (faults.autoDisabled.includes(id)) {
    faults.autoDisabled = faults.autoDisabled.filter((d) => d !== id);
    changed = true;
  }
  if (changed) await writeFaults(home, faults);
}

/** 项目层插件的确认记录（第 7 节），存在 $JADE_HOME/state/trust.json，按插件目录内容的哈希 */
export class FileTrustStore implements TrustStore {
  readonly #file: string;
  constructor(file: string) {
    this.#file = file;
  }

  async has(hash: string): Promise<boolean> {
    return (await this.#read()).some((r) => r.hash === hash);
  }

  async add(record: TrustRecord): Promise<void> {
    await locked(`${this.#file}.lock`, async () => {
      const records = (await this.#read()).filter((r) => r.hash !== record.hash);
      records.push(record);
      await writeJson(this.#file, { records });
    });
  }

  async #read(): Promise<TrustRecord[]> {
    const raw = (await readJson(this.#file)) as { records?: unknown } | undefined;
    return Array.isArray(raw?.records) ? raw.records.filter((r): r is TrustRecord => typeof r?.hash === "string") : [];
  }
}
