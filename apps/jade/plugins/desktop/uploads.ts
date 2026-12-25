// 传上来的文件（jade/webui 的 uploads.ts 存在 $JADE_HOME/uploads/<日期-随机>/ 里）跟着对话删。
// 分叉出来的对话复制了原来的消息，用的是同一个文件：只删没有任何日志再提到的。读不全日志时一个都不删

import { mkdir, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const NAME = /\d{4}-\d\d-\d\d-[0-9a-f]{12}/g;
const WHOLE = /^\d{4}-\d\d-\d\d-[0-9a-f]{12}$/;
const NAME_LENGTH = 23;
/** 传上来了却没有对话提到的（没发出去、对话过期清理了）：留这么久，免得删掉还在输入框里、还在排队的 */
const ORPHAN_MS = 7 * 86_400_000;
/** 找没有对话提到的要看全部日志：隔这么久才找一次，上次的时间是这个文件的（在 $JADE_HOME 下） */
const ORPHANS_EVERY_MS = 86_400_000;
const SWEPT = path.join("state", "uploads-swept");
/** 日志一次读这么多：有图片的日志可以有几百 MB，不整个读进内存 */
const CHUNK = 1024 * 1024;

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

/** 日志里提到的目录名，一个一个交给 found，它返回 false 就不看了。文件没有了当空的，别的错误照抛 */
async function namesIn(file: string, found: (name: string) => boolean): Promise<void> {
  const f = await open(file).catch((e: unknown) => {
    if (missing(e)) return undefined;
    throw e;
  });
  if (!f) return;
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let tail = "";
    for (;;) {
      const { bytesRead } = await f.read(buf, 0, CHUNK);
      if (!bytesRead) return;
      // 名字都是 ASCII：按 latin1 读比按 UTF-8 解码快，也不怕从一个字的中间切开。名字正好跨在两块上时靠上一块的末尾接起来
      const text = tail + buf.toString("latin1", 0, bytesRead);
      for (const m of text.matchAll(NAME)) if (!found(m[0])) return;
      tail = text.slice(-(NAME_LENGTH - 1));
    }
  } finally {
    await f.close();
  }
}

/** 这些会话的日志里提到的文件目录；删日志之前叫 */
export async function uploadsOf(home: string, sessions: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const id of sessions) {
    if (!/^[\w-]+$/.test(id)) continue;
    await namesIn(path.join(home, "sessions", `${id.toLowerCase()}.jsonl`), (name) => {
      out.add(name);
      return true;
    });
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
  const logs = path.join(home, "sessions");
  for (const name of await readdir(logs)) {
    if (!name.endsWith(".jsonl")) continue;
    await namesIn(path.join(logs, name), (x) => {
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
