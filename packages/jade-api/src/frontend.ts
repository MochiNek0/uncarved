// 给前端插件用的输入处理：用户提交的一行怎么办（命令的简写、斜杠命令、运行中并进正在跑的一轮、排队），
// 中断（esc：中止命令、交给 jade/withdraw、中止这一轮，再按一次把排队的消息放回输入框），以及按顺序执行排队的输入。
// 终端界面（jade/tui）和桌面版（jade/desktop）用的是同一份；第三方前端也可以用，和内置的走同一条路（3.5）。
//
// 这里不画任何东西：要显示的经 InputView 交给前端，前端自己决定怎么画。和这个包的其余部分一样不带模块级的状态，
// 状态都在 InputController 的实例里。

import type { Block } from "uncarved";
import type { Session, SessionManager, Text, UI } from "./index.ts";
import type { CommandContext, Commands, CommandSituation, Steer, Withdraw } from "./services.ts";

/** 前端显示输入处理的结果的地方 */
export interface InputView {
  /** 忙的时候显示的字（Working 发消息、Running 跑命令、Interrupting 正在中断）；undefined 是不忙 */
  busy(label: "Working" | "Running" | "Interrupting" | undefined): void;
  /** 排着队、等正在做的事做完再发的消息（并进正在跑的一轮的不在这里：它们已经在对话里） */
  queued(texts: readonly string[]): void;
  /** 一条输入开始执行时，在对话里显示用户打的字 */
  echo(text: string): void;
  /** 输入处理自己的提示（排队的消息放回去了、命令出错、没有会话……），带 dim、warn、error 样式 */
  log(text: Text): void;
  /** 命令显示的文字（CommandContext.print、命令返回的文字）；details 是折叠起来的完整内容 */
  print(text: Text, opts?: { details?: Text }): void;
  /** 命令还在跑时的临时显示（CommandContext.progress）；undefined 去掉。没有时命令拿不到 progress */
  progress?(text: Text | undefined): void;
  /** 输入框：放回排队的消息要用它。没有输入框时排队的消息只能清掉 */
  draft?: { text(): string; set(text: string): void };
  /**
   * 一次发给会话的工作（一条消息、继续没做完的工作……）开始和结束。failed 是它抛的错（没抛时没有）：
   * 前端已经在对话里显示过原因（例如 turn.ended 带着错误）时不必再显示
   */
  turn?: { start(): void; end(failed?: { error: unknown }): void };
}

export interface InputOptions {
  commands: Commands;
  /** 过时，不再使用：运行中提交的消息经 Session.send 的 join 并进正在跑的一轮 */
  steer?: Steer;
  /** 中断时模型还没回复的消息撤回（jade/withdraw） */
  withdraw?: Withdraw;
  /** 交给命令的 ui@1（CommandContext.ui） */
  ui: UI;
  /** 交给命令的会话管理器（CommandContext.sessions）：/clear、/resume 用它换会话，前端在里面跟着换显示 */
  sessions: SessionManager;
  /** 输入发给的会话：前端正在显示的那个；没有时提交的消息报错 */
  session(): Session | undefined;
  view: InputView;
  /**
   * 前端自己的命令（例如终端界面的 /help、/tasks）：不进 commands@1，模型工作时也立即执行。
   * exit、quit 不用列：它们总是退出
   */
  own?: { names: readonly string[]; run(name: string, args: string): void | Promise<void> };
  /** 用户要退出（/exit、/quit） */
  exit(): void;
}

/** submit 怎么处理了这一行：joined 是并进了正在跑的一轮 */
export type Submitted = "command" | "joined" | "queued" | "sent";

/** 和消息一起发的图片（粘贴、拖进来的），base64 */
export interface ImageInput {
  data: string;
  mediaType: string;
}

/** 排着队的一条输入 */
interface Queued {
  text: string;
  images?: readonly ImageInput[];
}

/** 第二次中断算作"再按一次"的时间窗口 */
const SECOND_INTERRUPT_MS = 3000;
/** stop 最多等正在做的事这么久 */
const STOP_WAIT_MS = 3000;

/** 经过膜的错误包着插件的名字；给用户看的是原因 */
export function errorText(e: unknown): string {
  const cause = e instanceof Error && e.name === "PluginError" && e.cause instanceof Error ? e.cause : e;
  return cause instanceof Error ? cause.message : String(cause);
}

/** 命令返回的是"作为用户消息发给模型"（{ prompt }），不是要显示的文字 */
const isPrompt = (r: unknown): r is { prompt: string } =>
  typeof r === "object" && r !== null && !Array.isArray(r) && typeof (r as { prompt?: unknown }).prompt === "string";

/** 输入是命令时返回命令名。第一个词里还有 / 的是路径（/c/Users/…、/usr/bin/x），当普通消息发给模型 */
export const commandName = (text: string): string | undefined => /^\/([^\s/]+)(?=\s|$)/.exec(text)?.[1]!.toLowerCase();

const dim = (text: string): Text => ({ text, style: "dim" });
const warn = (text: string): Text => ({ text, style: "warn" });
const error = (text: string): Text => ({ text, style: "error" });
const plural = (n: number, one: string, many: string) => (n > 1 ? many : one);

export class InputController {
  readonly #o: InputOptions;
  /** 等待执行的输入：运行中提交的消息和需要独占会话的命令排在这里，按顺序执行 */
  readonly #queue: Queued[] = [];
  #running = false;
  /** 正在做的是发给会话的一条消息（不是命令、不是打开会话）：这时提交的消息可以并进这一轮 */
  #saying = false;
  #work: Promise<void> | undefined;
  #interruptedAt = 0;
  #interruptPending = false;
  readonly #commandAborts = new Set<AbortController>();
  #stopping = false;
  #withdrawing: { session: string; messages: number } | undefined;

  constructor(options: InputOptions) {
    this.#o = options;
  }

  /** 有输入（消息、命令、打开会话）正在执行 */
  get running(): boolean {
    return this.#running;
  }

  /**
   * 最近一次中断交给了 jade/withdraw 的那一轮：会话和这一轮结束时的消息数（当时的消息加上收件箱里等着并进去的）。
   * 模型还没回复就中断了的消息会被撤回，前端据此不提示重新请求（turn-failed 的命令）
   */
  get withdrawing(): { session: string; messages: number } | undefined {
    return this.#withdrawing;
  }

  /**
   * 在 commands@1 里找命令。它的提供者出错被隔离后调用会抛 ServiceUnavailable（3.3）：
   * 当作没有这条命令，不让用户按的回车把前端的按键处理抛断
   */
  #find(name: string): ReturnType<Commands["get"]> {
    try {
      return this.#o.commands.get(name);
    } catch {
      return undefined;
    }
  }

  /** 前端自己的命令和 exit、quit：模型工作时也立即执行 */
  #instant(name: string): boolean {
    return this.#o.own?.names.includes(name) === true || name === "exit" || name === "quit" || this.#find(name)?.command.instant === true;
  }

  #showQueued(): void {
    this.#o.view.queued(this.#queue.map((q) => q.text));
  }

  // ---------- 执行 ----------

  /** 独占输入执行 fn（例如打开会话、继续日志里没做完的工作）：期间提交的消息排队，fn 结束后接着执行它们 */
  async occupy(fn: () => Promise<void>): Promise<void> {
    await this.#occupy(fn);
    if (this.#queue.length > 0 && !this.#stopping) void this.#pump();
  }

  async #occupy(fn: () => Promise<void>): Promise<void> {
    this.#running = true;
    this.#work = fn();
    try {
      await this.#work;
    } finally {
      this.#running = false;
      this.#work = undefined;
      this.#interruptPending = false;
      this.#o.view.busy(undefined);
    }
  }

  /** 执行一次发给会话的工作：出的错交给 InputView.turn 显示，不抛出 */
  async guard(fn: () => Promise<void>): Promise<void> {
    const turn = this.#o.view.turn;
    turn?.start();
    let failed: { error: unknown } | undefined;
    try {
      await fn();
    } catch (e) {
      failed = { error: e };
    } finally {
      if (turn) turn.end(failed);
      else if (failed) this.#o.view.log(error(`[error] ${errorText(failed.error)}`));
    }
  }

  /** 发一条用户消息，跑到会话空闲（包括插件排在这一轮之后的工作） */
  async #say(text: string, images: readonly ImageInput[] = []): Promise<void> {
    const s = this.#o.session();
    if (!s) {
      const how = suggestion(this.#o.commands, "no-session");
      return this.#o.view.log(error(`[error] there is no open session.${how ? ` Use ${how} to continue.` : ""}`));
    }
    this.#o.view.busy(undefined);
    this.#o.view.busy("Working");
    this.#saying = true;
    try {
      await this.guard(async () => {
        await s.send({ kind: "message", content: contentOf(text, images) });
        await s.idle();
      });
    } finally {
      this.#saying = false;
    }
  }

  /** 执行一条命令；返回 false 表示退出 */
  async #command(input: string): Promise<boolean> {
    const name = input.slice(1).split(/\s+/)[0]!.toLowerCase();
    const rest = input.slice(1).replace(/^\S+\s*/, "");
    if (name === "exit" || name === "quit") return false;
    const view = this.#o.view;
    if (this.#o.own?.names.includes(name)) {
      try {
        await this.#o.own.run(name, rest);
      } catch (e) {
        view.log(error(`[error] /${name}: ${errorText(e)}`));
      }
      return true;
    }
    const found = this.#find(name);
    if (!found) {
      view.log(error(`unknown command /${name}; /help lists the commands`));
      return true;
    }
    const ac = new AbortController();
    this.#commandAborts.add(ac);
    const ctx: CommandContext = {
      signal: ac.signal,
      ui: this.#o.ui,
      sessions: this.#o.sessions,
      print: (t, o) => view.print(t, o?.details !== undefined ? { details: o.details } : undefined),
      ...(view.progress ? { progress: (t: Text | undefined) => view.progress!(t) } : {}),
    };
    try {
      const result = await found.command.run(rest, ctx);
      if (isPrompt(result)) {
        if (found.command.instant) view.log(warn(`[warning] /${name} is instant and cannot send a prompt`));
        else await this.#say(result.prompt);
      } else if (result !== undefined && result !== null) view.print(result);
    } catch (e) {
      if (!ac.signal.aborted) view.log(error(`[error] /${name}: ${errorText(e)}`));
    } finally {
      view.progress?.(undefined);
      this.#commandAborts.delete(ac);
    }
    return true;
  }

  /**
   * 用户提交了一行（终端里按回车）。images 是和这条消息一起发的图片；带图片的是命令时抛错
   */
  submit(text: string, images: readonly ImageInput[] = []): Submitted {
    if (this.#stopping) return "queued";
    // 命令的简写（例如 jade/shell 的 !<命令> 就是 /sh <命令>）
    const short = [...text][0];
    let byPrefix: ReturnType<Commands["byPrefix"]>;
    try {
      byPrefix = short === undefined ? undefined : this.#o.commands.byPrefix(short);
    } catch {
      // 同 #find
    }
    if (byPrefix && text.slice(short!.length).trim()) text = `/${byPrefix.command.name} ${text.slice(short!.length).trim()}`;
    const name = commandName(text);
    if (name !== undefined && images.length > 0) throw new Error("images can only be sent with a message, not with a command");
    if (name !== undefined && this.#instant(name)) {
      // 不碰会话的命令运行中也直接执行
      this.#o.view.echo(text);
      void this.#command(text).then((go) => {
        if (!go) this.#o.exit();
      });
      return "command";
    }
    // 模型正在工作、前面也没有别的在排队：并进正在跑的这一轮（宪法 4.4），不等它结束。
    // 命令、已经有东西在排队、正在跑的是命令时照旧排队，先后顺序不变
    // 内核回到空闲（这一轮刚结束、插件排在它后面的工作还在跑）、有插件变化等着确认（内核不收）时不并：
    // 排进自己的队，esc 还能把它放回输入框
    const s = this.#o.session();
    if (this.#saying && name === undefined && this.#queue.length === 0 && s && midTurn(s)) {
      this.#o.view.echo(text);
      void s.send({ kind: "message", content: contentOf(text, images) }, { join: true }).catch((e) => this.#o.view.log(error(`[error] ${errorText(e)}`)));
      return "joined";
    }
    this.#queue.push(images.length > 0 ? { text, images } : { text });
    const running = this.#running;
    if (running) this.#showQueued();
    void this.#pump();
    return running ? "queued" : "sent";
  }

  async #pump(): Promise<void> {
    if (this.#running) return;
    let exit = false;
    await this.#occupy(async () => {
      for (;;) {
        if (this.#queue.length === 0 || this.#stopping) break;
        if (this.#interruptPending) this.#interruptedAt = Date.now();
        this.#interruptPending = false;
        const { text, images } = this.#queue.shift()!;
        this.#showQueued();
        this.#o.view.echo(text);
        if (commandName(text) !== undefined) {
          // 命令可能要跑一阵（/sh 跑测试）：让用户看到它在跑
          this.#o.view.busy("Running");
          if (!(await this.#command(text))) {
            exit = true;
            return;
          }
        } else await this.#say(text, images);
      }
    });
    if (exit) this.#o.exit();
  }

  /**
   * 用户要中断（终端里的 esc）：中止正在跑的命令和这一轮，模型还没回复的消息交给 jade/withdraw 撤回。
   * 排队的消息照样会发；SECOND_INTERRUPT_MS 内再中断一次，把它们放回输入框（没有输入框时清掉）。
   * 没有输入在执行、会话却在跑一轮（插件在空闲时发起的）时只中止那一轮
   */
  interrupt(): void {
    if (!this.#running) {
      // 输入空闲时插件自己发起的一轮（例如 jade/schedule 到期的任务）：只中止它。
      // 不交给 jade/withdraw（那不是用户刚说的话），也不改 busy（不是这里开始的，前端从 turn.ended 知道它结束）
      const s = this.#o.session();
      if (s && midTurn(s)) s.abort(new Error("interrupted by user"));
      return;
    }
    const again = this.#interruptPending || Date.now() - this.#interruptedAt < SECOND_INTERRUPT_MS;
    this.#interruptedAt = Date.now();
    this.#interruptPending = true;
    for (const ac of this.#commandAborts) ac.abort(new Error("interrupted by user"));
    const current = this.#o.session();
    try {
      if (current && this.#o.withdraw?.arm(current.id)) {
        // 收件箱里的（这一轮中途说的、模型还没看到的）在这一轮结束时并进消息，也算上：结束时的消息数才对得上
        const state = current.state;
        this.#withdrawing = { session: current.id, messages: state.messages.length + (state.inbox?.length ?? 0) };
      }
    } catch {
      // 撤回不了就只是中断
    }
    current?.abort(new Error("interrupted by user"));
    this.#o.view.busy("Interrupting");
    const n = this.#queue.length;
    if (n === 0) return;
    const messages = plural(n, "message", "messages");
    if (again) {
      if (this.takeBack()) this.#o.view.log(dim(`[moved ${n} queued ${messages} back to the input]`));
      else {
        this.#queue.length = 0;
        this.#showQueued();
        this.#o.view.log(dim(`[cleared ${n} queued ${messages}]`));
      }
    } else {
      this.#o.view.log(dim(`[${n} queued ${messages} will still be sent; press esc again to edit ${plural(n, "it", "them")}]`));
    }
  }

  /** 排队的消息不再自动发送，放回输入框（在已经输入的内容前面，一条一行；图片放不回去，丢掉）；没有可放回的返回 false */
  takeBack(): boolean {
    const draft = this.#o.view.draft;
    if (!draft || this.#queue.length === 0) return false;
    const typed = draft.text();
    draft.set([...this.#queue.splice(0).map((q) => q.text), ...(typed.trim() ? [typed] : [])].join("\n"));
    this.#showQueued();
    return true;
  }

  /**
   * 前端要退出：不再执行排队的输入，中止正在跑的这一轮和命令，最多等 STOP_WAIT_MS 让它们停下
   * （停不下来时不一直等：退出不能被它卡住）。之后 submit 不再执行任何东西
   */
  async stop(): Promise<void> {
    if (this.#stopping) return;
    this.#stopping = true;
    if (this.#running) this.#o.session()?.abort(new Error("exiting"));
    for (const ac of this.#commandAborts) ac.abort(new Error("exiting"));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.#work?.catch(() => {}), new Promise((r) => (timer = setTimeout(r, STOP_WAIT_MS)))]);
    clearTimeout(timer);
  }
}

/** 内核正在跑一轮、收得下消息：这时提交的消息进它的收件箱（宪法 4.4） */
function midTurn(s: { readonly state: { readonly phase: string; readonly held?: unknown } }): boolean {
  try {
    const { phase, held } = s.state;
    return held === undefined && phase !== "new" && phase !== "idle" && phase !== "ended";
  } catch {
    // 会话还没建好，或者已经关了
    return false;
  }
}

/** 用户消息的内容块：文字（只有图片时不带空文字），再是图片 */
function contentOf(text: string, images: readonly ImageInput[]): Block[] {
  return [
    ...(text || images.length === 0 ? [{ kind: "text" as const, text, origin: { by: "user" as const }, trust: "trusted" as const }] : []),
    ...images.map((i) => ({ kind: "image" as const, source: { type: "base64", media_type: i.mediaType, data: i.data }, origin: { by: "user" as const }, trust: "trusted" as const })),
  ];
}

export { createPathRanker, mentionAt, mentionDir, mentionText } from "./mentions.ts";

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
