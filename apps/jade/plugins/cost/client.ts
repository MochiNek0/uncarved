// jade/cost 的浏览器一半（decoupling.md 4.2）：状态栏的用量段，原来写在界面里（Shell.tsx 的 UsageSegments）。
// 累计的输入输出、上下文、输出速度、缓存命中率；数据经 ctx.call("cost@1", "usage") 取，变化经 ctx.on("cost@1") 推来。
// 停用 jade/cost 时这几段自然不在。花费那段仍是服务端的 ctx.status（终端界面也用它）。

import type { WebAPI, WebContext } from "@uncarved/jade-api/web";
import type { SessionUsage, SessionUsageEvent } from "./types.ts";

const EN = {
  contextHint: "Context: the last reply's input plus output, roughly where the next request starts, out of the model's context window",
  spentHint: "Session token usage, including sub-agents and compaction",
  spent: (input: string, output: string) => `tokens ${input} in / ${output} out`,
  ctx: "ctx",
  speedLive: "Output speed, estimated while the reply streams",
  speedLast: "Output speed of the last reply",
  cacheHint: "Prompt cache hit rate: the last request's, and the average for this model in this session",
  cache: (last: string, avg: string) => `cache ${last} (avg ${avg})`,
};

const ZH: typeof EN = {
  contextHint: "上下文：上一次回复的输入加输出，大致是下一次请求的起点，占模型上下文窗口的多少",
  spentHint: "本会话累计消耗的 Token，包含子 Agent 和压缩",
  spent: (input, output) => `Token ${input} 输入 / ${output} 输出`,
  ctx: "上下文",
  speedLive: "输出速度，回复生成时的估计值",
  speedLast: "上一次回复的输出速度",
  cacheHint: "提示词缓存命中率：上一次请求的，和这个会话里这个模型的平均值",
  cache: (last, avg) => `缓存 ${last}（平均 ${avg}）`,
};

const msg = (loc: string) => (loc === "zh" ? ZH : EN);

/** 1234 → 1.2K（同界面的写法） */
export function tokens(n: number | undefined): string {
  if (n === undefined) return "";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}K`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** 0.952 → 95.2%（最多一位小数） */
const percent = (r: number) => `${Math.round(r * 1000) / 10}%`;
export const speedText = (v: { tps: number; live?: true }) => `${v.live ? "~" : ""}${v.tps >= 100 ? Math.round(v.tps) : v.tps.toFixed(1)} tok/s`;

/**
 * 状态栏放不下时收起的顺序（data-status-order，小的先收）：宿主自己的压缩 10、分支 20、花费 40；
 * 这里的输入输出 30、速度 50、缓存 60，和原来写在界面里时一样。上下文不收
 */
const ORDER = { tokens: 30, speed: 50, cache: 60 } as const;

/** 一段用量：文字、悬停说明；part 是能收起的那几段的名字 */
export interface UsagePart {
  text: string;
  title: string;
  part?: keyof typeof ORDER;
  warn?: true;
}

/** 一个会话的用量段（不碰 DOM，测试也用）；没有的不给 */
export function usageParts(u: SessionUsage, locale: string): UsagePart[] {
  const t = msg(locale);
  const out: UsagePart[] = [];
  if (u.spent) out.push({ text: t.spent(tokens(u.spent.input), tokens(u.spent.output)), title: t.spentHint, part: "tokens" });
  if (u.context !== undefined) {
    const pct = u.limit ? Math.round((u.context / u.limit) * 100) : undefined;
    out.push({ text: `${t.ctx} ${tokens(u.context)}${pct !== undefined ? `/${tokens(u.limit)} (${pct}%)` : ""}`, title: t.contextHint, ...((pct ?? 0) >= 80 ? { warn: true as const } : {}) });
  }
  if (u.speed) out.push({ text: speedText(u.speed), title: u.speed.live ? t.speedLive : t.speedLast, part: "speed" });
  if (u.cache) {
    // 这一次命中不到一半、又比平均低：缓存多半断了或过期了
    const low = u.cache.last < 0.5 && u.cache.last < u.cache.avg;
    out.push({ text: t.cache(percent(u.cache.last), percent(u.cache.avg)), title: t.cacheHint, part: "cache", ...(low ? { warn: true as const } : {}) });
  }
  return out;
}

/** 段数和次序没变时只改字：生成时速度一秒变好几次，整排换掉的话状态栏每次都要重新认一遍、量一遍 */
function drawSegments(root: HTMLElement, next: HTMLElement[]): void {
  const now = [...root.children] as HTMLElement[];
  if (now.length !== next.length || now.some((el, i) => el.dataset.statusPart !== next[i]!.dataset.statusPart)) return root.replaceChildren(...next);
  now.forEach((el, i) => {
    const to = next[i]!;
    if (el.textContent !== to.textContent) el.textContent = to.textContent;
    if (el.title !== to.title) el.title = to.title;
    // 宿主收起它时加的类留着
    const cls = [to.className, el.classList.contains("status-hidden") ? "status-hidden" : ""].filter(Boolean).join(" ");
    if (el.className !== cls) el.className = cls;
  });
}

/** 画成状态栏的元素：能收起的带 data-status-part 和 data-status-order（web@1 的 status 插槽） */
function usageSegments(u: SessionUsage, locale: string): HTMLElement[] {
  return usageParts(u, locale).map((p) => {
    const el = document.createElement("span");
    el.textContent = p.text;
    el.title = p.title;
    // usage-spent、usage-speed：宿主样式里的等宽数字，数字变时旁边的段不跟着挪
    el.className = [p.part === "tokens" ? "usage-spent" : p.part === "speed" ? "usage-speed" : "", p.warn ? "t-warn" : ""].filter(Boolean).join(" ");
    if (p.part) {
      el.dataset.statusPart = p.part;
      el.dataset.statusOrder = String(ORDER[p.part]);
    }
    return el;
  });
}

function renderUsage(root: HTMLElement, ctx: WebContext): () => void {
  root.classList.add("usage-segments");
  /** 会话 → 用量：切回看过的会话时先画记着的，再去取（最多留 200 个，同服务端上限） */
  const MAX_KNOWN = 200;
  const known = new Map<string, SessionUsage>();
  const remember = (session: string, next: SessionUsage) => {
    known.delete(session);
    known.set(session, next);
    while (known.size > MAX_KNOWN) known.delete(known.keys().next().value!);
  };
  let disposed = false;
  let seq = 0;
  const draw = () => {
    const s = ctx.session;
    const u = s ? known.get(s) : undefined;
    drawSegments(root, u ? usageSegments(u, ctx.locale) : []);
  };
  const load = () => {
    draw();
    const s = ctx.session;
    if (!s) return;
    const mine = ++seq;
    ctx
      .call<SessionUsage | undefined>("cost@1", "usage", [s])
      .then((u) => {
        if (disposed || mine !== seq) return;
        // 取到的是 jade 那边现在的全部；之前推来的已经算在里面
        const merged: SessionUsage = { ...known.get(s), ...u };
        if (u && !u.limit) delete merged.limit;
        remember(s, merged);
        draw();
      })
      .catch(() => {});
  };
  const offCtx = ctx.subscribe(load);
  const offEvents = ctx.on<SessionUsageEvent>("cost@1", (e) => {
    if (!e || typeof e.session !== "string") return;
    const { session, ...info } = e;
    const merged: SessionUsage = { ...known.get(session), ...info };
    if ("limit" in info && !info.limit) delete merged.limit;
    remember(session, merged);
    if (session === ctx.session) draw();
  });
  load();
  return () => {
    disposed = true;
    offCtx();
    offEvents();
  };
}

export default function (web: WebAPI) {
  // 状态栏的用量和花费代替 /cost：输入框的 / 列表里不列它
  web.status({ id: "usage", align: "right", order: -10, commands: ["cost"], render: renderUsage });
}
