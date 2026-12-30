// 在会话的内容里找（sessions@1.search）：用户写的字和模型的回复，不找工具的输入输出。
// 经核心的 jade@1 读会话日志（只要对话的那两类事件，不认日志存在哪、什么格式），不另存索引：一百多 MB 的日志只有几 MB 是对话。取出来的对话按日志的版本号记着，
// 接着打字时不重读；一阵子不找了就放掉。

import type { LogEvent } from "uncarved";
import type { SessionHit, SessionSummary } from "./types.ts";

interface Said {
  by: "user" | "model";
  text: string;
  low: string;
}

/** 同时读几个日志 */
const AT_ONCE = 8;
/** 这么久没再找，放掉记着的对话 */
const KEEP_MS = 5 * 60_000;
/** 摘录：找到的地方前面、一共留多少字 */
const BEFORE = 40;
const SNIPPET = 160;
/** 要读的事件 */
export const SAID_TYPES = ["input.received", "model.responded"] as const;

/** 对话里的一句：用户的消息、模型的回复。别的事件、没有文字的 undefined */
function saidIn(e: LogEvent): Said | undefined {
  const user = e.type === "input.received";
  const content = (e.data as { content?: unknown } | null)?.content;
  if ((!user && e.type !== "model.responded") || !Array.isArray(content)) return undefined;
  const text = (content as { kind?: unknown; text?: unknown; origin?: { by?: unknown } }[])
    // 插件附上的内容（引用的文件等）不是用户写的
    .flatMap((b) => (b?.kind === "text" && typeof b.text === "string" && (!user || b.origin?.by === "user") ? [b.text] : []))
    .join("\n")
    .replace(/\s+/g, " ")
    .trim();
  return text ? { by: user ? "user" : "model", text, low: text.toLowerCase() } : undefined;
}

/** 要找的几个词：按空白分开，不分大小写 */
export const termsOf = (query: string): string[] => [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];

/** 找到的那句话的摘录，不从表情等两个单位的字中间切开 */
function snippetOf(s: Said, at: number): string {
  let from = Math.max(0, at - BEFORE);
  let to = Math.min(s.text.length, from + SNIPPET);
  const low = (i: number) => (s.text.charCodeAt(i) & 0xfc00) === 0xdc00;
  if (from > 0 && low(from)) from++;
  if (to < s.text.length && low(to)) to--;
  return `${from > 0 ? "…" : ""}${s.text.slice(from, to)}${to < s.text.length ? "…" : ""}`;
}

/** 每个词都在标题或对话里才算；摘录取整句都对上的、含的词最多的那条，一样多时取最近的 */
export function match(terms: readonly string[], title: string, said: readonly Said[]): Pick<SessionHit, "by" | "snippet"> | undefined {
  const inTitle = title.toLowerCase();
  if (!terms.every((t) => inTitle.includes(t) || said.some((s) => s.low.includes(t)))) return undefined;
  const phrase = terms.join(" ");
  let best: { s: Said; at: number; score: number } | undefined;
  for (const s of said) {
    const whole = s.low.indexOf(phrase);
    const found = whole >= 0 ? [whole] : terms.map((t) => s.low.indexOf(t)).filter((i) => i >= 0);
    if (!found.length) continue;
    const score = whole >= 0 ? terms.length + 1 : found.length;
    if (!best || score >= best.score) best = { s, at: Math.min(...found), score };
  }
  return best ? { by: best.s.by, snippet: snippetOf(best.s, best.at) } : {};
}

/** 日志从哪来：核心的 jade@1（logs、history） */
export interface SearchSource {
  /** 全部会话（小写的 id）和日志的版本号；列不出来时 undefined：每次都重读 */
  versions(): Promise<ReadonlyMap<string, string> | undefined>;
  /** 一个会话里用户的消息、模型的回复；读不了时是空的 */
  read(id: string): Promise<readonly LogEvent[]>;
}

export function sessionSearch(source: SearchSource) {
  const cache = new Map<string, { version: string; said: Said[] }>();
  /** 正在读的：第一次找要读很久，这时接着打字又找一次，等同一次读，不重复读 */
  const reading = new Map<string, Promise<Said[]>>();
  let idle: ReturnType<typeof setTimeout> | undefined;
  /** 日志不在了（删掉了）时 undefined */
  const saidOf = (id: string, versions: ReadonlyMap<string, string> | undefined): Promise<Said[]> | undefined => {
    const version = versions?.get(id.toLowerCase());
    if (versions && version === undefined) {
      cache.delete(id);
      return undefined;
    }
    let mine = reading.get(id);
    if (!mine) reading.set(id, (mine = load(id, version).finally(() => reading.delete(id))));
    return mine;
  };
  const load = async (id: string, version: string | undefined): Promise<Said[]> => {
    const had = cache.get(id);
    if (had && had.version === version) return had.said;
    const said = (await source.read(id)).flatMap((e) => saidIn(e) ?? []);
    if (version !== undefined) cache.set(id, { version, said });
    return said;
  };
  const clear = () => {
    clearTimeout(idle);
    cache.clear();
  };
  return {
    /** sessions 按这个顺序找，够 limit 个就停 */
    async search(query: string, sessions: readonly SessionSummary[], limit: number): Promise<SessionHit[]> {
      const terms = termsOf(query);
      if (!terms.length) return [];
      const versions = await source.versions();
      const hits: SessionHit[] = [];
      for (let i = 0; i < sessions.length && hits.length < limit; i += AT_ONCE) {
        const part = sessions.slice(i, i + AT_ONCE);
        const said = await Promise.all(part.map((s) => saidOf(s.id, versions)));
        for (const [n, s] of part.entries()) {
          const found = said[n] && match(terms, s.title, said[n]);
          if (found) hits.push({ ...s, ...found });
        }
      }
      clearTimeout(idle);
      idle = setTimeout(clear, KEEP_MS);
      idle.unref?.();
      return hits.slice(0, limit);
    },
    clear,
  };
}
