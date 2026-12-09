// 屏幕锁：只有一块屏幕，同一时间只让一个 use_computer 调用操作它，不管调用来自哪个会话、哪个 jade 进程。
// 工具的 concurrency: "exclusive" 只管同一个会话里的调用；这里跨会话、跨进程。
// 锁文件是 $JADE_HOME/state/locks/computer，里面是持有它的进程号、这次调用的随机标记和开机时刻（"pid token boot"，和会话锁一样用 wx 新建）。
// 开机时刻不是这次开机的锁是重启前留下的：进程号可能已经被不相干的程序用上，不看它在不在。
// 同一个进程里的几个会话靠标记分开：进程号一样，标记不一样。
// 拿不到时每隔一会儿再试，等到超时报错；持有它的进程已经不在（崩了、被杀）时接过来。

import { randomUUID } from "node:crypto";
import { mkdir, open as openFile, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** 拿不到锁时等这么久，过了就报错 */
export const WAIT_MS = 10 * 60_000;
/** 每隔这么久再试一次 */
const POLL_MS = 500;
/** 刚用 wx 建好、还没写进程号的锁文件：超过这么久还是空的就当作没人持有 */
const EMPTY_MS = 5_000;

/** 这个进程里正持有（或正在放掉）锁的调用的标记 */
const heldHere = new Set<string>();

export class ScreenBusy extends Error {}

export const lockFile = (home: string) => path.join(home, "state", "locks", "computer");

/**
 * 拿到屏幕锁后执行 fn，结束时放掉。第一次拿不到时调用 onWait（pid 是持有它的进程）；
 * 等满 waitMs 还拿不到抛 ScreenBusy；signal 中止时抛它的原因
 */
export async function withScreen<T>(home: string, signal: AbortSignal, onWait: (pid: number | undefined) => void, fn: () => Promise<T>, waitMs = WAIT_MS): Promise<T> {
  const file = lockFile(home);
  await mkdir(path.dirname(file), { recursive: true });
  const deadline = Date.now() + waitMs;
  let waited = false;
  const token = randomUUID();
  const mine = `${process.pid} ${token} ${bootTime()}`;
  for (;;) {
    signal.throwIfAborted();
    const holder = await take(file, mine, token);
    if (holder === "taken") break;
    if (!waited) {
      waited = true;
      onWait(holder);
    }
    if (Date.now() >= deadline) {
      throw new ScreenBusy(
        `another jade session${holder ? ` (process ${holder})` : ""} has been using the screen for the last ${Math.round(waitMs / 60_000)} minutes, so use_computer gave up waiting`,
      );
    }
    await sleep(Math.min(POLL_MS, deadline - Date.now()), signal);
  }
  try {
    return await fn();
  } finally {
    // 只删自己的：万一别人当它过期接了过去，不删别人的锁。删完才从 heldHere 拿掉标记，
    // 不然同一个进程里等着的调用会在读文件和删文件之间把它当过期的接走，接着被这里删掉
    try {
      const text = (await readFile(file, "utf8").catch(() => undefined))?.trim();
      if (text === mine) await rm(file, { force: true }).catch(() => {});
    } finally {
      heldHere.delete(token);
    }
  }
}

/** 试着拿一次：拿到了回 "taken"，否则回持有它的进程号（文件刚建好、还没写进程号时没有） */
async function take(file: string, mine: string, token: string): Promise<"taken" | number | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const f = await openFile(file, "wx");
      // 先记下标记再写文件：写进去之后别的调用读到它时，它已经算持有
      heldHere.add(token);
      try {
        await f.writeFile(mine);
        await f.close();
      } catch (e) {
        await f.close().catch(() => {});
        await rm(file, { force: true }).catch(() => {});
        heldHere.delete(token);
        throw e;
      }
      return "taken";
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const holder = await holderOf(file);
    if (holder !== "stale") return holder;
    if (!(await removeStale(file))) return undefined;
  }
  return undefined;
}

/** 锁文件现在的持有者：进程号；刚被放掉、刚建好还没写进程号时 undefined；持有它的进程已经不在时 "stale" */
async function holderOf(file: string): Promise<number | undefined | "stale"> {
  const text = (await readFile(file, "utf8").catch(() => undefined))?.trim();
  if (text === undefined) return undefined;
  const [first = "", token, boot] = text.split(/\s+/);
  const pid = Number(first);
  if (Number.isInteger(pid) && pid > 0) {
    // 自己的进程号：标记是这个进程里正持有的调用的才算持有；没有标记或标记不认识，是上一个用这个进程号的 jade 留下的
    if (!sameBoot(boot)) return "stale";
    return (pid === process.pid ? token !== undefined && heldHere.has(token) : alive(pid)) ? pid : "stale";
  }
  const age = await stat(file).then((s) => Date.now() - s.mtimeMs, () => 0);
  return age < EMPTY_MS ? undefined : "stale";
}

/**
 * 删掉过期的锁文件。几个进程可能同时看到它过期：先用 wx 建 computer.takeover，建到的那个在里面再看一次还是过期的才删，
 * 别的这次不删（下一轮再试）。不然一个删了旧锁、建了自己的锁之后，另一个会把这把新锁也删掉，两个进程一起操作屏幕。
 * 返回 true 时可以马上再试着拿
 */
async function removeStale(file: string): Promise<boolean> {
  const guard = `${file}.takeover`;
  try {
    await (await openFile(guard, "wx")).close();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    // 接手的进程在中间崩了：留下的 takeover 放久了就删
    const age = await stat(guard).then((s) => Date.now() - s.mtimeMs, () => 0);
    if (age >= EMPTY_MS) await rm(guard, { force: true }).catch(() => {});
    return false;
  }
  try {
    if ((await holderOf(file)) === "stale") await rm(file, { force: true });
    return true;
  } finally {
    await rm(guard, { force: true }).catch(() => {});
  }
}

/** 开机时刻（Unix 秒），同 jade 核心的会话锁 */
export function bootTime(): number {
  return Math.round(Date.now() / 1000 - os.uptime());
}

/** 系统时间被调过时算出来的开机时刻会跟着动：差这么多秒以内算同一次开机 */
const BOOT_SLACK_S = 60;

/** 锁文件里的开机时刻是不是这次开机（没有这一项的旧锁当作是） */
function sameBoot(written: string | undefined): boolean {
  const boot = Number(written);
  return written === undefined || !Number.isFinite(boot) || Math.abs(boot - bootTime()) <= BOOT_SLACK_S;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener("abort", stop);
    };
    const stop = () => {
      done();
      reject(signal.reason);
    };
    const t = setTimeout(() => {
      done();
      resolve();
    }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}
