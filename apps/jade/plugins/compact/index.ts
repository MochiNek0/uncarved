// jade/compact：历史接近上下文窗口时压缩投影（见 compact.ts）；/compact 让下一次请求前总结一次；
// 请求因为超出上下文窗口失败时，压缩后用 { kind: "retry" } 重试一次（session.afterTurn，设计 4.3）。

import type { LogEvent, ModelRequest } from "uncarved";
import { definePlugin, type UI } from "@uncarved/jade-api";
import type { Commands } from "../commands/types.ts";
import type { Compact } from "./types.ts";
import type { Cost } from "../cost/types.ts";
import type { Models } from "../models/types.ts";
import type { Renderers } from "../renderers/types.ts";
import { compactor, compactThreshold, DEFAULT_CACHE, DERIVED_KEY, isContextOverflow, parsePercent, parseTokens, type CachePrice } from "./compact.ts";
import { dim } from "./style.ts";

/** 认不出窗口时的阈值 */
const FALLBACK_THRESHOLD = 120_000;
/** 总结要调用模型，比 hook 默认的 30 秒长 */
const SUMMARY_TIMEOUT_MS = 300_000;
/** 换模型前的那个总结失败时重试几次：之后还有现在的模型，不用等太久 */
const EARLIER_RETRIES = 2;
/** 提前清理旧工具输出的默认点，和窗口大小无关 */
const DEFAULT_TRIM_TOKENS = 100_000;

/** 配置的 trimTokens：false 关掉提前清理（0），不设时用默认值 */
function trimAtFor(config: Record<string, unknown>): () => number {
  const n = config.trimTokens === false ? 0 : (parseTokens(config.trimTokens) ?? DEFAULT_TRIM_TOKENS);
  return () => n;
}

/** 自动压缩的阈值：配置的 thresholdTokens（token 数，或 "70%" 这样按当前模型窗口的比例），否则按当前模型的上下文窗口算 */
function thresholdFor(config: Record<string, unknown>, models: Models, session?: string): () => number {
  const configured = parseTokens(config.thresholdTokens);
  const percent = parsePercent(config.thresholdTokens);
  return () => {
    if (configured) return configured;
    const m = models.current(session);
    // 别的模型插件可能不给窗口（或给错）
    if (!m || !(typeof m.contextWindow === "number" && m.contextWindow > 0)) return FALLBACK_THRESHOLD;
    if (percent) return Math.floor(m.contextWindow * percent);
    return compactThreshold(m.contextWindow);
  };
}

/**
 * 当前模型的缓存读、写单价是原价的几分之几：jade/cost 配了单价时按单价算，没配的那一项按 DEFAULT_CACHE。
 * 只配了 input、output 时不当成缓存没打折：多半只是没写缓存价
 */
function cachePriceOf(cost: Cost | undefined, models: Models, session: string): CachePrice {
  const model = models.current(session)?.model;
  const p = model ? cost?.price(model) : undefined;
  if (!p || !(p.input > 0)) return DEFAULT_CACHE;
  return {
    read: p.cacheRead !== undefined ? p.cacheRead / p.input : DEFAULT_CACHE.read,
    write: p.cacheWrite !== undefined ? p.cacheWrite / p.input : DEFAULT_CACHE.write,
  };
}

/** /compact 请求过的会话：下一次投影时无论是否超过阈值都总结一次。值是命令后面写的、要总结特别留意的事 */
const requested = new Map<string, string>();

export default definePlugin({
  process(ctx) {
    ctx.provide("compact@1", { threshold: thresholdFor(ctx.config, ctx.require<Models>("models@1")), derivedKey: DERIVED_KEY } satisfies Compact);
    const commands = ctx.service<Commands>("commands@1");
    commands?.register({
      name: "compact",
      args: "[what to keep]",
      description: "compact the history before the next request; text after the command tells the summary what to pay attention to",
      run(args, c) {
        const s = c.sessions.current;
        if (!s) return "No session is open.";
        requested.set(s.id, args.trim());
        return dim("History will be compacted before the next request.");
      },
    });
    const renderers = ctx.service<Renderers>("renderers@1");
    if (renderers) {
      renderers.event({
        event: "compacted",
        render: (data) => {
          const d = data as { from: number; upTo: number; before: number; summary?: unknown };
          // 展开是模型接着用的那份摘要；以前的日志里没有
          return { line: dim(`[compacted ${d.upTo - d.from} messages, ~${d.before} tokens before]`), ...(typeof d.summary === "string" ? { details: d.summary } : {}) };
        },
      });
      renderers.event({ event: "trimmed", render: (data) => ({ line: dim(`[cleared old tool output, ~${(data as { saved: number }).saved} tokens]`) }) });
    }
  },

  session(ctx) {
    // 子会话（子 Agent）不总结，也不提前清理：它活不长，接近窗口时由开它的插件管（jade/task 让它写报告、只放最近的工具输出）。
    // 提前清理在子 Agent 里不划算：它读得快，清理后很快又涨回来，每次清理都让整段提示缓存失效，被清掉的文件还要重读
    if (ctx.session.parent) return;
    const trimAt = trimAtFor(ctx.config);
    const models = ctx.require<Models>("models@1");
    const configured = parseTokens(ctx.config.thresholdTokens);
    const keepTokens = parseTokens(ctx.config.keepTokens);
    const id = ctx.session.id;
    // 按这个会话用的模型：它的窗口、单价，总结也让它写
    const threshold = thresholdFor(ctx.config, models, id);
    /** 上一次请求用的模型：换了模型后，历史还是按它的窗口长起来的 */
    let used: ReturnType<Models["current"]>;
    /** 换到了窗口更小的模型：之前那个还能用（保存过、还是同一个服务上的）时让它总结 */
    const earlier = async () => {
      const was = used;
      const now = models.current(id);
      if (!was || !now || was.model === now.model || !(was.contextWindow > now.contextWindow)) return undefined;
      // 没保存过的名字，complete 会拿去问现在的服务
      if (!(await models.saved?.())?.includes(was.model) || models.describe?.(was.model)?.via !== was.via) return undefined;
      return { model: was.model, complete: (req: ModelRequest, o: { signal: AbortSignal }) => models.complete(req, { ...o, model: was.model, retries: EARLIER_RETRIES }) };
    };
    const c = compactor({ earlier, complete: (req, o) => models.complete(req, { ...o, session: id }), threshold, window: () => models.current(id)?.contextWindow, keepTokens, trimAt, cachePrice: () => cachePriceOf(ctx.service<Cost>("cost@1"), models, id), id: ctx.plugin, writes: (t) => ctx.session.tool(t)?.meta?.writes });
    /** 状态栏上的一段：多少 token 时自动压缩，投影离它不远（85%）时变黄 */
    const show = (projected?: number) => {
      const at = threshold();
      if (!at) return ctx.status?.(undefined);
      ctx.status?.({ text: `compacts at ${tokens(at)}`, role: "compact", ...(projected !== undefined && projected >= at * 0.85 ? { tone: "warn" as const } : {}) });
    };
    show();
    // 换了模型，窗口和阈值跟着变
    const offModel = models.subscribe?.(() => show());
    if (offModel) void ctx.effect(() => offModel);

    ctx.kernel.hook({
      kind: "transform",
      point: "context.project",
      // 排在其他改投影的插件（例如 jade/mentions 附上引用的文件）之后：估算的是最终的投影
      order: 100,
      timeoutMs: SUMMARY_TIMEOUT_MS,
      fn: async (messages, hook) => {
        const focus = requested.get(id);
        if (focus !== undefined) {
          requested.delete(id);
          c.request(focus || undefined);
        }
        const out = await c.project(messages, hook);
        show(c.projected());
        return out;
      },
    });

    // 记下最终发出的请求（排在其他改请求的插件之后）：总结时沿用它的系统提示词和工具，读主对话的缓存
    ctx.kernel.hook({
      kind: "transform",
      point: "model.before",
      order: 1000,
      fn: (req) => {
        c.sent(req);
        used = models.current(id);
      },
    });

    // 上下文溢出（或请求体太大）后压缩重试，每次用户输入只重试一次
    let retried = false;
    ctx.kernel.hook({
      kind: "observe",
      point: "event",
      fn: (e: LogEvent) => {
        c.observe(e);
        if (e.type === "input.received" && (e.data as { kind: string }).kind === "message") retried = false;
        if (e.type !== "turn.ended") return;
        const d = (e as LogEvent<"turn.ended">).data;
        if (d.reason !== "error" || retried || !isContextOverflow(d.error)) return;
        retried = true;
        c.request(undefined, true);
        const ui = ctx.service<UI>("ui@1");
        const window = models.current(id)?.contextWindow;
        ui?.notify(
          "the request was too long or too large for the model; compacting the history and retrying" +
            (configured || !window ? "" : ` (jade assumed a ${window}-token window; set the real one with JADE_CONTEXT_WINDOW)`),
          "warning",
        );
        // 不能在这里等 send：它要等这一轮结束，而这一轮在等这个 hook
        ctx.session.afterTurn(() => {
          ctx.session.send({ kind: "retry" }).catch((err: unknown) => ctx.signal.aborted || ui?.notify(`retry after compaction failed: ${err instanceof Error ? err.message : String(err)}`, "error"));
        });
      },
    });
  },
});

/** 状态栏上的 token 数：12.3k、160k、1.2M */
const tokens = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
