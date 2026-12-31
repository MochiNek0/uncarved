// 文件日志存储：每个会话一个 .jsonl 文件，一行一个事件。对应宪法 4.2、4.3。
// 另有信任确认记录的文件存储，对应 7.1。
//
// - append 写入后 fsync，resolve 即代表已持久化
// - 崩溃可能在文件末尾留下不完整的一行。这次写入从未 resolve，所以读取时忽略它，
//   下次 append 之前截掉。中间某行损坏则直接报错，不做任何修复（I-3）
// - 只追加。唯一的删除是 prune：整组删掉过期的日志，有引用关系的会话（3.4）要么一起删、要么都留着
// - 每个会话只能有一个写入者（4.3）。append 持有 <id>.jsonl.lock（独占创建），检查和写入之间不会插进别的写入；
//   另一个进程（或另一个实例）也在写同一个会话时，本实例的下一次 append 会发现文件和自己最后写入时不一致，
//   拒绝写入（ConcurrentWrite）。持锁进程已经不在、或者锁存在时间过长时锁视为失效，可以接管
// - 锁和日志的文件句柄按会话租用：一次 append 之后先留着，接着的 append 不再建锁、打开文件（Windows 上这两样比 fsync 还贵）。
//   空闲 leaseIdleMs、release、写失败时放掉；进程退出时删掉还拿着的锁。别的实例、进程要写时最多多等 leaseIdleMs
// - 大块的 base64（截图、PDF）可以存成单独的文件（构造时给 blobMinChars）：见 externalize

import { createHash, randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { type FileHandle, link, mkdir, open, readdir, readFile, rename, rm, stat, utimes } from "node:fs/promises";
import path from "node:path";
import type { LogEvent, LogStore, TrustRecord, TrustStore } from "uncarved";

export class CorruptLog extends Error {
  readonly sessionId: string;
  readonly line: number;
  constructor(sessionId: string, line: number, cause: unknown) {
    super(`session ${sessionId}: corrupt event at line ${line}`, { cause });
    this.name = "CorruptLog";
    this.sessionId = sessionId;
    this.line = line;
  }
}

/** 同一个会话有另一个写入者（4.3） */
export class ConcurrentWrite extends Error {
  readonly sessionId: string;
  constructor(sessionId: string, detail: string) {
    super(`session ${sessionId}: another writer is appending to this log (${detail})`);
    this.name = "ConcurrentWrite";
    this.sessionId = sessionId;
  }
}

export interface JsonlLogStoreOptions {
  /**
   * 事件里 { type: "base64", data } 形式的内容（图片块、文档块的 source），data 至少这么多个字符时，
   * 解码后存成 <dir>/blobs/<sha256>.<扩展名>，日志的那一行里只留 "$blob": 文件名。不给时全部写在行里。
   * 读出的事件和写入的一模一样（data 放回原来的位置），内核和插件看不出区别；文件按内容命名，同一张图只存一份；没有日志再引用时由 prune 删掉
   */
  blobMinChars?: number;
  /** 最后一次 append 之后锁和文件句柄留多久（毫秒），默认 1000；0 是每次 append 写完就放掉 */
  leaseIdleMs?: number;
}

/** 一个会话租着的锁和日志句柄（JsonlLogStore 的 append） */
interface Lease {
  lock: Lock;
  /** 截掉残行、确认结尾之后才打开 */
  fh?: FileHandle;
  /** 锁文件的 mtime 最后一次更新的时间 */
  touched: number;
  timer?: ReturnType<typeof setTimeout>;
}

export interface PruneOptions {
  /** 最后一次写入早于这个时间（毫秒时间戳）的日志过期 */
  before: number;
  /** 现在（测试用），默认 Date.now() */
  now?: number;
  /** 正在用的会话（例如刚恢复、还没写过的旧会话）：它那一组不删。在删之前才问 */
  keep?: (sessionId: string) => boolean;
}

/**
 * 刚写的东西不碰：空会话要离开超过这么久才删，没人引用的内容文件要放了这么久才删
 * （另一个进程先写内容文件、再写引用它的行，中间不能被删掉）
 */
const PRUNE_GRACE_MS = 60 * 60 * 1000;
/** 扫描时同时看这么多个日志 */
const SCAN_PARALLEL = 8;

/** 文件名里的扩展名：直接能用看图的程序打开 */
const BLOB_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
};
const BLOB_NAME = /^[0-9a-f]{64}\.[a-z0-9]+$/;
/** #writeBlobs 写到一半的临时文件：进程崩溃时会留下 */
const BLOB_TMP = /^[0-9a-f]{64}\.[a-z0-9]+\..+\.tmp$/;
/** 一行日志的开头：v、id、seq 按这个顺序写（LogEvent 的键序），增量读时不解析就能跳过 */
const SEQ_HEAD = /^\{"v":\d+,"id":"[^"\\]*","seq":(\d+)[,}]/;
/** 接着是 at、type：只要某些类型时，别的行不解码、不解析就能跳过 */
const TYPE_HEAD = /^\{"v":\d+,"id":"[^"\\]*","seq":\d+,"at":"[^"\\]*","type":"([^"\\]*)"/;
const HEAD_BYTES = 512;

export class JsonlLogStore implements LogStore {
  readonly dir: string;
  readonly #blobMinChars: number | undefined;
  /** 本实例写过的会话，以及最后一次写入后文件应有的大小和最后一个 seq */
  #tails = new Map<string, { size: number; seq: number }>();
  readonly #leaseIdleMs: number;
  /** 按日志文件：租着的锁和句柄 */
  #leases = new Map<string, Lease>();
  /** 按日志文件：本实例对它的 append、放掉租约排成队，一次一个 */
  #queues = new Map<string, Promise<void>>();
  /** 按日志文件名：上次扫描（#scan）看到的内容。日志没变（大小、修改时间）就不再读：日志多时读一遍要半秒以上 */
  #scanned = new Map<string, LogFacts>();
  /** 扫描一个接一个：后来的等前面的读完，用它记下的 */
  #scanning: Promise<unknown> = Promise.resolve();

  constructor(dir: string, opts: JsonlLogStoreOptions = {}) {
    this.dir = dir;
    this.#blobMinChars = opts.blobMinChars;
    this.#leaseIdleMs = opts.leaseIdleMs ?? LEASE_IDLE_MS;
  }

  /** 单独存放的大块内容所在的目录 */
  get blobDir(): string {
    return path.join(this.dir, "blobs");
  }

  async append(sessionId: string, events: LogEvent[]): Promise<void> {
    if (events.length === 0) return;
    const file = this.#file(sessionId);
    return this.#serial(file, async () => {
      if (!this.#tails.has(sessionId.toLowerCase())) await mkdir(this.dir, { recursive: true });
      let lease = this.#leases.get(file);
      const idle = lease ? Date.now() - lease.touched : 0;
      // 太久没更新（例如电脑睡了一觉）的锁可能已经被别人接管：不接着用，重新拿，再从文件大小看出别人写过没有
      if (lease && idle > LEASE_TOUCH_MS && (idle > LOCK_STALE_MS || !(await owns(lease.lock)))) {
        await this.#unlease(file);
        lease = undefined;
      }
      try {
        if (!lease) {
          const lockFile = `${file}.lock`;
          const lock = await acquire(lockFile, (holder) => new ConcurrentWrite(sessionId, `lock ${lockFile} is held by process ${holder}`));
          lease = { lock, touched: Date.now() };
          this.#leases.set(file, lease);
          leased.add(lock);
          exitCleanup();
        } else if (idle > LEASE_TOUCH_MS) {
          // 锁存在太久会被别人当成失效的（LOCK_STALE_MS）：一直在写就一直更新它的时间
          await utimes(lease.lock.file, new Date(), new Date());
          lease.touched = Date.now();
        }
        clearTimeout(lease.timer);
        await this.#appendLocked(sessionId, file, events, lease);
      } catch (err) {
        // 写到一半出错时文件状态不明（可能留下残行，也可能整行已经落盘）：下次从文件重新确认
        this.#tails.delete(sessionId.toLowerCase());
        // 放不掉锁不盖过原来的错误：锁里是本进程、但不再拿着的，下次会被当成失效的接管
        await this.#unlease(file).catch(() => {});
        throw err;
      }
      if (this.#leaseIdleMs <= 0) return this.#unlease(file);
      const held = lease;
      held.timer = setTimeout(() => void this.#serial(file, () => (this.#leases.get(file) === held ? this.#unlease(file) : Promise.resolve())).catch(() => {}), this.#leaseIdleMs);
      held.timer.unref?.();
    });
  }

  /** 对同一个日志文件的操作一个接一个 */
  #serial(file: string, fn: () => Promise<void>): Promise<void> {
    const p = (this.#queues.get(file) ?? Promise.resolve()).then(fn);
    const done = p.catch(() => {});
    this.#queues.set(file, done);
    void done.then(() => this.#queues.get(file) === done && this.#queues.delete(file));
    return p;
  }

  /** 放掉租约：关句柄、删锁 */
  async #unlease(file: string): Promise<void> {
    const lease = this.#leases.get(file);
    if (!lease) return;
    this.#leases.delete(file);
    clearTimeout(lease.timer);
    try {
      await lease.fh?.close();
    } finally {
      leased.delete(lease.lock);
      await unlock(lease.lock);
    }
  }

  async #appendLocked(sessionId: string, file: string, events: LogEvent[], lease: Lease): Promise<void> {
    let tail = this.#tails.get(sessionId.toLowerCase());
    let created = false;
    if (tail === undefined) {
      // 要从文件确认结尾（可能截掉残行）：之前开着的句柄不用了
      await lease.fh?.close();
      lease.fh = undefined;
      // 第一次写（或上次出错）：截掉残行，从文件里取最后一个事件
      const kept = await dropTornTail(file);
      created = kept === undefined;
      tail = { size: kept?.size ?? 0, seq: kept ? await this.#lastSeq(sessionId, kept.last) : 0 };
    }
    // 每次都确认要写的事件紧接着最后一个事件：调用方以为失败、其实已经落盘的写入不会被重复写入
    if (events[0]!.seq !== tail.seq + 1) {
      throw new ConcurrentWrite(sessionId, `log ends at seq ${tail.seq}, appending seq ${events[0]!.seq}`);
    }
    // 批内也要连续：留下缺口的日志再也无法重建
    const gap = events.findIndex((e, i) => i > 0 && e.seq !== events[i - 1]!.seq + 1);
    if (gap > 0) throw new Error(`session ${sessionId}: events in a batch must have consecutive seq, got ${events[gap - 1]!.seq} then ${events[gap]!.seq}`);
    const blobs = new Map<string, Buffer>();
    const lines = events.map((e) => JSON.stringify(e, externalize(this.#blobMinChars, blobs)) + "\n");
    // 先让单独存放的内容落盘，再写引用它们的行：行写好了，内容一定在
    if (blobs.size) await this.#writeBlobs(blobs);
    const fh = (lease.fh ??= await open(file, "a"));
    // 文件大小和本实例最后一次写入后不同，说明别人写过
    const { size } = await fh.stat();
    if (size !== tail.size) throw new ConcurrentWrite(sessionId, `log is ${size} bytes, expected ${tail.size}`);
    const data = Buffer.from(lines.join(""));
    await fh.writeFile(data);
    await fh.sync();
    // 新建的文件还要同步目录，否则断电后目录里可能没有这个文件
    if (created) await syncDir(this.dir);
    this.#tails.set(sessionId.toLowerCase(), { size: size + data.length, seq: events.at(-1)!.seq });
  }

  /** 写入还没有的内容文件：先写临时文件、fsync，再改名，读的人不会看到写了一半的文件 */
  async #writeBlobs(blobs: Map<string, Buffer>): Promise<void> {
    const dir = this.blobDir;
    await mkdir(dir, { recursive: true });
    let created = false;
    for (const [name, bytes] of blobs) {
      const target = path.join(dir, name);
      const have = await stat(target).catch(() => undefined);
      // 已经有了：更新时间再引用它。prune 只删放了一段时间、没人引用的文件，
      // 不更新的话，扫描之后才写进日志的引用会指向一个刚被删掉的旧文件
      if (have?.size === bytes.length && (await touch(target))) continue;
      const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
      try {
        const fh = await open(tmp, "w");
        try {
          await fh.writeFile(bytes);
          await fh.sync();
        } finally {
          await fh.close();
        }
        await rename(tmp, target);
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => {});
        // Windows 上别的会话刚写好同一个文件、还有人开着它时改名会失败：内容一样，用它的就行
        if ((await stat(target).catch(() => undefined))?.size !== bytes.length || !(await touch(target))) throw err;
      }
      created = true;
    }
    if (created) await syncDir(dir);
  }

  /** 把行里的 "$blob" 换回 data（转义过的键同时还原，见 externalize）；文件不见了算日志损坏 */
  async #internalize(sessionId: string, line: number, refs: Record<string, unknown>[], load: boolean): Promise<void> {
    for (const ref of refs) {
      const name = ref.$blob as string;
      let data = "";
      try {
        if (load) data = await readFile(path.join(this.blobDir, name), "base64");
      } catch (cause) {
        throw new CorruptLog(sessionId, line, new Error(`blob ${name} is missing from ${this.blobDir}`, { cause }));
      }
      const entries = Object.entries(ref).map(([k, v]) => (k === "$blob" ? ["data", data] : ESCAPED_KEY.test(k) ? [k.slice(1), v] : [k, v]));
      for (const k of Object.keys(ref)) delete ref[k];
      Object.assign(ref, Object.fromEntries(entries));
    }
  }

  /** 最后一行里事件的 seq，没有事件为 0 */
  async #lastSeq(sessionId: string, last: Buffer): Promise<number> {
    if (last.length === 0) return 0;
    try {
      return (JSON.parse(last.toString("utf8")) as LogEvent).seq;
    } catch (cause) {
      // 完整读一遍，由 read 报出损坏的行号（也可能是更早的一行）
      for await (const _ of this.read(sessionId));
      throw new CorruptLog(sessionId, 0, cause);
    }
  }

  /**
   * 会话离开后丢掉它的写入位置，放掉锁和句柄：常驻进程开过很多会话也不会越积越多。之后再写时从文件重新确认，和第一次写一样。
   * 排在已经开始的 append 后面；resolve 时锁已经删掉，别的进程可以接着写
   */
  release(sessionId: string): Promise<void> {
    const file = this.#file(sessionId);
    return this.#serial(file, async () => {
      this.#tails.delete(sessionId.toLowerCase());
      await this.#unlease(file);
    });
  }

  /**
   * 分块读取，内存占用与日志长度无关。
   * options.media 为 false：单独存放的内容（图片、PDF）不读，那里的 data 是空字符串；没有单独存放的（小的）照样有。
   * options.types：只要这些类型的事件，别的行不解析（坏了也不报）
   */
  async *read(sessionId: string, fromSeq = 1, options?: { media?: boolean; types?: readonly string[] }): AsyncIterable<LogEvent> {
    let fh;
    try {
      fh = await open(this.#file(sessionId), "r");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    try {
      // 还没遇到换行的内容；读到文件末尾时仍留在这里的是未完成的一行，忽略
      const pending: Buffer[] = [];
      let line = 0;
      for (;;) {
        // 每次新分配：pending 里留着上一块的切片
        const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
        const { bytesRead } = await fh.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) return;
        const data = chunk.subarray(0, bytesRead);
        let start = 0;
        for (let nl = data.indexOf(0x0a); nl >= 0; nl = data.indexOf(0x0a, start)) {
          pending.push(data.subarray(start, nl));
          const raw = pending.length === 1 ? pending[0]! : Buffer.concat(pending);
          pending.length = 0;
          start = nl + 1;
          line++;
          // 只看行首就能跳过的，不解码、不解析整行：类型不要的，和增量读时 seq 比 fromSeq 小的
          if (options?.types || fromSeq > 1) {
            const head = raw.toString("utf8", 0, HEAD_BYTES);
            const type = options?.types && TYPE_HEAD.exec(head);
            if (type && !options!.types!.includes(type[1]!)) continue;
            const seq = fromSeq > 1 && SEQ_HEAD.exec(head);
            if (seq && Number(seq[1]) < fromSeq) continue;
          }
          const text = raw.toString("utf8");
          let e: LogEvent;
          // 指向单独存放的内容的地方（只在行里出现过 "$blob" 时才找）
          const refs: Record<string, unknown>[] = [];
          try {
            e = text.includes('blob"') ? (JSON.parse(text, (_k, v: unknown) => revive(v, refs)) as LogEvent) : (JSON.parse(text) as LogEvent);
          } catch (cause) {
            throw new CorruptLog(sessionId, line, cause);
          }
          if (e.seq < fromSeq || (options?.types && !options.types.includes(e.type))) continue;
          if (refs.length) await this.#internalize(sessionId, line, refs, options?.media !== false);
          yield e;
        }
        if (start < data.length) pending.push(data.subarray(start));
      }
    } finally {
      await fh.close();
    }
  }

  /**
   * 全部会话的日志：ID（小写，同文件名）和一个版本号，日志变了版本号就变（大小和修改时间）。
   * 只读目录、不读内容；目录不存在时是空的。统计全部会话的插件（jade/activity）经 jade@1.logs 用它，版本没变的不用再读
   */
  async list(): Promise<{ sessionId: string; version: string }[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const out: { sessionId: string; version: string }[] = [];
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      try {
        const st = await stat(path.join(this.dir, name));
        out.push({ sessionId: name.slice(0, -".jsonl".length), version: `${st.size}:${st.mtimeMs}` });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; // 刚被删掉的跳过
      }
    }
    return out.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  }

  /**
   * 删掉过期的日志，返回删掉的会话 ID。过期的是：最后写入早于 before 的，以及没收到过输入、已经离开的空会话。
   * 互相引用的会话（session.started 的 parent、tool.completed 的 child，3.4）算一组，整组都过期才删，引用总能解析到。
   * 正在写（有锁文件）的会话那一组不删。删完再删掉不再被任何日志引用的内容文件（blobs/）。
   * 要读一遍全部日志，调用方自己控制频率
   */
  async prune(opts: PruneOptions): Promise<string[]> {
    const now = opts.now ?? Date.now();
    const { logs, root } = await this.#scan(now, opts.before);
    const kept = new Set<string>();
    for (const [id, log] of logs) if (!log.expired || opts.keep?.(id)) kept.add(root(id));
    const removed = await this.#remove([...logs.keys()].filter((id) => !kept.has(root(id))), logs, root);
    await this.#sweepBlobs(logs, removed, now);
    return removed;
  }

  /**
   * 删掉这些会话（用户要删的），连同它们的子会话（日志里 parent 是它的，一层层往下）；返回删掉的会话 ID。
   * 只顺着 parent 往下找，不像 prune 那样按任意引用连成组：复制出的会话（分叉）带着原会话的 child 引用，按组删会把原会话也删掉。
   * 子会话还被留下的日志引用（例如分叉里复制来的 child）时留着它，引用总能解析到。
   * 一个会话连同子会话里有正在写（有锁文件）或 keep 的时，这个会话整个不删。删完再清理它们用过、现在没人引用的内容文件；
   * 别的没人引用的留给 prune。第一次要读一遍全部日志，之后只读变了的；给空的列表就是先读好，接着的删除不用等
   */
  async delete(sessionIds: readonly string[], opts: { keep?: (sessionId: string) => boolean; now?: number } = {}): Promise<string[]> {
    const now = opts.now ?? Date.now();
    const { logs, locked, root } = await this.#scan(now, -Infinity);
    const byLower = new Map([...logs.keys()].map((id) => [id.toLowerCase(), id]));
    const children = new Map<string, string[]>();
    for (const [id, log] of logs) {
      if (log.parent === undefined) continue;
      const list = children.get(log.parent) ?? [];
      list.push(id);
      children.set(log.parent, list);
    }
    /** 一个会话和它一层层的子会话 */
    const family = (id: string): string[] => {
      const out = new Set<string>();
      const todo = [id];
      while (todo.length) {
        const x = todo.pop()!;
        if (out.has(x)) continue;
        out.add(x);
        todo.push(...(children.get(x.toLowerCase()) ?? []));
      }
      return [...out];
    };
    const asked = new Set<string>();
    const doomed = new Set<string>();
    for (const wanted of sessionIds) {
      const id = byLower.get(wanted.toLowerCase());
      if (id === undefined) continue;
      const members = family(id);
      if (members.some((m) => locked.has(m) || opts.keep?.(m))) continue;
      asked.add(id);
      for (const m of members) doomed.add(m);
    }
    // 留下的日志还引用着的子会话也留下；留下的子会话又引用它的子会话，一轮轮直到不变
    for (let changed = true; changed; ) {
      changed = false;
      const refsLeft = new Set([...logs].filter(([id]) => !doomed.has(id)).flatMap(([, log]) => log.refs));
      for (const id of doomed) {
        if (asked.has(id) || !refsLeft.has(id.toLowerCase())) continue;
        doomed.delete(id);
        changed = true;
      }
    }
    const removed = await this.#remove([...doomed], logs, root);
    const blobs = new Set(removed.flatMap((id) => logs.get(id)!.blobs));
    if (blobs.size) await this.#sweepBlobs(logs, removed, now, blobs);
    return removed;
  }

  #scan(now: number, before: number) {
    const p = this.#scanning.then(() => this.#scanAll(now, before));
    this.#scanning = p.catch(() => {});
    return p;
  }

  /** 看一遍全部日志（没变的用上次读到的）：每个会话过没过期（最后写入早于 before、或离开了的空会话，有锁的不算）、引用了谁、用了哪些内容文件，按引用连成组 */
  async #scanAll(now: number, before: number) {
    const logs = new Map<string, ScannedLog>();
    const up = new Map<string, string>();
    const root = (id: string): string => {
      let r = id;
      while (up.has(r)) r = up.get(r)!;
      if (r !== id) up.set(id, r);
      return r;
    };
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { logs, root, locked: new Set<string>() };
      throw err;
    }
    const locked = new Set(names.filter((n) => n.endsWith(".jsonl.lock")).map((n) => n.slice(0, -".jsonl.lock".length)));
    const files = names.filter((n) => n.endsWith(".jsonl"));
    const there = new Set(files);
    for (const name of this.#scanned.keys()) if (!there.has(name)) this.#scanned.delete(name);
    const facts = new Map<string, LogFacts>();
    let next = 0;
    const work = async () => {
      while (next < files.length) {
        const name = files[next++]!;
        const f = await this.#facts(name);
        if (f) facts.set(name, f);
      }
    };
    await Promise.all(Array.from({ length: SCAN_PARALLEL }, work));
    for (const name of files) {
      const f = facts.get(name);
      if (!f) continue;
      const id = name.slice(0, -".jsonl".length);
      logs.set(id, { ...f, expired: !locked.has(id) && (f.mtime < before || (f.empty && f.mtime < now - PRUNE_GRACE_MS)) });
    }
    // 按引用连成组（并查集）
    for (const [id, log] of logs) {
      for (const ref of log.refs) {
        const a = root(id), b = root(ref);
        if (a !== b) up.set(a, b);
      }
    }
    return { logs, root, locked };
  }

  /** 一个日志里删除要看的：和上次扫描时一样大、修改时间也一样就用上次的。刚被删掉的是 undefined */
  async #facts(name: string): Promise<LogFacts | undefined> {
    const file = path.join(this.dir, name);
    let text: string, mtime: number, size: number;
    try {
      ({ mtimeMs: mtime, size } = await stat(file));
      const seen = this.#scanned.get(name);
      if (seen && seen.mtime === mtime && seen.size === size) return seen;
      text = await readFile(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      this.#scanned.delete(name);
      return undefined;
    }
    // 正则取出来的字符串在引擎里可能只是指向整份日志的一段：结果要一直留着，不复制就把整份日志也留在内存里
    const copy = (s: string) => Buffer.from(s).toString();
    const all = (re: RegExp) => [...new Set([...text.matchAll(re)].map((m) => m[1]!))].map(copy);
    const end = text.trimEnd();
    const lastType = /"type":"([^"]*)"/.exec(end.slice(end.lastIndexOf("\n") + 1))?.[1];
    // 子会话的 session.started 里的 parent（第一条就是）：delete 只顺着它往下找
    const parent = /"parent":\{[^{}]*"sessionId":"([^"\\]+)"/.exec(text.slice(0, text.indexOf("\n") + 1 || undefined))?.[1];
    const facts: LogFacts = {
      mtime,
      size,
      empty: !text.includes('"type":"input.received"') && (lastType === "session.detached" || lastType === "session.ended"),
      // parent 和 child 都是 { sessionId, ... }；多认出几个只会少删
      refs: all(/"sessionId":"([^"\\]+)"/g).map((x) => x.toLowerCase()),
      parent: parent === undefined ? undefined : copy(parent).toLowerCase(),
      blobs: all(/"\$blob":"([^"\\]+)"/g),
    };
    this.#scanned.set(name, facts);
    return facts;
  }

  /**
   * 删掉这些日志。
   * 扫描时看到的"没有锁"到这里可能已经不成立（别的进程、实例开始写了）：按组（group 相同的一组）先拿到每个日志的锁，
   * 确认日志和扫描时一样（大小、修改时间），才删。有一个拿不到锁或者变了，整组都不删：留下的日志里的引用总能解析到（3.4）
   */
  async #remove(ids: string[], logs: Map<string, ScannedLog>, group: (id: string) => string): Promise<string[]> {
    const removed: string[] = [];
    const groups = new Map<string, string[]>();
    for (const id of ids) groups.set(group(id), [...(groups.get(group(id)) ?? []), id]);
    for (const members of groups.values()) {
      const locks: Lock[] = [];
      try {
        let ok = true;
        for (const id of members) {
          const file = path.join(this.dir, `${id}.jsonl`);
          const lock = await tryAcquire(`${file}.lock`);
          if (!lock) {
            ok = false;
            break;
          }
          locks.push(lock);
          const now = await stat(file).catch(() => undefined);
          const was = logs.get(id);
          if (now && (!was || now.size !== was.size || now.mtimeMs !== was.mtime)) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        for (const id of members) {
          await rm(path.join(this.dir, `${id}.jsonl`), { force: true });
          // 删掉以后同一个 ID 可以从头再建
          this.#tails.delete(id.toLowerCase());
          removed.push(id);
        }
      } finally {
        for (const lock of locks) await unlock(lock);
      }
    }
    return removed;
  }

  /** 删掉 removed 之后不再被任何日志引用、放了一段时间的内容文件；给了 only 时只看这些 */
  async #sweepBlobs(logs: Map<string, ScannedLog>, removed: readonly string[], now: number, only?: ReadonlySet<string>): Promise<void> {
    const gone = new Set(removed);
    const used = new Set([...logs].filter(([id]) => !gone.has(id)).flatMap(([, log]) => log.blobs));
    let blobs: string[] = [];
    try {
      blobs = await readdir(this.blobDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    for (const name of blobs) {
      if (!(BLOB_NAME.test(name) || BLOB_TMP.test(name)) || used.has(name) || (only && !only.has(name))) continue;
      const file = path.join(this.blobDir, name);
      const info = await stat(file).catch(() => undefined);
      if (info && info.mtimeMs < now - PRUNE_GRACE_MS) await rm(file, { force: true });
    }
  }

  #file(sessionId: string): string {
    // 会话 ID 直接作为文件名，禁止路径分隔符等字符，防止写到目录之外；
    // Windows 的设备名（CON、NUL 等）不能用作文件名，为了各平台行为一致一律拒绝
    if (!/^[A-Za-z0-9._-]+$/.test(sessionId) || sessionId.startsWith(".") || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(sessionId)) {
      throw new Error(`invalid session id for file storage: ${JSON.stringify(sessionId)}`);
    }
    // 文件名一律小写：Windows、macOS 的文件系统不区分大小写，只差大小写的两个 ID 会落到同一个文件上，
    // 统一成小写后在所有平台上都是同一个会话，不会出现有的平台分开、有的平台混写
    return path.join(this.dir, `${sessionId.toLowerCase()}.jsonl`);
  }
}

/** 从一个日志的内容里看出的，日志不变就不变（#facts） */
interface LogFacts {
  mtime: number;
  size: number;
  /** 没收到过输入、已经离开 */
  empty: boolean;
  refs: string[];
  parent: string | undefined;
  blobs: string[];
}

/** 一个日志扫描时的样子（#scan） */
interface ScannedLog extends LogFacts {
  expired: boolean;
}

/** 写入时要转义的键：$blob、$$blob……（前面加一个 $） */
const BLOB_KEY = /^\$+blob$/;
/** 读出时要还原的键：$$blob、$$$blob……（去掉一个 $） */
const ESCAPED_KEY = /^\$\$+blob$/;

/** JSON 写出时会不会有 data 这个键 */
const hasData = (o: Record<string, unknown>) => o.data !== undefined && typeof o.data !== "function" && typeof o.data !== "symbol";

/**
 * JSON.stringify 的 replacer：data 够长的 { type: "base64", data } 换成 { ..., "$blob": 文件名 }（键的位置不变），内容记进 blobs。
 * data 不是规范的 base64（有空白、填充不对）时照原样写在行里：解码再编码回不到同一个字符串，读出的事件就和写入的不一样了。
 *
 * 读的时候，没有 data 的 { type: "base64" } 里的 "$blob" 一律当作这里写的引用。事件里本来就可能有这样的对象
 * （模型给的工具参数、工具结果），所以写出时没有 data 的 { type: "base64" } 里，$blob、$$blob……这些键都前面加一个 $，
 * 读的时候去掉：只有这里写的引用是 "$blob"。旧日志没有转义过，它里面的引用都是 store 写的，照样读得出（8.3）。
 * min 为 undefined 时不存单独的文件，只转义
 */
function externalize(min: number | undefined, blobs: Map<string, Buffer>) {
  return (_key: string, value: unknown): unknown => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    const o = value as Record<string, unknown>;
    if (o.type !== "base64") return value;
    let name: string | undefined;
    if (min !== undefined && typeof o.data === "string" && o.data.length >= min) {
      const bytes = Buffer.from(o.data, "base64");
      if (bytes.toString("base64") === o.data) {
        const media = typeof o.media_type === "string" ? o.media_type : "";
        name = `${createHash("sha256").update(bytes).digest("hex")}.${BLOB_EXT[media] ?? "bin"}`;
        blobs.set(name, bytes);
      }
    }
    // 写出后还带着 data 的，读的时候不碰，照原样写
    if (name === undefined && (hasData(o) || !Object.keys(o).some((k) => BLOB_KEY.test(k)))) return value;
    return Object.fromEntries(
      Object.entries(o).map(([k, v]) => (k === "data" && name !== undefined ? ["$blob", name] : BLOB_KEY.test(k) ? [`$${k}`, v] : [k, v])),
    );
  };
}

/**
 * JSON.parse 的 reviver：没有 data 的 { type: "base64" } 里，"$blob" 是文件名合法的引用时记进 refs（换回 data、还原转义由 #internalize 做），
 * 否则只还原转义过的键
 */
function revive(v: unknown, refs: Record<string, unknown>[]): unknown {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
  const o = v as Record<string, unknown>;
  if (o.type !== "base64" || "data" in o) return v;
  if (typeof o.$blob === "string" && BLOB_NAME.test(o.$blob)) {
    refs.push(o);
    return o;
  }
  if (!Object.keys(o).some((k) => ESCAPED_KEY.test(k))) return v;
  return Object.fromEntries(Object.entries(o).map(([k, x]) => (ESCAPED_KEY.test(k) ? [k.slice(1), x] : [k, x])));
}

/** 信任确认记录（7.1）：一个 .jsonl 文件，一行一条记录，只追加 */
export class JsonlTrustStore implements TrustStore {
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  async has(hash: string): Promise<boolean> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
    const lines = text.split("\n");
    lines.pop(); // 未写完的一行从未确认成功，忽略
    return lines.some((line, i) => {
      try {
        return (JSON.parse(line) as TrustRecord).hash === hash;
      } catch (cause) {
        throw new Error(`trust store ${this.file}: corrupt record at line ${i + 1}`, { cause });
      }
    });
  }

  async add(record: TrustRecord): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    // 持锁：截残行时不能截掉另一个进程正在写的那一行
    const lockFile = `${this.file}.lock`;
    const lock = await acquire(lockFile, (holder) => new Error(`trust store lock ${lockFile} is held by process ${holder}`));
    try {
      const created = (await dropTornTail(this.file)) === undefined;
      const fh = await open(this.file, "a");
      try {
        await fh.writeFile(JSON.stringify(record) + "\n");
        await fh.sync();
        if (created) await syncDir(path.dirname(this.file));
      } finally {
        await fh.close();
      }
    } finally {
      await unlock(lock);
    }
  }
}

const READ_CHUNK_BYTES = 64 * 1024;
const LOCK_WAIT_MS = 10_000;
/** append 之后锁和句柄默认留多久 */
const LEASE_IDLE_MS = 1_000;
/** 租着的锁隔多久更新一次 mtime：要远小于 LOCK_STALE_MS */
const LEASE_TOUCH_MS = 20_000;
/** 空锁文件（进程在创建和写入 pid 之间退出）超过这个时间视为失效 */
const EMPTY_LOCK_STALE_MS = 5_000;
/**
 * 一次 append 持锁的时间很短，租着的锁每 LEASE_TOUCH_MS 更新一次时间，超过这个时间的锁即使记录的进程还活着也视为失效：
 * 那个 pid 可能已经被无关的进程复用（例如容器重启后），或者锁来自另一台机器、另一个 pid 命名空间（共享卷），pid 在这里没有意义
 */
const LOCK_STALE_MS = 60_000;

/**
 * 本进程当前持有的锁的内容。锁里写的是 "pid:随机串"：容器重启后进程号常常和崩溃前一样（例如都是 1），
 * 只比较 pid 会把上次留下的锁当成自己的，永远等下去
 */
const held = new Set<string>();

/** 本进程租着的锁文件（JsonlLogStore 的 append）：进程退出时删掉，不留给下一个进程去判断失效，也不挡着 prune、delete */
const leased = new Set<Lock>();
let cleanupInstalled = false;
function exitCleanup(): void {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  process.once("exit", () => {
    for (const lock of leased) {
      try {
        if (readFileSync(lock.file, "utf8") === lock.token) rmSync(lock.file, { force: true });
      } catch {
        // 退出时删不掉：下一个进程按 pid 已经不在接管
      }
    }
  });
}

/** 拿着的一把锁；token 是写在锁文件里的内容 */
interface Lock {
  file: string;
  token: string;
}

/** 独占创建锁文件；已经有了时抛 EEXIST（Windows 上正在被删除时是 EPERM） */
async function create(file: string): Promise<Lock> {
  const fh = await open(file, "wx");
  const token = `${process.pid}:${randomUUID()}`;
  held.add(token);
  try {
    try {
      await fh.writeFile(token);
    } finally {
      await fh.close();
    }
  } catch (err) {
    // 没写成（例如磁盘满了）：不留下一把没人持有的空锁
    held.delete(token);
    await rm(file, { force: true }).catch(() => {});
    throw err;
  }
  return { file, token };
}

/** 锁文件还是这把锁：停了很久的进程，锁可能已经被别人当成失效的接管了 */
async function owns(lock: Lock): Promise<boolean> {
  try {
    return (await readFile(lock.file, "utf8")) === lock.token;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // Windows 上正在被删除的文件读起来是 EPERM：不是我们的了
    if (code === "ENOENT" || (code === "EPERM" && process.platform === "win32")) return false;
    throw err;
  }
}

/** 释放：只删自己的，被别人接管了的不碰 */
async function unlock(lock: Lock): Promise<void> {
  try {
    if (await owns(lock)) await rm(lock.file, { force: true });
  } finally {
    // 删不掉的也不再算拿着：下次会被当成失效的接管
    held.delete(lock.token);
  }
}

/**
 * 独占创建锁文件并写入本进程 pid；被占用时等待，持有者已退出时接管。用 unlock 释放。
 * 等待超时时抛出 timeout(持有者 pid) 给出的错误
 */
async function acquire(lockFile: string, timeout: (holder: string) => Error): Promise<Lock> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      return await create(lockFile);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Windows 上锁文件正在被删除（待删除状态）时，创建同名文件报 EPERM：等它删完
      const deleting = code === "EPERM" && process.platform === "win32";
      if (code !== "EEXIST" && !deleting) throw err;
      if (deleting) {
        if (Date.now() > deadline) throw err;
        await new Promise((r) => setTimeout(r, 10));
        continue;
      }
    }
    const owner = await readFile(lockFile, "utf8").catch(() => undefined);
    // 没挪开的（例如 Windows 上被杀毒软件占着）和没失效的一样，等一会儿再试、照样会超时
    if (owner !== undefined && (await stale(lockFile, owner)) && (await takeOver(lockFile, owner))) continue;
    if (Date.now() > deadline) throw timeout(owner?.split(":")[0] || "?");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 锁空着就拿下（不等、不接管失效的锁）；被占用时返回 undefined。prune、delete 用：拿不到就不删 */
async function tryAcquire(lockFile: string): Promise<Lock | undefined> {
  try {
    return await create(lockFile);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || (code === "EPERM" && process.platform === "win32")) return undefined;
    throw err;
  }
}

/** 把文件的修改时间改成现在；文件不在了返回 false */
async function touch(file: string): Promise<boolean> {
  try {
    const now = new Date();
    await utimes(file, now, now);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function stale(lockFile: string, owner: string): Promise<boolean> {
  if (owner === "") {
    const info = await stat(lockFile).catch(() => undefined);
    return info !== undefined && Date.now() - info.mtimeMs > EMPTY_LOCK_STALE_MS;
  }
  const pid = Number(owner.split(":")[0]);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  if (pid === process.pid) return !held.has(owner);
  const info = await stat(lockFile).catch(() => undefined);
  if (info === undefined) return false; // 已经释放，重新尝试创建
  if (Date.now() - info.mtimeMs > LOCK_STALE_MS) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    // EPERM：进程存在，只是没有权限发信号
    return (err as NodeJS.ErrnoException).code !== "EPERM";
  }
}

/**
 * 接管失效的锁：先把它改名挪开（只有一个接管者能成功），再确认挪走的确实是那把失效的锁。
 * 如果两个接管者赶在一起、挪走的是对方刚建好的新锁，就用 link（目标已存在时失败，不会覆盖）放回去。
 * 返回有没有挪开
 */
async function takeOver(lockFile: string, owner: string): Promise<boolean> {
  const moved = `${lockFile}.${process.pid}.${randomUUID()}`;
  try {
    await rename(lockFile, moved);
  } catch {
    return false; // 别人先挪走了，或者挪不动
  }
  const content = await readFile(moved, "utf8").catch(() => owner);
  // 空锁只能凭时间判断失效：挪走的也可能是别人刚建好、还没写入 pid 的新空锁，内容同样为空，要再看一次时间
  const same = content === owner && (owner !== "" || (await stale(moved, "")));
  if (!same) await link(moved, lockFile).catch(() => {});
  await rm(moved, { force: true });
  return true;
}

/** fsync 目录，让新建的文件名落盘。Windows 不支持打开目录做 fsync，也不需要 */
async function syncDir(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  const fh = await open(dir, "r");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/**
 * 截掉最后一个换行之后的残留内容，返回保留部分的大小和其中最后一行（不含换行）；文件不存在返回 undefined。
 * 从文件末尾往前分块找换行，内存占用与日志长度无关
 */
async function dropTornTail(file: string): Promise<{ size: number; last: Buffer } | undefined> {
  let fh;
  try {
    fh = await open(file, "r+");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  try {
    const { size } = await fh.stat();
    let keep: number | undefined; // 最后一个换行之后的位置
    let start = 0; // 最后一行的起点
    for (let pos = size; pos > 0; ) {
      const len = Math.min(READ_CHUNK_BYTES, pos);
      pos -= len;
      const chunk = Buffer.allocUnsafe(len);
      await fh.read(chunk, 0, len, pos);
      let before = len;
      if (keep === undefined) {
        const nl = chunk.lastIndexOf(0x0a);
        if (nl < 0) continue;
        keep = pos + nl + 1;
        before = nl;
      }
      // lastIndexOf 的起点是负数时从末尾算起，要单独排除
      const prev = before > 0 ? chunk.lastIndexOf(0x0a, before - 1) : -1;
      if (prev >= 0) {
        start = pos + prev + 1;
        break;
      }
    }
    keep ??= 0;
    if (keep < size) {
      await fh.truncate(keep);
      await fh.sync();
    }
    const last = Buffer.alloc(Math.max(keep - 1 - start, 0));
    if (last.length > 0) await fh.read(last, 0, last.length, start);
    return { size: keep, last };
  } finally {
    await fh.close();
  }
}
