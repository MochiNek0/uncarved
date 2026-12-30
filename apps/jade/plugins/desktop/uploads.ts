// 传上来的文件（jade/webui 的 uploads.ts 存在 $JADE_HOME/uploads/<日期-随机>/ 里）跟着对话删。
// 分叉出来的对话复制了原来的消息，用的是同一个文件：只删没有任何日志再提到的。读不全日志时一个都不删

import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { LogEvent } from "uncarved";
import type { Jade } from "@uncarved/jade-api";

const NAME = /\d{4}-\d\d-\d\d-[0-9a-f]{12}/g;
const WHOLE = /^\d{4}-\d\d-\d\d-[0-9a-f]{12}$/;
/** 传上来了却没有对话提到的（没发出去、对话过期清理了）：留这么久，免得删掉还在输入框里、还在排队的 */
const ORPHAN_MS = 7 * 86_400_000;
/** 找没有对话提到的要看全部日志：隔这么久才找一次，上次的时间是这个文件的（在 $JADE_HOME 下） */
const ORPHANS_EVERY_MS = 86_400_000;
const SWEPT = path.join("state", "uploads-swept");

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

/** 日志从哪来：核心的 jade@1（logs、history），不认日志存在哪、什么格式。读不了时都要 reject，不能当作空的 */
export interface UploadLogs {
  /** 全部会话 */
  list(): Promise<readonly string[]>;
  /** 一个会话的全部事件；没有这个会话时是空的 */
  read(session: string): Promise<readonly LogEvent[]>;
}

/** 从 jade@1 读；列不出全部会话、分不出读不了的旧版 jade 没有（什么都不删） */
export function uploadLogs(jade: Jade | undefined): UploadLogs | undefined {
  if (!jade?.logs || !jade.history) return undefined;
  return {
    async list() {
      const all = await jade.logs!();
      if (!all) throw new Error("the session store cannot list its logs");
      return all.map((l) => l.session);
    },
    read: (session) => jade.history!(session, undefined, { media: false, strict: true }),
  };
}

/** 日志里提到的目录名，一个一个交给 found，它返回 false 就不看了 */
async function namesIn(logs: UploadLogs, session: string, found: (name: string) => boolean): Promise<void> {
  for (const e of await logs.read(session)) for (const m of JSON.stringify(e).matchAll(NAME)) if (!found(m[0])) return;
}

/** 这些会话的日志里提到的文件目录；删日志之前叫 */
export async function uploadsOf(logs: UploadLogs, sessions: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const id of sessions) {
    if (!/^[\w-]+$/.test(id)) continue;
    await namesIn(logs, id, (name) => {
      out.add(name);
      return true;
    });
  }
  return out;
}

/** 删掉日志之后叫：gone 是那些日志提到过的。返回删了的目录名 */
export async function sweepUploads(home: string, logs: UploadLogs, gone: ReadonlySet<string>, now = Date.now()): Promise<string[]> {
  const root = path.join(home, "uploads");
  const names = await readdir(root).catch((e: unknown) => {
    if (missing(e)) return [];
    throw e;
  });
  const swept = await stat(path.join(home, SWEPT)).then((s) => s.mtimeMs, () => -Infinity);
  // 时钟往回调过（记的时间在以后）也找
  const orphans = Math.abs(now - swept) >= ORPHANS_EVERY_MS;
  const left = new Set<string>();
  let old = false;
  for (const name of names) {
    if (!WHOLE.test(name)) continue;
    if (gone.has(name)) left.add(name);
    else if (orphans) {
      // 别的 jade 可能刚好也在清：没有了、看不了的跳过
      const at = await stat(path.join(root, name)).then((s) => s.mtimeMs, () => now);
      if (now - at <= ORPHAN_MS) continue;
      left.add(name);
      old = true;
    }
  }
  if (!left.size) return [];
  for (const session of await logs.list()) {
    await namesIn(logs, session, (x) => {
      left.delete(x);
      return left.size > 0;
    });
    if (!left.size) break;
  }
  // 一个被占着删不掉时，别的照删
  for (const name of left) await rm(path.join(root, name), { recursive: true, force: true }).catch(() => left.delete(name));
  // 记不下只是下次再找一遍
  if (old) {
    const stamp = path.join(home, SWEPT);
    await mkdir(path.dirname(stamp), { recursive: true }).then(() => writeFile(stamp, "")).catch(() => {});
  }
  return [...left];
}
