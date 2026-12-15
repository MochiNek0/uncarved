// jade/sessions：/clear、/resume、/rewind、/retry，以及 /resume 用的会话索引。
// 索引是 $JADE_HOME/state/sessions.jsonl，每行 { id, cwd, title, at }：会话在本进程里第一次收到消息时追加一行。
// 读的时候按 id 合并：标题取最早的一行，时间取最晚的一行；目录按 cwdKey 比较。

import { access, appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { UserInput } from "uncarved";
import { definePlugin, type Draft } from "@uncarved/jade-api";
import type { Commands, SessionIndex, SessionSummary } from "@uncarved/jade-api/services";

const TITLE_CHARS = 80;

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
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e: SessionSummary;
    try {
      e = JSON.parse(line);
    } catch {
      continue; // 写到一半的行
    }
    if (typeof e?.id !== "string" || typeof e.cwd !== "string" || typeof e.at !== "string") continue;
    const seen = byId.get(e.id);
    byId.set(e.id, seen ? { ...seen, at: e.at > seen.at ? e.at : seen.at } : e);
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

function titleOf(input: UserInput): string | undefined {
  if (input.kind !== "message") return undefined;
  const text = input.content.flatMap((b) => (b.kind === "text" && b.origin.by === "user" ? [b.text] : [])).join(" ").replace(/\s+/g, " ").trim();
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

/** 最近打开的会话的输入框（/rewind 把消息放回去）；前端没有输入框时为 undefined */
let input: Draft | undefined;

export default definePlugin({
  process(ctx) {
    const file = path.join(ctx.home, "state", "sessions.jsonl");
    // 核心清理掉的会话（jade/core 的 keepSessionDays）还留在索引里：日志不在了就不列
    const logOf = (id: string) => path.join(ctx.home, "sessions", `${id.toLowerCase()}.jsonl`);
    const kept = async (sessions: SessionSummary[]) => {
      const there = await Promise.all(sessions.map((s) => access(logOf(s.id)).then(() => true, () => false)));
      return sessions.filter((_, i) => there[i]);
    };
    const list = async (cwd: string) => kept(await listSessions(file, cwd));
    const all = async () => {
      const groups = await Promise.all([...(await listAllSessions(file)).values()].map(kept));
      return groups
        .filter((g) => g.length > 0)
        .map((g) => ({ cwd: g[0]!.cwd, sessions: g }))
        .sort((a, b) => b.sessions[0]!.at.localeCompare(a.sessions[0]!.at));
    };
    ctx.provide("sessions@1", { list, all } satisfies SessionIndex);
    const commands = ctx.require<Commands>("commands@1");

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
        for (const e of await s.history()) {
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
          if (text && started) sent.push({ seq: e.seq, text });
        }
        if (sent.length === 0) return "Nothing to rewind to: you have not sent a message in this session.";
        const recent = sent.slice(-50).reverse();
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
        await c.sessions.open({ fork: { session: s.id, before: to.seq } });
        // 那条消息放回输入框，改一改再发
        input?.set(to.text);
        return `Rewound to before that message${input ? "; it is back in the input" : ""}. Files were not changed; to restore them, run /undo in the session before rewinding: jade --resume ${s.id}`;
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
    input = ctx.input;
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
      },
    });
  },
});
