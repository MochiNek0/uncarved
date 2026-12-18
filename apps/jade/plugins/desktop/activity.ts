// 桌面版空白页的活跃度方块图（desktop.md 5.1 activity）：每天的人工消息、正常完成的轮次、Token 数和估算费用。
// 都从 $JADE_HOME/sessions 的日志里数。子 Agent 的对话不计消息、轮次和用量（它的用量由 jade/task 等插件记在根会话里）。
// 日期按本机时区。日志只追加：每个文件按大小和修改时间记一份结果（$JADE_HOME/cache/desktop-activity.json），没变的不再读。
// 用量按（半小时, 模型）合起来记，不是一条请求一条：缓存的大小跟着用过的时段走，不跟着请求数涨；
// 费用在取的时候按那个半小时开头的单价算，单价改了也跟着变（峰谷价按半小时切，整点、半点的分界都对得上）。
// 用别的日志存储（store@1）时这个目录是空的，方块图也是空的。

import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Cost, Price, UsageSource } from "../cost/types.ts";
import type { Usage } from "uncarved";

const PLUGIN_REQUEST = "";
const USAGE_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;

function addUsage(to: Usage, u: Usage): Usage {
  for (const k of USAGE_FIELDS) {
    const v = u[k];
    if (typeof v === "number" && Number.isFinite(v)) to[k] = (to[k] ?? 0) + v;
  }
  return to;
}

function usageOf(value: unknown): Usage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const out: Usage = {};
  for (const k of USAGE_FIELDS) {
    const v = (value as Record<string, unknown>)[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 读日志事件里的用量；优先用 cost@1.usagesIn，jade/cost 未启用时只数 token */
function extractUsages(e: UsageSource, cost?: Cost): { model: string; usage: Usage }[] {
  if (cost?.usagesIn) {
    try {
      return cost.usagesIn(e);
    } catch {}
  }
  const usage = usageOf((e.data as { usage?: unknown } | null | undefined)?.usage);
  if (!usage) return [];
  const one = e.type === "model.responded" ? { model: e.origin?.by === "model" ? (e.origin.model ?? PLUGIN_REQUEST) : PLUGIN_REQUEST, usage } : e.origin?.by === "plugin" ? { model: PLUGIN_REQUEST, usage } : undefined;
  if (!one) return [];
  const raw = e.type === "model.responded" ? undefined : (e.data as { byModel?: unknown } | null | undefined)?.byModel;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [one];
  const out: { model: string; usage: Usage }[] = [];
  const left: Usage = { ...one.usage };
  for (const [model, value] of Object.entries(raw)) {
    const u = usageOf(value);
    if (!u) continue;
    const part: Usage = {};
    for (const k of USAGE_FIELDS) {
      const n = Math.min(u[k] ?? 0, left[k] ?? 0);
      if (n > 0) {
        part[k] = n;
        left[k] = (left[k] ?? 0) - n;
      }
    }
    if (Object.keys(part).length) out.push({ model, usage: part });
  }
  const rest: Usage = {};
  for (const k of USAGE_FIELDS) if ((left[k] ?? 0) > 0) rest[k] = left[k];
  if (Object.keys(rest).length) out.push({ model: PLUGIN_REQUEST, usage: rest });
  return out.length ? out : [one];
}

function calcCost(u: Usage, p: Price, cost: Cost): number {
  if (cost.costOf) {
    try {
      return cost.costOf(u, p);
    } catch {
      // 单价服务异常时退回本地计算，不崩整个活跃度统计
    }
  }
  const n = (v: number | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const read = n(u.cacheReadTokens);
  const write = n(u.cacheWriteTokens);
  const plain = Math.max(0, n(u.inputTokens) - read - write);
  return (plain * p.input + read * (p.cacheRead ?? p.input) + write * (p.cacheWrite ?? p.input) + n(u.outputTokens) * p.output) / 1_000_000;
}

function currencyOf(p: Price, cost: Cost): string {
  if (cost.currencyOf) {
    try {
      return cost.currencyOf(p);
    } catch {}
  }
  return (p.currency ?? "USD").toUpperCase();
}

/** 用量合在一起的时段：半小时 */
const SLOT_MS = 30 * 60 * 1000;

/** 一个时段里一个模型的用量合计：定价时按时段开头取单价 */
interface UsageSlot {
  /** 时段开头（毫秒） */
  at: number;
  /** PLUGIN_REQUEST 是插件自己的请求：按当前模型定价（同 jade/cost） */
  model: string;
  usage: Usage;
}

interface Counts {
  /** 日期 YYYY-MM-DD → 人工消息数（含一轮中途说的话） */
  messages: Record<string, number>;
  /** 日期 → 正常完成的轮次（turn.ended 的 reason 是 end） */
  turns: Record<string, number>;
  /** 日期 → 中断或报错的轮次 */
  interrupted: Record<string, number>;
  /** 用量，按（时段, 模型）合计 */
  usage: UsageSlot[];
  /** 插件事件的类型 → 日期 → 条数：取的时候问渲染器哪些是用户说的话（旧版 jade/steer 的 said） */
  events: Record<string, Record<string, number>>;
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
  /** 这种插件事件记的是用户说的话（渲染器声明了 as: "user"）：算作人工消息 */
  userEvent?: (type: string) => boolean;
}

export interface ActivityResult {
  /** 人工消息数（不含插件的自动续写、提醒，含一轮中途说的话） */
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
const VERSION = 10;

/** 本机时区的日期 YYYY-MM-DD */
export function localDay(at: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`;
}

const emptyCounts = (): Counts => ({ messages: {}, turns: {}, interrupted: {}, usage: [], events: {} });

/** 一行里事件的类型和时间：插件事件很多，只为数条数不整行解析。日志的每行按 v、id、seq、at、type 的顺序开头 */
const HEAD = /^\{"v":\d+,"id":"[^"]*","seq":\d+,"at":"([^"]+)","type":"([^"]+)"/;

function bump(days: Record<string, number>, day: string, n = 1): void {
  days[day] = (days[day] ?? 0) + n;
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
    parent?: unknown;
  };
}

/** 一个日志文件里的各项统计 */
async function countLog(file: string, cost?: Cost): Promise<Counts> {
  const counts = emptyCounts();
  const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  let first = true;
  let child = false;
  /** 有一轮正在跑：这时收到的消息是并进这一轮的（宪法 4.4），不开新的一轮 */
  let open = false;
  /** 正在跑的这一轮是人发起的，或者人中途说了话（插件的自动续写、提醒引出的轮次不是） */
  let human = false;
  /** 人发起的一轮被输出上限截断了（max_tokens）的那天：插件接着续写的轮次仍算它的；没有续写就算中断 */
  let cut: string | undefined;
  const slots = new Map<string, UsageSlot>();
  try {
    for await (const line of lines) {
      if (first) {
        first = false;
        // 第一行是 session.started：子 Agent 的对话不计消息、轮次和用量
        if (line.includes('"session.started"') && line.includes('"parent"')) {
          try {
            const e = JSON.parse(line) as LogLine;
            if (e.type === "session.started" && e.data?.parent) child = true;
          } catch {}
        }
        // 子 Agent 的对话什么都不计：不用往下读
        if (child) break;
      }
      // 插件事件只数条数（不解析）；带用量的还要往下走
      const head = HEAD.exec(line);
      if (head && head[2]!.includes("/")) {
        const at = new Date(head[1]!);
        if (!Number.isNaN(at.getTime())) bump((counts.events[head[2]!] ??= {}), localDay(at));
      }
      // 先按字面筛：绝大多数行是模型的回复和工具结果，不解析
      if (!line.includes('"input.received"') && !line.includes('"turn.ended"') && !line.includes('"usage"')) continue;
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

      // /retry 也开始一轮（只在空闲时收）：之后中途说的话并进它，不另算一轮
      if (e.type === "input.received" && e.data?.kind === "retry") {
        open = true;
        continue;
      }
      if (e.type === "input.received" && e.data?.kind === "message") {
        const content = e.data.content;
        // 内核把所有 input.received 的 origin 都写成 user；真正的人工消息看内容块的 origin。
        // 空 content 是旧日志里的简写，退回事件的 origin。
        const fromUser = Array.isArray(content) && (content.length === 0 ? e.origin?.by === "user" : content.some((b) => b?.origin?.by === "user"));
        if (fromUser) bump(counts.messages, day);
        // 一轮进行中收到的：并进这一轮，人说了话这一轮就算人的
        if (open) {
          if (fromUser) human = true;
          continue;
        }
        open = true;
        if (cut !== undefined && !fromUser) {
          human = true; // jade/continue 的续写：还是那个人的任务
        } else {
          if (cut !== undefined) bump(counts.interrupted, cut);
          human = fromUser;
        }
        cut = undefined;
        continue;
      }
      if (e.type === "turn.ended") {
        open = false;
        // 插件自动续写、待办提醒引出的轮次不算；被截断的先记下，看下一条输入是不是续写
        if (!human) continue;
        human = false;
        if (e.data?.reason === "max_tokens") cut = day;
        else bump(e.data?.reason === "end" ? counts.turns : counts.interrupted, day);
        continue;
      }
      // 子 Agent 的用量按它自己用的模型分开（cost@1.usagesIn），各按各的单价
      for (const used of extractUsages(e, cost)) {
        const slot = Math.floor(at.getTime() / SLOT_MS) * SLOT_MS;
        const key = `${slot} ${used.model}`;
        let s = slots.get(key);
        if (!s) slots.set(key, (s = { at: slot, model: used.model, usage: {} }));
        addUsage(s.usage, used.usage);
      }
    }
  } finally {
    lines.close();
  }
  // 截断之后日志就结束了：没有续写，算中断（日志再长出来时整份重数）
  if (cut !== undefined) bump(counts.interrupted, cut);
  counts.usage = [...slots.values()];
  return counts;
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
      next[name] = { size: st.size, mtime: st.mtimeMs, ...(await countLog(file, options.cost)) };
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

  const answers = new Map<string, boolean>();
  const userEvent = (type: string): boolean => {
    let user = answers.get(type);
    if (user === undefined) {
      try {
        user = options.userEvent?.(type) === true;
      } catch {
        user = false;
      }
      answers.set(type, user);
    }
    return user;
  };
  const usage: UsageSlot[] = [];
  for (const f of Object.values(next)) {
    for (const [day, n] of Object.entries(f.messages)) bump(result.messages, day, n);
    for (const [day, n] of Object.entries(f.turns)) bump(result.turns, day, n);
    for (const [day, n] of Object.entries(f.interrupted)) bump(result.interrupted, day, n);
    for (const [type, days] of Object.entries(f.events)) {
      if (!userEvent(type)) continue;
      for (const [day, n] of Object.entries(days)) bump(result.messages, day, n);
    }
    usage.push(...f.usage);
  }

  for (const u of usage) {
    const at = new Date(u.at);
    if (Number.isNaN(at.getTime())) continue;
    const day = localDay(at);
    bump(result.tokens, day, (u.usage.inputTokens ?? 0) + (u.usage.outputTokens ?? 0));
    const model = u.model !== PLUGIN_REQUEST ? u.model : (options.currentModel?.() ?? "");
    if (!options.cost || !model) continue;
    let rate: Price | undefined;
    try {
      rate = options.cost.price(model, at);
    } catch {
      // 单价服务出错：这项不计钱，Token 仍在
    }
    if (!rate) continue;
    bump((result.costs[currencyOf(rate, options.cost)] ??= {}), day, calcCost(u.usage, rate, options.cost));
  }
  return result;
}

/** 测试用：忘掉进程里的那份 */
export function forgetActivity(): void {
  memory.clear();
}
