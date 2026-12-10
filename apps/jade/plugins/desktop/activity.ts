// 桌面版空白页的活跃度方块图（desktop.md 5.1 activity）：每天的人工消息、正常完成的轮次、Token 数和估算费用。
// 都从 $JADE_HOME/sessions 的日志里数。子 Agent 的对话不计消息、轮次和用量（它的用量由 jade/task 等插件记在根会话里）。
// 日期按本机时区。日志只追加：每个文件按大小和修改时间记一份结果（$JADE_HOME/cache/desktop-activity.json），没变的不再读。
// 用别的日志存储（store@1）时这个目录是空的，方块图也是空的。

import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Cost, Price } from "@uncarved/jade-api/services";
import type { Usage } from "uncarved";

/** 一条带用量的事件：定价时按它的时间取单价 */
interface UsageEvent {
  at: string;
  /** 空的是插件自己的请求：按当前模型定价（同 jade/cost） */
  model: string;
  usage: Usage;
}

interface Counts {
  /** 日期 YYYY-MM-DD → 人工消息数（含一轮中途 steer 的话） */
  messages: Record<string, number>;
  /** 日期 → 正常完成的轮次（turn.ended 的 reason 是 end） */
  turns: Record<string, number>;
  /** 日期 → 中断或报错的轮次 */
  interrupted: Record<string, number>;
  /** 带用量的事件 */
  usage: UsageEvent[];
}

/** 缓存里一个日志文件的结果 */
interface LogCount extends Counts {
  size: number;
  mtime: number;
}

export interface ActivityOptions {
  /** jade/cost 的单价服务；没有时不计费用 */
  cost?: Cost;
  /** 插件自己的请求没有模型名，按当前模型定价 */
  currentModel?: () => string;
}

export interface ActivityResult {
  /** 人工消息数（不含插件的自动续写、提醒，含中途 steer） */
  messages: Record<string, number>;
  /** 正常完成的轮次 */
  turns: Record<string, number>;
  /** 中断或报错的轮次 */
  interrupted: Record<string, number>;
  /** 输入加输出的 Token 数（inputTokens 含缓存命中和写入的部分） */
  tokens: Record<string, number>;
  /** 货币 → 日期 → 金额；不同货币不换算。没有单价的模型只计 Token，不计费用 */
  costs: Record<string, Record<string, number>>;
}

/** 缓存的格式；改了数法时加一，旧的作废 */
const VERSION = 7;

/** 本机时区的日期 YYYY-MM-DD */
export function localDay(at: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`;
}

const emptyCounts = (): Counts => ({ messages: {}, turns: {}, interrupted: {}, usage: [] });

function bump(days: Record<string, number>, day: string, n = 1): void {
  days[day] = (days[day] ?? 0) + n;
}

function usageOf(value: unknown): Usage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const out: Usage = {};
  for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
    const v = (value as Record<string, unknown>)[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

interface LogLine {
  type?: string;
  at?: string;
  origin?: { by?: string; model?: string };
  data?: {
    kind?: string;
    content?: { origin?: { by?: string } }[];
    reason?: string;
    usage?: unknown;
  };
}

/** 一个日志文件里的各项统计 */
async function countLog(file: string): Promise<Counts> {
  const counts = emptyCounts();
  const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  let first = true;
  let child = false;
  /** 还没结束的人工任务：插件自动续写不增加它；max_tokens 续写仍算同一个任务 */
  let pendingHuman = 0;
  try {
    for await (const line of lines) {
      if (first) {
        first = false;
        // 第一行是 session.started：子 Agent 的对话不计消息、轮次和用量
        if (line.includes('"session.started"') && line.includes('"parent"')) {
          try {
            const e = JSON.parse(line) as LogLine;
            if (e.type === "session.started" && (e.data as { parent?: unknown } | undefined)?.parent) child = true;
          } catch {}
        }
      }
      // 先按字面筛：绝大多数行是模型的回复和工具结果，不解析
      if (!line.includes('"input.received"') && !line.includes('"turn.ended"') && !line.includes('"jade/steer/said"') && !line.includes('"usage"')) continue;
      let e: LogLine;
      try {
        e = JSON.parse(line) as LogLine;
      } catch {
        continue; // 写到一半的行
      }
      if (typeof e.at !== "string") continue;
      const at = new Date(e.at);
      if (Number.isNaN(at.getTime())) continue;
      const day = localDay(at);

      if (child) continue;

      if (e.type === "input.received" && e.data?.kind === "message") {
        const content = e.data.content;
        // 内核把所有 input.received 的 origin 都写成 user；真正的人工消息看内容块的 origin。
        // 空 content 是旧日志里的简写，退回事件的 origin。
        const human = Array.isArray(content) && (content.length === 0 ? e.origin?.by === "user" : content.some((b) => b?.origin?.by === "user"));
        if (human) {
          bump(counts.messages, day);
          pendingHuman++;
        }
        continue;
      }
      if (e.type === "jade/steer/said") {
        bump(counts.messages, day);
        continue;
      }
      if (e.type === "turn.ended") {
        // 插件自动续写、待办提醒引出的轮次不算完成轮次；max_tokens 后的自动续写仍算同一个任务
        if (pendingHuman === 0) continue;
        if (e.data?.reason === "max_tokens") continue;
        pendingHuman--;
        if (e.data?.reason === "end") bump(counts.turns, day);
        else bump(counts.interrupted, day);
        continue;
      }
      const usage = usageOf(e.data?.usage);
      if (!usage) continue;
      counts.usage.push({ at: e.at, model: e.type === "model.responded" && e.origin?.by === "model" ? (e.origin.model ?? "") : "", usage });
    }
  } finally {
    lines.close();
  }
  return counts;
}

/** 一份用量按单价是多少钱。inputTokens 含缓存命中和写入的部分（Usage 的约定） */
function costOf(u: Usage, p: Price): number {
  const n = (v: number | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const read = n(u.cacheReadTokens);
  const write = n(u.cacheWriteTokens);
  const plain = Math.max(0, n(u.inputTokens) - read - write);
  return (plain * p.input + read * (p.cacheRead ?? p.input) + write * (p.cacheWrite ?? p.input) + n(u.outputTokens) * p.output) / 1_000_000;
}

/** 进程里的那份（按 home）：同一个 jade 里第二次取不用再读缓存文件 */
const memory = new Map<string, Record<string, LogCount>>();

/** 全部会话每天的活跃度；sessions 目录不存在时是空的 */
export async function activity(home: string, options: ActivityOptions = {}): Promise<ActivityResult> {
  const result: ActivityResult = { messages: {}, turns: {}, interrupted: {}, tokens: {}, costs: {} };
  const dir = path.join(home, "sessions");
  const cacheFile = path.join(home, "cache", "desktop-activity.json");
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".jsonl"));
  } catch {
    return result;
  }
  let cache = memory.get(home);
  if (!cache) {
    try {
      const raw = JSON.parse(await readFile(cacheFile, "utf8")) as { version?: number; logs?: Record<string, LogCount> };
      cache = raw.version === VERSION && raw.logs && typeof raw.logs === "object" ? raw.logs : {};
    } catch {
      cache = {};
    }
  }
  const next: Record<string, LogCount> = {};
  let changed = false;
  for (const name of names) {
    const file = path.join(dir, name);
    let st;
    try {
      st = await stat(file);
    } catch {
      continue; // 刚被删掉
    }
    const old = cache[name];
    if (old && old.size === st.size && old.mtime === st.mtimeMs) {
      next[name] = old;
      continue;
    }
    try {
      next[name] = { size: st.size, mtime: st.mtimeMs, ...(await countLog(file)) };
      changed = true;
    } catch {
      // 读不了的跳过，下次再试
    }
  }
  if (Object.keys(cache).some((n) => !next[n])) changed = true;
  memory.set(home, next);
  if (changed) {
    try {
      await mkdir(path.dirname(cacheFile), { recursive: true });
      const tmp = `${cacheFile}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify({ version: VERSION, logs: next }));
      await rename(tmp, cacheFile);
    } catch {
      // 缓存写不了：下次再数一遍
    }
  }

  const usage: UsageEvent[] = [];
  for (const f of Object.values(next)) {
    for (const [day, n] of Object.entries(f.messages)) bump(result.messages, day, n);
    for (const [day, n] of Object.entries(f.turns)) bump(result.turns, day, n);
    for (const [day, n] of Object.entries(f.interrupted)) bump(result.interrupted, day, n);
    usage.push(...f.usage);
  }

  for (const u of usage) {
    const at = new Date(u.at);
    if (Number.isNaN(at.getTime())) continue;
    const day = localDay(at);
    bump(result.tokens, day, (u.usage.inputTokens ?? 0) + (u.usage.outputTokens ?? 0));
    const model = u.model || options.currentModel?.() || "";
    if (!options.cost || !model) continue;
    let rate: Price | undefined;
    try {
      rate = options.cost.price(model, at);
    } catch {
      // 单价服务出错：这项不计钱，Token 仍在
    }
    if (!rate) continue;
    const currency = (rate.currency ?? "USD").toUpperCase();
    bump((result.costs[currency] ??= {}), day, costOf(u.usage, rate));
  }
  return result;
}

/** 测试用：忘掉进程里的那份 */
export function forgetActivity(): void {
  memory.clear();
}