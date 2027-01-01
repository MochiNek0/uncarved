// 对话里的过程收成一组：连着的工具调用、思考、插件事件是一组，平时只有一行摘要，点开是一行一步。
// 要人看的（等审批、改了文件的 diff）不收进组：照旧单独一行，把组断开。只有一步的不写摘要，直接画那一步。
// 出错、被拒的一步照样在组里：模型看得到原因，多半自己换个办法接着做，不用打断看的人；摘要里说一句有几次。

import { messages } from "./i18n.ts";
import type { CardBlock, Item, Text } from "./protocol.ts";
import { splitFiles } from "./uploads.ts";

const m = messages(
  {
    toolCalls: (n: number) => `${n} tool call${n === 1 ? "" : "s"}`,
    steps: (n: number) => `${n} steps`,
    failed: (n: number) => `${n} failed`,
    denied: (n: number) => `${n} denied`,
  },
  {
    toolCalls: (n) => `${n} 次工具调用`,
    steps: (n) => `${n} 步`,
    failed: (n) => `${n} 次未成功`,
    denied: (n) => `${n} 次被拒`,
  },
);

export type Segment = { key: string; item: Item } | { key: string; steps: Item[]; live: boolean };

const isStep = (i: Item): boolean => i.kind === "tool" || i.kind === "thinking" || (i.kind === "event" && i.as !== "user");

/** 要人看的工具项：不收进组 */
export function standsOut(i: Item): boolean {
  if (i.kind !== "tool") return false;
  return i.state === "awaiting" || (i.card?.some((b) => b.type === "diff") ?? false) || answersOf(i) !== undefined;
}

/** 回答过的问题（ask_user 的 answers 卡片）：对话里画成用户那一边的气泡，不收进组 */
export function answersOf(i: Item): Extract<CardBlock, { type: "answers" }> | undefined {
  if (i.kind !== "tool" || i.state !== "done") return undefined;
  const b = i.card?.find((x) => x.type === "answers");
  return b && Array.isArray((b as { answers?: unknown }).answers) ? (b as Extract<CardBlock, { type: "answers" }>) : undefined;
}

const textOf = (t: Text): string => {
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return (t as readonly Text[]).map(textOf).join("");
  return String((t as { text?: unknown }).text ?? "");
};

/** 右侧刻度列出的用户消息：普通用户消息，以及渲染器标成用户消息的插件事件 */
export function userMessages(items: readonly Item[]): { id: string; text: string }[] {
  const out: { id: string; text: string }[] = [];
  for (const i of items) {
    if (i.kind === "user" && i.text.trim()) {
      const { text, files } = splitFiles(i.text);
      out.push({ id: i.id, text: text || files.map((f) => f.name).join(", ") });
    }
    else if (i.kind === "event" && i.as === "user") {
      const text = textOf(i.line);
      if (text.trim()) out.push({ id: i.id, text });
    }
  }
  return out;
}

/**
 * 重新算出来的一列里，和上次一样的项用回上次的对象，全都一样时整列用回上次的：
 * 界面按引用看变没变，改了一项时别的项不跟着重画
 */
export function reuse<T>(prev: readonly T[], next: T[], key: (t: T) => string, same: (a: T, b: T) => boolean): T[] {
  const old = new Map(prev.map((t) => [key(t), t]));
  const out = next.map((t) => {
    const was = old.get(key(t));
    return was !== undefined && same(was, t) ? was : t;
  });
  return out.length === prev.length && out.every((t, i) => t === prev[i]) ? (prev as T[]) : out;
}

/** 两段画出来一样：同样的项（项更新时是换成新的对象，见 store.ts 的 putItem）、都在跑或都不在跑 */
export function sameSegment(a: Segment, b: Segment): boolean {
  if ("steps" in a) return "steps" in b && a.live === b.live && a.steps.length === b.steps.length && a.steps.every((x, i) => x === b.steps[i]);
  return !("steps" in b) && a.item === b.item;
}

/** 按顺序切成段：key 稳定（组用它第一项的 key，一步的也算组：来了第二步还是它），往后加项时组还是那个组。busy：会话在跑，最后一组算正在进行 */
export function segments(items: readonly Item[], busy: boolean, keyOf: (i: Item) => string = (i) => i.id): Segment[] {
  const out: Segment[] = [];
  let run: Item[] = [];
  const flush = (last: boolean) => {
    if (run.length > 0) {
      const running = run.some((i) => i.kind === "tool" && (i.state === "running" || i.state === "awaiting"));
      out.push({ key: `steps:${keyOf(run[0]!)}`, steps: run, live: running || (last && busy) });
    }
    run = [];
  };
  for (const i of items) {
    if (isStep(i) && !standsOut(i)) {
      run.push(i);
      continue;
    }
    flush(false);
    out.push({ key: keyOf(i), item: i });
  }
  flush(true);
  return out;
}

/** 组的摘要：几次工具调用，按工具名、插件名计数（外壳不认识工具，只数名字）；没有工具调用时是几步 */
export function summary(steps: readonly Item[]): { label: string; detail: string } {
  const counts = new Map<string, number>();
  let tools = 0;
  let failed = 0;
  let denied = 0;
  for (const i of steps) {
    if (i.kind === "tool") {
      tools++;
      if (i.state === "error") failed++;
      else if (i.state === "denied") denied++;
      counts.set(i.name, (counts.get(i.name) ?? 0) + 1);
    } else if (i.kind === "event") counts.set(i.plugin, (counts.get(i.plugin) ?? 0) + 1);
  }
  const label = tools > 0 ? m().toolCalls(tools) : m().steps(steps.length);
  const detail = [...[...counts].map(([name, n]) => (n > 1 ? `${name} ${n}` : name)), ...(failed ? [m().failed(failed)] : []), ...(denied ? [m().denied(denied)] : [])].join(" · ");
  return { label, detail };
}

/** 会话正在做什么：每种的动画不一样（ui/Pulse.tsx）。不在跑时 undefined */
export type Doing = "waiting" | "thinking" | "writing" | "tool" | "awaiting";

export function doing(s: { busy?: string; attention: boolean; live: readonly { kind: "assistant" | "thinking" | "tool" }[]; items: readonly Item[] }): Doing | undefined {
  if (!s.busy) return undefined;
  if (s.attention) return "awaiting";
  const now = s.live.at(-1);
  if (now) return now.kind === "assistant" ? "writing" : now.kind;
  const last = s.items[s.items.length - 1];
  if (last?.kind === "tool" && last.state === "awaiting") return "awaiting";
  if (last?.kind === "tool" && last.state === "running") return "tool";
  // 发出请求、回复还没开始，或者在跑命令、插件的事
  return "waiting";
}

/**
 * 很长的会话从最后往上一批一批地画（Conversation.tsx）。
 * 一批最多这么多段、大约这么多字：段有长有短，只数段的话，都是长回复时一批就要排几百毫秒
 */
const BATCH = 40;
const BATCH_CHARS = 8000;
/** 一段再短也占一两行：当作这么多字 */
const SEGMENT_CHARS = 100;

/** 已经画了最后 n 段，再补一批以后是几段 */
export function nextBatch(segs: readonly Segment[], n: number): number {
  let chars = 0;
  const end = Math.min(segs.length, n + BATCH);
  while (n < end && chars < BATCH_CHARS) {
    const g = segs[segs.length - 1 - n++]!;
    // 收起的一组只有一行摘要
    chars += SEGMENT_CHARS + ("item" in g && (g.item.kind === "assistant" || g.item.kind === "user") ? g.item.text.length : 0);
  }
  return n;
}
