// jade/tui 的前端：把会话接到终端界面上。旧 jade 的 main.ts 里属于界面的部分：
// 输入排队、斜杠命令、esc 中断、换会话后重新显示对话、状态栏。
//
// 这里不认识任何具体功能：命令和它们的简写（例如 jade/shell 的 !）来自 commands@1，快捷键来自 keys@1，
// 输入框的补全（例如 jade/mentions 的 @）来自 completions@1，工具和事件怎么显示来自 renderers@1，模型名来自 models@1；
// 状态栏上的模式、压缩阈值是 jade/modes、jade/compact 自己的段落（ctx.status）。

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Frontend, Job, JobRequest, OpenOptions, Session, SessionManager, SessionUI, StatusSegment, Text, UI } from "@uncarved/jade-api";
import { errorText } from "@uncarved/jade-api";
import type { Commands, CommandSituation } from "../commands/types.ts";
import type { Completions } from "../completions/types.ts";
import type { Cost, SessionUsage } from "../cost/types.ts";
import type { Keys } from "../keys/types.ts";
import type { Models } from "../models/types.ts";
import type { EventRenderer, Renderers, ToolRenderer } from "../renderers/types.ts";
import type { SessionIndex } from "../sessions/types.ts";
import { NOT_COPIED } from "./clipboard.ts";
import { InputHistory } from "./history.ts";
import { ansi, dim, red, safeScreen, yellow, type CommandInfo, type CompletionInfo, type JobInfo, type Screen } from "./screen.ts";
import { transcript, type Transcript } from "./transcript.ts";

/**
 * 界面（ink、React）用到时才加载：--help、参数出错、不在终端里时都不需要它，导入一次要几百毫秒。
 * React 在加载时按 NODE_ENV 选开发版或生产版，开发版做大量检查，流式输出时 CPU 翻倍。
 * 用户没设 NODE_ENV 时只在加载期间设成 production，加载完还原，免得传给之后 shell 工具、MCP 等子进程。
 * ink 依赖的 yoga 有顶层 await，只能异步加载，做不到同步设置再还原：加载期间还没有会话，工具和 MCP 都没启动，
 * 这时可能启动的子进程只有 git（不读它）和后台的 npm 自动升级（全局安装本来就不装 devDependencies）。
 * 编译好的 plugins-dist 里 ink、react 已打包成生产版（vendor.ts），这里设 NODE_ENV 只对直接跑源码（bun）时有用
 */
async function loadTui(): Promise<typeof import("./tui.ts")> {
  if (process.env.NODE_ENV !== undefined) return import("./tui.ts");
  process.env.NODE_ENV = "production";
  try {
    return await import("./tui.ts");
  } finally {
    delete process.env.NODE_ENV;
  }
}

const USAGE = `usage: jade [prompt] [--resume <session id> | --continue]

Starts the terminal interface. With a prompt, sends it first.
  -c, --continue  continue the most recent session in this directory
  -r, --resume    resume a session by id
Run one prompt without the interface: jade -p <prompt> (jade -p --help for more)
jade's own commands (plugins, update, --safe): jade help`;

/** 前端自己的命令：帮助和退出。其余命令都来自 commands@1 */
const OWN: CommandInfo[] = [
  { name: "help", about: "list the commands and keys" },
  { name: "tasks", about: "list sub-agents and background commands (same as ctrl+t)" },
  { name: "exit", about: "quit (the session stays resumable)" },
];

const KEYS = [
  "Keys:",
  "  send       enter send · ctrl+j, alt+enter or \\ then enter: new line · tab completes /commands",
  "  input      ↑↓ history · ctrl+r search history · ↑ on the first line edits queued messages · esc twice or ctrl+c clears the input",
  "  editing    ctrl+←/→ or alt+b/f move by words · ctrl+w or alt+backspace delete a word · ctrl+a/e line start/end · ctrl+u/k delete to start/end",
  "  running    esc interrupt (a message the model has not answered yet goes back to the input; twice to also move queued messages back) · ctrl+c twice to exit · ctrl+t, /tasks or a click on the status bar lists sub-agents and background commands",
  "  transcript pgup/pgdn scroll · ctrl+home/end top/bottom · ctrl+o expands the latest item, a click the one under it · drag to select and copy · ctrl+l redraw",
].join("\n");

/**
 * 读注册表、模型这类服务的当前值。提供者出错被隔离后调用会抛 ServiceUnavailable（3.3），
 * 界面每画一帧、每按一个键都要读它们：抛出来界面就死了，所以当作没有
 */
function safely<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** Text 画成终端里的样子；没有就是没有 */
const paint = (v: Text | undefined | null): string | undefined => (v === undefined || v === null ? undefined : ansi(v));

/** 插件的显示方式给的是带样式的文字（Text）：交给对话区之前画成终端里的样子，对话区只管字符串 */
function ansiTool(r: ToolRenderer): ToolRenderer {
  const out: ToolRenderer = { tool: r.tool };
  if (r.summary) out.summary = (i) => paint(r.summary!(i));
  if (r.details) out.details = (i) => paint(r.details!(i));
  if (r.call) out.call = (i) => paint(r.call!(i));
  if (r.progress) out.progress = (u, c) => paint(r.progress!(u, c));
  if (r.preview) out.preview = async (i) => paint(await r.preview!(i));
  if (r.before) out.before = (i) => r.before!(i);
  if (r.result)
    out.result = (x) => {
      const o = r.result!(x);
      // 只给了 card（桌面版用的）：终端照默认的显示；line 是 null：不显示结果
      if (o && o.line === undefined) return undefined;
      if (o && o.line === null) return null;
      return o ? { line: ansi(o.line!), ...(o.details !== undefined ? { details: ansi(o.details) } : {}) } : o;
    };
  return out;
}

function ansiEvent(r: EventRenderer): EventRenderer {
  return {
    event: r.event,
    ...(r.as ? { as: r.as } : {}),
    render: (data) => {
      const o = r.render(data);
      return o && { line: ansi(o.line), ...(o.details !== undefined ? { details: ansi(o.details) } : {}) };
    },
  };
}

/** 命令运行中的临时显示（CommandContext.progress）最多占几行 */
const LIVE_ROWS = 8;

const VERSION = (() => {
  try {
    return (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
  } catch {
    return "";
  }
})();

/** 测试用：换掉终端（假的 stdin、stdout）。不设时用 process.stdin、process.stdout */
export const terminal: { io?: { stdin: NodeJS.ReadStream; stdout: NodeJS.WriteStream } } = {};

export interface FrontendServices {
  home: string;
  cwd: string;
  commands: Commands;
  keys: Keys;
  renderers: Renderers;
  models?: Models;
  /** 输入框的补全（completions@1） */
  completions?: Completions;
  /** 会话索引（jade/sessions），--continue 用 */
  index?: SessionIndex;
  /** 用量（jade/cost）：状态栏的上下文、缓存命中率、速度、累计输入输出；没有时状态栏不显示这些 */
  cost?: Cost;
}

/** 状态栏上插件的一段最多显示这么多字符（超出的截断，换行并成空格） */
const MAX_SEGMENT = 80;
/** 状态栏的一段（文字或带颜色、优先级的 StatusSegment） */
type Segment = string | StatusSegment;
/** 输入框上方插件的一块最多占几行 */
const MAX_PANEL_LINES = 10;

/**
 * ui@1：界面出来之前的提示先攒着，出来之后显示；界面关掉之后写到 stderr。
 * 前端运行期间才能提问；会话里的插件经 UI.session 拿到自己的状态栏段落和输入框（4.3）
 */
export class ScreenBridge {
  screen: Screen | undefined;
  #early: string[] = [];
  /** 会话打开期间的提示：打开之后要清屏，先攒着，清屏之后再显示 */
  #held: string[] | undefined;
  #closed = false;
  /** 状态栏上各插件的一段：会话 id → 插件 id → 段落 */
  #segments = new Map<string, Map<string, Segment>>();
  /** 输入框上方各插件的一块：会话 id → 插件 id → 文字 */
  #panels = new Map<string, Map<string, string>>();
  /** 界面现在显示哪个会话；换会话时由前端调用 show */
  #session: string | undefined;
  /** UI.notice 给每条提示编号，作为它在界面里的 id */
  #notices = 0;
  /** UI.job 登记的事（所有会话的）；界面只显示正在显示的会话的 */
  #jobs: (JobInfo & { session: string })[] = [];
  #nextJob = 0;
  /** 输出攒一小段时间再交给界面，后台命令输出很快时不至于每一块都重画 */
  #jobTimer: ReturnType<typeof setTimeout> | undefined;

  readonly ui: UI = {
    interactive: true,
    notify: (message, level = "info") => {
      const text = noticeText(message, level);
      if (this.#held) this.#held.push(text);
      else if (this.screen) this.screen.log(text);
      else if (this.#closed) process.stderr.write(`jade: ${message}\n`);
      else this.#early.push(text);
    },
    // 只有终端界面能原地改写；攒着提示（正在打开会话）时也不行，调用方改用 notify
    notice: (message, level = "info") => {
      if (this.#held || !this.screen?.note) return undefined;
      const id = `\0notice-${++this.#notices}`;
      this.screen.note(id, noticeText(message, level));
      return { update: (m, l = "info") => this.screen?.note?.(id, noticeText(m, l)) };
    },
    select: async (req, signal) => {
      if (!this.screen) return undefined;
      return this.screen.select(req.title, req.options.map((o) => ({ label: o.label, value: o.value, ...(o.hint ? { hint: o.hint } : {}), ...(o.group ? { group: o.group } : {}), ...(o.current ? { current: true } : {}) })), { ...(req.detail ? { body: ansi(req.detail) } : {}), ...(signal ? { signal } : {}) });
    },
    input: async (req, signal) => {
      if (!this.screen) return undefined;
      return this.screen.input(req.title, { ...(req.initial ? { initial: req.initial } : {}), ...(req.placeholder ? { placeholder: req.placeholder } : {}), ...(req.mask ? { mask: true } : {}), ...(signal ? { signal } : {}) });
    },
    copy: (text) => {
      if (!this.screen?.copy) return false;
      const failed = () => this.ui.notify(NOT_COPIED, "warning");
      const ok = this.screen.copy(String(text), failed);
      if (!ok) failed();
      return ok;
    },
    // 界面没有占着终端（不是终端界面、还没起来）时没有什么要让的，直接执行
    suspend: async (fn) => (this.screen?.suspend ? this.screen.suspend(fn) : fn()),
    session: ({ session, plugin }) => this.#sessionUI(session, plugin),
    job: (req) => this.#job(req),
  };

  attach(screen: Screen): void {
    this.screen = screen;
    for (const t of this.#early.splice(0)) screen.log(t);
  }

  /** 开始攒提示，直到 release */
  hold(): void {
    this.#held ??= [];
  }

  /** 显示攒下的提示，之后的照常显示 */
  release(): void {
    const held = this.#held ?? [];
    this.#held = undefined;
    for (const t of held) {
      if (this.screen) this.screen.log(t);
      else this.#early.push(t);
    }
  }

  detach(): void {
    clearTimeout(this.#jobTimer);
    this.screen = undefined;
    this.#closed = true;
  }

  /** 界面换到另一个会话：显示它的插件段落（之前那个会话的留着，换回去还在） */
  show(session: string | undefined): void {
    this.#session = session;
    this.#apply();
    this.#applyJobs();
  }

  #job(req: JobRequest): Job {
    const entry: JobInfo & { session: string } = {
      id: ++this.#nextJob,
      session: String(req.session),
      kind: String(req.kind),
      title: String(req.title),
      status: "",
      done: false,
      output: "",
      ...(req.stop ? { stop: () => req.stop!() } : {}),
    };
    this.#jobs = [...this.#jobs, { ...entry }];
    this.#applyJobs();
    // entry 是最新的值；列表里每次换成它的一份新拷贝，界面按引用判断哪一项变了。已经去掉的不再更新
    const update = (patch: Partial<JobInfo>, soon = false) => {
      if (!this.#jobs.some((j) => j.id === entry.id)) return;
      Object.assign(entry, patch);
      this.#jobs = this.#jobs.map((j) => (j.id === entry.id ? { ...entry } : j));
      if (soon) this.#jobTimer ??= setTimeout(() => this.#applyJobs(), JOB_REDRAW_MS);
      else this.#applyJobs();
    };
    return {
      append: (text, detail) => {
        const added = ansi(text);
        let details = entry.details ?? [];
        // detail 挂在这段的最后一行（末尾的换行不算）
        if (detail !== undefined) {
          const full = ansi(detail);
          const clipped = full.length > MAX_JOB_DETAIL ? `${full.slice(0, MAX_JOB_DETAIL)}\n…` : full;
          details = [...details, { line: lineCount(entry.output) + lineCount(added.replace(/\n+$/, "")), text: clipped }];
        }
        const joined = entry.output + added;
        const output = joined.slice(-MAX_JOB_OUTPUT);
        // 开头去掉了几行，行号跟着往前挪；挂在去掉的行上的不要了
        const dropped = lineCount(joined.slice(0, joined.length - output.length));
        if (dropped) details = details.flatMap((d) => (d.line >= dropped ? [{ ...d, line: d.line - dropped }] : []));
        update({ output, ...(details.length || entry.details ? { details } : {}) }, true);
      },
      status: (text, done) => update({ status: String(text), done: done === true }),
      dispose: () => {
        const before = this.#jobs.length;
        this.#jobs = this.#jobs.filter((j) => j.id !== entry.id);
        if (this.#jobs.length !== before) this.#applyJobs();
      },
    };
  }

  #applyJobs(): void {
    clearTimeout(this.#jobTimer);
    this.#jobTimer = undefined;
    this.screen?.jobs?.(this.#jobs.filter((j) => j.session === this.#session));
  }

  #apply(): void {
    if (!this.screen) return;
    const segments = this.#session === undefined ? undefined : this.#segments.get(this.#session);
    const panels = this.#session === undefined ? undefined : this.#panels.get(this.#session);
    this.screen.status({
      plugins: [...(segments ?? [])].map(([plugin, text]) => ({ plugin, text })),
      panels: [...(panels ?? [])].map(([plugin, text]) => ({ plugin, text })),
    });
  }

  /** 一个插件在一个会话里的界面。作用域关闭时核心调用 dispose，这里把它的段落去掉 */
  #sessionUI(session: string, plugin: string): SessionUI {
    const bridge = this;
    let gone = false;
    const apply = () => {
      if (bridge.#session === session) bridge.#apply();
    };
    const put = <T>(all: Map<string, Map<string, T>>, text: T | undefined) => {
      if (gone) return;
      // 每次现取：别的插件 dispose 可能已经把空的 map 删了
      let mine = all.get(session);
      if (text === undefined) mine?.delete(plugin);
      else {
        if (!mine) all.set(session, (mine = new Map()));
        mine.set(plugin, text);
      }
      apply();
    };
    return {
      status: (text) => put(bridge.#segments, text === undefined ? undefined : clipSegment(text)),
      panel: (text) => put(bridge.#panels, text === undefined ? undefined : clipPanel(ansi(text))),
      draft: {
        text: () => bridge.screen?.draft?.text() ?? "",
        insert: (text) => bridge.screen?.draft?.insert(text),
        set: (text) => bridge.screen?.draft?.set(text),
        hint: (text) => bridge.screen?.draft?.hint(text),
      },
      dispose() {
        gone = true;
        for (const all of [bridge.#segments, bridge.#panels]) {
          const mine = all.get(session);
          mine?.delete(plugin);
          if (mine?.size === 0) all.delete(session);
        }
        apply();
      },
    };
  }
}

/** 每件后台的事最多留这么多个字符的输出 */
const MAX_JOB_OUTPUT = 100_000;
/** 每段展开的内容最多留这么多个字符 */
const MAX_JOB_DETAIL = 20_000;
/** 文字里有几个换行 */
const lineCount = (s: string) => s.split("\n").length - 1;
/** 后台的事的输出攒这么久交给界面一次 */
const JOB_REDRAW_MS = 100;

const noticeText = (message: string, level: "info" | "warning" | "error") =>
  level === "error" ? red(`[error] ${message}`) : level === "warning" ? yellow(`[warning] ${message}`) : dim(message);

/** 输入框上方的一块最多这么多行，多出的最后一行写成还有几行；每行在界面里按宽度截断 */
function clipPanel(text: string): string {
  const lines = String(text).replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  return lines.length > MAX_PANEL_LINES ? [...lines.slice(0, MAX_PANEL_LINES - 1), `  … ${lines.length - MAX_PANEL_LINES + 1} more`].join("\n") : lines.join("\n");
}

/** 状态栏的一段是一行：空白并成一个空格，长的截断 */
function clipSegment(segment: Segment): Segment {
  const clip = (text: string) => {
    const one = String(text).replace(/\s+/g, " ").trim();
    return one.length > MAX_SEGMENT ? `${one.slice(0, MAX_SEGMENT - 1)}…` : one;
  };
  if (typeof segment === "string") return clip(segment);
  return { ...segment, text: clip(segment.text), ...(segment.short !== undefined ? { short: clip(segment.short) } : {}) };
}

export function tuiFrontend(services: FrontendServices, bridge: ScreenBridge): Frontend {
  return {
    run: (opts) => run(services, bridge, opts),
  };
}

function parse(argv: readonly string[]): { prompt?: string; resume?: string; cont?: boolean; help?: boolean } | string {
  const out: { prompt?: string; resume?: string; cont?: boolean; help?: boolean } = {};
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") out.help = true;
    else if (a === "-c" || a === "--continue") out.cont = true;
    else if (a === "--resume" || a === "-r") {
      const id = argv[++i];
      if (!id) return `${a} needs a session id`;
      out.resume = id;
    } else if (a.startsWith("-")) return `unknown option ${a}`;
    else words.push(a);
  }
  if (out.cont && out.resume) return "--continue and --resume both pick the session; use one of them";
  if (words.length > 0) out.prompt = words.join(" ");
  return out;
}

async function run(services: FrontendServices, bridge: ScreenBridge, opts: Parameters<Frontend["run"]>[0]): Promise<number> {
  const args = parse(opts.argv);
  if (typeof args === "string") {
    process.stderr.write(`${args}\n\n${USAGE}\n`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const io = terminal.io;
  if (!(io ?? process).stdin.isTTY || !(io ?? process).stdout.isTTY) {
    process.stderr.write(`jade's terminal interface needs a terminal. To run one prompt, use: jade -p <prompt>\n`);
    return 2;
  }

  const { cwd, home, commands, keys, renderers, models, completions, index, cost } = services;
  const sessions = opts.sessions;
  // --continue：这个目录里最近用过的会话（索引由 jade/sessions 在收到第一条消息时写）
  if (args.cont && !index) {
    process.stderr.write("jade: --continue needs the jade/sessions plugin, which is not enabled\n");
    return 2;
  }
  const resumed = args.cont ? (await index!.list(cwd))[0]?.id : args.resume;
  if (args.cont && !resumed) {
    process.stderr.write(`jade: no session to continue in ${cwd}\n`);
    return 2;
  }
  const history = new InputHistory(path.join(home, "history.jsonl"), cwd);
  // 分支不等：git 慢的时候（网络盘、很忙的机器，最多 2 秒）界面先出来，取到了再补到状态栏
  const branch = gitBranch(cwd);
  const [past, { tuiScreen }] = await Promise.all([history.load(), loadTui()]);

  /** 会话（没有时新会话）用的模型；jade/models 出错被隔离后是没有 */
  const modelOf = (session?: string) => safely(() => models?.current(session), undefined);

  /** 菜单里的命令：前端自己的 + 注册表里的，每次打开菜单时取 */
  const commandList = (): CommandInfo[] => [
    ...OWN,
    ...safely(() => commands.list(), [])
      .filter((c) => !OWN.some((o) => o.name === c.name))
      .map((c) => ({
        name: c.name,
        ...(c.args ? { args: c.args } : {}),
        ...(c.prefix ? { prefix: c.prefix, ...(c.prefixHint ? { prefixHint: c.prefixHint } : {}) } : {}),
        about: `${c.description ?? ""}${c.plugin.startsWith("jade/") ? "" : ` (plugin ${c.plugin})`}`.trim(),
      })),
  ];
  /** 输入框的补全：每次渲染时取（插件可能刚登记或撤销） */
  const completionList = (): CompletionInfo[] =>
    safely(() => completions?.list() ?? [], []).map(({ completion: c }) => ({ trigger: c.trigger, label: c.label, ...(c.hint ? { hint: c.hint } : {}) }));

  let ready = false;
  const early: string[] = [];
  let finish!: (code: number) => void;
  const finished = new Promise<number>((r) => (finish = r));

  // 插件、工具输出和模型的文字都经过 safeScreen 显示：只留颜色，去掉能搅乱终端的控制序列
  const screen: Screen = safeScreen(
    tuiScreen({
      status: { cwd: shortPath(cwd), model: modelOf()?.model ?? "(no model)" },
      version: VERSION,
      commands: commandList,
      history: past,
      ...(io ? { io } : {}),
      handlers: {
        submit: (text) => {
          history.add(text).catch(() => {});
          if (ready) input.submit(text);
          else early.push(text);
        },
        // 打了补全的触发字符（例如 @）时向登记它的插件要候选
        completions: completionList,
        complete: async (trigger, dir) => (await completions?.list().find((c) => c.completion.trigger === trigger)?.completion.candidates(dir)) ?? [],
        interrupt: () => ready && input.interrupt(),
        unqueue: () => input.takeBack(),
        exit: () => void quit(0),
        key: (spec) => key(spec),
      },
    }),
  );
  bridge.attach(screen);
  void branch.then((b) => b && screen.status({ branch: b }));

  const keyAbort = new AbortController();
  /** 插件的快捷键：找到了就在后台执行 */
  function key(spec: string): boolean {
    const found = safely(() => keys.get(spec), undefined);
    if (!found) return false;
    const signal = keyAbort.signal;
    Promise.resolve()
      .then(() => found.key.run({ key: spec, signal }))
      .catch((e) => {
        if (!signal.aborted) screen.log(yellow(`[warning] plugin ${found.plugin}: ${spec} failed: ${errorText(e)}`));
      });
    return true;
  }

  // /model 换了配置、会话换了模型：状态栏跟着换（显示的是看着的会话用的模型）
  const offModel = safely(() => models?.subscribe?.(() => screen.status({ model: modelOf(current?.id)?.model ?? "(no model)" })), undefined);

  // ---------- 用量（jade/cost） ----------

  /** cost@1 给的用量（只有变了的几项）→ 状态栏；上下文窗口它不知道时用会话模型的 */
  const showUsage = (u: SessionUsage) =>
    screen.status({
      ...(u.context !== undefined ? { context: { used: u.context, limit: u.limit ?? modelOf(current?.id)?.contextWindow ?? 0 } } : {}),
      ...(u.cache !== undefined ? { cache: u.cache } : {}),
      ...(u.spent !== undefined ? { spent: u.spent } : {}),
      ...(u.speed !== undefined ? { speed: u.speed } : {}),
    });
  const offUsage = safely(
    () =>
      cost?.subscribe?.((e) => {
        if (e.session === current?.id) showUsage(e);
      }),
    undefined,
  );

  // ---------- 会话 ----------

  let current: Session | undefined;
  let unsubscribe: (() => void) | undefined;
  /** 上一轮失败后提示用户怎样不加消息重新请求：哪条命令做这件事由注册表说（Command.suggest 的 turn-failed），没有时不提 */
  const retryHint = (): string | undefined => {
    const how = suggested(commands, "turn-failed");
    if (how.length === 0) return undefined;
    const state = current?.state;
    const last = state?.messages.at(-1);
    if (state?.phase !== "idle" || last?.role !== "user") return undefined;
    // 模型还没回复就按了 esc：这条消息会被撤回，没有可以重新请求的。
    // jade/withdraw 在这一轮结束、显示过 turn.ended 之后才记下撤回，所以看的是 esc 时交给它的那一轮
    const withdrawing = input.withdrawing;
    if (withdrawing?.session === current!.id && withdrawing.messages === state.messages.length && !last.content.some((b) => b.kind === "tool_result")) return undefined;
    return `[${how.map((c) => `send /${c.name} to ${c.text}`).join(", or ")}]`;
  };

  const view: Transcript = transcript({
    screen,
    cwd,
    maxTokens: () => modelOf(current?.id)?.maxTokens,
    retryHint,
    renderer: (tool) => {
      const found = safely(() => renderers.forTool(tool), undefined);
      return found && { plugin: found.plugin, renderer: ansiTool(found.renderer) };
    },
    eventRenderer: (type) => {
      const found = safely(() => renderers.forEvent(type), undefined);
      return found && { plugin: found.plugin, renderer: ansiEvent(found.renderer) };
    },
  });

  const onNotice = (n: Parameters<Transcript["onNotice"]>[0]) => {
    view.onNotice(n);
    // 插件在输入空闲时发起的一轮（例如 jade/schedule 到期的任务）：转圈由 transcript 按事件开始，没有人停。
    // 输入发起的由 commands@1.input 在做完之后停（那时插件排在这一轮之后的工作也做完了）
    if (n.type === "event" && n.event.type === "turn.ended" && !input.running) screen.busy(undefined);
  };

  /** 换成另一个会话：清屏，恢复的会话重新显示之前的对话，然后继续日志里没做完的工作 */
  async function adopt(s: Session, resumed: boolean): Promise<void> {
    unsubscribe?.();
    current = s;
    view.reset();
    screen.clear();
    // 每个会话用自己的模型：恢复的会话是它原来用的
    screen.status({ session: s.id, model: modelOf(s.id)?.model ?? "(no model)", context: undefined, cache: undefined, spent: undefined, speed: undefined });
    // 状态栏上插件自己的段落跟着换：新会话的显示出来，旧会话的留着（换回去还在）
    bridge.show(s.id);
    if (resumed) await view.replay(await s.history());
    // 恢复的会话：jade/cost 从日志里接着算出来的用量
    const usage = safely(() => cost?.usage?.(s.id), undefined);
    if (usage) showUsage(usage);
    bridge.release();
    unsubscribe = s.subscribe(onNotice);
    if (!resumed) return;
    const held = s.state.held;
    if (held) {
      screen.log(yellow(`Plugins changed since this session was last used: ${held.plugins.map((p) => `${p.id}@${p.version}`).join(", ")}`));
      if (held.resolution === "abort") {
        const how = suggestion(commands, "session-held");
        screen.log(red(`A plugin requires this session to stop. Restore the previous plugins to continue it${how ? `, or use ${how}` : ""}.`));
        return;
      }
      const ok =
        (await screen.select("Continue with the new plugins? Pending tool calls will be re-checked.", [
          { label: "Yes, continue", value: true },
          { label: "No", value: false },
        ])) ?? false;
      await input.guard(() => s.send({ kind: "plugins", approved: ok }));
      if (!ok) return;
    }
    await input.guard(() => s.recover());
    screen.log(dim(`Resumed ${s.id} (${s.state.messages.length} messages)`));
  }

  /** 交给命令的会话管理器：换会话之后界面跟着换 */
  const manager: SessionManager = {
    get current() {
      return sessions.current;
    },
    async open(o?: OpenOptions) {
      // 插件在会话打开时发的提示（例如读了哪些指令文件）留到 adopt 清屏之后再显示
      bridge.hold();
      try {
        const s = await sessions.open(o);
        // 复制出的会话（/rewind）和恢复的一样：重新显示已有的对话
        await adopt(s, o?.resume !== undefined || o?.fork !== undefined);
        return s;
      } finally {
        bridge.release();
      }
    },
    async close() {
      unsubscribe?.();
      unsubscribe = undefined;
      current = undefined;
      bridge.show(undefined);
      await sessions.close();
    },
  };

  // ---------- 运行 ----------

  // 输入怎么处理（简写、命令、运行中并进这一轮、排队、esc）在 commands@1.input 里（jade/commands），和桌面版共用；这里只管怎么显示
  let quitting = false;

  /** 命令的临时显示：末尾几行，每行占进度区的一行 */
  const showLive = (live: Text | undefined) => {
    const text = live === undefined ? undefined : ansi(live);
    const lines = text?.replace(/\r\n?/g, "\n").trimEnd().split("\n").slice(-LIVE_ROWS) ?? [];
    for (let i = 0; i < LIVE_ROWS; i++) screen.progress(`command:${i}`, text !== undefined && i < lines.length ? dim(`  │ ${lines[i]}`) : undefined);
  };

  const input = inputOf(commands)({
    ui: bridge.ui,
    sessions: manager,
    session: () => current,
    view: {
      busy: (label) => screen.busy(label),
      queued: (texts) => screen.queued([...texts]),
      echo: (text) => view.echo(text),
      log: (text) => screen.log(ansi(text)),
      print: (text, o) => screen.log(ansi(text), o?.details ? { details: ansi(o.details) } : undefined),
      progress: showLive,
      get draft() {
        return screen.draft;
      },
      // 这一轮已经由 turn.ended 显示过原因的错误不再重复显示
      turn: {
        start: () => {
          view.turnFailed = false;
          view.lastError = undefined;
        },
        end: (failed) => {
          if (failed && !view.turnFailed) screen.log(red(`[error] ${errorText(failed.error)}`));
          screen.endStream();
        },
      },
    },
    own: { names: OWN.map((o) => o.name).filter((n) => n !== "exit"), run: (name) => own(name) },
    exit: () => void quit(0),
  });

  async function quit(code: number) {
    if (quitting) return;
    quitting = true;
    await input.stop();
    keyAbort.abort(new Error("exiting"));
    safely(() => offModel?.(), undefined);
    safely(() => offUsage?.(), undefined);
    unsubscribe?.();
    await screen.close();
    bridge.detach();
    // 退出备用屏幕之后，里面的内容就看不到了：告诉用户怎么回来
    if (current && current.state.messages.length > 0) (io?.stdout ?? process.stdout).write(`${dim(`Resume with: jade --resume ${current.id}`)}\n`);
    finish(code);
  }
  opts.signal.addEventListener("abort", () => void quit(130), { once: true });

  /** 前端自己的命令：/help 和 /tasks（/exit 由 commands@1.input 处理） */
  function own(name: string): void {
    if (name === "tasks") {
      if (screen.showJobs) screen.showJobs();
      else screen.log(dim("[background tasks are only listed in the terminal interface]"));
      return;
    }
    if (name === "help") {
      // 快捷键在前、命令在后：屏幕放不下时，紧挨着输入框的命令列表还看得见
      // 命令的简写、输入框的补全来自插件，跟着列出来
      const extras = [
        ...commands.list().flatMap((c) => (c.prefix ? [`${c.prefix}${c.args ?? ""} is /${c.name}`] : [])),
        ...completionList().map((c) => `${c.trigger} completes ${c.label}`),
      ];
      screen.log(dim(extras.length ? `${KEYS}\n  plugins    ${extras.join(" · ")}` : KEYS));
      const pluginKeys = keys.list();
      if (pluginKeys.length > 0) screen.log(dim(`Plugin keys: ${pluginKeys.map((k) => `${k.key}${k.description ? ` ${k.description}` : ""} (${k.plugin})`).join(" · ")}`));
      const all = commandList();
      const width = Math.max(...all.map((c) => `/${c.name}${c.args ? ` ${c.args}` : ""}`.length)) + 2;
      screen.log(all.map((c) => `${`/${c.name}${c.args ? ` ${c.args}` : ""}`.padEnd(width)}${dim(c.about)}`).join("\n"));
    }
  }

  // ---------- 开始 ----------

  try {
    let opened = false;
    await input.occupy(async () => {
      try {
        await manager.open(resumed ? { resume: resumed } : {});
        opened = true;
      } catch (e) {
        screen.log(red(`[error] ${resumed ? `could not resume ${resumed}` : "could not start a session"}: ${errorText(e)}`));
      }
    });
    if (!opened && resumed) {
      // 恢复不了：新开一个，免得界面里没有会话
      screen.log(dim("Starting a new session instead."));
      await input.occupy(async () => {
        await manager.open().catch((e) => screen.log(red(`[error] could not start a session: ${errorText(e)}`)));
      });
    }
  } catch (e) {
    screen.log(red(`[error] ${errorText(e)}`));
  }
  // 没配模型时怎么配由模型插件自己说（jade/models 在会话打开时提示）
  if (modelOf() && !resumed) screen.log(dim("Type / for commands, esc to interrupt."));
  ready = true;
  for (const text of [...(args.prompt ? [args.prompt] : []), ...early.splice(0)]) input.submit(text);

  return finished;
}

/** 当前分支；不在仓库里或没有 git 时 undefined */
function gitBranch(cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeout: 2000, windowsHide: true }, (err, stdout) => resolve(err ? undefined : stdout.trim() || undefined));
  });
}

/** 家目录下的路径写成 ~/… */
function shortPath(p: string): string {
  const home = os.homedir();
  const rel = path.relative(home, p);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? `~${path.sep}${rel}` : p === home ? "~" : p;
}

/** 输入处理在 commands@1 里（jade/commands）；旧的提供者没有时前端起不来 */
function inputOf(commands: Commands): NonNullable<Commands["input"]> {
  if (typeof commands.input !== "function") throw new Error("the commands@1 provider has no input(); update it");
  return commands.input.bind(commands);
}

/**
 * 某种情况下可以向用户提起的命令（Command.suggest）：名字和说明，按名字排。前端不认识命令的名字，只按情况问注册表（原则 1）。
 * 注册表的提供者被隔离时当作没有
 */
export function suggested(commands: Pick<Commands, "list">, situation: CommandSituation): { name: string; text: string }[] {
  try {
    return commands.list().flatMap((c) => (c.suggest?.[situation] ? [{ name: c.name, text: c.suggest[situation] }] : []));
  } catch {
    return [];
  }
}

/** 同 suggested，写成一句话，例如 "/clear (start a new session) or /resume (continue an earlier session)"；没有时 undefined */
export function suggestion(commands: Pick<Commands, "list">, situation: CommandSituation): string | undefined {
  const parts = suggested(commands, situation).map((c) => `/${c.name} (${c.text})`);
  if (parts.length === 0) return undefined;
  return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} or ${parts.at(-1)}`;
}
