// jade/trace：会话的轨迹（desktop.md 5.6；decoupling.md 4.2，原来是 jade/desktop 的 session/trace、trace/details 和 trace 通知）。
// 服务端照日志算每一步（trace.ts），浏览器一半（client.ts）在会话视图插槽里画"轨迹"。
// 开着的会话：第一次问它的轨迹时读一遍日志，之后跟着它的运行时通知接着算，变了的步骤经 trace@1.subscribe 推出去；
// 会话离开时丢掉。没开着的（旧会话、结束了的子 Agent 会话）每次从日志重新算，不记着。日志经 jade@1.history 读。

import { definePlugin, type Jade, type LogEvent, type RuntimeNotice } from "@uncarved/jade-api";
import type { Renderers } from "../renderers/types.ts";
import { type Trace, traceOf } from "./trace.ts";
import type { TraceService, TraceUpdate } from "./types.ts";

/** steps 最多回这么多步（最近的） */
const MAX = 5000;

/** 正开着的会话（session() 里记下）：订阅它的运行时通知 */
const live = new Map<string, (fn: (n: RuntimeNotice) => void) => () => void>();

/** 开着、问过轨迹的会话 */
interface Kept {
  trace?: Trace;
  /** 正在读日志：这期间到的事件先放这里 */
  early?: LogEvent[];
  loading?: Promise<Trace>;
  off: () => void;
}
const kept = new Map<string, Kept>();
/** 没开着的会话的轨迹最多记这么多个 */
const CLOSED_KEPT = 8;
const listeners = new Set<(u: TraceUpdate) => void>();

const forget = (session: string) => {
  kept.get(session)?.off();
  kept.delete(session);
};

export default definePlugin({
  process(ctx) {
    const jade = ctx.require<Jade>("jade@1");
    const read = (session: string, from?: number): Promise<LogEvent[]> => {
      if (!jade.history) return Promise.reject(new Error("this jade cannot read session logs (jade@1.history)"));
      return jade.history(session, from, { media: false });
    };
    /** 这种插件事件记的是用户说的话（渲染器声明了 as: "user"）：轨迹里算作输入 */
    const userEvent = (type: string) => {
      try {
        return ctx.service<Renderers>("renderers@1")?.forEvent(type)?.renderer.as === "user";
      } catch {
        return false;
      }
    };
    const emit = (u: TraceUpdate) => {
      for (const fn of listeners) {
        try {
          fn(u);
        } catch {
          // 一个订阅方出错不影响别的
        }
      }
    };

    /** 开着的会话的轨迹：先订阅，再读日志，读日志期间到的事件接在后面 */
    const keep = (session: string, subscribe: (fn: (n: RuntimeNotice) => void) => () => void): Promise<Trace> => {
      const had = kept.get(session);
      if (had?.trace) return Promise.resolve(had.trace);
      if (had?.loading) return had.loading;
      const k: Kept = { early: [], off: () => {} };
      k.off = subscribe((n) => {
        if (n.type !== "event") return;
        const e = n.event as LogEvent;
        if (k.early) k.early.push(e);
        else if (k.trace) {
          const steps = k.trace.add(e);
          if (steps.length > 0) emit({ session, steps });
        }
      });
      kept.set(session, k);
      k.loading = (async () => {
        try {
          const events = await read(session);
          const t = traceOf(events, userEvent);
          const last = events.at(-1)?.seq ?? -1;
          for (const e of k.early ?? []) if (e.seq > last) t.add(e);
          k.early = undefined;
          k.trace = t;
          return t;
        } catch (e) {
          if (kept.get(session) === k) forget(session);
          throw e;
        } finally {
          k.loading = undefined;
        }
      })();
      return k.loading;
    };

    /**
     * 没开着的会话（结束了的子 Agent、别的进程里的）：轨迹记着最近几个，下次只读新的部分接上，
     * 每点一步看详情不用再读整份日志
     */
    const closed = new Map<string, { trace: Trace; last: number }>();
    const closedTrace = async (session: string): Promise<Trace> => {
      const had = closed.get(session);
      closed.delete(session);
      let entry = had;
      if (had) {
        const events = await read(session, had.last + 1);
        // 日志不是接着上次的（被改写了）：重新算
        if (events.length > 0 && events[0]!.seq !== had.last + 1) entry = undefined;
        else for (const e of events) {
          had.trace.add(e);
          had.last = e.seq;
        }
      }
      if (!entry) {
        const events = await read(session);
        entry = { trace: traceOf(events, userEvent), last: events.at(-1)?.seq ?? 0 };
      }
      closed.set(session, entry);
      while (closed.size > CLOSED_KEPT) closed.delete(closed.keys().next().value!);
      return entry.trace;
    };

    const traceFor = async (session: string): Promise<Trace> => {
      if (typeof session !== "string" || !session) throw new Error("session must be a non-empty string");
      const subscribe = live.get(session);
      if (subscribe) {
        closed.delete(session);
        return keep(session, subscribe);
      }
      return closedTrace(session);
    };

    ctx.provide("trace@1", (caller) => ({
      async steps(session) {
        const steps = (await traceFor(session)).steps;
        return { steps: steps.slice(-MAX), more: steps.length > MAX };
      },
      async details(session, id) {
        const found = (await traceFor(session)).details(String(id));
        if (found === undefined) throw new Error(`no step ${id}`);
        return found;
      },
      subscribe(fn) {
        if (typeof fn !== "function") throw new Error("subscribe listener must be a function");
        listeners.add(fn);
        const off = () => void listeners.delete(fn);
        caller.onDispose(off);
        return off;
      },
    }) satisfies TraceService);
    ctx.signal.addEventListener("abort", () => {
      for (const id of [...kept.keys()]) forget(id);
      listeners.clear();
    });
  },

  session(ctx) {
    const id = ctx.session.id;
    const sub = (fn: (n: RuntimeNotice) => void) => ctx.session.subscribe(fn);
    live.set(id, sub);
    ctx.signal.addEventListener("abort", () => {
      if (live.get(id) === sub) live.delete(id);
      forget(id);
    });
  },
});
