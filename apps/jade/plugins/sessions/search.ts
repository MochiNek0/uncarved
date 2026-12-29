// 在会话的内容里找（sessions@1.search）：用户写的字和模型的回复，不找工具的输入输出。
// 直接读会话日志，不另存索引：一百多 MB 的日志只有几 MB 是对话。取出来的对话按文件的修改时间和大小记着，
// 接着打字时不重读；一阵子不找了就放掉。

import { open, type FileHandle } from "node:fs/promises";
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
/** 事件的类型写在每行的开头，不用解析整行（带截图的行有几 MB） */
const HEAD_BYTES = 300;

/** 日志里的一行是对话时取出文字 */
function saidIn(line: Buffer): Said | undefined {
  const head = line.toString("latin1", 0, HEAD_BYTES);
  const user = head.includes('"type":"input.received"');
  if (!user && !head.includes('"type":"model.responded"')) return undefined;
  let e: { type?: unknown; data?: { content?: unknown } };
  try {
    e = JSON.parse(line.toString("utf8"));
  } catch {
    return undefined; // 写到一半的行
  }
  if (e.type !== (user ? "input.received" : "model.responded") || !Array.isArray(e.data?.content)) return undefined;
  const text = (e.data.content as { kind?: unknown; text?: unknown; origin?: { by?: unknown } }[])
    // 插件附上的内容（引用的文件等）不是用户写的
    .flatMap((b) => (b?.kind === "text" && typeof b.text === "string" && (!user || b.origin?.by === "user") ? [b.text] : []))
    .join("\n")
    .replace(/\s+/g, " ")
    .trim();
  return text ? { by: user ? "user" : "model", text, low: text.toLowerCase() } : undefined;
}

async function read(file: FileHandle): Promise<Said[]> {
  const buf = await file.readFile();
  const out: Said[] = [];
  for (let at = 0; at < buf.length; ) {
    const nl = buf.indexOf(10, at);
    const end = nl < 0 ? buf.length : nl;
    const s = saidIn(buf.subarray(at, end));
    if (s) out.push(s);
    at = end + 1;
  }
  return out;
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

export function sessionSearch(logOf: (id: string) => string) {
  const cache = new Map<string, { key: string; said: Said[] }>();
  /** 正在读的：第一次找要读很久，这时接着打字又找一次，等同一次读，不重复读 */
  const reading = new Map<string, Promise<Said[] | undefined>>();
  let idle: ReturnType<typeof setTimeout> | undefined;
  /** 日志读不到（删掉了）时 undefined */
  const saidOf = (id: string): Promise<Said[] | undefined> => {
    let mine = reading.get(id);
    if (!mine) reading.set(id, (mine = load(id).finally(() => reading.delete(id))));
    return mine;
  };
  const load = async (id: string): Promise<Said[] | undefined> => {
    let file: FileHandle | undefined;
    try {
      file = await open(logOf(id), "r");
      const st = await file.stat();
      const key = `${st.mtimeMs}:${st.size}`;
      const had = cache.get(id);
      if (had?.key === key) return had.said;
      const said = await read(file);
      cache.set(id, { key, said });
      return said;
    } catch {
      cache.delete(id);
      return undefined;
    } finally {
      await file?.close().catch(() => {});
    }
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
      const hits: SessionHit[] = [];
      for (let i = 0; i < sessions.length && hits.length < limit; i += AT_ONCE) {
        const part = sessions.slice(i, i + AT_ONCE);
        const said = await Promise.all(part.map((s) => saidOf(s.id)));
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
