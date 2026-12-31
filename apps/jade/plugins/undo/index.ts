// jade/undo：/undo 把模型上一轮改过的文件恢复原样（再执行一次撤销更早的一轮）。
//
// jade/fs 不再保存检查点，这里自己观察：tool.before 在写文件的工具（meta.writes，例如 write_file）执行前记下文件原来的内容，
// tool.after 在执行成功后记下新内容的哈希，存成快照（checkpoint.ts）。tool.before 在审批之前执行，
// 所以等用户批准期间别人对文件的改动会算进"原来的内容"。
// shell 命令改的文件：在 git 仓库里，每轮第一次执行命令（meta.shell，例如 bash）之前给工作区拍一张快照（snapshot.ts），一轮结束时再拍一张，
// 撤销时把这两张之间变了的文件恢复回去。子 Agent 的命令算在根会话的这一轮里：整棵会话树一轮只在第一次跑命令之前拍一张。
// undo@1：用户自己执行的命令（/sh）前后各拍一张，单独算一步撤销。
// 认工具靠它注册时给的 meta，不认工具名：换掉提供文件工具的插件照样能撤销。
// 快照目录按会话分（checkpoints/<会话 id>）：会话日志被核心清理掉之后（jade/core 的 keepSessionDays），它的快照也没用了，
// 启动时（一天最多一次）在后台删掉；共用的影子仓库（shadows/，按项目分代，见 snapshot.ts）没有会话再用时也删掉，
// 顺便把还留着的影子仓库里攒下的松散对象打包。

import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { definePlugin, type Jade, type LogEvent, type UI } from "@uncarved/jade-api";
import { diffLines, diffStats, unifiedPatch } from "./diff.ts";
import type { Commands } from "../commands/types.ts";
import type { Prompts } from "../prompts/types.ts";
import type { FileChange } from "../renderers/types.ts";
import type { TurnDiffFile, Undo } from "./types.ts";
import { Checkpoints, lastTurnChanges, safe, sha256, turnToolNames, type Checkpoint } from "./checkpoint.ts";
import { packAt, REPO_FILE, snapshotsAt, type Change, type Changed, type Snapshot, type Snapshots } from "./snapshot.ts";
import { dim, ok } from "./style.ts";

/** 没有工作区快照（不在 git 仓库里、配置关掉了）时，shell 命令改了什么无从得知，撤销不了；这一轮跑过时提醒一句 */
const SHELL_NOTE = "This turn also ran shell commands; what they changed is not undone.";
/** 拍工作区快照的时限；过了这一轮就没有快照（不影响命令执行） */
const SNAPSHOT_TIMEOUT_MS = 60_000;
/** 对话框和结果里最多列出这么多个文件 */
const MAX_LISTED = 30;
/** 两次整理快照目录之间至少隔多久，记在 state/checkpoints-pruned 的修改时间上 */
const TIDY_EVERY_MS = 24 * 60 * 60 * 1000;
/** 会话日志不在了、而目录这么久没动过，才算会话已经被清理（刚开的会话可能还没写日志） */
const ORPHAN_AFTER_MS = 60 * 60 * 1000;

/** 比较两个路径是不是同一个文件用的写法：git 给的和工具参数里的大小写、斜杠、短文件名可能不同 */
function same(p: string): string {
  const full = path.join(realPath(path.dirname(p)), path.basename(p));
  return process.platform === "win32" ? full.toLowerCase() : full;
}

/** 显示用：工作目录内的路径用相对形式，统一为正斜杠 */
function display(cwd: string, full: string): string {
  const rel = path.relative(cwd, full);
  const shown = rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel : full;
  return shown.split(path.sep).join("/");
}

function realPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** 打开着的会话 → 它的后台命令（jade/shell 登记） */
const backgrounds = new Map<string, () => { id: string; endedAt?: number }[]>();
/** 打开着的会话：会话 id → 它的 tool.decided 事件 id → toolUseId（子会话的 parent 只给事件 id） */
const decidedBy = new Map<string, Map<string, string>>();
/** 打开着的会话：会话 id → 它的改动记在哪个根会话、算作根会话里哪次调用的 */
const links = new Map<string, () => { root: string; via?: string }>();
/** 根会话 id → 这一轮的工作区快照：整棵会话树（包括并行的子 Agent）第一次跑命令之前拍的那张。根会话这一轮结束时清掉 */
const turnSnaps = new Map<string, Promise<{ snapshots: Snapshots; toolUseId: string } | undefined>>();
/** 根会话 id → 正在给这一轮的快照补拍结束时的 tree：/undo、下一张快照先等它 */
const closing = new Map<string, Promise<void>>();

const now = () => performance.timeOrigin + performance.now();
/** 会话的工作区快照（子 Agent 的记在根会话里） */
const snapshotsOf = (home: string, sessionId: string, cwd: string) => snapshotsAt(path.join(home, "checkpoints", safe(sessionId)), cwd, path.join(home, "shadows"));

/** 根会话这一轮结束：拍过快照的话补上结束时的 tree。返回补拍完成 */
function closeTurn(root: string): Promise<void> | undefined {
  const p = turnSnaps.get(root);
  if (!p) return undefined;
  turnSnaps.delete(root);
  const done = p
    .then((r) => r?.snapshots.close(r.toolUseId))
    .catch(() => {
      // 补拍不了：撤销时退回到和工作区现在的样子比
    })
    .finally(() => {
      if (closing.get(root) === done) closing.delete(root);
    });
  closing.set(root, done);
  // 打包不用等：和其他操作排在同一个队里，/undo 自然排在它后面
  void p.then((r) => r?.snapshots.pack()).catch(() => {});
  return done;
}

/**
 * 整理快照目录：会话日志已经不在的目录删掉，没有会话再用的共用影子仓库删掉，其余的影子仓库打包。一天最多一次；作用域关闭时停下
 */
async function tidy(home: string, signal: AbortSignal): Promise<void> {
  const mark = path.join(home, "state", "checkpoints-pruned");
  const last = await stat(mark).then((s) => s.mtimeMs, () => 0);
  if (Date.now() - last < TIDY_EVERY_MS) return;
  await mkdir(path.dirname(mark), { recursive: true });
  await writeFile(mark, "");
  const root = path.join(home, "checkpoints");
  const names = await readdir(root).catch(() => [] as string[]);
  /** 还留着的会话用的共用影子仓库 */
  const used = new Set<string>();
  for (const name of names) {
    if (signal.aborted) return;
    const dir = path.join(root, name);
    const info = await stat(dir).catch(() => undefined);
    if (!info?.isDirectory()) continue;
    const log = await stat(path.join(home, "sessions", `${name.toLowerCase()}.jsonl`)).catch(() => undefined);
    if (!log && Date.now() - info.mtimeMs > ORPHAN_AFTER_MS) {
      await rm(dir, { recursive: true, force: true });
      continue;
    }
    const repo = (await readFile(path.join(dir, REPO_FILE), "utf8").catch(() => "")).trim();
    if (repo) used.add(repo);
    // 0.5.4 及以前的会话自己的影子仓库
    else await packAt(path.join(dir, "shadow", ".git")).catch(() => {});
  }
  const shadows = path.join(home, "shadows");
  for (const name of await readdir(shadows).catch(() => [] as string[])) {
    if (signal.aborted) return;
    const dir = path.join(shadows, name);
    if (used.has(name)) {
      await packAt(path.join(dir, ".git")).catch(() => {});
      continue;
    }
    // 刚建的可能还没有会话记下它（也包括别的进程正在建的临时目录）
    const info = await stat(dir).catch(() => undefined);
    if (info && Date.now() - info.mtimeMs > ORPHAN_AFTER_MS) await rm(dir, { recursive: true, force: true });
  }
}

/** 一轮改了的一个文件（undo@1 的 changes、diff） */
interface TurnFile {
  /** 绝对路径 */
  full: string;
  before: () => Promise<string | null>;
  after: () => Promise<string | null | undefined>;
  /** 只是命令改的：git 算好了行数，不用读内容 */
  counted?: Changed;
}

/** 比这大的文件不存内容（撤销不了）：每次修改都要整个读进内存、写进快照 */
const MAX_CONTENT_BYTES = 32 * 1024 * 1024;

/** 文件现在的内容；不存在时 null；不是普通文件（FIFO 一读就卡住）或太大时 undefined */
async function contentOf(file: string): Promise<string | null | undefined> {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_CONTENT_BYTES) return undefined;
    return await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** turnDiff 里一个文件的 patch 超过这么多个字符时只给 tooLarge */
const MAX_PATCH = 1024 * 1024;

export default definePlugin({
  process(ctx) {
    const checkpoints = new Checkpoints(path.join(ctx.home, "checkpoints"));
    const cwd = realPath(ctx.cwd);
    const tidying = tidy(ctx.home, ctx.signal).catch(() => {});
    void ctx.effect(() => () => tidying);
    /**
     * 一轮（这些调用）改了的文件：键是 same(路径)。命令改的（工作区快照之间变了的）行数由 git 算好；
     * 写文件的工具改的按它最早一次写入前、最后一次写入后的内容算。after 是 undefined：旧的快照没存写入后的内容，文件之后又变了，算不出来
     */
    const turnFiles = async (session: string, toolUseIds: readonly string[]) => {
      await closing.get(session);
      const ids = new Set(toolUseIds);
      const mine = (x: { toolUseId: string; via?: string }) => ids.has(x.via ?? x.toolUseId);
      const snapshots = snapshotsOf(ctx.home, session, ctx.cwd);
      const snap = (await snapshots.list()).find((s) => s.label === undefined && mine(s));
      const range = snap ? await snapshots.between(snap).catch(() => undefined) : undefined;
      const files = new Map<string, TurnFile>();
      for (const c of range?.files ?? []) {
        files.set(same(c.path), { full: c.path, before: () => snapshots.read(snap!.tree, c.path), after: () => snapshots.read(range!.end, c.path), counted: c });
      }
      /** 文件 → 这一轮第一次、最后一次写入 */
      const first = new Map<string, Checkpoint>();
      const last = new Map<string, Checkpoint>();
      for (const cp of (await checkpoints.list(session)).filter(mine).reverse()) {
        const k = same(cp.path);
        if (!first.has(k)) first.set(k, cp);
        last.set(k, cp);
      }
      for (const [k, cp] of first) {
        const known = files.get(k);
        if (known) {
          // 第一次跑命令之前文件工具就写过：这一轮开始前的内容是那次写入之前的
          if (snap && cp.at < snap.at) files.set(k, { full: known.full, before: async () => cp.before, after: known.after });
          continue;
        }
        const end = last.get(k)!;
        const after = async () => (end.after !== undefined ? end.after : (await checkpoints.unchangedSince(end)) ? contentOf(end.path) : undefined);
        files.set(k, { full: cp.path, before: async () => cp.before, after });
      }
      return { files, snapshot: range !== undefined };
    };
    /**
     * 每个会话里各轮（turn 项的 id 是 "t<turn.ended 的 seq>"）的工具调用：上一个 turn.ended 之后到这一个之间，模型回复里的 tool_use。
     * 结束了的轮不会再变：按会话记下读到哪、各轮的调用，审阅里每点一个文件不用再读整份日志，新的轮从上次读到的地方接着读
     */
    const turnIndex = new Map<string, { last: number; calls: string[]; turns: Map<number, string[]> }>();
    const turnCalls = async (history: NonNullable<Jade["history"]>, session: string, turn: string): Promise<string[] | undefined> => {
      const m = /^t(\d+)$/.exec(turn);
      if (!m) return undefined;
      const seq = Number(m[1]);
      let index = turnIndex.get(session);
      if (index) turnIndex.delete(session); // 挪到最后：最近用的留着
      if (!index?.turns.has(seq) && !(index && seq <= index.last)) {
        let events = index ? await history(session, index.last + 1) : [];
        // 日志不是接着上次的（被改写了）：从头读
        if (index && events.length > 0 && events[0]!.seq !== index.last + 1) index = undefined;
        if (!index) events = await history(session);
        const next = index ?? { last: 0, calls: [], turns: new Map<number, string[]>() };
        for (const e of events) {
          next.last = Math.max(next.last, e.seq);
          if (e.type === "model.responded") {
            for (const b of (e.data as { content?: { kind: string; id?: string }[] }).content ?? []) if (b.kind === "tool_use" && b.id) next.calls.push(b.id);
          } else if (e.type === "turn.ended") {
            next.turns.set(e.seq, next.calls);
            next.calls = [];
          }
        }
        index = next;
      }
      turnIndex.set(session, index);
      while (turnIndex.size > 8) turnIndex.delete(turnIndex.keys().next().value!);
      return index.turns.get(seq);
    };
    const service: Undo = {
      async turnDiff(session, turn, only) {
        const history = ctx.service<Jade>("jade@1")?.history;
        if (!history) throw new Error("this jade cannot read session logs (jade@1.history)");
        const calls = await turnCalls(history, String(session), String(turn));
        if (!calls) throw new Error(`no turn ${turn} in session ${session}`);
        const { files: rawFiles } = calls.length ? await turnFiles(session, calls) : { files: new Map() };
        const matched: { shown: string; entry: (typeof rawFiles extends Map<string, infer V> ? V : never) }[] = [];
        for (const entry of rawFiles.values()) {
          const shown = shownName(entry.full);
          if (path.isAbsolute(shown)) continue;
          if (only !== undefined && shown !== only) continue;
          matched.push({ shown, entry });
        }
        matched.sort((a, b) => a.shown.localeCompare(b.shown));
        const files: TurnDiffFile[] = [];
        for (const { shown, entry } of matched) {
          if (entry.counted?.binary) {
            files.push({ path: shown, status: entry.counted.status, added: entry.counted.added, removed: entry.counted.removed, binary: true });
            continue;
          }
          const [before, after] = [await entry.before(), await entry.after()];
          if (after === undefined) continue;
          if (before === after) {
            if (entry.counted) files.push({ path: shown, status: entry.counted.status, added: entry.counted.added, removed: entry.counted.removed, patch: "" });
            continue;
          }
          const meta: FileChange = entry.counted
            ? { path: shown, status: entry.counted.status, added: entry.counted.added, removed: entry.counted.removed }
            : (() => {
                const binary = before?.includes("\0") || after?.includes("\0");
                const { added, removed } = binary ? { added: 0, removed: 0 } : diffStats(diffLines(before ?? "", after ?? ""));
                return { path: shown, status: before === null ? "added" : after === null ? "deleted" : "modified", added, removed };
              })();
          if (before?.includes("\0") || after?.includes("\0")) {
            files.push({ ...meta, binary: true });
            continue;
          }
          const { patch } = service.patch!(before ?? "", after ?? "", Infinity);
          files.push(patch.length > MAX_PATCH ? { ...meta, tooLarge: true } : { ...meta, patch });
        }
        if (files.length === 0) throw new Error(only === undefined ? `turn ${turn} changed no files` : `turn ${turn} did not change ${only}`);
        return { files };
      },
      async changes(session, toolUseIds) {
        const { files, snapshot } = await turnFiles(session, toolUseIds);
        const out: FileChange[] = [];
        for (const f of files.values()) {
          const shown = shownName(f.full);
          // 工作目录外面的（jade/scratch 的临时文件之类）不是项目的改动，不列
          if (path.isAbsolute(shown)) continue;
          if (f.counted) {
            out.push({ path: shown, status: f.counted.status, added: f.counted.added, removed: f.counted.removed });
            continue;
          }
          const [before, after] = [await f.before(), await f.after()];
          if (after === undefined || before === after) continue;
          const binary = before?.includes("\0") || after?.includes("\0");
          const { added, removed } = binary ? { added: 0, removed: 0 } : diffStats(diffLines(before ?? "", after ?? ""));
          out.push({ path: shown, status: before === null ? "added" : after === null ? "deleted" : "modified", added, removed });
        }
        return { files: out.sort((a, b) => a.path.localeCompare(b.path)), snapshot };
      },
      async diff(session, toolUseIds, file) {
        const { files } = await turnFiles(session, toolUseIds);
        const f = [...files.values()].find((x) => shownName(x.full) === file);
        if (!f) return undefined;
        const [before, after] = [await f.before(), await f.after()];
        return after === undefined || before === after ? undefined : { before, after };
      },
      async written(session, toolUseId) {
        await closing.get(session);
        const cp = (await checkpoints.list(session)).find((c) => c.toolUseId === toolUseId);
        if (!cp) return undefined;
        const after = cp.after !== undefined ? cp.after : (await checkpoints.unchangedSince(cp)) ? await contentOf(cp.path) : undefined;
        return after === undefined || cp.before === after ? undefined : { path: shownName(cp.path), before: cp.before, after };
      },
      patch(before, after, maxLines) {
        const lines = diffLines(before, after);
        return { ...diffStats(lines), patch: unifiedPatch(lines, maxLines) };
      },
      background(session, list) {
        backgrounds.set(session, list);
        return () => {
          if (backgrounds.get(session) === list) backgrounds.delete(session);
        };
      },
      async track(session, label, fn) {
        if (ctx.config.shell === false) return fn();
        const snapshots = snapshotsOf(ctx.home, session, ctx.cwd);
        await closing.get(session);
        let id: string | undefined;
        try {
          const tree = await snapshots.take();
          if (tree) {
            id = `user-${randomUUID()}`;
            await snapshots.save({ toolUseId: id, tree, label, at: now() });
          }
        } catch {
          // 拍不了快照：照样执行，只是撤销不了
        }
        try {
          return await fn();
        } finally {
          if (id) {
            await snapshots.close(id).catch(() => {});
            void snapshots.pack().catch(() => {});
          }
        }
      },
    };
    ctx.provide("undo@1", service);
    /** 文件的显示名：恢复前算好（恢复时会删掉新建的文件）。文件可能已经不在了：解析它所在的目录 */
    const shownName = (p: string) => display(cwd, path.join(realPath(path.dirname(p)), path.basename(p)));
    /** 撤销用户自己执行的命令（undo@1.track 记下的一步） */
    /** 拍快照时没加进去、看起来像新建的文件：不删，说一声 */
    const keptNote = (kept: readonly string[]) =>
      kept.length > 0 ? ["\n", dim(`Kept ${kept.slice(0, MAX_LISTED).map(shownName).join(", ")}${kept.length > MAX_LISTED ? ` and ${kept.length - MAX_LISTED} more` : ""}: the snapshot could not read ${kept.length > 1 ? "them" : "it"} (locked by another program?), so jade cannot tell whether ${kept.length > 1 ? "they" : "it"} existed before; delete by hand if needed.`)] : [];
    const undoRun = async (sessionId: string, snapshots: Snapshots, run: Snapshot, { changes, conflicts, kept = [] }: { changes: Change[]; conflicts: Set<string>; kept?: string[] }, ui: UI, signal: AbortSignal) => {
      const shown = new Map(changes.map((c) => [c.path, shownName(c.path)]));
      const rows = changes.map((c) => `  ${c.added ? "delete " : "restore"} ${shown.get(c.path)}`);
      const list = rows.length > MAX_LISTED ? [...rows.slice(0, MAX_LISTED), `  … ${rows.length - MAX_LISTED} more`].join("\n") : rows.join("\n");
      const changed = changes.filter((c) => conflicts.has(c.path)).map((c) => shown.get(c.path)!);
      const files = `${changes.length} file${changes.length > 1 ? "s" : ""}`;
      const answer = await ui.select(
        {
          title:
            changed.length > 0
              ? `${changed.join(", ")} changed since your command ${run.label} ran. Undo it anyway and discard those changes too?`
              : `Undo your command ${run.label} (${files})?`,
          detail: list,
          options: [
            { label: "No", value: "no" },
            { label: changed.length > 0 ? "Yes, undo anyway" : "Yes, undo", value: "yes" },
          ],
        },
        signal,
      );
      if (answer !== "yes") return;
      await snapshots.restore(run.tree, changes);
      await checkpoints.markUndone(sessionId, [run.toolUseId]);
      const what = changes.slice(0, MAX_LISTED).map((c) => (c.added ? `deleted ${shown.get(c.path)} (the command had created it)` : `restored ${shown.get(c.path)}`));
      if (changes.length > MAX_LISTED) what.push(`and ${changes.length - MAX_LISTED} more files`);
      ctx.service<Prompts>("prompts@1")?.note(sessionId, `The user undid what their own shell command ${run.label} changed: ${what.join("; ")}. Read these files again before changing them.`);
      return [ok(`Undid your command ${run.label} (${files}):`), "\n", dim(list), ...keptNote(kept)];
    };
    ctx.service<Commands>("commands@1")?.register({
      name: "undo",
      description: "restore the files the agent changed in its last turn; in a git repository that includes what its shell commands changed (run again to go further back)",
      async run(_args, { sessions, ui, signal }) {
        const s = sessions.current;
        if (!s) return "No session is open.";
        await closing.get(s.id);
        const snapshots = snapshotsOf(ctx.home, s.id, ctx.cwd);
        const undone = await checkpoints.undone(s.id);
        const snaps = await snapshots.list();
        /** 用户自己执行的命令，最新的在前：不属于哪一轮，按时间和 Agent 的轮次排先后 */
        const runs = snaps.filter((x) => x.label !== undefined);
        const entries = [...(await checkpoints.list(s.id)), ...snaps.filter((x) => x.label === undefined)].sort((x, y) => y.at - x.at);
        /** 这一轮文件工具的快照（最新的在前）、命令之前的工作区快照、撤销它要动的文件、其中之后又被改过的 */
        let cps: Checkpoint[] = [];
        let snap: Snapshot | undefined;
        /** 这一轮拍过的全部快照 */
        let shots: Snapshot[] = [];
        let tree: Change[] = [];
        let conflicts = new Set<string>();
        let kept: string[] = [];
        for (;;) {
          const hits = lastTurnChanges<Checkpoint | Snapshot>(s.state.messages, entries, undone);
          // 用户的命令比这一轮的改动新（例如这一轮之后跑的 !npm i）：先撤销它。它引出的那一轮比它晚，先撤那一轮
          const run = runs.find((r) => !undone.has(r.toolUseId));
          if (run && (hits.length === 0 || run.at > Math.min(...hits.map((h) => h.at)))) {
            const found = await snapshots.changes(run);
            if (found.changes.length > 0) return undoRun(s.id, snapshots, run, found, ui, signal);
            // 命令什么都没改（或者已经改回去了）：看更早的
            undone.add(run.toolUseId);
            await checkpoints.markUndone(s.id, [run.toolUseId]);
            continue;
          }
          cps = hits.filter((h): h is Checkpoint => "path" in h);
          // 插件接着发起的几轮（后台命令结束后唤醒、自动续写）算在同一轮里，各拍了一张：从最早那张的开头恢复到最新那张的结尾
          shots = hits.filter((h): h is Snapshot => "tree" in h);
          const first = shots.at(-1);
          snap = first && { ...first, after: shots[0]!.after, closedAt: shots[0]!.closedAt };
          ({ changes: tree, conflicts, kept } = snap ? await snapshots.changes(snap) : { changes: [], conflicts: new Set<string>(), kept: [] });
          // 这几轮之间（没有一轮在跑）变了的：可能是用户改的，也可能是后台命令写的，分不出来，一样要问
          for (let i = 1; i < shots.length; i++) {
            const { after } = shots[i]!;
            if (after) for (const p of await snapshots.changed(after, shots[i - 1]!.tree)) if (tree.some((x) => x.path === p)) conflicts.add(p);
          }
          if (!snap || cps.length > 0 || tree.length > 0) break;
          // 命令什么都没改（或者已经改回去了）的一轮：没有可撤销的，看更早的一轮
          const ids = shots.map((x) => x.toolUseId);
          for (const id of ids) undone.add(id);
          await checkpoints.markUndone(s.id, ids);
        }
        // 这个会话里拍到过快照，说明命令的改动撤销得了，不用提醒
        /** 这一轮结束之后还在跑过的后台命令：它们那时改的不在快照里 */
        const late = (backgrounds.get(s.id)?.() ?? []).filter((b) => b.endedAt === undefined || (snap?.closedAt !== undefined && b.endedAt > snap.closedAt));
        const lateNote = late.length > 0 ? ["\n", dim(`Background command${late.length > 1 ? "s" : ""} ${late.map((b) => (b.endedAt === undefined ? `${b.id} (still running)` : b.id)).join(", ")} kept going after the turn; what ${late.length > 1 ? "they" : "it"} changed since then is not undone.`)] : [];
        const ranShell = (names: Set<string>) => [...names].some((n) => s.tool(n)?.meta?.shell !== undefined);
        if (cps.length === 0 && !snap) return dim(snaps.length === 0 && ranShell(turnToolNames(s.state.messages)) ? `Nothing to undo. ${SHELL_NOTE}` : "Nothing to undo.");
        // 没拍到快照（不在 git 仓库里、配置关掉了）的那一轮跑过命令时提醒一句
        const shellToo = !snap && ranShell(turnToolNames(s.state.messages, cps[0]!.toolUseId));
        // 工作区快照覆盖到的文件按快照恢复（那是命令动它之前的内容）：拍快照之后文件工具对它的修改不再单独恢复
        const inTree = new Set(tree.map((c) => same(c.path)));
        const fileCps = cps.filter((cp) => !(snap && cp.at > snap.at && inTree.has(same(cp.path))));
        /** 文件（same）→ 这一轮最早的快照（恢复成它的 before）；cps 是最新的在前 */
        const files = new Map<string, Checkpoint>();
        for (const cp of fileCps) files.set(same(cp.path), cp);
        /** 要恢复的全部文件：路径 → 恢复之后还在不在。先按工作区快照，再按文件快照（它更早，说了算） */
        const plan = new Map<string, { path: string; gone: boolean }>();
        for (const c of tree) plan.set(same(c.path), { path: c.path, gone: c.added });
        for (const cp of files.values()) plan.set(same(cp.path), { path: cp.path, gone: cp.before === null });
        // 恢复前就算好显示的名字：恢复时会删掉 agent 新建的文件。文件可能已经不在了（agent 删掉的）：解析它所在的目录
        const shown = new Map([...plan.values()].map((f) => [f.path, display(cwd, path.join(realPath(path.dirname(f.path)), path.basename(f.path)))]));
        const show = (p: string) => shown.get(p) ?? display(cwd, p);
        // 只有最新一次写入之后的内容能和文件现在的样子比较
        const latest = new Map<string, Checkpoint>();
        for (const cp of fileCps) if (!latest.has(same(cp.path))) latest.set(same(cp.path), cp);
        const changed: string[] = [];
        // 工作区快照覆盖到的文件按快照判断：这一轮结束之后又变了的才算"别人改过"
        for (const cp of latest.values()) if (!inTree.has(same(cp.path)) && !(await checkpoints.unchangedSince(cp))) changed.push(show(cp.path));
        for (const c of tree) if (conflicts.has(c.path)) changed.push(show(c.path));
        const rows = [...plan.values()].map((f) => `  ${f.gone ? "delete " : "restore"} ${show(f.path)}`);
        const list = rows.length > MAX_LISTED ? [...rows.slice(0, MAX_LISTED), `  … ${rows.length - MAX_LISTED} more`].join("\n") : rows.join("\n");
        if (plan.size > 1 || changed.length > 0 || tree.length > 0) {
          const ok = await ui.select(
            {
              title:
                changed.length > 0
                  ? `${changed.join(", ")} changed since the agent wrote ${changed.length > 1 ? "them" : "it"}. Undo anyway and discard those changes too?`
                  : tree.length > 0
                    ? `Undo the agent's last turn (${plan.size} file${plan.size > 1 ? "s" : ""})? It ran shell commands: these files go back to how they were before the first command${snap?.after ? "." : ", and edits you made to them since then are lost too."}`
                    : `Undo the agent's last turn of changes (${plan.size} files)?`,
              detail: list,
              options: [
                { label: "No", value: "no" },
                { label: changed.length > 0 ? "Yes, undo anyway" : "Yes, undo", value: "yes" },
              ],
            },
            signal,
          );
          if (ok !== "yes") return;
        }
        if (snap) await snapshots.restore(snap.tree, tree);
        // 最新的先恢复：同一个文件最后恢复成这一轮最早的 before
        for (const cp of fileCps) await checkpoints.restore(cp);
        await checkpoints.markUndone(s.id, [...cps.map((c) => c.toolUseId), ...shots.map((x) => x.toolUseId)]);
        const what = [...plan.values()].slice(0, MAX_LISTED).map((f) => (f.gone ? `deleted ${show(f.path)} (you had created it)` : `restored ${show(f.path)} to its content before your changes`));
        if (plan.size > MAX_LISTED) what.push(`and ${plan.size - MAX_LISTED} more files`);
        ctx.service<Prompts>("prompts@1")?.note(s.id, `The user undid your changes from your last turn: ${what.join("; ")}. Read these files again before changing them.`);
        const title = snap ? `Undid the last turn (${plan.size} file${plan.size > 1 ? "s" : ""}):` : `Undid ${cps.length} change${cps.length > 1 ? "s" : ""} from the last turn:`;
        return [ok(title), "\n", dim(list), ...(shellToo ? ["\n", dim(SHELL_NOTE)] : []), ...lateNote, ...keptNote(kept)];
      },
    });
  },

  session(ctx) {
    const checkpoints = new Checkpoints(path.join(ctx.home, "checkpoints"));
    const sessionId = ctx.session.id;
    const decided = new Map<string, string>();
    decidedBy.set(sessionId, decided);
    /**
     * 子会话（子 Agent）的改动记在根会话里，算作根会话里打开它的那次调用的：父会话 /undo 时和那一轮的改动一起撤销。
     * 父会话的 tool.decided 在工具执行之前就记下了，所以子会话开好时查得到
     */
    const link = (): { root: string; via?: string } => {
      const p = ctx.session.parent;
      if (!p) return { root: sessionId };
      const up = links.get(p.sessionId)?.();
      if (up?.via) return up;
      const via = decidedBy.get(p.sessionId)?.get(p.eventId);
      return { root: up?.root ?? p.sessionId, ...(via ? { via } : {}) };
    };
    links.set(sessionId, link);
    void ctx.effect(() => () => {
      if (decidedBy.get(sessionId) === decided) decidedBy.delete(sessionId);
      if (links.get(sessionId) === link) links.delete(sessionId);
      if (!ctx.session.parent) closeTurn(sessionId);
    });
    /** toolUseId → 执行前的内容，执行成功后存成快照 */
    const before = new Map<string, { tool: string; path: string; before: string | null }>();
    /**
     * 这一轮第一次跑命令之前给工作区拍快照：整棵会话树（根会话和它这一轮开的子 Agent）共用一张，记在根会话里。
     * 并行的子 Agent 同时要跑命令时等同一张拍完
     */
    const beforeCommand = (toolUseId: string) => {
      const { root, via } = link();
      let p = turnSnaps.get(root);
      if (!p) {
        const snapshots = snapshotsOf(ctx.home, root, ctx.cwd);
        p = (async () => {
          await closing.get(root);
          const tree = await snapshots.take();
          if (!tree) return undefined;
          const head = await snapshots.head();
          await snapshots.save({ toolUseId, tree, at: now(), ...(via ? { via } : {}), ...(head ? { head } : {}) });
          return { snapshots, toolUseId };
        })().catch(() => undefined);
        turnSnaps.set(root, p);
      }
      return p;
    };

    ctx.kernel.hook({
      kind: "transform",
      point: "tool.before",
      // 排在 jade/approval 把路径换成绝对路径之后；出错时只是没有快照，不影响工具执行
      order: 50,
      optional: true,
      // 第一次给大仓库拍快照要把每个文件算一遍哈希
      timeoutMs: SNAPSHOT_TIMEOUT_MS,
      fn: async (call) => {
        const meta = ctx.session.tool(call.name)?.meta;
        // 每轮第一次跑命令之前给工作区拍一张快照：命令改了什么，/undo 时和它一比就知道
        if (meta?.shell !== undefined && ctx.config.shell !== false) {
          await beforeCommand(call.toolUseId);
          return;
        }
        if (meta?.writes === undefined) return;
        const p = (call.input as Record<string, unknown> | null)?.[meta.writes];
        if (typeof p !== "string") return;
        const full = path.resolve(ctx.cwd, p);
        const content = await contentOf(full);
        if (content !== undefined) before.set(call.toolUseId, { tool: call.name, path: full, before: content });
      },
    });
    ctx.kernel.hook({
      kind: "transform",
      point: "tool.after",
      optional: true,
      fn: async (out) => {
        const snap = before.get(out.call.toolUseId);
        if (!snap) return;
        before.delete(out.call.toolUseId);
        if (out.isError) return;
        const after = await contentOf(snap.path);
        // 内容没变（例如同样的内容重复写入）不算修改
        if (after === undefined || after === snap.before) return;
        const { root, via } = link();
        await checkpoints.save(root, { toolUseId: out.call.toolUseId, ...snap, afterHash: sha256(after ?? ""), after, ...(via ? { via } : {}) });
      },
    });
    // 被拒绝、被中断的调用不经过 tool.after：一轮结束时还留着的都不会再用到，不然整个文件的内容一直占着内存
    ctx.kernel.hook({
      kind: "observe",
      point: "event",
      fn: (e) => {
        if (e.type === "tool.decided") decided.set(e.id, (e.data as { toolUseId: string }).toolUseId);
        if (e.type !== "turn.ended") return;
        before.clear();
        // 只有这一轮里开的子会话查它（子会话在打开它的那次调用里结束）
        decided.clear();
        // 子会话结束不算：它的命令属于根会话这一轮。
        // 返回补拍：内核等 observe 完成才交还这一轮（5.1），之后用户再动的文件不会被拍进这一轮
        if (!ctx.session.parent) return closeTurn(sessionId);
      },
    });
  },
});
