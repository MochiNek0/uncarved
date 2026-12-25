// 传上来的文件（jade/webui 的 uploads.ts 存在 $JADE_HOME/uploads/<日期-随机>/ 里）跟着对话删。
// 分叉出来的对话复制了原来的消息，用的是同一个文件：只删没有任何日志再提到的。读不全日志时一个都不删

import { readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

const NAME = /\d{4}-\d\d-\d\d-[0-9a-f]{12}/g;
const WHOLE = /^\d{4}-\d\d-\d\d-[0-9a-f]{12}$/;
/** 传上来了却没有对话提到的（没发出去、对话过期清理了）：留这么久，免得删掉还在输入框里、还在排队的 */
const ORPHAN_MS = 7 * 86_400_000;

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
const read = (file: string) =>
  readFile(file, "utf8").catch((e: unknown) => {
    if (missing(e)) return "";
    throw e;
  });

/** 这些会话的日志里提到的文件目录；删日志之前叫 */
export async function uploadsOf(home: string, sessions: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const id of sessions) {
    if (!/^[\w-]+$/.test(id)) continue;
    for (const m of (await read(path.join(home, "sessions", `${id.toLowerCase()}.jsonl`))).matchAll(NAME)) out.add(m[0]);
  }
  return out;
}

/** 删掉日志之后叫：gone 是那些日志提到过的。返回删了的目录名 */
export async function sweepUploads(home: string, gone: ReadonlySet<string>, now = Date.now()): Promise<string[]> {
  const root = path.join(home, "uploads");
  const names = await readdir(root).catch((e: unknown) => {
    if (missing(e)) return [];
    throw e;
  });
  const left = new Set<string>();
  for (const name of names) {
    if (!WHOLE.test(name)) continue;
    if (gone.has(name) || now - (await stat(path.join(root, name))).mtimeMs > ORPHAN_MS) left.add(name);
  }
  if (!left.size) return [];
  const logs = path.join(home, "sessions");
  for (const name of await readdir(logs)) {
    if (!name.endsWith(".jsonl")) continue;
    for (const m of (await read(path.join(logs, name))).matchAll(NAME)) left.delete(m[0]);
    if (!left.size) return [];
  }
  for (const name of left) await rm(path.join(root, name), { recursive: true, force: true });
  return [...left];
}
