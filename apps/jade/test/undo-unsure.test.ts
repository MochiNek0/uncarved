// jade/undo 的工作区快照：拍快照时有文件加不进去（被别的程序锁着），它不在快照里、之后看起来像新建的。
// 撤销绝不删掉不确定是这一轮建的文件。

import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotsAt, unindexed } from "../plugins/undo/snapshot.ts";

let tmp: string[] = [];
let holders: ChildProcess[] = [];
afterEach(async () => {
  for (const h of holders.splice(0)) h.kill();
  for (const d of tmp.splice(0)) await rm(d, { recursive: true, force: true }).catch(() => {});
});

const dir = async (prefix: string) => {
  const d = realpathSync.native(await mkdtemp(path.join(tmpdir(), prefix)));
  tmp.push(d);
  return d;
};

/** 让 git 读不了这个文件：Windows 上另一个进程独占打开它，别处去掉读权限。返回放开它的函数 */
async function lock(file: string): Promise<() => Promise<void>> {
  if (process.platform === "win32") {
    const ps = spawn("powershell", ["-NoProfile", "-Command", `$f=[System.IO.File]::Open('${file}','Open','Read','None'); Write-Output locked; [Console]::In.ReadLine() | Out-Null; $f.Close()`], { stdio: ["pipe", "pipe", "ignore"] });
    holders.push(ps);
    await new Promise<void>((resolve) => ps.stdout!.on("data", (d: Buffer) => d.toString().includes("locked") && resolve()));
    return async () => {
      ps.stdin!.end("\n");
      await new Promise((r) => ps.on("exit", r));
    };
  }
  await chmod(file, 0o000);
  return () => chmod(file, 0o644);
}

test("git add's errors name the files it could not add; anything else it says makes the whole snapshot unsure", () => {
  expect(unindexed("warning: LF will be replaced\nerror: open(\"c.txt\"): Permission denied\nerror: unable to index file 'c.txt'\nerror: 'sub/' does not have a commit checked out\n")).toEqual(["c.txt"]);
  expect(unindexed("error: something new\n")).toBe(true);
  expect(unindexed("")).toEqual([]);
});

test.skipIf(process.platform !== "win32" && process.getuid?.() === 0)("a file that existed but could not be read when the snapshot was taken is not deleted by undo; a file the turn created is", async () => {
  const cwd = await dir("jade-undo-unsure-");
  const home = await dir("jade-undo-home-");
  execFileSync("git", ["init", "-q"], { cwd });
  await writeFile(path.join(cwd, "a.txt"), "a\n");
  const old = path.join(cwd, "old.txt");
  await writeFile(old, "precious\n");
  const unlock = await lock(old);
  const snaps = snapshotsAt(path.join(home, "s1"), cwd, path.join(home, "shadows"));
  const tree = (await snaps.take())!;
  await snaps.save({ toolUseId: "t1", tree, at: Date.now() });
  await unlock();
  // 这一轮建的
  await writeFile(path.join(cwd, "new.txt"), "new\n");
  await snaps.close("t1");
  const snap = (await snaps.list())[0]!;
  expect(snap.unsure).toEqual(["old.txt"]);
  const { changes, kept } = await snaps.changes(snap);
  expect(changes.map((c) => [path.basename(c.path), c.added])).toEqual([["new.txt", true]]);
  expect(kept.map((p) => path.basename(p))).toEqual(["old.txt"]);
  await snaps.restore(snap.tree, changes);
  expect(existsSync(old)).toBe(true);
  expect(existsSync(path.join(cwd, "new.txt"))).toBe(false);
}, 30_000);

test("an index.lock left by a git that was killed does not stop later snapshots; a recent one is left alone", async () => {
  const repo = await dir("jade-lock-repo-");
  const home = await dir("jade-lock-home-");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  await writeFile(path.join(repo, "a.txt"), "one");
  const snaps = snapshotsAt(path.join(home, "s1"), repo, path.join(home, "shadows"));
  const first = await snaps.take();
  expect(first).toBeString();
  await writeFile(path.join(repo, "a.txt"), "two");
  const left = path.join(home, "s1", "index.lock");
  await writeFile(left, "");
  await expect(snaps.take()).rejects.toThrow();
  expect(existsSync(left)).toBe(true);
  const old = new Date(Date.now() - 6 * 60_000);
  await utimes(left, old, old);
  const second = await snaps.take();
  expect(second).toBeString();
  expect(second).not.toBe(first);
  expect(existsSync(left)).toBe(false);
});

// git 按系统语言翻译报错（机器上没装中文 locale 或 git 的翻译时仍是英文，这条也该通过）
test.skipIf(process.platform !== "win32" && process.getuid?.() === 0)("git's errors are understood when the system language is not English", async () => {
  const cwd = await dir("jade-undo-locale-");
  const home = await dir("jade-undo-home-");
  execFileSync("git", ["init", "-q"], { cwd });
  const old = path.join(cwd, "旧文件.txt");
  await writeFile(old, "precious\n");
  const unlock = await lock(old);
  const before = { LC_ALL: process.env.LC_ALL, LANGUAGE: process.env.LANGUAGE };
  Object.assign(process.env, { LC_ALL: "zh_CN.UTF-8", LANGUAGE: "zh_CN:zh" });
  try {
    const snaps = snapshotsAt(path.join(home, "s1"), cwd, path.join(home, "shadows"));
    const tree = (await snaps.take())!;
    await snaps.save({ toolUseId: "t1", tree, at: Date.now() });
    await unlock();
    await snaps.close("t1");
    const { changes, kept } = await snaps.changes((await snaps.list())[0]!);
    expect(changes).toEqual([]);
    expect(kept).toEqual([old]);
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
