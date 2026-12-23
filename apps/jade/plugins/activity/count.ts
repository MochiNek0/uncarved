// jade/activity 的统计（原来是 jade/desktop 的 activity 方法，decoupling.md 4.2）：每天的人工消息、正常完成的轮次、Token 数和估算费用。
// 都从会话日志里数，经核心的 jade@1.logs（全部会话和版本号）、jade@1.history（读一个会话，可以只读新的部分），
// 不认日志存在哪、什么格式。子 Agent 的对话不计消息、轮次和用量（它的用量由 jade/task 等插件记在根会话里）。
// 日期按本机时区。日志只追加：每个会话记一份结果和数到的位置（$JADE_HOME/cache/activity.json），版本没变的不再读，
// 变了的从上次数到的地方接着数。
// 用量按（半小时, 模型）合起来记，不是一条请求一条：缓存的大小跟着用过的时段走，不跟着请求数涨；
// 费用在取的时候按那个半小时开头的单价算，单价改了也跟着变（峰谷价按半小时切，整点、半点的分界都对得上）。
// 会话日志会被删（过期清理、用户删会话），数过的数字不能跟着没：删之前（jade@1.beforeDelete）和发现会话不见了时，
// 把它的数字（没有对话内容）追加进 $JADE_HOME/state/activity-archive.jsonl，之后一直算进去。它不是缓存，删了找不回来。
// 日志存储列不出全部会话时（store@1 没有 list），方块图是空的。

import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Cost, Price, UsageSource } from "../cost/types.ts";
import type { LogEvent, Usage } from "uncarved";
import type { ActivityData } from "./types.ts";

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

/** 数到一半的状态：一轮跨过两次读时接着用 */
interface Progress {
  /** 子 Agent 的对话：什么都不计 */
  child: boolean;
  /** 有一轮正在跑：这时收到的消息是并进这一轮的（宪法 4.4），不开新的一轮 */
  open: boolean;
  /** 正在跑的这一轮是人发起的，或者人中途说了话（插件的自动续写、提醒引出的轮次不是） */
  human: boolean;
  /** 人发起的一轮被输出上限截断了（max_tokens）的那天：插件接着续写的轮次仍算它的；没有续写就算中断 */
  cut?: string;
}

/** 缓存里一个会话的结果 */
interface LogCount extends Counts, Progress {
  /** jade@1.logs 给的版本号 */
  version: string;
  /** 数到的最后一个事件的 seq */
  last: number;
}

/** 读日志：jade@1 的 logs、history */
export interface LogSource {
  logs(): Promise<{ session: string; version: string }[] | undefined>;
  history(session: string, from?: number): Promise<LogEvent[]>;
}

export interface ActivityOptions {
  /** jade/cost 的单价服务；没有时不计费用 */
  cost?: Cost;
  /** 插件自己的请求没有模型名，按当前模型定价 */
  currentModel?: () => string;
  /** 这种插件事件记的是用户说的话（渲染器声明了 as: "user"）：算作人工消息 */
  userEvent?: (type: string) => boolean;
}

export type ActivityResult = ActivityData;

/** 缓存的格式；改了数法时加一，旧的作废 */
const VERSION = 11;

/** 存档里一行：一个会话的数字。同一个会话可以有几行（归档后又接着用过），取数得最多的那行 */
interface Archived extends Counts {
  /** 行的格式。存档没法重算，改格式时旧的行也要能读，不像缓存那样作废 */
  v: 1;
  session: string;
  last: number;
}

const archiveFile = (home: string) => path.join(home, "state", "activity-archive.jsonl");

/** 读存档：会话 → 它的数字；坏的行（写到一半断电）跳过 */
async function readArchive(home: string): Promise<Map<string, Archived>> {
  const out = new Map<string, Archived>();
  const text = await readFile(archiveFile(home), "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return "";
    throw e;
  });
  const obj = (v: unknown) => typeof v === "object" && v !== null;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const a = JSON.parse(line) as Archived;
      if (a.v !== 1 || typeof a.session !== "string" || typeof a.last !== "number") continue;
      if (![a.messages, a.turns, a.interrupted, a.events].every(obj) || !Array.isArray(a.usage)) continue;
      if (a.last >= (out.get(a.session)?.last ?? 0)) out.set(a.session, a);
    } catch {}
  }
  return out;
}

/** 把这些会话的数字追加进存档（也放进 archive）；没有数字的、存档里已经数到这里的不写 */
async function addToArchive(home: string, archive: Map<string, Archived>, logs: Record<string, LogCount>): Promise<void> {
  const lines: string[] = [];
  for (const [session, c] of Object.entries(logs)) {
    if (c.child || c.last <= (archive.get(session)?.last ?? 0)) continue;
    const interrupted = { ...c.interrupted };
    // 截断之后没有续写：算中断（同下面的合计）
    if (c.cut !== undefined) bump(interrupted, c.cut);
    const a: Archived = { v: 1, session, last: c.last, messages: c.messages, turns: c.turns, interrupted, usage: c.usage, events: c.events };
    if (![a.messages, a.turns, a.interrupted, a.events].some((o) => Object.keys(o).length) && a.usage.length === 0) continue;
    archive.set(session, a);
    lines.push(JSON.stringify(a));
  }
  if (lines.length === 0) return;
  await mkdir(path.dirname(archiveFile(home)), { recursive: true });
  // 前面的换行：上次写到一半断了的那行不会和这次的连在一起
  await appendFile(archiveFile(home), `\n${lines.join("\n")}\n`);
}

/** 本机时区的日期 YYYY-MM-DD */
export function localDay(at: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`;
}

const emptyCounts = (): Counts => ({ messages: {}, turns: {}, interrupted: {}, usage: [], events: {} });

function bump(days: Record<string, number>, day: string, n = 1): void {
  days[day] = (days[day] ?? 0) + n;
}

interface EventData {
  kind?: string;
  content?: { origin?: { by?: string } }[];
  reason?: string;
  usage?: unknown;
  parent?: unknown;
}

const fresh = (): LogCount => ({ ...emptyCounts(), child: false, open: false, human: false, version: "", last: 0 });

/** 接着数一个会话的事件（按 seq 顺序），改的是 c */
function countEvents(c: LogCount, events: readonly LogEvent[], cost?: Cost): void {
  const slots = new Map<string, UsageSlot>(c.usage.map((u) => [`${u.at} ${u.model}`, u]));
  for (const e of events) {
    c.last = Math.max(c.last, e.seq);
    // 第一条是 session.started：子 Agent 的对话不计消息、轮次和用量
    if (e.type === "session.started" && (e.data as EventData | undefined)?.parent) c.child = true;
    if (c.child) continue;
    const at = new Date(e.at);
    if (Number.isNaN(at.getTime())) continue;
    const day = localDay(at);
    const data = (typeof e.data === "object" && e.data !== null ? e.data : {}) as EventData;
    // 插件事件数条数：取的时候问渲染器哪些是用户说的话
    if (e.type.includes("/")) bump((c.events[e.type] ??= {}), day);

    // /retry 也开始一轮（只在空闲时收）：之后中途说的话并进它，不另算一轮
    if (e.type === "input.received" && data.kind === "retry") {
      c.open = true;
      continue;
    }
    if (e.type === "input.received" && data.kind === "message") {
      const content = data.content;
      // 内核把所有 input.received 的 origin 都写成 user；真正的人工消息看内容块的 origin。
      // 空 content 是旧日志里的简写，退回事件的 origin。
      const fromUser = Array.isArray(content) && (content.length === 0 ? e.origin?.by === "user" : content.some((b) => b?.origin?.by === "user"));
      if (fromUser) bump(c.messages, day);
      // 一轮进行中收到的：并进这一轮，人说了话这一轮就算人的
      if (c.open) {
        if (fromUser) c.human = true;
        continue;
      }
      c.open = true;
      if (c.cut !== undefined && !fromUser) {
        c.human = true; // jade/continue 的续写：还是那个人的任务
      } else {
        if (c.cut !== undefined) bump(c.interrupted, c.cut);
        c.human = fromUser;
      }
      delete c.cut;
      continue;
    }
    if (e.type === "turn.ended") {
      c.open = false;
      // 插件自动续写、待办提醒引出的轮次不算；被截断的先记下，看下一条输入是不是续写
      if (!c.human) continue;
      c.human = false;
      if (data.reason === "max_tokens") c.cut = day;
      else bump(data.reason === "end" ? c.turns : c.interrupted, day);
      continue;
    }
    // 带用量的事件（模型的回复、插件记的用量）：子 Agent 的用量按它自己用的模型分开（cost@1.usagesIn），各按各的单价
    if (data.usage === undefined) continue;
    for (const used of extractUsages(e as UsageSource, cost)) {
      const slot = Math.floor(at.getTime() / SLOT_MS) * SLOT_MS;
      const key = `${slot} ${used.model}`;
      let s = slots.get(key);
      if (!s) slots.set(key, (s = { at: slot, model: used.model, usage: {} }));
      addUsage(s.usage, used.usage);
    }
  }
  c.usage = [...slots.values()];
}

/** 读一个会话变了的部分接着数；日志不是接着上次的（被改写了）就整份重数 */
async function recount(source: LogSource, session: string, version: string, old: LogCount | undefined, cost?: Cost): Promise<LogCount> {
  if (old && old.last > 0) {
    const events = await source.history(session, old.last + 1);
    if (events.length === 0 || events[0]!.seq === old.last + 1) {
      const next: LogCount = structuredClone(old);
      countEvents(next, events, cost);
      next.version = version;
      return next;
    }
  }
  const next = fresh();
  countEvents(next, await source.history(session), cost);
  next.version = version;
  return next;
}

/** 进程里的那份（按 home）：同一个 jade 里第二次取不用再读缓存文件 */
const memory = new Map<string, Record<string, LogCount>>();

/**
 * 把全部会话数到最新，返回还在的会话的数字和存档；列不出会话时 undefined。
 * all：还在的会话也写进存档（日志马上要被删了）；平时只存已经不见了的
 */
async function count(source: LogSource, home: string, cost: Cost | undefined, all: boolean): Promise<{ live: Record<string, LogCount>; archive: Map<string, Archived> } | undefined> {
  const cacheFile = path.join(home, "cache", "activity.json");
  const logs = await source.logs();
  if (!logs) return undefined;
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
  for (const { session, version } of logs) {
    const old = cache[session];
    if (old && old.version === version) {
      next[session] = old;
      continue;
    }
    // 子 Agent 的对话什么都不计：变了也不用读
    if (old?.child) {
      next[session] = { ...old, version };
      changed = true;
      continue;
    }
    try {
      next[session] = await recount(source, session, version, old, cost);
      changed = true;
    } catch {
      // 读不了的跳过，下次再试
      if (old) next[session] = old;
    }
  }
  const gone = Object.fromEntries(Object.entries(cache).filter(([n]) => !next[n]));
  if (Object.keys(gone).length) changed = true;
  let archive = new Map<string, Archived>();
  let kept = next;
  try {
    archive = await readArchive(home);
    await addToArchive(home, archive, all ? { ...gone, ...next } : gone);
  } catch {
    // 存档读不了、写不了：不见了的先留在缓存里，下次再存
    kept = { ...gone, ...next };
  }
  memory.set(home, kept);
  if (changed) {
    try {
      await mkdir(path.dirname(cacheFile), { recursive: true });
      const tmp = `${cacheFile}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(tmp, JSON.stringify({ version: VERSION, logs: kept }));
      await rename(tmp, cacheFile);
    } catch {
      // 缓存写不了：下次再数一遍
    }
  }
  return { live: kept, archive };
}

/** 日志马上要被删了：数到最新，全部记进存档 */
export async function archiveActivity(source: LogSource, home: string, cost?: Cost): Promise<void> {
  await count(source, home, cost, true);
}

/** 全部会话每天的活跃度，包括日志已经删掉的（存档）；列不出会话时是空的 */
export async function activity(source: LogSource, home: string, options: ActivityOptions = {}): Promise<ActivityResult> {
  const result: ActivityResult = { messages: {}, turns: {}, interrupted: {}, tokens: {}, costs: {} };
  const counted = await count(source, home, options.cost, false);
  if (!counted) return result;
  const { live, archive } = counted;
  // 还在的会话以日志为准，存档里的那份不重复算
  const sessions: (Counts & Partial<Progress>)[] = [...Object.values(live), ...[...archive].filter(([session]) => !live[session]).map(([, a]) => a)];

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
  for (const f of sessions) {
    for (const [day, n] of Object.entries(f.messages)) bump(result.messages, day, n);
    for (const [day, n] of Object.entries(f.turns)) bump(result.turns, day, n);
    for (const [day, n] of Object.entries(f.interrupted)) bump(result.interrupted, day, n);
    // 截断之后日志就结束了（还没有续写）：先算中断，续写来了再数时改过来
    if (f.cut !== undefined && !f.child) bump(result.interrupted, f.cut);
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
