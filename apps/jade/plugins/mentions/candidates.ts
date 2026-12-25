// 输入框里 @ 补全的候选：工作目录里的文件（git 仓库里只看版本控制的，和 glob 一样）和它们所在的目录。
// 经 completions@1 交给前端，前端只管排序和插入。原来在 jade/tui 里，搬到这里：@ 的意思归 jade/mentions。

import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { display } from "./attach.ts";

/** 候选（文件加目录）最多这么多，再多也只是拖慢补全 */
const MAX_CANDIDATES = 20_000;

/** 正在列的目录：列完就去掉，下一次重新列（文件可能已经变了） */
const listing = new Map<string, Promise<string[]>>();

/**
 * 工作目录里的文件和它们所在的目录，目录以 / 结尾。
 * 上一次还没列完时用同一次的结果：大仓库里 git 要跑好几秒，删了 @ 再打、连着打几个 @ 不会叠起几个 git
 */
export function mentionCandidates(cwd: string): Promise<string[]> {
  let running = listing.get(cwd);
  if (!running) {
    running = list(cwd).finally(() => listing.delete(cwd));
    listing.set(cwd, running);
  }
  return running;
}

/** 不是 git 仓库时，5 秒还没列完就先给已经找到的（目录很大时不该让输入框一直没有候选） */
async function list(cwd: string, signal: AbortSignal = AbortSignal.timeout(5000)): Promise<string[]> {
  const files: string[] = [];
  const dirs = new Set<string>();
  try {
    for await (const full of await listFiles(cwd, signal)) {
      const rel = display(cwd, full);
      files.push(rel);
      for (let i = rel.lastIndexOf("/"); i > 0; i = rel.lastIndexOf("/", i - 1)) {
        const dir = rel.slice(0, i + 1);
        if (dirs.has(dir)) break;
        dirs.add(dir);
      }
      if (files.length + dirs.size >= MAX_CANDIDATES) break;
    }
  } catch {
    // 列到一半被中止（超时）：用已经找到的
  }
  return [...dirs, ...files];
}

/**
 * 输入 ../、~/、绝对路径时的候选：dir 这个目录下一层的条目，以 dir 原样开头，目录以 / 结尾。
 * 和 attach.ts 一样，dir 相对工作目录解析，~ 是主目录；读不了时没有候选
 */
export async function dirCandidates(cwd: string, dir: string): Promise<string[]> {
  const full = path.resolve(cwd, dir.replace(/^~(?=\/)/, os.homedir()));
  const entries = await readdir(full, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isDirectory() || e.isFile())
    .slice(0, MAX_CANDIDATES)
    .map((e) => `${dir}${e.name}${e.isDirectory() ? "/" : ""}`);
}

// 以下和 jade/fs 的 listFiles 相同：插件之间不共享代码（只能共享类型），所以这里留一份

const SKIP_DIRS = new Set([".git", "node_modules"]);

/** git 仓库里的文件（版本控制的和没忽略的新文件）；不是仓库、没有 git 时 undefined */
function gitFiles(root: string): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    execFile("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, maxBuffer: 256 * 1024 * 1024, windowsHide: true }, (err, out) =>
      // 合并冲突中的文件会出现多次
      resolve(err ? undefined : [...new Set(out.split("\0").filter(Boolean))]),
    );
  });
}

async function listFiles(root: string, signal: AbortSignal): Promise<Iterable<string> | AsyncIterable<string>> {
  const tracked = await gitFiles(root);
  if (!tracked) return walk(root, signal);
  return tracked.filter((rel) => !rel.split("/").some((seg) => SKIP_DIRS.has(seg))).map((rel) => path.join(root, rel));
}

async function* walk(dir: string, signal: AbortSignal): AsyncIterable<string> {
  signal.throwIfAborted();
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) yield* walk(full, signal);
    } else if (e.isFile()) {
      yield full;
    }
  }
}
