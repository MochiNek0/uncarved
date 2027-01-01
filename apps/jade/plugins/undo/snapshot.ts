// 工作区快照：shell 命令改了什么无从得知，所以每轮第一次跑命令之前给整个工作区拍一张快照，/undo 时把之后变了的文件恢复回去。
//
// 快照存在 $JADE_HOME/shadows 里的影子 git 仓库，工作区指向项目的仓库根目录：项目自己的 .git（暂存区、提交、stash）一点不碰。
// 影子仓库按项目（仓库根目录）共用，暂存区（index）按会话分（<会话目录>/index）：几个进程、几个会话同时拍快照不抢同一个 index.lock。
// 新会话的暂存区先复制一份这个项目最近用过的，git 认得出没变的文件，不用每个都重新算哈希。
// 共用的仓库只增不减，所以按代分：一代用 ROTATE_MS 之后，新会话开新的一代；旧的一代等用它的会话都被清理之后删掉（index.ts 的 tidy）。
// 会话目录里的 repo 文件记着它用哪一代。0.5.4 及以前每个会话一个影子仓库（<会话目录>/shadow/.git），这样的会话照旧用它。只在 git 仓库里做：要靠 .gitignore 跳过 node_modules 这类目录，
// 对象库借用项目的（alternates），已经提交过的内容不再存一份。被忽略的文件不在快照里，撤销不了。
// 快照是 tree 对象，不建提交；哪一轮对应哪个 tree 记在 snapshots.json。
// 一轮结束时再拍一张（after）：撤销时只动这一轮之内变了的文件，之后别人（用户的 /sh、手改）动过的不会被一起冲掉，而是先问。
// 同一个会话的操作在进程内排队：并行的子 Agent、/undo 都会用它，git 的 index.lock 不能并发。
// 原样存的内容和项目仓库里的常常对不上（Windows 上 autocrlf 检出的 CRLF 文件），alternates 借不到，一代的第一张快照会把整个工作区存一遍
// （7 万个文件的仓库要一分钟），一个文件一个松散对象；多了就打成一个包（pack）。

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { writeWhole } from "./checkpoint.ts";

export interface Snapshot {
  /** 这一轮第一次 bash 调用的 toolUseId：/undo 按它找到是哪一轮。用户自己执行的命令（label）是生成的 id */
  toolUseId: string;
  /** 影子仓库里的 tree：命令之前 */
  tree: string;
  /** 一轮（或用户的命令）结束时的 tree；没有时（旧记录、进程中途退出）撤销时和工作区现在的样子比 */
  after?: string;
  /** 拍 after 的时间，和 at 同一个钟 */
  closedAt?: number;
  /** 子 Agent 拍的：根会话里打开它的那次调用（同 Checkpoint.via） */
  via?: string;
  /** 有它的是用户自己执行的命令（例如 /sh 的 "$ npm i"），单独算一步撤销，不属于哪一轮 */
  label?: string;
  /** 拍下的时间，和 Checkpoint.at 同一个钟 */
  at: number;
  /** 拍 tree、after 时项目仓库的 HEAD：这一轮切了分支（git checkout 另一个分支）时，换分支带来的变化不算改动（between） */
  head?: string;
  headAfter?: string;
  /**
   * 拍 tree 时有文件没加进去（被别的程序锁着、读不了）：那些文件（仓库里的相对路径）；分不出是哪些时为 true。
   * 它们不在 tree 里，之后看起来像是新出现的，撤销时不能当成这一轮新建的删掉
   */
  unsure?: string[] | true;
}

/** 快照之后变了的一个文件。added：之后新出现的（撤销时删掉）；其余的恢复成快照里的内容 */
export interface Change {
  /** 绝对路径 */
  path: string;
  added: boolean;
}

/** 两张快照之间变了的一个文件，行数由 git 算（二进制文件是 0） */
export interface Changed {
  /** 绝对路径 */
  path: string;
  status: "added" | "modified" | "deleted";
  added: number;
  removed: number;
  binary: boolean;
}

const FILE = "snapshots.json";
/** 影子仓库里松散的对象（一个对象一个文件）到这么多个时打包 */
const PACK_AT = 500;
/** 一次 git 命令最多带这么多路径：Windows 的命令行长度有限 */
const CHUNK = 100;
/** 一代共用的影子仓库用多久：之后新会话开新的一代，旧的才删得掉 */
export const ROTATE_MS = 30 * 24 * 60 * 60 * 1000;
/** 会话目录里记着它用哪一代影子仓库的文件 */
export const REPO_FILE = "repo";

/** 影子仓库目录 → 排在最后的操作 */
const queues = new Map<string, Promise<unknown>>();
/** 同一个目录的操作一个接一个执行（前一个失败不影响后一个） */
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = next.catch(() => {});
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return next;
}

/** 同一个目录共用一个实例：影子仓库只准备一次 */
const instances = new Map<string, Snapshots>();
/** 只留最近用的这么多个：长开着的 jade 会经过很多会话。正在用的实例由调用方拿着，去掉只是下次重新准备 */
const MAX_INSTANCES = 32;
/** dir：会话的快照目录；cwd：会话的工作目录；shadows：放共用影子仓库的目录 */
export function snapshotsAt(dir: string, cwd: string, shadows: string): Snapshots {
  const key = `${dir}|${cwd}`;
  let s = instances.get(key);
  if (s) instances.delete(key);
  else s = new Snapshots(dir, cwd, shadows);
  instances.set(key, s);
  if (instances.size > MAX_INSTANCES) instances.delete(instances.keys().next().value!);
  return s;
}

interface Ready {
  env: NodeJS.ProcessEnv;
  root: string;
  /** 影子仓库的 .git */
  gitDir: string;
  /** 共用的影子仓库里留给新会话复制的暂存区；旧的按会话的影子仓库没有 */
  seed?: string;
}

const exists = (p: string) => stat(p).then(() => true, () => false);

export class Snapshots {
  readonly #dir: string;
  readonly #cwd: string;
  readonly #shadows: string;
  /** 影子仓库准备好之后的 git 环境；不在 git 仓库里（或没有 git）时 undefined */
  #ready: Promise<Ready | undefined> | undefined;
  /** 这个进程拍的、有文件没加进去的 tree → 那些文件（save 时记进快照，见 Snapshot.unsure） */
  readonly #unsure = new Map<string, string[] | true>();

  /** dir：这个会话的快照目录；cwd：会话的工作目录；shadows：放共用影子仓库的目录 */
  constructor(dir: string, cwd: string, shadows: string) {
    this.#dir = dir;
    this.#cwd = cwd;
    this.#shadows = shadows;
  }

  #prepare(): Promise<Ready | undefined> {
    return (this.#ready ??= (async () => {
      let root: string;
      let objects: string;
      try {
        root = path.resolve((await git(["rev-parse", "--show-toplevel"], { cwd: this.#cwd })).trim());
        objects = path.resolve(this.#cwd, (await git(["rev-parse", "--git-common-dir"], { cwd: this.#cwd })).trim(), "objects");
      } catch {
        return undefined;
      }
      // 0.5.4 及以前开的会话：快照在它自己的影子仓库里
      const legacy = path.join(this.#dir, "shadow", ".git");
      if (await exists(path.join(legacy, "HEAD"))) return { env: gitEnv(legacy, root), root, gitDir: legacy };
      const gitDir = path.join(await this.#repo(root, objects), ".git");
      const index = path.join(this.#dir, "index");
      const seed = path.join(gitDir, "index");
      if (!(await exists(index))) await copyIndex(seed, index).catch(() => {});
      return { env: { ...gitEnv(gitDir, root), GIT_INDEX_FILE: index }, root, gitDir, seed };
    })());
  }

  /** 这个会话用的那一代共用影子仓库：记过的接着用；没记过的用这个项目最新的一代，太旧或没有就开新的一代 */
  async #repo(root: string, objects: string): Promise<string> {
    const file = path.join(this.#dir, REPO_FILE);
    const named = (await readFile(file, "utf8").catch(() => "")).trim();
    if (named && (await exists(path.join(this.#shadows, named, ".git", "HEAD")))) return path.join(this.#shadows, named);
    const key = createHash("sha256")
      .update(process.platform === "win32" ? root.toLowerCase() : root)
      .digest("hex")
      .slice(0, 16);
    /** 一代的目录名：项目的 key、开这一代的时间（36 进制毫秒） */
    const newest = (await readdir(this.#shadows).catch(() => [] as string[]))
      .filter((name) => name.startsWith(`${key}-`) && /^[0-9a-z]+$/.test(name.slice(key.length + 1)))
      .map((name) => ({ name, at: parseInt(name.slice(key.length + 1), 36) }))
      .filter((g) => g.at > Date.now() - ROTATE_MS)
      .sort((a, b) => b.at - a.at)[0];
    const name = newest?.name ?? `${key}-${Date.now().toString(36)}`;
    // 先记下再建：整理时看得到这一代有人用
    await mkdir(this.#dir, { recursive: true });
    await writeFile(file, name);
    const repo = path.join(this.#shadows, name);
    if (!newest) await createShadow(repo, objects);
    else {
      // 接着用已有的一代：碰一下它的时间，另一个进程的整理（jade/undo 的 tidy）把它当作刚有人用，不删
      const now = new Date();
      await utimes(repo, now, now).catch(() => {});
    }
    return repo;
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    return serial(this.#dir, fn);
  }

  /** 项目仓库现在的 HEAD（提交）；没有提交、不在仓库里时 undefined */
  head(): Promise<string | undefined> {
    return this.#serial(() => this.#head());
  }

  async #head(): Promise<string | undefined> {
    const r = await this.#prepare();
    if (!r) return undefined;
    return (await git(["rev-parse", "--verify", "-q", "HEAD"], { cwd: r.root, env: projectEnv() }).catch(() => "")).trim() || undefined;
  }

  /** 给工作区拍一张快照，返回 tree；不在 git 仓库里时 undefined */
  take(): Promise<string | undefined> {
    return this.#serial(() => this.#take());
  }

  /**
   * 去掉没有主人的 index.lock：git 超时被杀（Windows 上来不及清理）、jade 中途没了都会留下它，之后这个会话每次拍快照都失败。
   * 一条 git 命令最多跑 GIT_TIMEOUT_MS，比这还旧的不会有人在用
   */
  async #unlock(r: Ready): Promise<void> {
    const lock = `${r.env.GIT_INDEX_FILE ?? path.join(r.gitDir, "index")}.lock`;
    const at = await stat(lock).then((s) => s.mtimeMs, () => undefined);
    if (at !== undefined && Date.now() - at >= GIT_TIMEOUT_MS) await rm(lock, { force: true }).catch(() => {});
  }

  async #take(retry = true): Promise<string | undefined> {
    const r = await this.#prepare();
    if (!r) return undefined;
    // 选中的那一代刚被另一个进程整理掉了（它看的时候这个会话还没记下用它）：重新选一代，再拍
    if (retry && r.seed && !(await exists(path.join(r.gitDir, "HEAD")))) {
      this.#ready = undefined;
      return this.#take(false);
    }
    await this.#unlock(r);
    // 有的文件加不进去（被别的程序锁着、嵌套的仓库）：其余的照样拍，记下哪些没加进去（退出码 1）。
    // 整个加不了（index.lock 还在之类，退出码 128）时暂存区还是之前的样子，拍出来的不是现在的工作区：不拍
    let unsure: string[] | true | undefined;
    try {
      await git(["add", "-A", "--ignore-errors", "."], { cwd: r.root, env: r.env });
    } catch (err) {
      const e = err as { code?: unknown; stderr?: string };
      if (e.code !== 1) throw err;
      unsure = unindexed(e.stderr ?? "");
    }
    const tree = (await git(["write-tree"], { cwd: r.root, env: r.env })).trim();
    if (unsure !== undefined && (unsure === true || unsure.length > 0)) this.#unsure.set(tree, unsure);
    // 留一份给这个项目之后开的会话
    if (r.seed) await copyIndex(r.env.GIT_INDEX_FILE!, r.seed).catch(() => {});
    return tree;
  }

  /**
   * 撤销这张快照要动的文件，和其中之后又被改过的（conflicts，绝对路径）。
   * 有 after 时是 tree 到 after 之间变了的文件，工作区现在和 after 不一样的算之后改过；
   * 没有时（旧记录、进程中途退出）是 tree 到现在变了的文件，分不出哪些是之后改的
   */
  changes(snap: Pick<Snapshot, "tree" | "after" | "unsure">): Promise<{ changes: Change[]; conflicts: Set<string>; kept: string[] }> {
    return this.#serial(async () => {
      const r = await this.#prepare();
      const now = await this.#take();
      if (!r || !now) return { changes: [], conflicts: new Set<string>(), kept: [] };
      const end = snap.after ?? now;
      const all = await this.#diff(r, snap.tree, end);
      // 拍 tree 时没加进去的文件看起来像新出现的：可能本来就在，不删（撤销绝不删掉不确定是这一轮建的文件）
      const unsure = snap.unsure ?? this.#unsure.get(snap.tree);
      const doubt = (c: Change) => c.added && unsure !== undefined && (unsure === true || unsure.includes(path.relative(r.root, c.path).split(path.sep).join("/")));
      const kept = all.filter(doubt).map((c) => c.path);
      const changes = all.filter((c) => !doubt(c));
      const later = new Set((await this.#diff(r, end, now)).map((c) => c.path));
      return { changes, conflicts: new Set(changes.map((c) => c.path).filter((p) => later.has(p))), kept };
    });
  }

  /** 两个 tree 之间变了的文件（绝对路径）。只比这两个，不用再拍一张 */
  changed(from: string, to: string): Promise<string[]> {
    return this.#serial(async () => {
      const r = await this.#prepare();
      return r ? (await this.#diff(r, from, to)).map((c) => c.path) : [];
    });
  }

  async #diff(r: { env: NodeJS.ProcessEnv; root: string }, from: string, to: string): Promise<Change[]> {
    if (from === to) return [];
    const out = await git(["diff-tree", "-r", "--no-renames", "--name-status", "-z", from, to], { cwd: r.root, env: r.env });
    const parts = out.split("\0");
    const changes: Change[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) changes.push({ path: path.join(r.root, parts[i + 1]!), added: parts[i] === "A" });
    return changes;
  }

  /** 把这些文件恢复成快照 tree 里的样子：之后新出现的删掉，其余的取回 */
  restore(tree: string, changes: readonly Change[]): Promise<void> {
    return this.#serial(() => this.#restore(tree, changes));
  }

  async #restore(tree: string, changes: readonly Change[]): Promise<void> {
    const r = await this.#prepare();
    if (!r) return;
    await this.#unlock(r);
    for (const c of changes) if (c.added) await rm(c.path, { force: true });
    const back = changes.filter((c) => !c.added).map((c) => path.relative(r.root, c.path).split(path.sep).join("/"));
    for (let i = 0; i < back.length; i += CHUNK) {
      await git(["--literal-pathspecs", "checkout", tree, "--", ...back.slice(i, i + CHUNK)], { cwd: r.root, env: r.env });
    }
  }

  /**
   * 这张快照到这一轮结束（after；没有时是工作区现在的样子，end 是它的 tree）之间变了的文件和行数：桌面版的本轮改动用。
   * 和 changes 不同，有 after 时不用再拍一张
   */
  between(snap: Pick<Snapshot, "tree" | "after" | "at" | "head" | "headAfter">): Promise<{ files: Changed[]; end: string } | undefined> {
    return this.#serial(async () => {
      const r = await this.#prepare();
      const end = snap.after ?? (await this.#take());
      if (!r || !end) return undefined;
      if (end === snap.tree) return { files: [], end };
      const diff = (how: string) => git(["diff-tree", "-r", "--no-renames", "-z", how, snap.tree, end], { cwd: r.root, env: r.env });
      const status = (await diff("--name-status")).split("\0");
      const kinds = new Map<string, string>();
      for (let i = 0; i + 1 < status.length; i += 2) kinds.set(status[i + 1]!, status[i]!);
      const files: Changed[] = [];
      const switched = await this.#switched(r, snap);
      // --numstat -z：每个文件一段 "新增\t删除\t路径"，二进制文件的行数是 "-"
      for (const row of (await diff("--numstat")).split("\0")) {
        const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(row);
        if (!m) continue;
        const kind = kinds.get(m[3]!);
        if (switched && !switched.committed.has(m[3]!) && (await this.#fromSwitch(r, m[3]!, snap.tree, end, switched))) continue;
        const binary = m[1] === "-";
        files.push({
          path: path.join(r.root, m[3]!),
          status: kind === "A" ? "added" : kind === "D" ? "deleted" : "modified",
          added: binary ? 0 : Number(m[1]),
          removed: binary ? 0 : Number(m[2]),
          binary,
        });
      }
      return { files, end };
    });
  }

  /**
   * 这一轮 HEAD 变了（切了分支、拉取、提交）时，前后的 HEAD，和这一轮里新做的提交动过的文件（仓库里的相对路径）：
   * 这些文件可能是这一轮用命令改完再提交的，照样算改动。别的分支上原有的提交、拉下来的提交时间都在这一轮之前
   */
  async #switched(r: { root: string }, snap: Pick<Snapshot, "at" | "head" | "headAfter">): Promise<{ from: string; to: string; committed: Set<string> } | undefined> {
    const { head: from, headAfter: to } = snap;
    if (!from || !to || from === to) return undefined;
    const log = await git(["log", "-z", "--format=", "--name-only", `--since=@${Math.floor(snap.at / 1000)}`, `${from}..${to}`], { cwd: r.root, env: projectEnv() }).catch(() => undefined);
    if (log === undefined) return undefined;
    return { from, to, committed: new Set(log.split(/[\0\n]/).filter(Boolean)) };
  }

  /** 这个文件（仓库里的相对路径）开始时是旧 HEAD 检出的样子、结束时是新 HEAD 检出的样子：只是换分支带来的 */
  async #fromSwitch(r: { env: NodeJS.ProcessEnv; root: string }, rel: string, tree: string, end: string, sw: { from: string; to: string }): Promise<boolean> {
    // 影子仓库原样存内容；项目仓库的提交要按 .gitattributes、autocrlf 转成检出的样子再比（cat-file --filters）
    const blob = (env: NodeJS.ProcessEnv, how: string, rev: string) => git(["cat-file", how, `${rev}:${rel}`], { cwd: r.root, env }).catch(() => null);
    const [before, after, checkedOutBefore, checkedOutAfter] = await Promise.all([
      blob(r.env, "blob", tree),
      blob(r.env, "blob", end),
      blob(projectEnv(), "--filters", sw.from),
      blob(projectEnv(), "--filters", sw.to),
    ]);
    return before === checkedOutBefore && after === checkedOutAfter;
  }

  /** 文件（绝对路径）在快照 tree 里的内容；不在里面时 null */
  read(tree: string, file: string): Promise<string | null> {
    return this.#serial(async () => {
      const r = await this.#prepare();
      if (!r) return null;
      const rel = path.relative(r.root, file).split(path.sep).join("/");
      try {
        return await git(["cat-file", "blob", `${tree}:${rel}`], { cwd: r.root, env: r.env });
      } catch {
        return null;
      }
    });
  }

  /** 本会话记下的快照，最新的在前 */
  list(): Promise<Snapshot[]> {
    return this.#serial(() => this.#list());
  }

  async #list(): Promise<Snapshot[]> {
    try {
      const all = JSON.parse(await readFile(path.join(this.#dir, FILE), "utf8")) as unknown;
      return Array.isArray(all) ? (all as Snapshot[]).sort((a, b) => b.at - a.at) : [];
    } catch {
      return [];
    }
  }

  save(snapshot: Snapshot): Promise<void> {
    const unsure = snapshot.unsure ?? this.#unsure.get(snapshot.tree);
    const saved = unsure === undefined ? snapshot : { ...snapshot, unsure };
    return this.#serial(async () => this.#write([saved, ...(await this.#list())]));
  }

  /** 给这张快照补上结束时的 tree（现在工作区的样子） */
  close(toolUseId: string): Promise<void> {
    return this.#serial(async () => {
      const after = await this.#take();
      if (!after) return;
      const headAfter = await this.#head();
      await this.#write((await this.#list()).map((s) => (s.toolUseId === toolUseId ? { ...s, after, closedAt: performance.timeOrigin + performance.now(), ...(headAfter ? { headAfter } : {}) } : s)));
    });
  }

  /** 松散的对象多了就打包（见 packShadow） */
  pack(): Promise<void> {
    return this.#serial(async () => {
      const r = await this.#prepare();
      if (r) await packShadow(r.gitDir);
    });
  }

  async #write(all: Snapshot[]): Promise<void> {
    await mkdir(this.#dir, { recursive: true });
    await writeWhole(path.join(this.#dir, FILE), JSON.stringify(all));
  }
}

/**
 * 给影子仓库打包（gitDir 是它的 .git）：启动时整理用。
 * 和别的进程、别的会话同时往同一个仓库里写也没关系：写对象、prune-packed 都不会弄丢别人刚写的对象
 */
export function packAt(gitDir: string): Promise<void> {
  return serial(gitDir, () => packShadow(gitDir));
}

/** 项目自己仓库的 git 环境：继承来的 GIT_DIR 之类不能用 */
function projectEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

/** 影子仓库的 git 环境。GIT_INDEX_FILE 由调用方决定：继承来的不能用 */
function gitEnv(gitDir: string, root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: root };
  delete env.GIT_INDEX_FILE;
  return env;
}

/** 建一代共用的影子仓库：先建在临时目录里再改名，同时启动的别的进程看不到建了一半的 */
async function createShadow(repo: string, objects: string): Promise<void> {
  const tmp = `${repo}.tmp-${randomUUID()}`;
  await mkdir(tmp, { recursive: true });
  await git(["init", "--quiet", tmp], { cwd: tmp });
  const gitDir = path.join(tmp, ".git");
  // 原样存、原样取：不做换行转换，不跑 LFS 之类的 filter。info/attributes 比工作区里的 .gitattributes 优先
  await mkdir(path.join(gitDir, "info"), { recursive: true });
  await writeFile(path.join(gitDir, "info", "attributes"), "* -text -eol -filter -ident -working-tree-encoding\n");
  await writeFile(path.join(gitDir, "objects", "info", "alternates"), `${objects.split(path.sep).join("/")}\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_DIR: gitDir };
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  for (const [k, v] of [["core.autocrlf", "false"], ["core.safecrlf", "false"], ["core.longpaths", "true"], ["gc.auto", "0"]]) {
    await git(["config", k!, v!], { cwd: tmp, env });
  }
  try {
    await rename(tmp, repo);
  } catch (err) {
    // 别的进程先建好了：用它的
    await rm(tmp, { recursive: true, force: true });
    if (!(await exists(path.join(repo, ".git", "HEAD")))) throw err;
  }
}

/** 复制暂存区：先写临时文件再改名，读的一方不会读到一半。修改时间跟着复制：git 靠它判断哪些条目要重新看内容（racy git） */
async function copyIndex(from: string, to: string): Promise<void> {
  const info = await stat(from);
  const tmp = `${to}.${randomUUID()}.tmp`;
  try {
    await copyFile(from, tmp);
    await utimes(tmp, info.atime, info.mtime);
    await rename(tmp, to);
  } finally {
    await rm(tmp, { force: true });
  }
}

/**
 * 影子仓库（gitDir 是它的 .git）的松散对象到了 PACK_AT 个就把它们打成一个包，再删掉已经进了包的松散对象。
 * 直接按对象名打包，不从 ref 往下找：快照不建 ref，项目仓库搬走了（alternates 指向的目录不在了）也照样能打
 */
async function packShadow(gitDir: string): Promise<void> {
  const objects = path.join(gitDir, "objects");
  const names: string[] = [];
  for (const sub of await readdir(objects).catch(() => [] as string[])) {
    if (!/^[0-9a-f]{2}$/.test(sub)) continue;
    for (const rest of await readdir(path.join(objects, sub)).catch(() => [] as string[])) if (/^[0-9a-f]{38,62}$/.test(rest)) names.push(sub + rest);
  }
  if (names.length < PACK_AT) return;
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_DIR: gitDir };
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  await git(["pack-objects", "-q", path.join(objects, "pack", "pack")], { cwd: gitDir, env, input: `${names.join("\n")}\n` });
  await git(["prune-packed", "-q"], { cwd: gitDir, env });
}

/**
 * git add --ignore-errors 说没加进去的文件（仓库里的相对路径）；有认不出的错误时 true（分不出是哪些）。
 * 没有提交的嵌套仓库每次都加不进去，也从来不在快照里，不算
 */
export function unindexed(stderr: string): string[] | true {
  const out: string[] = [];
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.startsWith("error: ") && !line.startsWith("fatal: ")) continue;
    const m = /^error: unable to index file '(.*)'$/.exec(line) ?? /^error: open\("(.*)"\): /.exec(line);
    if (m) {
      if (!out.includes(m[1]!)) out.push(m[1]!);
    } else if (!/^error: '.*' does not have a commit checked out$/.test(line)) return true;
  }
  return out;
}

/** 一条 git 命令最多跑这么久：同一个会话的操作一个接一个，一条不回来后面的就全卡住。第一次给大仓库拍快照要一分多钟 */
const GIT_TIMEOUT_MS = 5 * 60_000;
/**
 * 每条 git 命令都带上：用户全局配置的 hook（core.hooksPath、init.templateDir 带来的 post-index-change）和文件监视器不该因为 jade 拍快照而运行。
 * 放在命令行上，以前建的影子仓库也管得到
 */
const QUIET = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

function git(args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; input?: string }): Promise<string> {
  // LC_ALL：unindexed 按英文认 git 的报错；中文等系统上 git 会翻译，认不出来就会把原有的文件当成新建的删掉
  const env = { ...(opts.env ?? process.env), LC_ALL: "C" };
  return new Promise((resolve, reject) => {
    const child = execFile("git", [...QUIET, ...args], { cwd: opts.cwd, env, maxBuffer: 64 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) =>
      err ? reject(Object.assign(err, { stderr: String(stderr ?? "") })) : resolve(stdout),
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}
