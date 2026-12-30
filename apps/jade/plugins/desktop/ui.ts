// jade --desktop 的 ui@1：提问（select、input）经协议交给外壳等回答，其余的（提示、状态栏、面板、输入框、后台任务）发通知。
// 按调用方给实例（ProcessContext.provide 的函数形式）：caller.session 就是发问的会话，外壳据此把对话框放进那个会话的标签页。
// 子会话（子 Agent）的问题换成它的顶层会话；标题前标上子 Agent 的名字、整个进程排成一队是核心做的（session.ts 的 #childUI）。

import type { Notification } from "./protocol.ts";
import type { UserInput } from "uncarved";
import { format } from "node:util";
import type { AskRequest, Caller, Job, JobRequest, SessionUI, StatusSegment, Text, UI } from "@uncarved/jade-api";
import type { Rpc } from "@uncarved/jade-api/rpc";
import { clean } from "./items.ts";

/** 外壳连上之前的提示最多攒这么多条，多的丢掉 */
const MAX_EARLY = 100;
/** 后台任务的输出只发末尾这么多个字符；完整的（也有上限）用 job/output 取 */
const JOB_TAIL = 4000;
const MAX_JOB_OUTPUT = 100_000;
/** 后台任务的输出攒这么久发一次 */
const JOB_FLUSH_MS = 100;
/** 请窗口不出现在截图里时最多等它这么久 */
const CONCEAL_MS = 3000;
/** 窗口里有自己控件的状态段角色：不发。权限模式在输入框下面有菜单，状态栏上再写一遍（还是警告的黄色）像出了问题 */
const WINDOW_SHOWS_ROLES = new Set(["mode"]);

type Level = "info" | "warning" | "error";

interface JobEntry {
  session: string;
  kind: string;
  title: string;
  output: string;
  status: string;
  done: boolean;
  stop?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

const plain = (t: Text): string => {
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return (t as readonly Text[]).map(plain).join("");
  return String((t as { text?: unknown }).text ?? "");
};

export class DesktopUI {
  #rpc: Rpc | undefined;
  /** 外壳在 initialize 里说它认识的请求（features），例如 ui/ask */
  #features = new Set<string>();
  #early: [Notification, unknown][] = [];
  #closed = false;
  /** 子会话 → 父会话（desktop 插件在自己的 session() 里记下） */
  readonly #parents = new Map<string, string>();
  /** 会话 → 插件 → 当前作用域：旧会话延迟 dispose 时不要清掉新会话的状态 */
  readonly #scopes = new Map<string, Map<string, object>>();
  /** 外壳里输入框的文字（draft/changed）：Draft.text() 是同步的，只能读这份 */
  readonly #drafts = new Map<string, string>();
  #notices = 0;
  #nextJob = 0;
  readonly #jobs = new Map<number, JobEntry>();
  /** 正在后台开会话时：外壳还不认识的会话的通知先攒着（hold） */
  #known: ((session: string) => boolean) | undefined;
  readonly #held = new Map<string, [Notification, unknown][]>();
  /** 在后台开一个会话（frontend.ts 握手之后给出）；没连上时没有 */
  starter: ((input: UserInput, onEnd: () => void, resume?: string) => Promise<string>) | undefined;
  /** 每个会话还没回答的对话框有几个（session/attention） */
  readonly #waiting = new Map<string, number>();

  /** 外壳握手之后开始发；之前的提示攒着，这时一起发 */
  attach(rpc: Rpc, features: readonly string[] = []): void {
    this.#rpc = rpc;
    this.#features = new Set(features);
    for (const [method, params] of this.#early.splice(0)) rpc.notify(method, params);
  }

  /** 外壳没了：之后的提示写到 stderr */
  detach(): void {
    this.#rpc = undefined;
    this.#closed = true;
    for (const j of this.#jobs.values()) clearTimeout(j.timer);
  }

  /**
   * 后台开会话时（known 说哪些会话外壳已经认识），不认识的会话的通知攒着，返回的函数放出去：
   * 插件在 session() 里就发状态、提示，这时还没有 session/started，jade --web 会把它们发给不相干的页面
   */
  hold(known: (session: string) => boolean): () => void {
    this.#known = known;
    return () => {
      this.#known = undefined;
      const held = [...this.#held.values()].flat();
      this.#held.clear();
      for (const [method, params] of held) this.#notify(method, params);
    };
  }

  #notify(method: Notification, params: unknown): void {
    const session = (params as { session?: unknown }).session;
    if (this.#known && typeof session === "string" && (this.#held.has(session) || !this.#known(session))) {
      const list = this.#held.get(session) ?? [];
      this.#held.set(session, list);
      list.push([method, params]);
      return;
    }
    if (this.#rpc) this.#rpc.notify(method, params);
    else if (!this.#closed && this.#early.length < MAX_EARLY) this.#early.push([method, params]);
  }

  /** 记下子会话的父会话；返回撤销 */
  child(session: string, parent: string): () => void {
    this.#parents.set(session, parent);
    return () => this.#parents.delete(session);
  }

  /** 子会话换成它的顶层会话 */
  top(session: string | undefined): string | undefined {
    let s = session;
    for (let i = 0; s !== undefined && this.#parents.has(s) && i < 32; i++) s = this.#parents.get(s);
    return s;
  }

  draft(session: string, text: string): void {
    this.#drafts.set(session, text);
  }

  draftText(session: string): string {
    return this.#drafts.get(session) ?? "";
  }

  /** 会话离开了：忘掉它的输入框和后台任务 */
  forget(session: string): void {
    this.#drafts.delete(session);
    this.#scopes.delete(session);
    this.#held.delete(session);
  }

  /** 后台任务的完整输出；没有这个任务时 undefined */
  jobOutput(job: number): string | undefined {
    return this.#jobs.get(job)?.output.slice(-MAX_JOB_OUTPUT);
  }

  /** 停掉一个后台任务：有这个任务、而且能停时返回 true */
  stopJob(job: number): boolean {
    const j = this.#jobs.get(job);
    if (!j?.stop) return false;
    j.stop();
    return true;
  }

  /** 会话 session 发出一个对话框，返回答完（或撤回）时调用的函数。从没有到有、从有到没有时发 session/attention */
  #ask(session: string | undefined): () => void {
    if (session === undefined) return () => {};
    const n = (this.#waiting.get(session) ?? 0) + 1;
    this.#waiting.set(session, n);
    if (n === 1) this.#notify("session/attention", { session, waiting: true });
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.#waiting.get(session) ?? 1) - 1;
      if (left > 0) return void this.#waiting.set(session, left);
      this.#waiting.delete(session);
      this.#notify("session/attention", { session, waiting: false });
    };
  }

  /** 给一个调用方的 ui@1 */
  forCaller(caller: Partial<Pick<Caller, "session" | "layer">>): UI {
    const ui = this;
    const session = () => this.top(caller.session);
    const withSession = () => {
      const s = session();
      return s === undefined ? {} : { session: s };
    };
    return {
      interactive: true,
      notify: (message, level = "info") => {
        if (this.#closed) process.stderr.write(`jade: ${format(message)}\n`);
        else this.#notify("notify", { ...withSession(), message: plain(clean(String(message))), level });
      },
      notice: (message, level = "info") => {
        if (!this.#rpc) return undefined;
        const id = ++this.#notices;
        const send = (m: string, l: Level) => this.#notify("notice", { id, ...withSession(), message: plain(clean(String(m))), level: l });
        send(message, level);
        return { update: (m, l = "info") => send(m, l) };
      },
      select: async (req, signal) => {
        const rpc = this.#rpc;
        if (!rpc || signal?.aborted) return undefined;
        const options = req.options.map((o) => ({
          label: String(o.label),
          value: String(o.value),
          ...(o.hint ? { hint: String(o.hint) } : {}),
          ...(o.group ? { group: String(o.group) } : {}),
          ...(o.current ? { current: true } : {}),
        }));
        const answered = this.#ask(session());
        try {
          const r = (await rpc.request("ui/select", { ...withSession(), title: String(req.title), ...(req.detail !== undefined ? { detail: clean(req.detail) } : {}), options }, signal)) as { value?: unknown } | null;
          const value = r?.value;
          // 外壳回了不在选项里的值：当作取消
          return typeof value === "string" && options.some((o) => o.value === value) ? (value as (typeof req.options)[number]["value"]) : undefined;
        } catch {
          return undefined;
        } finally {
          answered();
        }
      },
      input: async (req, signal) => {
        const rpc = this.#rpc;
        if (!rpc || signal?.aborted) return undefined;
        const answered = this.#ask(session());
        try {
          const r = (await rpc.request(
            "ui/input",
            {
              ...withSession(),
              title: String(req.title),
              ...(req.initial !== undefined ? { initial: String(req.initial) } : {}),
              ...(req.placeholder !== undefined ? { placeholder: String(req.placeholder) } : {}),
              ...(req.mask ? { mask: true } : {}),
            },
            signal,
          )) as { value?: unknown } | null;
          return typeof r?.value === "string" ? r.value : undefined;
        } catch {
          return undefined;
        } finally {
          answered();
        }
      },
      // 外壳认识 ui/ask 才有：没有时 jade/ask 改用 select、input 一个个问
      get ask() {
        return ui.#rpc && ui.#features.has("ui/ask") ? (req: AskRequest, signal?: AbortSignal) => ui.#askAll(session(), req, signal) : undefined;
      },
      copy: (text) => {
        if (!this.#rpc) return false;
        this.#notify("copy", { text: String(text) });
        return true;
      },
      session: ({ session: s, plugin }) => ui.#sessionUI(String(s), String(plugin)),
      job: (req) => ui.#job(req),
      conceal: () => ui.#conceal(),
      startSession: async (input, onEnd, opts) => {
        if (caller.layer === "project") throw new Error("project plugins cannot start sessions");
        if (!this.starter) throw new Error("the desktop app is not connected");
        return this.starter(input, () => onEnd?.(), opts?.resume);
      },
    };
  }

  /** ui/ask：几个问题一起交给外壳，等每个问题的回答；跳过、外壳回了不对的东西时 undefined */
  async #askAll(session: string | undefined, req: AskRequest, signal?: AbortSignal): Promise<string[] | undefined> {
    const rpc = this.#rpc;
    if (!rpc || signal?.aborted || !req.questions.length) return undefined;
    const questions = req.questions.map((q) => ({
      question: String(q.question),
      ...(q.header ? { header: String(q.header) } : {}),
      options: q.options.map((o) => ({ label: String(o.label), ...(o.description ? { description: String(o.description) } : {}) })),
    }));
    const answered = this.#ask(session);
    try {
      const r = (await rpc.request("ui/ask", { ...(session === undefined ? {} : { session }), ...(req.from ? { from: String(req.from) } : {}), questions }, signal)) as { answers?: unknown } | null;
      const a = r?.answers;
      return Array.isArray(a) && a.length === questions.length && a.every((x) => typeof x === "string") ? (a as string[]) : undefined;
    } catch {
      return undefined;
    } finally {
      answered();
    }
  }

  #sessionUI(session: string, plugin: string): SessionUI {
    let gone = false;
    let plugins = this.#scopes.get(session);
    if (!plugins) this.#scopes.set(session, (plugins = new Map()));
    const token = {};
    plugins.set(plugin, token);
    const current = () => this.#scopes.get(session)?.get(plugin) === token;
    const send = (method: Notification, params: Record<string, unknown>) => {
      if (!gone && current()) this.#notify(method, { session, ...params });
    };
    let shownStatus = false;
    return {
      status: (text) => {
        if (text !== undefined && typeof text !== "string" && text.role && WINDOW_SHOWS_ROLES.has(text.role)) {
          if (shownStatus) {
            shownStatus = false;
            send("status", { plugin });
          }
          return;
        }
        shownStatus = text !== undefined;
        send("status", { plugin, ...(text !== undefined ? { segment: segment(text) } : {}) });
      },
      panel: (text) => send("panel", { plugin, ...(text !== undefined ? { text: clean(text) } : {}) }),
      draft: {
        text: () => this.draftText(session),
        insert: (text) => {
          // 外壳插在光标处；这份副本先接在末尾，等外壳发来 draft/changed 换成准的
          this.#drafts.set(session, (this.#drafts.get(session) ?? "") + String(text));
          send("draft/insert", { text: String(text) });
        },
        set: (text) => {
          this.#drafts.set(session, String(text));
          send("draft/set", { text: String(text) });
        },
        hint: (text) => send("draft/hint", text === undefined ? {} : { text: String(text) }),
      },
      dispose: () => {
        if (gone) return;
        gone = true;
        if (!current()) return;
        plugins.delete(plugin);
        if (plugins.size === 0) this.#scopes.delete(session);
        this.#notify("status", { session, plugin });
        this.#notify("panel", { session, plugin });
      },
    };
  }

  /**
   * 请窗口不出现在截图里（window/conceal on），等它回答；返回的函数请它恢复（on: false，外壳按次数算）。
   * 外壳没连上、不认识这个请求（旧版）、CONCEAL_MS 内没回答时照常往下走：截图里可能有 jade 的窗口，但不卡住操作电脑
   */
  async #conceal(): Promise<() => void> {
    const rpc = this.#rpc;
    if (!rpc) return () => {};
    try {
      await rpc.request("window/conceal", { on: true }, AbortSignal.timeout(CONCEAL_MS));
    } catch {
      // 超时的那次外壳之后也许还是藏了：照样请它恢复
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (this.#rpc) this.#notify("window/conceal", { on: false });
    };
  }

  #job(req: JobRequest): Job {
    const id = ++this.#nextJob;
    const entry: JobEntry = {
      session: this.top(String(req.session)) ?? String(req.session),
      kind: String(req.kind),
      title: String(req.title),
      output: "",
      status: "",
      done: false,
      ...(req.stop ? { stop: () => req.stop!() } : {}),
    };
    this.#jobs.set(id, entry);
    const send = (method: "job/add" | "job/update") => {
      clearTimeout(entry.timer);
      entry.timer = undefined;
      if (!this.#jobs.has(id)) return;
      this.#notify(method, {
        job: id,
        session: entry.session,
        kind: entry.kind,
        title: entry.title,
        status: entry.status,
        done: entry.done,
        canStop: entry.stop !== undefined,
        tail: entry.output.slice(-JOB_TAIL),
      });
    };
    send("job/add");
    return {
      append: (text) => {
        if (!this.#jobs.has(id)) return;
        entry.output += plain(clean(text));
        // 攒到两倍才截一次：每来一块都截的话，满了以后每块都要复制 100 KB
        if (entry.output.length > 2 * MAX_JOB_OUTPUT) entry.output = entry.output.slice(-MAX_JOB_OUTPUT);
        entry.timer ??= setTimeout(() => send("job/update"), JOB_FLUSH_MS);
      },
      status: (text, done) => {
        if (!this.#jobs.has(id)) return;
        entry.status = String(text);
        entry.done = done === true;
        send("job/update");
      },
      dispose: () => {
        if (!this.#jobs.delete(id)) return;
        clearTimeout(entry.timer);
        this.#notify("job/remove", { job: id, session: entry.session });
      },
    };
  }
}

function segment(text: string | StatusSegment): StatusSegment {
  if (typeof text === "string") return { text: plain(clean(text)) };
  return {
    text: plain(clean(text.text)),
    ...(text.short !== undefined ? { short: plain(clean(text.short)) } : {}),
    ...(text.tone ? { tone: text.tone } : {}),
    ...(text.keep ? { keep: true } : {}),
    ...(text.role ? { role: String(text.role) } : {}),
  };
}
