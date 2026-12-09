// 桌面版空白页的活跃度方块图（desktop.md 5.1 activity）：每天发了多少条消息，从 $JADE_HOME/sessions 的日志里数。
// 数的是顶层会话里用户发的消息（input.received 的 message）；子 Agent 的会话（session.started 带 parent）不算。
// 日期按本机时区。日志只追加：每个文件按大小和修改时间记一份结果（$JADE_HOME/cache/desktop-activity.json），没变的不再读。
// 用别的日志存储（store@1）时这个目录是空的，方块图也是空的。

import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";

interface FileCount {
  size: number;
  mtime: number;
  /** 日期 YYYY-MM-DD → 消息数；子 Agent 的会话是空的 */
  days: Record<string, number>;
}

/** 缓存的格式；改了数法时加一，旧的作废 */
const VERSION = 1;

/** 本机时区的日期 YYYY-MM-DD */
export function localDay(at: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`;
}

/** 一个日志文件里每天的消息数 */
async function countFile(file: string): Promise<Record<string, number>> {
  const days: Record<string, number> = {};
  const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  let first = true;
  try {
    for await (const line of lines) {
      if (first) {
        first = false;
        // 第一行是 session.started：子 Agent 的会话不算
        if (line.includes('"session.started"') && line.includes('"parent"')) {
          try {
            const e = JSON.parse(line) as { type?: string; data?: { parent?: unknown } };
            if (e.type === "session.started" && e.data?.parent) return {};
          } catch {}
        }
      }
      // 先按字面筛：绝大多数行是模型的回复和工具结果，不解析
      if (!line.includes('"input.received"') || !line.includes('"kind":"message"')) continue;
      let e: { type?: string; at?: string; data?: { kind?: string } };
      try {
        e = JSON.parse(line);
      } catch {
        continue; // 写到一半的行
      }
      if (e.type !== "input.received" || e.data?.kind !== "message" || typeof e.at !== "string") continue;
      const at = new Date(e.at);
      if (Number.isNaN(at.getTime())) continue;
      const day = localDay(at);
      days[day] = (days[day] ?? 0) + 1;
    }
  } finally {
    lines.close();
  }
  return days;
}

/** 进程里的那份（按 home）：同一个 jade 里第二次取不用再读缓存文件 */
const memory = new Map<string, Record<string, FileCount>>();

/** 全部会话每天的消息数（日期 → 条数）；sessions 目录不存在时是空的 */
export async function activity(home: string): Promise<Record<string, number>> {
  const dir = path.join(home, "sessions");
  const cacheFile = path.join(home, "cache", "desktop-activity.json");
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".jsonl"));
  } catch {
    return {};
  }
  let cache = memory.get(home);
  if (!cache) {
    try {
      const raw = JSON.parse(await readFile(cacheFile, "utf8")) as { version?: number; files?: Record<string, FileCount> };
      cache = raw.version === VERSION && raw.files && typeof raw.files === "object" ? raw.files : {};
    } catch {
      cache = {};
    }
  }
  const next: Record<string, FileCount> = {};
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
      next[name] = { size: st.size, mtime: st.mtimeMs, days: await countFile(file) };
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
      await writeFile(tmp, JSON.stringify({ version: VERSION, files: next }));
      await rename(tmp, cacheFile);
    } catch {
      // 缓存写不了：下次再数一遍
    }
  }
  const total: Record<string, number> = {};
  for (const f of Object.values(next)) for (const [day, n] of Object.entries(f.days)) total[day] = (total[day] ?? 0) + n;
  return total;
}

/** 测试用：忘掉进程里的那份 */
export function forgetActivity(): void {
  memory.clear();
}
