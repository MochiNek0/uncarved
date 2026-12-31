// jade/sessions：/clear、/resume、/rewind、/retry、/rename，以及 /resume 和桌面版侧栏用的会话索引。
// 索引是 $JADE_HOME/state/sessions.jsonl，每行 { id, cwd, title, at }：会话在本进程里第一次收到消息时追加一行。
// 起名字的行是 { id, by: "user" | "model", title, named }：/rename、sessions@1.rename 写 user（空标题表示去掉），
// 别的插件（jade/titles 让模型总结的）经 sessions@1.rename 的 by: "model" 写 model。名字行没有 at，旧的 jade 读索引时跳过它们。
// 读的时候按 id 合并：标题是最后一个用户起的名字，没有时最后一个模型起的，再没有时最早一行的（第一条消息的开头）；
// 时间取最晚的一行（名字行不算，改名不改顺序）；目录按 cwdKey 比较。

import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { UserInput } from "uncarved";
import { definePlugin, type Draft, type Jade } from "@uncarved/jade-api";
import type { Commands } from "../commands/types.ts";
import { SAID_TYPES, sessionSearch } from "./search.ts";
import type { SessionIndex, SessionSummary } from "./types.ts";

const TITLE_CHARS = 80;
/** 起的名字（用户的、模型的）最多这么多字 */
const NAME_CHARS = 80;

/** 比较目录用的键：绝对路径、去掉末尾的分隔符；Windows 上不分大小写 */
export function cwdKey(cwd: string): string {
  const p = path.resolve(cwd);
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/** 索引里的全部会话按目录分组，键是 cwdKey；每组最近用过的在前 */
export async function listAllSessions(file: string): Promise<Map<string, SessionSummary[]>> {
  let text = "";
  try {
    text = await readFile(file, "utf8");
  } catch {
    return new Map();
  }
  const byId = new Map<string, SessionSummary>();
  /** 起过的名字：每个会话用户的、模型的各取最后一个（用户的可以是空的：去掉了） */
  const names = new Map<string, { user?: string; model?: string }>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e: SessionSummary & { by?: unknown };
    try {
      e = JSON.parse(line);
    } catch {
      continue; // 写到一半的行
    }
    if (typeof e?.id !== "string") continue;
    if (e.by === "user" || e.by === "model") {
      if (typeof e.title === "string") names.set(e.id, { ...names.get(e.id), [e.by]: e.title });
      continue;
    }
    if (typeof e.cwd !== "string" || typeof e.at !== "string") continue;
    const seen = byId.get(e.id);
    byId.set(e.id, seen ? { ...seen, at: e.at > seen.at ? e.at : seen.at } : { id: e.id, cwd: e.cwd, title: typeof e.title === "string" ? e.title : "", at: e.at });
  }
  for (const [id, n] of names) {
    const s = byId.get(id);
    if (!s) continue; // 还没发过消息的会话：发了以后才列出来
    if (n.user) byId.set(id, { ...s, title: n.user, titledBy: "user" });
    else if (n.model) byId.set(id, { ...s, title: n.model, titledBy: "model" });
  }
  const byCwd = new Map<string, SessionSummary[]>();
  for (const s of byId.values()) {
    const key = cwdKey(s.cwd);
    const group = byCwd.get(key);
    if (group) group.push(s);
    else byCwd.set(key, [s]);
  }
  for (const group of byCwd.values()) group.sort((a, b) => b.at.localeCompare(a.at));
  return byCwd;
}

/** 索引里 cwd 下的会话，最近用过的在前 */
export async function listSessions(file: string, cwd: string): Promise<SessionSummary[]> {
  return (await listAllSessions(file)).get(cwdKey(cwd)) ?? [];
}

/** 多久以前，例如 "5m ago" */
export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** 页面在消息末尾写着的、传上来的文件（webui/src/uploads.ts 的 withFiles） */
const ATTACHED = /^\[Attached file: (.+) \(\d+(?:\.\d+)? [KMG]?B\), saved at .+\]$/gm;

/** 标题是用户写的字；只发了文件时是文件名；整条都是插件发的（到点的定时任务）时是它的开头，不然会话不在列表里、找不到 */
export function titleOf(input: UserInput): string | undefined {
  if (input.kind !== "message") return undefined;
  const byUser = input.content.some((b) => b.origin.by === "user");
  const all = input.content.flatMap((b) => (b.kind === "text" && (b.origin.by === "user" || (!byUser && b.origin.by === "plugin")) ? [b.text] : [])).join("\n");
  const text = (all.replace(ATTACHED, "").trim() || all.replace(ATTACHED, "$1")).replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > TITLE_CHARS ? `${text.slice(0, TITLE_CHARS)}…` : text;
}

/** 用户自己写的那部分文字（插件附上的内容不算）；不是消息、或者没有时为空 */
function userText(input: UserInput): string {
  if (input.kind !== "message") return "";
  return input.content.flatMap((b) => (b.kind === "text" && b.origin.by === "user" ? [b.text] : [])).join("\n").trim();
}

const oneLine = (text: string) => {
  const one = text.replace(/\s+/g, " ");
  return one.length > TITLE_CHARS ? `${one.slice(0, TITLE_CHARS)}…` : one;
};

/** 起的名字整理成一行：空白并成一个空格，太长的截断 */
export function cleanName(title: string): string {
  const one = title.replace(/\s+/g, " ").trim();
  return one.length > NAME_CHARS ? `${one.slice(0, NAME_CHARS - 1)}…` : one;
}

/** 打开着的顶层会话 → 输入框（/rewind 把消息放回去）；前端没有输入框时不记录 */
const inputs = new Map<string, Draft>();

/** 标题变了的通知（sessions@1.subscribe） */
const watchers = new Set<(id: string) => void>();
const changed = (id: string) => {
  for (const fn of watchers) {
    try {
      fn(id);
    } catch {
      // 一个订阅者出错不影响别的
    }
  }
};

/** 索引里追加一个名字行 */
async function appendName(file: string, id: string, by: "user" | "model", title: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify({ id, by, title, named: new Date().toISOString() })}\n`);
  changed(id);
}

/** 索引里这个会话的条目（不管在哪个目录） */
async function summaryOf(file: string, id: string): Promise<SessionSummary | undefined> {
  for (const group of (await listAllSessions(file)).values()) {
    const s = group.find((x) => x.id === id);
    if (s) return s;
  }
  return undefined;
}

export default definePlugin({
  process(ctx) {
    const file = path.join(ctx.home, "state", "sessions.jsonl");
    // 核心清理掉的会话（jade/core 的 keepSessionDays）还留在索引里：日志不在了就不列
    const jade = ctx.service<Jade>("jade@1");
    /** 还有日志的会话和版本号；日志存储列不出来时 undefined（都当作还在） */
    const versions = async () => {
      const logs = await jade?.logs?.().catch(() => undefined);
      return logs && new Map(logs.map((l) => [l.session.toLowerCase(), l.version]));
    };
    const kept = (sessions: SessionSummary[], there: ReadonlyMap<string, string> | undefined) => (there ? sessions.filter((s) => there.has(s.id.toLowerCase())) : sessions);
    const list = async (cwd: string) => kept(await listSessions(file, cwd), await versions());
    const all = async () => {
      const there = await versions();
      const groups = [...(await listAllSessions(file)).values()].map((g) => kept(g, there));
      return groups
        .filter((g) => g.length > 0)
        .map((g) => ({ cwd: g[0]!.cwd, sessions: g }))
        .sort((a, b) => b.sessions[0]!.at.localeCompare(a.sessions[0]!.at));
    };
    const rename = async (id: string, title: string, opts?: { by?: "user" | "model" }) => {
      if (typeof id !== "string" || !id) throw new Error("rename needs a session id");
      const name = cleanName(String(title));
      if (opts?.by === "model") {
        // 模型起的名字：空的不算；用户起过名字时不写（合并时也盖不过它，只是省一行）
        if (!name || (await summaryOf(file, id))?.titledBy === "user") return;
        await appendName(file, id, "model", name);
        return;
      }
      await appendName(file, id, "user", name);
    };
    const finder = sessionSearch({ versions, read: async (id) => (await jade?.history?.(id, undefined, { media: false, types: SAID_TYPES })) ?? [] });
    ctx.signal.addEventListener("abort", finder.clear, { once: true });
    const search = async (query: string, limit = 50) => {
      if (typeof query !== "string") throw new Error("search needs a text");
      const sessions = [...(await listAllSessions(file)).values()].flat().sort((a, b) => b.at.localeCompare(a.at));
      return finder.search(query, sessions, Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 50);
    };
    ctx.provide("sessions@1", (caller) => ({
      list,
      all,
      search,
      rename,
      subscribe(fn) {
        watchers.add(fn);
        const off = () => void watchers.delete(fn);
        caller.onDispose(off);
        return off;
      },
    }) satisfies SessionIndex);
    ctx.signal.addEventListener("abort", () => watchers.clear(), { once: true });
    // 命令是可选的：没有 commands@1（或者它出了错）时会话索引照样提供（桌面版侧栏、jade --continue），只是没有 /clear、/resume 这些命令
    const commands = ctx.service<Commands>("commands@1");
    if (!commands) return;

    commands.register({
      name: "rename",
      args: "[title]",
      description: "name this session (an empty name goes back to the automatic title)",
      // 只改索引里的名字，不碰会话
      instant: true,
      async run(args, c) {
        const s = c.sessions.current;
        if (!s) return "There is no open session.";
        let title = args.trim();
        if (!title) {
          const now = await summaryOf(file, s.id).catch(() => undefined);
          const typed = await c.ui.input({ title: "Name this session (leave empty for the automatic title)", initial: now?.titledBy === "user" ? now.title : "", placeholder: now?.title ?? "" }, c.signal);
          if (typed === undefined) return;
          title = typed;
        }
        const name = cleanName(title);
        await rename(s.id, name);
        return name ? `Named this session "${name}".` : "This session shows its automatic title again.";
      },
    });

    commands.register({
      name: "clear",
      description: "start a new session (the current one stays resumable)",
      suggest: { "no-session": "start a new session", "session-held": "start a new session" },
      async run(_args, c) {
        const previous = c.sessions.current;
        await c.sessions.open();
        return previous && previous.state.messages.length > 0 ? `Started a new session. Resume the previous one with /resume or: jade --resume ${previous.id}` : "Started a new session.";
      },
    });

    commands.register({
      name: "resume",
      args: "[session id]",
      description: "continue an earlier session in this directory",
      suggest: { "no-session": "continue an earlier session" },
      async run(args, c) {
        let id: string | undefined = args.trim() || undefined;
        if (!id) {
          const all = (await list(ctx.cwd)).filter((s) => s.id !== c.sessions.current?.id).slice(0, 50);
          if (all.length === 0) return "No other sessions in this directory.";
          id = await c.ui.select({ title: "Resume which session?", options: all.map((s) => ({ label: s.title || "(untitled)", value: s.id, hint: `${ago(s.at)} · ${s.id}` })) }, c.signal);
          if (!id) return;
        }
        // 前端在会话换掉之后重新显示它的对话
        await c.sessions.open({ resume: id });
      },
    });

    commands.register({
      name: "rewind",
      description: "go back to before one of your messages, in a copy of this session (files stay as they are; to restore them, /undo in the session before rewinding)",
      async run(_args, c) {
        const s = c.sessions.current;
        if (!s) return "There is no open session.";
        const sent: { seq: number; text: string }[] = [];
        // 一轮进行中说的话（宪法 4.4）不列出来：从它前面切开，新会话会停在一轮中间
        let open = false;
        for (const e of await s.history({ media: false })) {
          // jade/withdraw 撤回了开始这一轮的消息（这一轮结束时、下一条消息之前记下）：模型没看到过，文字也已经放回了输入框，不列出来。
          // turn 是 false 的只撤回了这一轮中途说的话。旧日志里没有 turn，撤回的都是开始这一轮的
          if (e.type === "jade/withdraw/withdrawn" && (e.data as { turn?: unknown } | null)?.turn !== false) sent.pop();
          if (e.type === "turn.ended") open = false;
          if (e.type !== "input.received") continue;
          const kind = (e.data as UserInput).kind;
          // /retry 也开始一轮（只在空闲时收）：它中途说的话同样不能分叉
          if (kind === "retry") open = true;
          if (kind !== "message") continue;
          const started = !open;
          open = true;
          const text = userText(e.data as UserInput);
          // 只有图片的也先记着：它被撤回时去掉的是它，不是前一条
          if (started) sent.push({ seq: e.seq, text });
        }
        const listed = sent.filter((m) => m.text);
        if (listed.length === 0) return "Nothing to rewind to: you have not sent a message in this session.";
        const recent = listed.slice(-50).reverse();
        const picked = await c.ui.select(
          {
            title: "Rewind to before which message?",
            options: recent.map((m, i) => ({ label: oneLine(m.text), value: String(m.seq), hint: i === 0 ? "your last message" : `${i + 1} messages ago` })),
          },
          c.signal,
        );
        const to = recent.find((m) => String(m.seq) === picked);
        if (!to) return;
        // 原会话不动：复制出它在这条消息之前的部分，作为新会话打开。前端在会话换掉之后重新显示它的对话
        const next = await c.sessions.open({ fork: { session: s.id, before: to.seq } });
        // 那条消息放回输入框，改一改再发
        const draft = inputs.get(next.id);
        draft?.set(to.text);
        return `Rewound to before that message${draft ? "; it is back in the input" : ""}. Files were not changed; to restore them, run /undo in the session before rewinding: jade --resume ${s.id}`;
      },
    });

    commands.register({
      name: "retry",
      description: "ask the model again after a failed request",
      suggest: { "turn-failed": "request again without adding a message" },
      async run(_args, c) {
        const s = c.sessions.current;
        if (!s || s.state.messages.at(-1)?.role !== "user") return "Nothing to retry: the last request did not fail before the model answered.";
        // jade/withdraw 撤回了最后一条消息（esc 中断时模型还没回复）：重试会没有消息可发，这一轮只会出错
        const withdrawn = s.state.derived["jade/withdraw/withdrawn"];
        if (Array.isArray(withdrawn) && withdrawn.includes(s.state.messages.length - 1)) {
          return "Nothing to retry: your last message was withdrawn when you interrupted; send it again from the input.";
        }
        await s.send({ kind: "retry" });
      },
    });
  },

  session(ctx) {
    // 子会话（子 Agent）不进 /resume 的列表，也没有输入框
    if (ctx.session.parent) return;
    if (ctx.input) {
      const id = ctx.session.id;
      const draft = ctx.input;
      inputs.set(id, draft);
      ctx.signal.addEventListener("abort", () => {
        if (inputs.get(id) === draft) inputs.delete(id);
      }, { once: true });
    }
    const file = path.join(ctx.home, "state", "sessions.jsonl");
    let indexed = false;
    ctx.kernel.hook({
      kind: "observe",
      point: "event",
      fn: async (e) => {
        if (indexed || e.type !== "input.received") return;
        const title = titleOf(e.data as UserInput);
        if (title === undefined) return;
        indexed = true;
        const entry: SessionSummary = { id: ctx.session.id, cwd: path.resolve(ctx.cwd), title, at: new Date().toISOString() };
        await mkdir(path.dirname(file), { recursive: true });
        await appendFile(file, `${JSON.stringify(entry)}\n`);
        changed(ctx.session.id);
      },
    });
  },
});
