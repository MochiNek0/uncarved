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
import { definePlugin } from "@uncarved/jade-api";
import type { Commands } from "../commands/types.ts";
import type { Cost, Price } from "./types.ts";
import type { Models } from "../models/types.ts";
import { addUsage, costOf, currencyOf, money, PLUGIN_REQUEST, usageIn, usagesIn } from "./usage.ts";
import { cacheReport, prefixWatcher } from "./cache.ts";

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
    ctx.provide("cost@1", { price, usageIn, usagesIn, costOf, currencyOf, money } satisfies Cost);
    ctx.service<Commands>("commands@1")?.register({
      name: "cost",
      description: "show this session's token usage per model, and what it cost at the configured prices",
      instant: true,
      async run(_args, { sessions }) {
        const s = sessions.current;
        if (!s) return "No session is open.";
        const totals: Totals = {};
        const spent: Record<string, Money> = {};
        const history = await s.history();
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
    ctx.kernel.hook({
      kind: "observe",
      point: "event",
      fn: async (e, hook) => {
        // 恢复的会话：从上次记下的合计接着算
        if (!spent) {
          const saved = hook.derived[KEY] as Money | undefined;
          spent = saved ? { ...saved } : {};
          if (!saved) {
            for (const [model, u] of Object.entries((hook.derived[OLD_KEY] as Totals | undefined) ?? {})) {
              const p = forLogged(model, new Date(), ctx.session.id);
              if (p) addMoney(spent, p, costOf(u, p));
            }
          }
          show();
        }
        if (e.type === "input.received" || e.type === "model.requested") between = false;
        const parts = usagesIn(e);
        if (parts.length) {
          for (const u of parts) {
            const p = forLogged(u.model, new Date(e.at), ctx.session.id);
            if (p) {
              addMoney(spent, p, costOf(u.usage, p));
              dirty = true;
            }
          }
          if (dirty) show();
          if (between && dirty) {
            dirty = false;
            await hook.record(KEY, spent);
          }
        } else if (e.type === "turn.ended") {
          between = true;
          if (dirty) {
            dirty = false;
            await hook.record(KEY, spent);
          }
        }
      },
    });
  },
});
