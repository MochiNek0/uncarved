// 文件快照：write_file / edit_file / multi_edit 执行前保存原内容，/undo 用它恢复。从旧 jade 的 tools/checkpoint.ts 移植。
//
// 快照放在 <dir>/<sessionId>/<toolUseId>.json（子 Agent 写的放在根会话的目录里，via 是根会话里打开它的调用），不进日志：文件可能很大，而撤销是用户的操作，不影响插件决策。
// 哪些修改已经撤销记在同一个目录的 undone.json 里（命令拿不到会话日志），恢复会话后仍然有效。

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Message } from "uncarved";

export interface Checkpoint {
  toolUseId: string;
  tool: string;
  /** 绝对路径 */
  path: string;
  /** 写入前的内容；null 表示文件原本不存在 */
  before: string | null;
  /** 写入后内容的 sha256，撤销前用来判断文件之后有没有被改过 */
  afterHash: string;
  /** 写入后的内容（null 是写完文件不在了）：桌面版这一轮的 diff 用，文件之后又被改过也算得对。旧的快照没有 */
  after?: string | null;
  /** 写入完成的时间（毫秒，带小数），决定撤销顺序 */
  at: number;
  /** 子 Agent（子会话）写的：根会话里打开它的那次工具调用（例如 task）。/undo 按它找到是哪一轮 */
  via?: string;
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** 先写临时文件再改名：写到一半退出时，原来的记录还在 */
export async function writeWhole(file: string, text: string): Promise<void> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, text);
    // Windows 上别的程序正开着它时改不了名：直接写
    await rename(tmp, file).catch(() => writeFile(file, text));
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

export class Checkpoints {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
  }

  async save(sessionId: string, cp: Omit<Checkpoint, "at">): Promise<void> {
    const dir = path.join(this.#dir, safe(sessionId));
    await mkdir(dir, { recursive: true });
    const full: Checkpoint = { ...cp, at: performance.timeOrigin + performance.now() };
    await writeFile(path.join(dir, `${safe(cp.toolUseId)}.json`), JSON.stringify(full));
    saved.set(dir, (saved.get(dir) ?? 0) + 1);
  }

  /**
   * 本会话的所有快照，最新的在前。同时要的（桌面版一页里每个工具项都要查 written）共用一次读取：
   * 快照带着文件的全部内容，每项各读一遍整个目录是 项数 × 快照数。开始读之后又存过快照的不共用，
   * 存好之后才要的一定看得到它
   */
  async list(sessionId: string): Promise<Checkpoint[]> {
    const dir = path.join(this.#dir, safe(sessionId));
    const gen = saved.get(dir) ?? 0;
    let r = reading.get(dir);
    if (!r || r.gen !== gen) {
      const p = this.#read(dir);
      const entry = { gen, p };
      reading.set(dir, entry);
      void p.finally(() => reading.get(dir) === entry && reading.delete(dir)).catch(() => {});
      r = entry;
    }
    return [...(await r.p)];
  }

  async #read(dir: string): Promise<Checkpoint[]> {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const out: Checkpoint[] = [];
    for (const n of names) {
      if (!n.endsWith(".json") || n === UNDONE) continue;
      try {
        const cp = JSON.parse(await readFile(path.join(dir, n), "utf8")) as Partial<Checkpoint> | null;
        // 同一个目录里还有别的文件（工作区快照的 snapshots.json）：只认快照的样子
        if (typeof cp?.toolUseId === "string" && typeof cp.path === "string" && typeof cp.at === "number") out.push(cp as Checkpoint);
      } catch {
        // 写到一半的快照，忽略
      }
    }
    return out.sort((a, b) => b.at - a.at);
  }

  /** 已经撤销的修改（toolUseId） */
  async undone(sessionId: string): Promise<Set<string>> {
    try {
      const ids = JSON.parse(await readFile(path.join(this.#dir, safe(sessionId), UNDONE), "utf8")) as unknown;
      return new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : []);
    } catch {
      return new Set();
    }
  }

  async markUndone(sessionId: string, ids: Iterable<string>): Promise<void> {
    const all = await this.undone(sessionId);
    for (const id of ids) all.add(id);
    const dir = path.join(this.#dir, safe(sessionId));
    await mkdir(dir, { recursive: true });
    await writeWhole(path.join(dir, UNDONE), JSON.stringify([...all]));
  }

  /** 文件现在的内容是否还是这次写入的结果 */
  async unchangedSince(cp: Checkpoint): Promise<boolean> {
    try {
      return sha256(await readFile(cp.path, "utf8")) === cp.afterHash;
    } catch {
      return false;
    }
  }

  /** 把文件恢复成写入前的样子；原本不存在的文件删掉 */
  async restore(cp: Checkpoint): Promise<void> {
    if (cp.before === null) await rm(cp.path, { force: true });
    else {
      await mkdir(path.dirname(cp.path), { recursive: true });
      await writeFile(cp.path, cp.before);
    }
  }
}

const UNDONE = "undone.json";
/** 正在读的快照目录（list 共用一次读取），gen 是开始读时这个目录存过几次快照 */
const reading = new Map<string, { gen: number; p: Promise<Checkpoint[]> }>();
/** 本进程往每个快照目录存过几次：各个 Checkpoints 实例（插件的、每个会话的）共用 */
const saved = new Map<string, number>();

/**
 * 最近一轮还有没撤销的修改的快照（最新的在前）。一轮从一条用户自己写的消息开始；
 * 只有工具结果、或者只有插件、宿主加的说明（例如自动续写的提示）的消息不算新的一轮。没有可撤销的返回空数组
 */
export function lastTurnChanges<T extends { toolUseId: string; via?: string }>(messages: readonly Message[], checkpoints: readonly T[], undone: ReadonlySet<string>): T[] {
  const pending = checkpoints.filter((c) => !undone.has(c.toolUseId));
  if (pending.length === 0) return [];
  let ids = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "assistant") {
      for (const b of m.content) if (b.kind === "tool_use") ids.add(b.id);
      continue;
    }
    const startsTurn = m.content.some((b) => b.kind !== "tool_result" && b.origin.by === "user");
    if (!startsTurn) continue;
    const hits = pending.filter((c) => ids.has(c.via ?? c.toolUseId));
    if (hits.length > 0) return hits;
    ids = new Set();
  }
  // 找不到对应的消息（不应该发生）：退回到只撤销最近的一次写入
  return pending.slice(0, 1);
}

/**
 * 一轮里调用过的工具名：含 toolUseId 的那一轮；不给时是最近一轮。
 * 一轮从用户发的消息开始，到下一条用户消息之前（与 lastTurnChanges 的划分相同）
 */
export function turnToolNames(messages: readonly Message[], toolUseId?: string): Set<string> {
  let names = new Set<string>();
  let found = toolUseId === undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "assistant") {
      for (const b of m.content) {
        if (b.kind !== "tool_use") continue;
        names.add(b.name);
        if (b.id === toolUseId) found = true;
      }
      continue;
    }
    if (!m.content.some((b) => b.kind !== "tool_result" && b.origin.by === "user")) continue;
    if (found) return names;
    names = new Set();
  }
  return found ? names : new Set();
}

/** 会话和工具调用的 id 用作文件名 */
export const safe = (id: string) => id.replace(/[^A-Za-z0-9_.-]/g, "_");
