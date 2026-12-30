// 定时任务的存储：$JADE_HOME/state/schedules.json。同一台机器上可能开着好几个 jade，
// 所有读写都在一把目录锁（schedules.lock，mkdir 是原子的）里进行，到点的任务由先拿到锁的进程认领，只投递一次。

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { nextRun } from "./cron.ts";

export interface Task {
  id: string;
  title: string;
  prompt: string;
  /** 五字段 cron，本机时区 */
  cron: string;
  /** false：触发一次后结束 */
  recurring: boolean;
  /** 创建时的工作目录：只有在这个目录里运行的 jade 投递它 */
  cwd: string;
  /** 投递到哪里，都在这个目录里正在运行的 jade 上。new：每次新开一个会话；session：总是 session 那个会话 */
  target: { kind: "new" | "session" };
  /** 建它的会话；在表单、命令里建的没有，target 是 session 时第一次运行新开一个，记在这里 */
  session?: string;
  status: "active" | "paused" | "ended";
  /** 下一次触发的时间（ISO）；只有 active 的任务有 */
  next?: string;
  createdAt: string;
  updatedAt: string;
  /** 最近一次投递，和投到的会话（新开的会话还没开好时是空的） */
  last?: { at: string; session: string };
}

interface File {
  version: 1;
  tasks: Task[];
}

/** 锁超过这么久没释放，当作持有它的进程已经不在了 */
const STALE_MS = 10_000;
const WAIT_MS = 5_000;

const busy = (e: unknown) => ["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "");

/** 改名换掉 file。Windows 上别的程序正开着它时改不了名，多半等一下就好 */
async function replace(tmp: string, file: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(tmp, file);
    } catch (e) {
      if (!busy(e) || attempt >= 8) throw e;
      await new Promise((r) => setTimeout(r, 10 * attempt));
    }
  }
}

const stale = (dir: string) => stat(dir).then((s) => Date.now() - s.mtimeMs > STALE_MS, () => false);

/**
 * 删掉过期的锁。看和删之间别的进程可能已经删掉它、重新上了锁，直接删会删掉那把新的：
 * 一次只让一个进程删（再上一把锁），上了以后再看一遍是不是真的过期
 */
async function removeStale(lock: string): Promise<void> {
  const guard = `${lock}.stale`;
  try {
    await mkdir(guard);
  } catch {
    // 别的进程正在删；它删到一半退出了的，也会过期
    if (await stale(guard)) await rm(guard, { recursive: true, force: true }).catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    return;
  }
  try {
    if (await stale(lock)) await rm(lock, { recursive: true, force: true });
  } finally {
    await rm(guard, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}

export class ScheduleStore {
  readonly file: string;
  readonly #lock: string;

  constructor(home: string) {
    this.file = path.join(home, "state", "schedules.json");
    this.#lock = path.join(home, "state", "schedules.lock");
  }

  /** 读全部任务 */
  list(): Promise<Task[]> {
    return this.#locked(() => this.#read());
  }

  /** 在锁里读出全部任务交给 fn，fn 改了就写回。fn 抛错时不写 */
  update<T>(fn: (tasks: Task[]) => T): Promise<T> {
    return this.#locked(async () => {
      const tasks = await this.#read();
      const before = JSON.stringify(tasks);
      const out = fn(tasks);
      if (JSON.stringify(tasks) !== before) {
        const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
        try {
          await writeFile(tmp, `${JSON.stringify({ version: 1, tasks } satisfies File, null, 2)}\n`);
          await replace(tmp, this.file);
        } finally {
          await rm(tmp, { force: true }).catch(() => {});
        }
      }
      return out;
    });
  }

  async #read(): Promise<Task[]> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const data = JSON.parse(text) as Partial<File>;
    if (data.version !== 1 || !Array.isArray(data.tasks)) throw new Error(`${this.file}: unsupported format`);
    // 以前的 cwd 是"这个目录里开着的随便哪个会话"，没记是谁建的：当作总是同一个会话，第一次运行时新开
    for (const t of data.tasks) if ((t.target?.kind as string) !== "new") t.target = { kind: "session" };
    return data.tasks;
  }

  async #locked<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(path.dirname(this.#lock), { recursive: true });
    const deadline = Date.now() + WAIT_MS;
    // 在锁目录里放一个随机标记，释放时只删自己的锁：持有太久被别人当成过期删掉、重新上了锁时，不去删别人的。
    // 不用目录的文件号：Linux 上删掉目录马上重建，常常拿到同一个文件号
    const mine = randomBytes(8).toString("hex");
    for (;;) {
      try {
        await mkdir(this.#lock);
        try {
          await writeFile(path.join(this.#lock, "owner"), mine);
        } catch (e) {
          await rm(this.#lock, { recursive: true, force: true });
          throw e;
        }
        break;
      } catch (e) {
        // Windows 上锁目录正在被删掉时是 EPERM 这几个，不是 EEXIST
        const exists = (e as NodeJS.ErrnoException).code === "EEXIST";
        if (!exists && !(process.platform === "win32" && busy(e))) throw e;
        if (!exists && Date.now() > deadline) throw e;
        if (await stale(this.#lock)) await removeStale(this.#lock);
        else if (Date.now() > deadline) throw new Error(`${this.#lock} is held by another jade; remove it if no jade is running`);
        else await new Promise((r) => setTimeout(r, 20));
      }
    }
    try {
      return await fn();
    } finally {
      const owner = await readFile(path.join(this.#lock, "owner"), "utf8").catch(() => undefined);
      if (owner === mine) await rm(this.#lock, { recursive: true, force: true });
    }
  }
}

/**
 * 两个目录是不是同一个：比较绝对路径（不看末尾的分隔符），Windows 上不分大小写。
 * 和 jade/sessions 的 cwdKey 相同，插件之间不共享代码（只能共享类型），所以这里留一份
 */
export function sameDir(a: string, b: string): boolean {
  const key = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  return key(a) === key(b);
}

/** 下一次触发时间；没有了时 undefined */
export function nextAt(cron: string, from: Date): string | undefined {
  return nextRun(cron, from)?.toISOString();
}

/**
 * 认领 cwd 里到点的任务：记下这次投递，推进到 now 之后的下一次（错过的几次只算一次），
 * 一次性的任务结束。skip 里的任务（上一次还没跑完）不认领，留到下次检查
 */
export function claimDue(
  store: ScheduleStore,
  cwd: string,
  session: string,
  now: Date,
  skip: ReadonlySet<string> = new Set(),
  signal?: AbortSignal,
): Promise<Task[]> {
  return store.update((tasks) => {
    const due: Task[] = [];
    // 等锁的时候会话离开了：不认领，留给下一个打开的会话（认领了却发不出去，一次性的提醒就丢了）
    if (signal?.aborted) return due;
    for (const t of tasks) {
      if (t.status !== "active" || !sameDir(t.cwd, cwd) || !t.next || Date.parse(t.next) > now.getTime() || skip.has(t.id)) continue;
      const prev = structuredClone(t);
      t.last = { at: now.toISOString(), session };
      t.updatedAt = now.toISOString();
      const next = t.recurring ? nextAt(t.cron, now) : undefined;
      if (next) t.next = next;
      else {
        t.status = "ended";
        delete t.next;
      }
      const claimed = { ...t };
      claimedFrom.set(claimed, prev);
      due.push(claimed);
    }
    return due;
  });
}

/** 认领的任务投到了会话 session：记下来；总是用同一个会话的，以后就用它。之后又投递过、删掉了的不动 */
export function delivered(store: ScheduleStore, claimed: Task, session: string): Promise<void> {
  return store.update((tasks) => {
    const t = tasks.find((x) => x.id === claimed.id);
    if (!t?.last || t.last.at !== claimed.last?.at || t.last.session) return;
    t.last.session = session;
    if (t.target.kind === "session") t.session = session;
  });
}

/** claimDue 返回的任务 → 认领前的样子（unclaim 用） */
const claimedFrom = new WeakMap<Task, Task>();

/**
 * 认领了却没发出去（会话正好离开）：放回认领前的样子，下一个会话照样收到。
 * claimed 是 claimDue 返回的；之后又认领过（last 不再是这次认领）的不动。这期间用户改过它的，
 * 改的留着，只把认领动过的、用户没动的放回去
 */
export function unclaim(store: ScheduleStore, claimed: readonly Task[]): Promise<void> {
  return store.update((tasks) => {
    for (const c of claimed) {
      const i = tasks.findIndex((t) => t.id === c.id);
      const prev = claimedFrom.get(c);
      const t = tasks[i];
      if (!t || !prev || t.last?.at !== c.last?.at || t.last?.session !== c.last?.session) continue;
      if (t.updatedAt === c.updatedAt) {
        tasks[i] = { ...prev };
        continue;
      }
      if (prev.last) t.last = prev.last;
      else delete t.last;
      if (t.status === c.status && t.next === c.next && t.cron === c.cron) {
        t.status = prev.status;
        if (prev.next) t.next = prev.next;
      }
    }
  });
}
