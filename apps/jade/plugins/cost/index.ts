// jade/cost：按单价把会话的 token 用量换算成钱，显示在状态栏上；/cost 列出每个模型用了多少。
//
// 单价不内置（价格会变，兼容服务上的模型名也各不相同）。两个来源，前一个优先：
// - /model 里给模型填的（存在 models.json，可以分时段、用美元或人民币），经 models@1.price 取；
// - $JADE_HOME/config.json，单位是每百万 token（下面的数字只是示例），currency 不写时是美元：
//
//   { "jade/cost": { "prices": { "claude-opus": { "input": 15, "output": 75, "cacheRead": 1.5, "cacheWrite": 18.75 } } } }
//
//   键是模型名或它的前缀（最长的前缀算数）；cacheRead、cacheWrite 不写时按 input 算。
//
// 每个回复按它的时间（事件的 at）取单价，所以峰谷价按请求发生的时段算。不同货币分开合计，不换算。
// 没有单价的模型只计 token，不计钱。用量来自日志：模型的每次回复，以及插件自己发的请求（压缩的总结、auto 模式的审查、子 Agent），
// 后者不知道用的是哪个模型，按会话当前的模型算；子 Agent 的用量带着按模型分的（byModel），按它自己用的模型算。状态栏的合计每轮结束时记进 derived，恢复会话后接着算；/cost 每次从整份日志重算。

import type { Usage } from "uncarved";
import { definePlugin, type Jade, type SessionContext } from "@uncarved/jade-api";
import type { LogEvent } from "uncarved";
import type { Commands } from "../commands/types.ts";
import type { Cost, Price, SessionUsage, SessionUsageEvent } from "./types.ts";
import type { Models } from "../models/types.ts";
import { addUsage, costOf, currencyOf, money, PLUGIN_REQUEST, usageIn, usagesIn } from "./usage.ts";
import { cacheReport, prefixWatcher } from "./cache.ts";
import { UsageMeter } from "./meter.ts";

export type { Price };
export { costOf, money };
type Totals = Record<string, Required<Usage>>;
/** 货币 → 金额 */
type Money = Record<string, number>;

/** 以前的版本在 derived 里记的是 token 合计（Totals），恢复这样的会话时按现在的单价折算 */
const OLD_KEY = "jade/cost/usage";
/** 状态栏的合计：货币 → 金额 */
const KEY = "jade/cost/spent";
/** 插件自己发的请求没有记模型名时记在这个名字下，算钱时按当前模型 */
const UNKNOWN = PLUGIN_REQUEST;

/** 用量的快照记在 derived 的这个键下：恢复会话时状态栏的上下文、缓存、累计用量接着算 */
const METER_KEY = "jade/cost/meter";
/** 记着用量的会话最多这么多个（关掉的会话留着，子 Agent 结束后还能看） */
const MAX_SESSIONS = 200;

/**
 * 进程里各会话的用量（状态栏，decoupling.md 4.2；原来由 jade/desktop 算、经 usage 通知给界面）。
 * process() 建、session() 往里写：和 jade/models 一样用模块里的变量把两边连起来
 */
interface Board {
  usage: Map<string, SessionUsage>;
  /** 打开着的会话：第一次问它的用量时从 derived 里的快照恢复（恢复、分叉出来的会话没跑过一轮之前没有别的时机） */
  restore: Map<string, () => void>;
  listeners: Set<(e: SessionUsageEvent) => void>;
}
let board: Board | undefined;

function publish(b: Board, session: string, info: SessionUsage): void {
  if (!Object.keys(info).length) return;
  const prev = b.usage.get(session);
  b.usage.delete(session);
  const merged: SessionUsage = { ...prev, ...info };
  if ("limit" in info && !info.limit) delete merged.limit;
  b.usage.set(session, merged);
  // 挤掉最早的，开着的会话（b.restore 里有）不挤：它们的用量只在通知到时才更新，挤掉了就一直是空的
  if (b.usage.size > MAX_SESSIONS) {
    for (const k of [...b.usage.keys()]) {
      if (b.usage.size <= MAX_SESSIONS) break;
      if (!b.restore.has(k)) b.usage.delete(k);
    }
  }
  const event = { session, ...info };
  for (const fn of [...b.listeners]) {
    try {
      fn(event);
    } catch {
      // 一个订阅者出错不影响别的
    }
  }
}

/** 配置里的 prices；写错的条目忽略 */
export function parsePrices(value: unknown): Record<string, Price> {
  const out: Record<string, Price> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  for (const [model, raw] of Object.entries(value)) {
    const p = (raw ?? {}) as Record<string, unknown>;
    const input = num(p.input);
    const output = num(p.output);
    if (input === undefined || output === undefined) continue;
    const cacheRead = num(p.cacheRead);
    const cacheWrite = num(p.cacheWrite);
    const currency = typeof p.currency === "string" && p.currency.trim() ? p.currency.trim().toUpperCase() : undefined;
    out[model] = { input, output, ...(cacheRead !== undefined ? { cacheRead } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {}), ...(currency ? { currency } : {}) };
  }
  return out;
}

/** 模型的单价：名字完全相同的，否则最长的前缀 */
export function priceOf(prices: Record<string, Price>, model: string): Price | undefined {
  let best: string | undefined;
  for (const key of Object.keys(prices)) if (model.startsWith(key) && (best === undefined || key.length > best.length)) best = key;
  return best === undefined ? undefined : prices[best];
}

function add(totals: Totals, model: string, u: Usage): void {
  addUsage((totals[model] ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), u);
}

function addMoney(to: Money, p: Price, amount: number): void {
  const c = currencyOf(p);
  to[c] = (to[c] ?? 0) + amount;
}

const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** 取单价：先 models@1.price（/model 里填的），再配置里的。可选服务用的时候再取（设计 3.3） */
export function pricer(config: Record<string, unknown>, models: () => Models | undefined) {
  const prices = parsePrices(config.prices);
  const price = (model: string, at: Date = new Date()): Price | undefined => {
    try {
      const p = models()?.price?.(model, at);
      if (p) return p;
    } catch {
      // 模型插件出错时退回配置里的
    }
    return priceOf(prices, model);
  };
  /** 日志里的模型名；插件自己发的请求按会话（session）用的模型，不是新会话的默认 */
  const forLogged = (model: string, at: Date, session: string) => price(model === UNKNOWN ? (models()?.current(session)?.model ?? "") : model, at);
  return { price, forLogged };
}

export default definePlugin({
  process(ctx) {
    const { price, forLogged } = pricer(ctx.config, () => ctx.service<Models>("models@1"));
    // jade/compact 按缓存价和原价的比例判断提前清理划不划算；jade/desktop 的方块图和状态栏也经 cost@1 算用量与费用
    const b: Board = (board = { usage: new Map(), restore: new Map(), listeners: new Set() });
    ctx.signal.addEventListener("abort", () => {
      if (board === b) board = undefined;
    });
    /** 正在从日志算的、算过但没有用量的会话（这个进程里没开过的：重启后点进一个结束了的子 Agent） */
    const loading = new Set<string>();
    const empty = new Set<string>();
    /** 没开着、也没记着的会话：从日志（jade@1.history）算一次，算好经 subscribe 推给订阅的人 */
    const load = (id: string) => {
      const history = ctx.service<Jade>("jade@1")?.history;
      if (!history || loading.has(id) || empty.has(id)) return;
      loading.add(id);
      void history(id)
        .then((events) => {
          if (ctx.signal.aborted || b.usage.has(id) || b.restore.has(id)) return;
          const info: SessionUsage = new UsageMeter().replay(events);
          // 上下文窗口：日志里最后一次回复用的模型
          const last = events.findLast((e) => e.type === "model.responded" && e.origin?.by === "model");
          const model = last?.origin?.by === "model" ? last.origin.model : undefined;
          try {
            const window = model ? ctx.service<Models>("models@1")?.describe?.(model)?.contextWindow : undefined;
            if (window) info.limit = window;
          } catch {
            // 没有模型的信息：不显示上下文占比
          }
          if (Object.keys(info).length === 0) {
            if (empty.size >= MAX_SESSIONS) empty.clear();
            empty.add(id);
            return;
          }
          publish(b, id, info);
        })
        .catch(() => {
          // 读不了日志：当作没有用量
        })
        .finally(() => loading.delete(id));
    };
    ctx.provide("cost@1", (caller) => ({
      price,
      usageIn,
      usagesIn,
      costOf,
      currencyOf,
      money,
      usage: (session: string) => {
        const id = String(session);
        b.restore.get(id)?.();
        const u = b.usage.get(id);
        if (!u && !b.restore.has(id)) load(id);
        return u ? { ...u } : undefined;
      },
      subscribe(fn: (e: SessionUsageEvent) => void) {
        if (typeof fn !== "function") throw new Error("subscribe listener must be a function");
        b.listeners.add(fn);
        const off = () => void b.listeners.delete(fn);
        caller.onDispose(off);
        return off;
      },
    }) satisfies Cost);
    ctx.service<Commands>("commands@1")?.register({
      name: "cost",
      description: "show this session's token usage per model, and what it cost at the configured prices",
      instant: true,
      async run(_args, { sessions }) {
        const s = sessions.current;
        if (!s) return "No session is open.";
        const totals: Totals = {};
        const spent: Record<string, Money> = {};
        const history = await s.history({ media: false });
        for (const e of history) {
          for (const u of usagesIn(e)) {
            add(totals, u.model, u.usage);
            const p = forLogged(u.model, new Date(e.at), s.id);
            if (p) addMoney((spent[u.model] ??= {}), p, costOf(u.usage, p));
          }
        }
        const rows = Object.entries(totals).map(([model, u]) => {
          const cached = u.cacheReadTokens ? `, ${tokens(u.cacheReadTokens)} from cache` : "";
          return `${model === UNKNOWN ? "plugin requests (compaction, review, sub-agents)" : model}: ${tokens(u.inputTokens)} in${cached}, ${tokens(u.outputTokens)} out${spent[model] ? ` · ${money(spent[model])}` : ""}`;
        });
        if (rows.length === 0) return "No model usage in this session yet.";
        const sum: Money = {};
        for (const m of Object.values(spent)) for (const [c, n] of Object.entries(m)) sum[c] = (sum[c] ?? 0) + n;
        const priced = Object.keys(sum).length > 0;
        const hint = `No price is set for ${priced ? "some of these models" : "these models"}: set one in /model (Manage models… → the model → Settings… → Price), or add {"jade/cost": {"prices": {"<model name or prefix>": {"input": <per million tokens>, "output": <…>, "currency": "USD"}}}} to ${ctx.home}/config.json`;
        const unpriced = Object.keys(totals).some((m) => !spent[m]);
        return [...rows, ...(priced ? [`Total: ${money(sum)}`] : []), ...cacheReport(history, `${ctx.plugin}/prefix`), ...(unpriced ? [hint] : [])].join("\n");
      },
    });
  },

  session(ctx) {
    meter(ctx);
    // 最后一个改请求的 hook 之后看前缀有没有沿用上一次的（见 cache.ts）；子 Agent 也记，事后查日志用
    const watch = prefixWatcher();
    ctx.kernel.hook({
      kind: "transform",
      point: "model.before",
      order: 1000,
      optional: true,
      fn: async (req, hook) => {
        const change = watch(req);
        if (change) await hook.emit("prefix", change);
      },
    });
    // 前端没有状态栏：不用算
    if (!ctx.status) return;
    const { forLogged } = pricer(ctx.config, () => ctx.service<Models>("models@1"));
    let spent: Money | undefined;
    /** 上次记进 derived 之后又算了钱：没有单价时不往日志里写空的合计 */
    let dirty = false;
    /** 一轮已经结束、下一轮还没开始：这时到的用量（被中断的子 Agent 在 turn.ended 之后才记）马上记进 derived，不等下一轮 */
    let between = false;
    // short 只是金额：窄的时候用它，桌面版也拿它配上自己界面语言的"花费"
    const show = () => ctx.status?.(spent && Object.keys(spent).length ? { text: `spent ${money(spent)}`, short: money(spent), role: "cost" } : undefined);
    /** 从上次记下的合计接着算，并显示出来 */
    const restore = (derived: Readonly<Record<string, unknown>>): Money => {
      if (spent) return spent;
      const saved = derived[KEY] as Money | undefined;
      spent = saved ? { ...saved } : {};
      if (!saved) {
        for (const [model, u] of Object.entries((derived[OLD_KEY] as Totals | undefined) ?? {})) {
          const p = forLogged(model, new Date(), ctx.session.id);
          if (p) addMoney(spent, p, costOf(u, p));
        }
      }
      show();
      return spent;
    };
    // 恢复的会话一打开就显示：不等下一个事件，那要到用户再发一条消息才有
    ctx.session.afterTurn(() => void restore(ctx.session.state().derived));
    ctx.kernel.hook({
      kind: "observe",
      point: "event",
      fn: async (e, hook) => {
        const total = restore(hook.derived);
        if (e.type === "input.received" || e.type === "model.requested") between = false;
        const parts = usagesIn(e);
        if (parts.length) {
          for (const u of parts) {
            const p = forLogged(u.model, new Date(e.at), ctx.session.id);
            if (p) {
              addMoney(total, p, costOf(u.usage, p));
              dirty = true;
            }
          }
          if (dirty) show();
          if (between && dirty) {
            dirty = false;
            await hook.record(KEY, total);
          }
        } else if (e.type === "turn.ended") {
          between = true;
          if (dirty) {
            dirty = false;
            await hook.record(KEY, total);
          }
        }
      },
    });
  },
});

/**
 * 一个会话的用量：跟着运行时通知算（增量估速度，回复到了换成准确值），每轮结束时把快照记进 derived，恢复会话时接着算。
 * 子 Agent 的会话也算：界面看子 Agent 的对话时状态栏显示它自己的
 */
function meter(ctx: SessionContext): void {
  const b = board;
  if (!b) return;
  const id = ctx.session.id;
  const m = new UsageMeter();
  const models = () => ctx.service<Models>("models@1");
  /** 上下文窗口：会话用的模型的（子 Agent 可能用别的模型） */
  const limit = (): SessionUsage => {
    try {
      const mine = ctx.session.model;
      const info = (mine ? models()?.describe?.(mine) : undefined) ?? models()?.current(id);
      return info?.contextWindow ? { limit: info.contextWindow } : {};
    } catch {
      return {};
    }
  };
  let restored = false;
  /** 上次记进 derived 之后又有了用量 */
  let dirty = false;
  /** 一轮已经结束、下一轮还没开始：这时到的子 Agent 用量马上记进 derived，不等下一轮 */
  let between = false;
  /** 正在从日志文件重算：这期间来的事件先收着，算完再接上 */
  let replaying: LogEvent[] | undefined;
  const count = (e: LogEvent) => {
    const info = m.event(e);
    if (!info) return;
    dirty = true;
    publish(b, id, { ...info, ...limit() });
  };
  const restore = () => {
    if (restored) return;
    restored = true;
    let state;
    try {
      state = ctx.session.state();
    } catch {
      // 会话还没建好：下一次再试
      restored = false;
      return;
    }
    const saved = state.derived[METER_KEY];
    if (saved !== undefined) return publish(b, id, { ...m.restore(saved), ...limit() });
    // 没有快照、又说过话：这个改动之前记的会话。从它的日志重算一次，下一轮结束时记下快照（旧版 jade 没有 history() 时不算）
    if (state.messages.length === 0 || !ctx.session.history) return;
    replaying = [];
    void ctx.session
      .history({ media: false })
      .then((events) => {
        if (ctx.signal.aborted) return;
        const info = m.replay(events);
        const last = events.at(-1)?.seq ?? -1;
        const early = replaying ?? [];
        replaying = undefined;
        dirty = true;
        publish(b, id, { ...info, ...limit() });
        for (const e of early) if (e.seq > last) count(e);
      })
      .catch(() => {
        if (ctx.signal.aborted) return;
        const early = replaying ?? [];
        replaying = undefined;
        for (const e of early) count(e);
      });
  };
  b.restore.set(id, restore);
  ctx.signal.addEventListener("abort", () => b.restore.get(id) === restore && b.restore.delete(id), { once: true });
  ctx.session.afterTurn(restore);
  ctx.session.subscribe((n) => {
    if (n.type === "delta") {
      if (n.delta.kind === "reset") return m.reset();
      const info = m.delta(n.delta.text);
      if (info) publish(b, id, info);
      return;
    }
    if (n.type !== "event") return;
    const e = n.event as LogEvent;
    if (e.type !== "model.responded" && e.origin.by !== "plugin") return;
    restore();
    if (replaying) replaying.push(e);
    else count(e);
  });
  ctx.kernel.hook({
    kind: "observe",
    point: "event",
    fn: async (e, hook) => {
      if (e.type === "input.received" || e.type === "model.requested") {
        between = false;
        return;
      }
      if (e.type === "turn.ended") {
        between = true;
        if (!dirty) return;
        dirty = false;
        await hook.record(METER_KEY, m.snapshot());
      } else if (between && dirty && (e.type === "model.responded" || e.origin.by === "plugin")) {
        dirty = false;
        await hook.record(METER_KEY, m.snapshot());
      }
    },
  });
  // 模型换了：上下文窗口跟着变（带上已有的 context 供终端状态栏同步更新，未知窗口发 0 清掉旧值）
  const off = models()?.subscribe?.(() => {
    const prev = b.usage.get(id);
    if (!prev) return;
    const next = limit().limit;
    if (next === prev.limit) return;
    publish(b, id, { ...(prev.context !== undefined ? { context: prev.context } : {}), limit: next ?? 0 });
  });
  if (off) ctx.signal.addEventListener("abort", off, { once: true });
}
