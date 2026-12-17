// jade --desktop 的前端：stdin/stdout 上一行一条 JSON-RPC，对面是桌面版的外壳。协议见 docs/design/desktop.md。
// 会话用核心的 sessions.start 开，彼此并存，没有"当前会话"（同 --serve）。每个会话一个 InputController（和终端界面同一份输入处理），
// 对话由 Items 换成对话项发给外壳。
//
// 外壳的一个标签页对应这里的一个 Tab：/clear、/resume、/rewind 在标签页里换会话，Tab 跟着换，外壳收到 session/replaced。

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { format } from "node:util";
import type { LogEvent, RuntimeNotice } from "uncarved";
import type { Frontend, OpenOptions, Session, SessionManager, StartedSession, Text, UpdateChannel, Updater } from "@uncarved/jade-api";
import { errorText, type ImageInput, InputController } from "@uncarved/jade-api/frontend";
import { Rpc, RpcFailure } from "@uncarved/jade-api/rpc";
import { diffLines, diffStats, unifiedPatch } from "@uncarved/jade-api/diff";
import type { CardBlock, Commands, Completions, Cost, FileChange, Keys, Models, ModelServiceEdit, Modes, Renderers, ScheduleAction, Schedules, SessionIndex, Settings, Undo, Withdraw } from "@uncarved/jade-api/services";
import type { Jade } from "@uncarved/jade-api";
import { activity } from "./activity.ts";
import { clean, fitCard, hasText, type Item, Items, type ItemsOptions, itemsOf, MAX_DETAILS, type Replayed, replayOf, withThumbs } from "./items.ts";
import { Trace, traceOf } from "./trace.ts";
import { type UsageInfo, UsageMeter } from "./usage.ts";
import type { Children } from "./children.ts";
import type { DesktopUI } from "./ui.ts";

export const PROTOCOL = 1;

/** 错误码（desktop.md 第 8 节） */
export const NOT_FOUND = -32601;
export const BAD_PARAMS = -32602;

/** update/check、update/status 的 channel：不给时是 stable */
function updateChannel(v: unknown): UpdateChannel {
  if (v === undefined || v === "stable" || v === "prerelease") return v ?? "stable";
  throw new RpcFailure(BAD_PARAMS, '"channel" must be stable or prerelease');
}
export const NOT_INITIALIZED = -32002;
export const NO_SESSION = 1001;
export const HELD = 1002;
export const NO_DETAILS = 1003;
export const NO_IMAGES = 1004;
export const NO_CHANGES = 1005;
/** model/choose 换不过去（配置用不了、思考力度不对）：message 是原因 */
export const MODEL_FAILED = 1006;
/** plugins/set、plugins/run 被插件拒绝或失败：message 是原因 */
export const PLUGIN_FAILED = 1007;
/** schedule/* 被 jade/schedule 拒绝（cron 写错、没有这个任务、存储的锁拿不到）：message 是原因 */
export const SCHEDULE_FAILED = 1008;

/** session/trace 最多回这么多步（最近的） */
const MAX_TRACE = 5000;

/** 流式输出攒这么久发一次 */
const DELTA_FLUSH_MS = 30;
/** session/items 一页最多这么多项 */
const MAX_PAGE = 500;
/** workspaces/list 默认每个目录给这么多个会话 */
const WORKSPACE_SESSIONS = 30;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** turn/diff 里一个文件的 patch 超过这么多个字符时只给 tooLarge */
const MAX_PATCH = 1024 * 1024;

/** session/submit 的 images：[{ data, mediaType }]，base64 */
function imagesOf(v: unknown): ImageInput[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new RpcFailure(BAD_PARAMS, `"images" must be a list`);
  return v.map((i, n) => {
    const { data, mediaType } = obj(i);
    if (typeof data !== "string" || !data) throw new RpcFailure(BAD_PARAMS, `"images[${n}].data" must be base64`);
    if (typeof mediaType !== "string" || !IMAGE_TYPES.has(mediaType)) throw new RpcFailure(BAD_PARAMS, `"images[${n}].mediaType" must be one of ${[...IMAGE_TYPES].join(", ")}`);
    return { data, mediaType };
  });
}

const USAGE = `usage: jade --desktop

The front end for the jade desktop app: JSON-RPC 2.0 on stdin and stdout, one message per line.
It is started by the desktop app; see docs/design/desktop.md in the jade repository for the protocol.
Logs go to stderr. Exit code: 0 when stdin closes, 130 when interrupted.`;

const VERSION = (() => {
  try {
    return (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
  } catch {
    return "";
  }
})();

export interface DesktopServices {
  cwd: string;
  home: string;
  ui: DesktopUI;
  children: Children;
  updater: Updater;
  commands: Commands;
  renderers: Renderers;
  /** 取的时候再取：jade/models 可选地要 ui@1（desktop 提供），desktop 的 process() 里还拿不到 */
  models?: () => Models | undefined;
  /** 取的时候再取：desktop、modes、approval 的可选依赖成环，desktop 的 process() 里还拿不到 */
  modes?: () => Modes | undefined;
  completions?: Completions;
  keys?: Keys;
  index?: SessionIndex;
  withdraw?: Withdraw;
  /** 同 modes：取的时候再取，desktop 的 process() 里还拿不到 */
  undo?: () => Undo | undefined;
  /** 同 modes：取的时候再取。jade/cost 的单价，方块图按事件时间算每天的费用 */
  cost?: () => Cost | undefined;
  /** 插件的设置（设置里的"插件"页）；取的时候再取 */
  settings?: () => Settings | undefined;
  /** 每个插件的状态（jade@1） */
  jade?: Jade;
  /** 定时任务（窗口的定时任务页）；同 modes：jade/schedule 可选地要 ui@1，取的时候再取 */
  schedules?: () => Schedules | undefined;
}

/** 一个会话发给外壳的对话：标签页里的会话，或者被 session/watch 的子会话 */
interface Feed {
  readonly id: string;
  items: Items;
  /** 攒着还没发的流式输出 */
  delta: { kind: "text" | "thinking"; text: string } | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** 最后一个日志事件的 seq：命令的输出（print）记着它，外壳据此放在对的位置 */
  lastSeq: number;
  /** 外壳要过轨迹（session/trace）之后才有，之后的事件改动了哪几步就发 trace 通知 */
  trace?: Trace;
  /** session/trace 正在读日志：这期间到的事件先放这里 */
  traceEarly?: LogEvent[];
  /** 状态栏的用量：速度、缓存命中率、上下文、累计输入输出（usage 通知） */
  usage: UsageMeter;
  /** 从日志算出的对话项（replayed），记着算到了哪个 seq；之后的事件到了接着算（notice），翻页、取展开内容不再读日志重放 */
  replay?: Replay;
  /** 工具调用写文件的 diff 块（withWritten），按 toolUseId；没写文件的是 undefined */
  written?: Map<string, Promise<CardBlock | undefined>>;
}

interface Replay {
  seq: number;
  r: Replayed;
}

/** 外壳的一个标签页：里面的会话会因为 /clear、/resume 换掉 */
interface Tab extends Feed {
  s: StartedSession;
  input: InputController;
  off: () => void;
  busy: string | undefined;
  queued: readonly string[];
  printed: number;
  closed: boolean;
}

/** 外壳在看的子会话（只读）：还在跑时跟着它的通知，结束了 off 是空的 */
interface Watch extends Feed {
  off: () => void;
}

/** 测试用：换掉 stdin、stdout */
export const streams: { io?: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream } } = {};

/** 插件服务抛出的错误的原因：宿主包了一层"plugin ... (models@1.saveService): "，显示在设置页上的只要原因 */
const reason = (e: unknown) => (e instanceof Error && e.cause instanceof Error ? e.cause.message : e instanceof Error ? e.message : String(e));

/** model/save、model/fetch 的 service：形状不对时 BAD_PARAMS */
function serviceEdit(raw: unknown): ModelServiceEdit {
  const o = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const opt = (k: string) => {
    if (o[k] !== undefined && typeof o[k] !== "string") throw new RpcFailure(BAD_PARAMS, `"service.${k}" must be a string`);
    return o[k] === undefined ? {} : { [k]: o[k] as string };
  };
  if (o.kind !== "openai-compat" && o.kind !== "openai" && o.kind !== "anthropic") throw new RpcFailure(BAD_PARAMS, `"service.kind" must be openai-compat, openai or anthropic`);
  if (!Array.isArray(o.models)) throw new RpcFailure(BAD_PARAMS, `"service.models" must be an array`);
  const models = o.models.map((m: unknown) => {
    const x = (typeof m === "object" && m !== null ? m : {}) as Record<string, unknown>;
    if (typeof x.name !== "string") throw new RpcFailure(BAD_PARAMS, `every model needs a "name"`);
    if (x.vision !== undefined && typeof x.vision !== "boolean") throw new RpcFailure(BAD_PARAMS, `"vision" must be true or false`);
    for (const k of ["contextWindow", "maxTokens"]) if (x[k] !== undefined && typeof x[k] !== "string") throw new RpcFailure(BAD_PARAMS, `"${k}" must be a string`);
    // price 的内容由 jade/models 检查
    if (x.price !== undefined && x.price !== null && (typeof x.price !== "object" || Array.isArray(x.price))) throw new RpcFailure(BAD_PARAMS, `"price" must be an object or null`);
    return {
      name: x.name,
      ...(x.contextWindow !== undefined ? { contextWindow: x.contextWindow as string } : {}),
      ...(x.maxTokens !== undefined ? { maxTokens: x.maxTokens as string } : {}),
      ...(x.vision !== undefined ? { vision: x.vision as boolean } : {}),
      ...(x.price !== undefined ? { price: x.price as NonNullable<ModelServiceEdit["models"][number]["price"]> } : {}),
    };
  });
  return { ...opt("id"), ...opt("name"), kind: o.kind, ...opt("baseURL"), ...opt("apiKey"), models };
}

export function desktopFrontend(services: DesktopServices): Frontend {
  return { run: (opts) => run(services, opts) };
}

/** initialize 和 model 通知里的模型：models@1 的 current() 里外壳用得到的那几项 */
const modelInfo = (c: NonNullable<ReturnType<Models["current"]>>) => ({ kind: c.kind, model: c.model, contextWindow: c.contextWindow, ...(c.effort ? { effort: c.effort } : {}) });

const obj = (p: unknown): Record<string, unknown> => (typeof p === "object" && p !== null && !Array.isArray(p) ? (p as Record<string, unknown>) : {});
const str = (p: Record<string, unknown>, key: string): string => {
  const v = p[key];
  if (typeof v !== "string" || !v) throw new RpcFailure(BAD_PARAMS, `"${key}" must be a non-empty string`);
  return v;
};

async function run(services: DesktopServices, opts: Parameters<Frontend["run"]>[0]): Promise<number> {
  if (opts.argv.includes("-h") || opts.argv.includes("--help")) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const extra = opts.argv.filter((a) => a !== "--desktop");
  if (extra.length > 0) {
    process.stderr.write(`unknown argument ${extra[0]}\n\n${USAGE}\n`);
    return 2;
  }
  const start = opts.sessions.start?.bind(opts.sessions);
  if (!start) {
    process.stderr.write("jade: this jade cannot run several sessions at once\n");
    return 1;
  }
  const { cwd, home, ui, children, commands, renderers, completions, keys, index, withdraw } = services;
  /** 渲染器说这种插件事件是用户说的话（as: "user"，例如旧版 jade/steer 的 said）：轨迹里是 User */
  const userEvent = (type: string): boolean => {
    try {
      return renderers.forEvent(type)?.renderer.as === "user";
    } catch {
      return false;
    }
  };
  const models = services.models?.();
  const modes = services.modes?.();
  const undo = services.undo?.();
  const settings = services.settings?.();
  const stdin: NodeJS.ReadableStream = streams.io?.stdin ?? process.stdin;
  const stdout = streams.io?.stdout ?? process.stdout;

  // stdout 只能有协议：插件的 console.log 改到 stderr
  const saved = { log: console.log, info: console.info };
  console.log = console.info = (...args: unknown[]) => void process.stderr.write(`${format(...args)}\n`);

  let initialized = false;
  const tabs = new Map<string, Tab>();
  const watches = new Map<string, Watch>();
  /** 还没回复的请求：stdin 关了以后先等它们回复完 */
  const pending = new Set<Promise<unknown>>();

  const rpc = new Rpc(
    (line) => void stdout.write(line),
    async (method, params, signal) => {
      if (method !== "initialize" && !initialized) throw new RpcFailure(NOT_INITIALIZED, "send initialize first");
      const p = handle(method, obj(params), signal);
      pending.add(p);
      void p.catch(() => {}).finally(() => pending.delete(p));
      return p;
    },
    { cancelled: "cancelled by the desktop app" },
  );
  rpc.onGarbage = (line) => process.stderr.write(`jade: ignored a line on stdin that is not a protocol message: ${line.slice(0, 200)}\n`);

  const tabOf = (p: Record<string, unknown>): Tab => {
    const id = str(p, "session");
    const tab = tabs.get(id);
    if (!tab) throw new RpcFailure(NO_SESSION, `no open session ${id}`);
    return tab;
  };

  const flush = (feed: Feed) => {
    clearTimeout(feed.timer);
    feed.timer = undefined;
    if (!feed.delta) return;
    rpc.notify("delta", { session: feed.id, kind: feed.delta.kind, text: feed.delta.text });
    feed.delta = undefined;
  };

  const usage = (feed: Feed, info: UsageInfo | undefined) => {
    if (info) rpc.notify("usage", { session: feed.id, ...info });
  };

  // since：正在跑的这一轮从什么时候开始（外壳显示已经跑了多久）；刚提交、日志里还没有这一轮时没有，外壳从收到 busy 时算
  const phase = (tab: Tab) => {
    const since = tab.busy ? tab.items.turnStart : undefined;
    rpc.notify("session/phase", { session: tab.s.id, ...(tab.busy ? { busy: tab.busy } : {}), ...(since !== undefined ? { since } : {}), queued: [...tab.queued] });
  };

  const print = (tab: Tab, text: Text, details?: Text) => {
    const id = `p${++tab.printed}`;
    const more = tab.items.keep(id, details);
    const item: Item = { kind: "print", id, after: tab.lastSeq, text: clean(text), ...(more ? { more } : {}) };
    rpc.notify("item/add", { session: tab.s.id, item });
  };

  /** 对话项发给外壳；模型的回复到了时以它为准，攒着的增量不要了 */
  const send = (feed: Feed, op: "add" | "update", item: Item) => {
    if (item.kind === "assistant" || item.kind === "thinking") {
      clearTimeout(feed.timer);
      feed.timer = undefined;
      feed.delta = undefined;
    }
    rpc.notify(op === "add" ? "item/add" : "item/update", { session: feed.id, item });
  };

  // ---------- 本轮改动（desktop.md 5.5） ----------

  /** 算过的本轮改动：会话 id:turn 项的 id → 改了的文件，命令改的有没有算进去 */
  const turnChanges = new Map<string, Promise<{ changes?: FileChange[]; untracked?: true } | undefined>>();

  /** 一轮的改动（items 是认识这一轮的那份对话项）；没有 undo@1 或这一轮没有工具调用时 undefined */
  const changesOf = (s: Session, items: Items, turnId: string) => {
    const calls = items.turnCalls(turnId);
    if (!undo?.changes || !calls?.length) return undefined;
    const key = `${s.id}:${turnId}`;
    let found = turnChanges.get(key);
    if (!found) {
      found = undo
        .changes(s.id, calls.map((c) => c.toolUseId))
        .then(({ files, snapshot }) => {
          // 没有工作区快照时命令改的文件算不出来：卡片上注明（同 /undo）
          const untracked = !snapshot && calls.some((c) => s.tool(c.name)?.meta?.shell !== undefined);
          return { ...(files.length ? { changes: files } : {}), ...(untracked ? { untracked: true as const } : {}) };
        })
        .catch(() => undefined);
      turnChanges.set(key, found);
    }
    return found;
  };

  /** turn 项带上这一轮的改动 */
  const withChanges = async (s: Session, items: Items, item: Item): Promise<Item> => {
    if (item.kind !== "turn") return item;
    const found = await changesOf(s, items, item.id);
    return found && (found.changes || found.untracked) ? { ...item, ...found } : item;
  };

  /**
   * 从日志重新算的工具项没有执行前的内容（renderer.before），写文件的卡片没有 diff：从 undo@1 的 written 补上（desktop.md 9）。
   * 已经有 diff 块的、没做完的不补
   */
  const withWritten = async (feed: Feed, s: Session, toolUseId: string, card: CardBlock[] | undefined): Promise<CardBlock[] | undefined> => {
    if (!undo?.written || card?.some((b) => b.type === "diff")) return card;
    // 每页的每个工具项都要查一次：记着，往上翻、再翻回来不再读快照、算 diff（执行完的调用写了什么不会再变）
    const written = (feed.written ??= new Map());
    let block = written.get(toolUseId);
    if (!block) {
      block = undo
        .written(s.id, toolUseId)
        .catch(() => undefined)
        .then((w): CardBlock | undefined => {
          if (!w || w.before?.includes("\0") || w.after?.includes("\0")) return undefined;
          const lines = diffLines(w.before ?? "", w.after ?? "");
          const { added, removed } = diffStats(lines);
          return { type: "diff", path: w.path, added, removed, patch: unifiedPatch(lines) };
        });
      written.set(toolUseId, block);
    }
    const b = await block;
    return b ? [...(card ?? []), b] : card;
  };
  const withWrittenItem = async (feed: Feed, s: Session, item: Item): Promise<Item> => {
    if (item.kind !== "tool" || item.state !== "done") return item;
    const card = await withWritten(feed, s, item.toolUseId, item.card);
    return card === item.card ? item : { ...item, card: fitCard(card!).shown };
  };

  const newItems = (tab: () => Tab) => {
    const items: Items = new Items({
      cwd,
      renderers,
      live: true,
      emit: (op, item) => {
        const t = tab();
        send(t, op, item);
        // 一轮结束：jade/undo 补拍结束时的快照是在这之后（event 的 observe），等它排上再算
        if (op === "add" && item.kind === "turn" && undo?.changes) {
          const s = t.s;
          setTimeout(() => {
            void withChanges(s, items, item).then((next) => {
              if (next !== item && t.s === s && !t.closed) send(t, "update", next);
            });
          }, 0);
        }
      },
      warn: (message) => print(tab(), { text: `[warning] ${message}`, style: "warn" }),
    });
    return items;
  };

  /** 会话的一条运行时通知：日志事件换成对话项，流式输出攒一下再发，工具进度换成一行；warn 显示 hook 的错误和警告 */
  const notice = (feed: Feed, n: RuntimeNotice, warn?: (text: Text) => void) => {
    switch (n.type) {
      case "event":
        // 别的事件到了时，攒着的增量先发出去，顺序不乱
        if (n.event.type !== "model.responded") flush(feed);
        feed.lastSeq = n.event.seq;
        feed.items.event(n.event as LogEvent);
        if (feed.replay) {
          // 接着算从日志算出的对话项；已经算进去的（读日志时它已经落盘）跳过，接不上的丢掉，下次重算。
          // 插件换了：renderer 可能变了，之前的项也要按新的重算
          if (n.event.type === "plugins.changed") feed.replay = undefined;
          else if (n.event.seq === feed.replay.seq + 1) {
            feed.replay.r.event(n.event as LogEvent);
            feed.replay.seq = n.event.seq;
          } else if (n.event.seq > feed.replay.seq) feed.replay = undefined;
        }
        if (n.event.type === "model.responded" || n.event.origin.by === "plugin") usage(feed, feed.usage.event(n.event as LogEvent));
        if (feed.traceEarly) feed.traceEarly.push(n.event as LogEvent);
        else if (feed.trace) {
          const steps = feed.trace.add(n.event as LogEvent);
          if (steps.length > 0) rpc.notify("trace", { session: feed.id, steps });
        }
        return;
      case "delta": {
        const d = n.delta;
        if (d.kind === "reset") {
          feed.usage.reset();
          flush(feed);
          rpc.notify("delta", { session: feed.id, kind: "reset" });
          return;
        }
        usage(feed, feed.usage.delta(d.text));
        if (d.kind === "tool_input") return;
        if (feed.delta && feed.delta.kind !== d.kind) flush(feed);
        feed.delta = { kind: d.kind, text: (feed.delta?.text ?? "") + d.text };
        feed.timer ??= setTimeout(() => flush(feed), DELTA_FLUSH_MS);
        return;
      }
      case "tool-progress":
        return progress(feed, n.toolUseId, n.update);
      case "hook-error":
        return warn?.({ text: `[hook error] ${n.info.plugin} at ${n.info.point}: ${errorText(n.info.error)}`, style: "warn" });
      case "warning":
        return warn?.({ text: `[warning] ${n.code}`, style: "warn" });
      default:
        return;
    }
  };

  const listen = (tab: Tab) => tab.s.subscribe((n: RuntimeNotice) => notice(tab, n, (text) => print(tab, text)));

  /** 工具的进度：有 renderer 的 progress 时由它换成一行；否则 { text } 形式的取最后一行 */
  const progress = (feed: Feed, toolUseId: string, update: unknown) => {
    const name = feed.items.toolName(toolUseId) ?? "?";
    let line: Text | undefined;
    try {
      const r = renderers.forTool(name)?.renderer;
      if (r?.progress) line = r.progress(update, { toolUseId, summary: (tool) => tool });
      else {
        const text = (update as { text?: unknown } | null)?.text;
        if (typeof text === "string") line = text.replace(/\n$/, "").split("\n").at(-1);
      }
    } catch {
      return;
    }
    if (hasText(line)) rpc.notify("progress", { session: feed.id, toolUseId, line: clean(line) });
  };

  // ---------- 子 Agent 的对话（session/watch） ----------

  const readLog = opts.sessions.history?.bind(opts.sessions);

  /** 开着的会话（标签页）或被 watch 的子会话的对话项 */
  const feedOf = (id: string): Feed | undefined => tabs.get(id) ?? watches.get(id);

  /** 子会话开了：父会话里开它的那次调用带上 child */
  children.onOpen = (id, child) => {
    feedOf(child.parent)?.items.linkChild(child.eventId, id);
  };
  /** 子会话结束了：之后它不会再有通知 */
  children.onClose = (id) => {
    const w = watches.get(id);
    if (!w) return;
    flush(w);
    w.off();
    w.off = () => {};
  };

  /** 开始跟一个子会话：先订阅（还在跑的话），读日志建好状态，再接上读日志期间到的通知 */
  const watch = async (id: string): Promise<Watch> => {
    const live = children.get(id);
    let ready = false;
    // Items 留着这个对象本身：读完日志后在它上面把 live 改成 true
    const options: ItemsOptions = {
      cwd,
      renderers,
      live: false,
      child: true,
      warn: (m: string) => void process.stderr.write(`jade: ${m}\n`),
      // 读日志时的图片不解码（那时的项不发，session/items 另算）；之后发出去的项再解，也包括读日志时放进来、后来更新的
      lazy: true,
      emit: (op, item) => ready && send(w, op, withThumbs(item)),
    };
    const w: Watch = {
      id,
      items: new Items(options),
      delta: undefined,
      timer: undefined,
      usage: new UsageMeter(),
      lastSeq: -1,
      off: () => {},
    };
    const early: RuntimeNotice[] = [];
    w.off = live ? live.subscribe((n) => (ready ? notice(w, n) : early.push(n))) : () => {};
    watches.set(id, w);
    let info: UsageInfo | undefined;
    try {
      for (const e of await readLog!(id)) {
        w.items.event(e);
        w.lastSeq = e.seq;
        const next = w.usage.event(e);
        if (next) info = { ...info, ...next };
      }
    } catch (e) {
      w.off();
      watches.delete(id);
      throw e;
    }
    // 之后的是正在发生的：调用 renderer.before（例如按执行前的文件算 diff）
    options.live = true;
    ready = true;
    if (info && Object.keys(info).length) usage(w, info);
    for (const n of early) if (n.type !== "event" || n.event.seq > w.lastSeq) notice(w, n);
    return w;
  };

  const unwatch = (id: string) => {
    const w = watches.get(id);
    if (!w) return;
    flush(w);
    w.off();
    watches.delete(id);
  };

  /**
   * 一个会话的日志整个算成对话项（replayOf），记在 feed 上：往上翻页、展开旧的项、子 Agent 的对话只在第一次读日志、重放，
   * 之后到的事件由 notice 接着算。插件清单变了（plugins.changed）丢掉重算，renderer 换了的话之前的项也按新的显示
   */
  const replayed = async (feed: Feed, history: () => Promise<LogEvent[]>, child: boolean): Promise<Replay> => {
    if (feed.replay && feed.replay.seq >= feed.lastSeq) return feed.replay;
    const before = feed.lastSeq;
    const events = await history();
    const r: Replay = { seq: events.at(-1)?.seq ?? before, r: replayOf(events, { cwd, renderers, child, warn: () => {} }) };
    // 读完日志、回到这里之前又到了事件：它们已经过了 notice，没算进来。不记，下次重算
    if (r.seq >= feed.lastSeq) feed.replay = r;
    return r;
  };

  /** session/items、item/details 的会话：开着的标签页，或者被 watch 的子会话 */
  const sourceOf = (p: Record<string, unknown>): { feed: Feed; history: () => Promise<LogEvent[]>; child: boolean; session?: Session } => {
    const id = str(p, "session");
    const tab = tabs.get(id);
    if (tab) return { feed: tab, history: () => tab.s.history(), child: false, session: tab.s };
    const w = watches.get(id);
    if (w && readLog) return { feed: w, history: () => readLog(id), child: true };
    throw new RpcFailure(NO_SESSION, `no open or watched session ${id}`);
  };

  /** 标签页里的会话管理器，交给命令：/clear、/resume、/rewind 换掉这个标签页的会话 */
  const manager = (tab: () => Tab): SessionManager => ({
    get current() {
      return tab().closed ? undefined : (tab().s as Session);
    },
    async open(o?: OpenOptions) {
      const t = tab();
      // 标签页已经关了（命令在 session/close 之后才走到这里）：不再开会话
      if (t.closed) throw new Error("this tab is closed");
      const next = await start(o);
      // 会话的信息在换之前算好：换好之后马上发 session/replaced，中间没有等待，新会话的通知不会比它先到
      let described: Awaited<ReturnType<typeof describe>>;
      try {
        described = await describe(next, o);
      } catch (e) {
        await next.close().catch(() => {});
        throw e;
      }
      // 等的时候标签页被关掉了（session/close）：新开的会话也关掉，不留在一个关掉的标签页里、或者 tabs 里指着关掉的会话
      if (t.closed) {
        await next.close().catch(() => {});
        throw new Error("this tab is closed");
      }
      const prev = t.s;
      flush(t);
      t.off();
      tabs.delete(prev.id);
      ui.forget(prev.id);
      t.s = next;
      t.items = newItems(tab);
      t.trace = undefined;
      t.traceEarly = undefined;
      t.usage = new UsageMeter();
      t.lastSeq = next.state.lastSeq;
      t.replay = undefined;
      t.written = undefined;
      t.off = listen(t);
      tabs.set(next.id, t);
      rpc.notify("session/replaced", { session: prev.id, next: described });
      // 换下来的会话离开（仍可恢复）；它正在跑的命令就是换会话的这条，不等
      void prev.close().catch(() => {});
      if (o?.resume !== undefined || o?.fork !== undefined) {
        const info = t.usage.replay(await next.history());
        if (Object.keys(info).length && !t.closed && t.s === next) usage(t, info);
      }
      if ((o?.resume !== undefined || o?.fork !== undefined) && !t.closed && t.s === next) await resumeWork(t);
      return next;
    },
    async close() {
      await closeTab(tab());
    },
  });
  /** session/open 和 session/replaced 里的会话信息 */
  const describe = async (s: StartedSession, o?: OpenOptions) => {
    const state = s.state;
    let title: string | undefined;
    if (o?.resume !== undefined && index) {
      try {
        title = (await index.list(cwd)).find((x) => x.id === s.id)?.title;
      } catch {
        // 没有标题照样打开
      }
    }
    // 会话用自己的模型（恢复的会话是它原来用的），可能和 initialize 的默认不同
    const model = models?.current(s.id);
    return {
      session: s.id,
      ...(title ? { title } : {}),
      ...(model ? { model: modelInfo(model) } : {}),
      messages: state.messages.length,
      ...(state.held ? { held: { plugins: state.held.plugins, resolution: state.held.resolution } } : {}),
    };
  };

  /** 恢复的会话：插件清单没变时继续日志里没做完的工作；变了要等外壳回答 session/plugins */
  const resumeWork = async (tab: Tab) => {
    if (tab.s.state.held) return;
    await tab.input.occupy(() => tab.input.guard(() => tab.s.recover()));
  };

  const closeTab = async (tab: Tab) => {
    if (tab.closed) return;
    tab.closed = true;
    const id = tab.s.id;
    tabs.delete(id);
    flush(tab);
    await tab.input.stop();
    tab.off();
    ui.forget(id);
    await tab.s.close();
  };

  const openTab = async (o: OpenOptions) => {
    const s = await start(o);
    let tab!: Tab;
    const get = () => tab;
    tab = {
      get id() {
        return tab.s.id;
      },
      s,
      items: newItems(get),
      input: undefined as unknown as InputController,
      off: () => {},
      busy: undefined,
      queued: [],
      delta: undefined,
      timer: undefined,
      usage: new UsageMeter(),
      printed: 0,
      lastSeq: s.state.lastSeq,
      closed: false,
    };
    tab.input = new InputController({
      commands,
      ...(withdraw ? { withdraw } : {}),
      // 命令弹的对话框属于这个标签页现在的会话（/clear 之后是新的那个）
      ui: ui.forCaller({
        get session() {
          return tab.s.id;
        },
      }),
      sessions: manager(get),
      session: () => (tab.closed ? undefined : tab.s),
      view: {
        busy: (label) => {
          tab.busy = label;
          phase(tab);
        },
        queued: (texts) => {
          tab.queued = [...texts];
          phase(tab);
        },
        // 用户的消息由日志里的 input.received 显示；命令没有日志，在这里显示
        echo: (text) => {
          if (text.startsWith("/")) print(tab, { text: `› ${text}`, style: "dim" });
        },
        log: (text) => print(tab, text),
        print: (text, o) => print(tab, text, o?.details),
        progress: (text) => rpc.notify("command/progress", { session: tab.s.id, ...(text !== undefined ? { text: clean(text) } : {}) }),
        draft: {
          text: () => ui.draftText(tab.s.id),
          set: (text) => {
            ui.draft(tab.s.id, text);
            rpc.notify("draft/set", { session: tab.s.id, text });
          },
        },
        turn: {
          start: () => {
            tab.items.turnFailed = false;
          },
          end: (failed) => {
            flush(tab);
            if (failed && !tab.items.turnFailed) print(tab, { text: `[error] ${errorText(failed.error)}`, style: "error" });
          },
        },
      },
      // /exit、/quit：关掉这个标签页的会话
      exit: () => {
        const t = tab;
        void closeTab(t).then(() => rpc.notify("session/closed", { session: t.s.id }));
      },
    });
    tab.off = listen(tab);
    tabs.set(s.id, tab);
    if ((o.resume !== undefined || o.fork !== undefined) && s.state.lastSeq >= 0) {
      const info = tab.usage.replay(await s.history());
      if (Object.keys(info).length) usage(tab, info);
    }
    return tab;
  };

  /** 一个插件的设置：plugins/set、plugins/run 的 plugin 登记了的 */
  const panelOf = (p: Record<string, unknown>) => {
    const plugin = str(p, "plugin");
    const found = settings?.list().find((x) => x.plugin === plugin);
    if (!found) throw new RpcFailure(NOT_FOUND, `${plugin} has no settings`);
    return found.panel;
  };

  /** plugins/list：每个插件（读不出清单的按目录名），有设置的带上标题、说明和现在的设置；一个插件的设置取不到时带上原因 */
  async function pluginList() {
    const panels = new Map((settings?.list() ?? []).map((x) => [x.plugin, x.panel]));
    return Promise.all(
      (services.jade?.plugins() ?? []).map(async (x) => {
        const panel = x.id ? panels.get(x.id) : undefined;
        let fields: Awaited<ReturnType<NonNullable<typeof panel>["fields"]>> | undefined;
        let error: string | undefined;
        if (panel) {
          try {
            fields = await panel.fields();
          } catch (e) {
            error = errorText(e);
          }
        }
        return {
          ...(x.id ? { id: x.id } : {}),
          ...(x.version ? { version: x.version } : {}),
          layer: x.layer,
          dir: x.dir,
          state: x.state,
          ...(x.reason ? { reason: x.reason } : {}),
          ...(panel ? { settings: { title: panel.title, ...(panel.description ? { description: panel.description } : {}), fields: fields ?? [], actions: panel.run !== undefined, ...(error ? { error } : {}) } } : {}),
        };
      }),
    );
  }

  /** schedule/*：参数照 schedule@1 检查一遍，插件拒绝的原因原样给外壳 */
  async function schedule(method: string, p: Record<string, unknown>): Promise<unknown> {
    const s = services.schedules?.();
    if (!s) throw new RpcFailure(NOT_FOUND, `${method} needs the jade/schedule plugin, which is not enabled`);
    const opt = (key: string) => {
      const v = p[key];
      if (v !== undefined && typeof v !== "string") throw new RpcFailure(BAD_PARAMS, `"${key}" must be a string`);
      return v as string | undefined;
    };
    if (p.recurring !== undefined && typeof p.recurring !== "boolean") throw new RpcFailure(BAD_PARAMS, '"recurring" must be a boolean');
    const recurring = p.recurring as boolean | undefined;
    const fields = { ...(opt("title") !== undefined ? { title: opt("title")! } : {}), ...(recurring !== undefined ? { recurring } : {}) };
    try {
      switch (method) {
        case "schedule/list":
          return { tasks: await s.list() };
        case "schedule/create":
          return { task: await s.create({ prompt: str(p, "prompt"), cron: str(p, "cron"), cwd: str(p, "cwd"), ...fields }) };
        case "schedule/edit": {
          const action = str(p, "action");
          if (!["update", "pause", "resume", "delete"].includes(action)) throw new RpcFailure(BAD_PARAMS, '"action" must be update, pause, resume or delete');
          const patch = { ...fields, ...(opt("prompt") !== undefined ? { prompt: opt("prompt")! } : {}), ...(opt("cron") !== undefined ? { cron: opt("cron")! } : {}) };
          const task = await s.edit(str(p, "id"), action as ScheduleAction, patch);
          return task ? { task } : {};
        }
        case "schedule/preview": {
          const count = typeof p.count === "number" ? p.count : undefined;
          return { next: s.preview(str(p, "cron"), count) };
        }
        default:
          return { text: await s.message(str(p, "id")) };
      }
    } catch (e) {
      if (e instanceof RpcFailure) throw e;
      throw new RpcFailure(SCHEDULE_FAILED, reason(e));
    }
  }

  async function handle(method: string, p: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    switch (method) {
      case "initialize": {
        if (initialized) throw new RpcFailure(BAD_PARAMS, "already initialized");
        initialized = true;
        // features：外壳认识的可选请求（现在只有 ui/ask）。旧外壳不发，jade 照旧只用 ui/select、ui/input
        ui.attach(rpc, Array.isArray(p.features) ? p.features.filter((f): f is string => typeof f === "string") : []);
        const current = models?.current();
        const branch = await gitBranch(cwd);
        return {
          protocol: PROTOCOL,
          jade: VERSION,
          cwd,
          home,
          ...(branch ? { branch } : {}),
          ...(current ? { model: modelInfo(current) } : {}),
          ...(modes ? { mode: modes.current() } : {}),
          services: { sessions: index !== undefined, steer: true, withdraw: withdraw !== undefined, completions: completions !== undefined, keys: keys !== undefined, modes: modes !== undefined, undo: undo?.changes !== undefined, delete: opts.sessions.delete !== undefined && opts.sessions.canDelete?.() !== false, rename: index?.rename !== undefined, models: models?.saveService !== undefined, activity: true, plugins: services.jade !== undefined, update: true, schedule: services.schedules?.() !== undefined },
        };
      }

      // 设置里的 Jade 更新：手动检查绕过缓存；安装由核心的后台升级服务完成，下次启动生效
      case "update/check": {
        const channel = updateChannel(p.channel);
        const latest = await services.updater.newer(true, channel);
        return { version: services.updater.version, install: services.updater.install, channel, ...(latest ? { latest } : {}) };
      }
      case "update/install":
        return services.updater.upgrade(str(p, "latest"), true);
      case "update/status":
        return services.updater.status(updateChannel(p.channel));
      case "update/log":
        return services.updater.log(typeof p.lines === "number" ? p.lines : undefined);

      case "workspaces/list": {
        if (!index?.all) throw new RpcFailure(NOT_FOUND, "workspaces/list needs the jade/sessions plugin, which is not enabled");
        const limit = typeof p.limit === "number" && p.limit > 0 ? Math.floor(p.limit) : WORKSPACE_SESSIONS;
        // 侧栏点过某个目录的"更多"：那个目录按它自己的数目给（键是这里返回过的 cwd）
        const limits = typeof p.limits === "object" && p.limits !== null ? (p.limits as Record<string, unknown>) : {};
        const limitOf = (cwd: string) => {
          const n = limits[cwd];
          return typeof n === "number" && n > 0 ? Math.floor(n) : limit;
        };
        const workspaces = (await index.all()).map((w) => ({ cwd: w.cwd, sessions: w.sessions.slice(0, limitOf(w.cwd)), more: w.sessions.length > limitOf(w.cwd) }));
        return { workspaces };
      }
      // 空白页的方块图：每天的人工消息、完成的轮次、Token 和估算费用（全部目录的）
      case "activity": {
        const result = await activity(home, { cost: services.cost?.(), currentModel: () => models?.current()?.model ?? "", userEvent });
        // days：这次之前的外壳只认它（每天的消息数）
        return { ...result, days: result.messages };
      }
      // 设置里的"插件"页：每个插件的状态，登记了设置（settings@1）的带上它的设置
      case "plugins/list":
        return { plugins: await pluginList() };
      case "plugins/set": {
        const panel = panelOf(p);
        const key = str(p, "key");
        if (typeof p.value !== "boolean" && typeof p.value !== "string") throw new RpcFailure(BAD_PARAMS, `"value" must be a boolean or a string`);
        try {
          const message = await panel.set(key, p.value);
          return { ...(message ? { message } : {}), fields: await panel.fields() };
        } catch (e) {
          throw new RpcFailure(PLUGIN_FAILED, errorText(e));
        }
      }
      case "plugins/run": {
        const panel = panelOf(p);
        const plugin = str(p, "plugin");
        const key = str(p, "key");
        if (!panel.run) throw new RpcFailure(NOT_FOUND, `${plugin} has no actions`);
        try {
          const message = await panel.run(key, { signal, progress: (line) => rpc.notify("plugins/progress", { plugin, key, line: clean(line) }) });
          return { ...(message ? { message } : {}), fields: await panel.fields() };
        } catch (e) {
          throw new RpcFailure(PLUGIN_FAILED, errorText(e));
        }
      }
      // 删掉会话（侧栏）：日志连同子 Agent 的会话，删了恢复不了。开着的（这个 jade 的标签页里、别的 jade 里）不删，外壳先关掉自己开着的
      case "session/delete": {
        if (!opts.sessions.delete || opts.sessions.canDelete?.() === false) throw new RpcFailure(NOT_FOUND, "this jade cannot delete sessions");
        const ids = p.sessions;
        if (!Array.isArray(ids) || !ids.every((x) => typeof x === "string" && x)) throw new RpcFailure(BAD_PARAMS, '"sessions" must be a list of session ids');
        const deleted = new Set((await opts.sessions.delete(ids as string[])).map((x) => x.toLowerCase()));
        // 返回调用方给的写法；删不掉的（还开着）单列
        return { deleted: (ids as string[]).filter((x) => deleted.has(x.toLowerCase())), kept: (ids as string[]).filter((x) => !deleted.has(x.toLowerCase())) };
      }
      // 侧栏里给会话改名：空的标题回到自动的（模型起的或第一条消息的开头）
      case "session/rename": {
        if (!index?.rename) throw new RpcFailure(NOT_FOUND, "session/rename needs the jade/sessions plugin, which is not enabled");
        if (typeof p.title !== "string") throw new RpcFailure(BAD_PARAMS, '"title" must be a string');
        await index.rename(str(p, "session"), p.title);
        return {};
      }
      case "session/list": {
        if (!index) throw new RpcFailure(NOT_FOUND, "session/list needs the jade/sessions plugin, which is not enabled");
        const limit = typeof p.limit === "number" && p.limit > 0 ? Math.floor(p.limit) : undefined;
        const all = await index.list(cwd);
        return limit ? all.slice(0, limit) : all;
      }
      case "session/open": {
        const o: OpenOptions = {};
        if (p.resume !== undefined) o.resume = str(p, "resume");
        if (p.fork !== undefined) {
          const f = obj(p.fork);
          if (typeof f.before !== "number") throw new RpcFailure(BAD_PARAMS, `"fork.before" must be a number`);
          o.fork = { session: str(f, "session"), before: f.before };
        }
        if (o.resume !== undefined && o.fork) throw new RpcFailure(BAD_PARAMS, `"resume" and "fork" cannot be used together`);
        const tab = await openTab(o);
        const result = await describe(tab.s, o);
        // 回复之后再继续没做完的工作：外壳先知道有这个会话，才认得它的通知
        if (o.resume !== undefined || o.fork) setTimeout(() => void resumeWork(tab), 0);
        return result;
      }
      case "session/plugins": {
        const tab = tabOf(p);
        if (typeof p.approved !== "boolean") throw new RpcFailure(BAD_PARAMS, `"approved" must be true or false`);
        if (!tab.s.state.held) return {};
        const approved = p.approved;
        await tab.input.guard(() => tab.s.send({ kind: "plugins", approved }));
        if (approved) setTimeout(() => void resumeWork(tab), 0);
        return {};
      }
      case "session/close": {
        await closeTab(tabOf(p));
        return {};
      }
      case "session/watch": {
        const id = str(p, "session");
        if (tabs.has(id)) throw new RpcFailure(BAD_PARAMS, `${id} is open in a tab; session/watch is for sub-agents`);
        if (!readLog) throw new RpcFailure(NOT_FOUND, "this jade cannot read another session's log");
        if (!watches.has(id)) {
          const w = await watch(id);
          // 子会话刚开、日志还没写的时候也能看：之后的事件经订阅来
          if (w.lastSeq < 0 && !children.get(id)) {
            unwatch(id);
            throw new RpcFailure(NO_SESSION, `no session ${id}`);
          }
        }
        const limit = typeof p.limit === "number" && p.limit > 0 ? Math.min(Math.floor(p.limit), MAX_PAGE) : 100;
        const items = (await replayed(watches.get(id)!, () => readLog(id), true)).r.items();
        return { items: items.slice(-limit).map(withThumbs), more: items.length > limit };
      }
      case "session/unwatch": {
        unwatch(str(p, "session"));
        return {};
      }
      case "session/items": {
        const src = sourceOf(p);
        const limit = typeof p.limit === "number" && p.limit > 0 ? Math.min(Math.floor(p.limit), MAX_PAGE) : 100;
        const before = typeof p.before === "number" ? p.before : Infinity;
        const { r } = await replayed(src.feed, src.history, src.child);
        const items = r.items();
        const details = r.details;
        // system 项没有 seq，按它那次请求的 seq 算
        const older = items.filter((i) => ("seq" in i ? i.seq : i.after) < before);
        const page = older.slice(-limit).map(withThumbs);
        // 子会话的改动算在父会话那一轮里，它自己的 turn 项不带
        const s = src.session;
        return { items: s ? await Promise.all(page.map(async (i) => withWrittenItem(src.feed, s, await withChanges(s, details, i)))) : page, more: older.length > limit };
      }
      case "session/trace": {
        const src = sourceOf(p);
        const feed = src.feed;
        if (!feed.trace) {
          if (feed.traceEarly) throw new RpcFailure(BAD_PARAMS, "session/trace is already being read for this session");
          const early: LogEvent[] = (feed.traceEarly = []);
          try {
            const events = await src.history();
            const t = traceOf(events, userEvent);
            const last = events.at(-1)?.seq ?? -1;
            for (const e of early) if (e.seq > last) t.add(e);
            feed.trace = t;
          } finally {
            feed.traceEarly = undefined;
          }
        }
        const steps = feed.trace.steps;
        return { steps: steps.slice(-MAX_TRACE), more: steps.length > MAX_TRACE };
      }
      case "trace/details": {
        const src = sourceOf(p);
        const id = str(p, "id");
        const found = src.feed.trace?.details(id) ?? traceOf(await src.history(), userEvent).details(id);
        if (found === undefined) throw new RpcFailure(NO_DETAILS, `no step ${id}`);
        return found;
      }
      case "item/details": {
        const src = sourceOf(p);
        const id = str(p, "id");
        // 丢了（或者是恢复之前的）：从日志重新算
        const live = src.feed.items.details(id);
        let found = live ?? (await replayed(src.feed, src.history, src.child)).r.details.details(id);
        // 结果里的图片：原图不记着，从日志重新算这一项
        if (found?.images) found = itemsOf(await src.history(), { cwd, renderers, child: src.child, warn: () => {}, originals: true }).details.details(id) ?? found;
        if (found) found = withThumbs(found);
        // 从日志重新算的完整卡片代替对话项里的，也补上 diff（同 session/items）
        if (!live && found?.card && src.session) found = { ...found, card: await withWritten(src.feed, src.session, id, found.card) };
        if (found === undefined) throw new RpcFailure(NO_DETAILS, `no details for ${id}`);
        return { ...(found.details !== undefined ? { details: clip(found.details) } : {}), ...(found.card ? { card: clipCard(found.card) } : {}) };
      }

      case "turn/diff": {
        const tab = tabOf(p);
        const turn = str(p, "turn");
        if (!undo?.changes || !undo.diff) throw new RpcFailure(NOT_FOUND, "turn/diff needs the jade/undo plugin, which is not enabled");
        const only = p.path === undefined ? undefined : str(p, "path");
        // 标签页的对话项只认识打开之后的轮次：更早的从日志重新算
        let items = tab.items;
        if (!items.turnCalls(turn)) items = (await replayed(tab, () => tab.s.history(), false)).r.details;
        const calls = items.turnCalls(turn);
        const changes = (await changesOf(tab.s, items, turn))?.changes?.filter((f) => only === undefined || f.path === only) ?? [];
        if (!calls || changes.length === 0) throw new RpcFailure(NO_CHANGES, only === undefined ? `turn ${turn} changed no files` : `turn ${turn} did not change ${only}`);
        const ids = calls.map((c) => c.toolUseId);
        const files = [];
        for (const f of changes) {
          const d = await undo.diff(tab.s.id, ids, f.path);
          if (!d) continue;
          if (d.before?.includes("\0") || d.after?.includes("\0")) {
            files.push({ ...f, binary: true });
            continue;
          }
          const patch = unifiedPatch(diffLines(d.before ?? "", d.after ?? ""), Infinity);
          files.push(patch.length > MAX_PATCH ? { ...f, tooLarge: true } : { ...f, patch });
        }
        return { files };
      }

      case "session/submit": {
        const tab = tabOf(p);
        const images = imagesOf(p.images);
        if (typeof p.text !== "string" || (!p.text.trim() && images.length === 0)) throw new RpcFailure(BAD_PARAMS, `"text" must be a non-empty string`);
        if (images.length > 0 && models?.current(tab.s.id)?.vision !== true) throw new RpcFailure(NO_IMAGES, "the current model cannot see images");
        if (tab.s.state.held) throw new RpcFailure(HELD, "the plugins changed since this session was last used; answer session/plugins first");
        try {
          return { as: tab.input.submit(p.text, images) };
        } catch (e) {
          throw new RpcFailure(NO_IMAGES, errorText(e));
        }
      }
      case "session/abort": {
        tabOf(p).input.interrupt();
        return {};
      }
      case "session/unqueue": {
        tabOf(p).input.takeBack();
        return {};
      }
      case "draft/changed": {
        const tab = tabs.get(typeof p.session === "string" ? p.session : "");
        if (tab && typeof p.text === "string") ui.draft(tab.s.id, p.text);
        return undefined;
      }

      case "commands/list":
        // 全部列出：窗口自己有界面的（侧栏的会话、模型选择……）由外壳不显示，哪些有界面只有外壳知道，这个插件不认识别的插件的命令（2026-12-16 改）
        return commands.list();
      case "completions/list":
        return (completions?.list() ?? []).map(({ completion: c }) => ({ trigger: c.trigger, label: c.label, ...(c.hint ? { hint: c.hint } : {}) }));
      case "completions/candidates": {
        const trigger = str(p, "trigger");
        const found = completions?.list().find((c) => c.completion.trigger === trigger);
        if (!found) return [];
        return found.completion.candidates(typeof p.dir === "string" ? p.dir : undefined);
      }
      case "keys/list":
        return keys?.list() ?? [];
      case "keys/run": {
        const spec = str(p, "key");
        const found = keys?.get(spec);
        if (!found) return { found: false };
        Promise.resolve()
          .then(() => found.key.run({ key: spec, signal: opts.signal }))
          .catch((e) => ui.forCaller({}).notify(`plugin ${found.plugin}: ${spec} failed: ${errorText(e)}`, "warning"));
        return { found: true };
      }
      case "job/stop": {
        if (typeof p.job !== "number") throw new RpcFailure(BAD_PARAMS, `"job" must be a number`);
        return { stopped: ui.stopJob(p.job) };
      }
      case "job/output": {
        if (typeof p.job !== "number") throw new RpcFailure(BAD_PARAMS, `"job" must be a number`);
        const output = ui.jobOutput(p.job);
        if (output === undefined) throw new RpcFailure(NO_DETAILS, `no job ${p.job}`);
        return { output };
      }

      // 每个会话用自己的模型：给了 session 时说的是那个会话的，否则是新会话的默认
      case "model/options": {
        if (!models) throw new RpcFailure(NOT_FOUND, "model/options needs the jade/models plugin, which is not enabled");
        const session = p.session === undefined ? undefined : tabOf(p).s.id;
        // 只读本地文件，不取服务的模型列表（list() 要联网，最多等 10 秒，选择器又用不上）
        const [saved, groups] = await Promise.all([models.saved?.().catch(() => []) ?? [], models.catalog?.(session).catch(() => undefined)]);
        const current = models.current(session);
        return { ...(current ? { current: current.model } : {}), saved, ...(groups ? { groups } : {}) };
      }
      // 换成保存过的模型、改它的思考力度：不问人。成为新会话的默认；给了 session 时那个会话也改用它，别的会话不变
      case "model/choose": {
        if (!models?.choose || !models.setEffort) throw new RpcFailure(NOT_FOUND, "model/choose needs a jade/models that can choose models");
        const group = str(p, "group");
        const name = str(p, "name");
        const session = p.session === undefined ? undefined : tabOf(p).s.id;
        if (p.effort !== undefined && p.effort !== null && typeof p.effort !== "string") throw new RpcFailure(BAD_PARAMS, `"effort" must be a string or null`);
        try {
          await models.choose(group, name, session);
          if (p.effort !== undefined) await models.setEffort(group, name, p.effort ?? undefined);
        } catch (e) {
          throw new RpcFailure(MODEL_FAILED, e instanceof Error ? e.message : String(e));
        }
        return {};
      }
      // 设置里的"模型"页（desktop.md 5.3）：保存过的服务，加、改、删，问服务要模型列表；密钥只进不出
      case "model/services": {
        if (!models?.services) throw new RpcFailure(NOT_FOUND, "model/services needs a jade/models that can list its services");
        return { services: await models.services() };
      }
      case "model/save": {
        if (!models?.saveService) throw new RpcFailure(NOT_FOUND, "model/save needs a jade/models that can save services");
        const edit = serviceEdit(p.service);
        try {
          return { id: await models.saveService(edit) };
        } catch (e) {
          throw new RpcFailure(MODEL_FAILED, reason(e));
        }
      }
      case "model/forget": {
        if (!models?.deleteService) throw new RpcFailure(NOT_FOUND, "model/forget needs a jade/models that can delete services");
        try {
          await models.deleteService(str(p, "id"));
        } catch (e) {
          throw new RpcFailure(MODEL_FAILED, reason(e));
        }
        return {};
      }
      case "model/fetch": {
        if (!models?.fetchModelList && !models?.listService) throw new RpcFailure(NOT_FOUND, "model/fetch needs a jade/models that can fetch model lists");
        const { models: _none, ...service } = serviceEdit({ ...(p.service as object), models: [] });
        try {
          if (!models.listService) return { models: await models.fetchModelList!(service) };
          // 名字照旧是 models（旧外壳只认它），服务在列表里写了的上下文窗口、输出上限另放在 limits 里
          const listed = await models.listService(service);
          const limits = Object.fromEntries(listed.filter((m) => m.contextWindow || m.maxTokens).map(({ name, ...limit }) => [name, limit]));
          return { models: listed.map((m) => m.name), ...(Object.keys(limits).length ? { limits } : {}) };
        } catch (e) {
          throw new RpcFailure(MODEL_FAILED, reason(e));
        }
      }
      case "model/use": {
        const tab = tabOf(p);
        if (!commands.get("model")) throw new RpcFailure(NOT_FOUND, "there is no /model command");
        const name = p.name === undefined ? "" : str(p, "name").trim();
        // 和在这个标签页里打 /model 一样：没配过的模型经 ui/select、ui/input 问服务和密钥
        tab.input.submit(name ? `/model ${name}` : "/model");
        return {};
      }
      // 权限模式也是整个进程共用的（jade/modes 记在 approval@1 上）
      case "mode/list": {
        if (!modes) throw new RpcFailure(NOT_FOUND, "mode/list needs the jade/modes plugin, which is not enabled");
        return { current: modes.current(), modes: modes.list() };
      }
      case "mode/set": {
        if (!modes) throw new RpcFailure(NOT_FOUND, "mode/set needs the jade/modes plugin, which is not enabled");
        const mode = str(p, "mode");
        if (!modes.list().some((m) => m.name === mode)) throw new RpcFailure(BAD_PARAMS, `unknown mode ${mode}`);
        modes.set(mode);
        return {};
      }
      // 定时任务（窗口的定时任务页）：全部目录的，和 /schedule 是同一份存储
      case "schedule/list":
      case "schedule/create":
      case "schedule/edit":
      case "schedule/preview":
      case "schedule/message":
        return schedule(method, p);
      default:
        throw new RpcFailure(NOT_FOUND, `unknown method ${method}`);
    }
  }

  // 默认模型（不带 session）和每个打开的会话用的模型（带 session）：哪个变了都一起发，外壳照着换
  const offModel = models?.subscribe?.(() => {
    const c = models.current();
    rpc.notify("model", c ? { model: modelInfo(c) } : {});
    for (const id of tabs.keys()) {
      const m = models.current(id);
      rpc.notify("model", { session: id, ...(m ? { model: modelInfo(m) } : {}) });
    }
  });
  const offMode = modes?.subscribe((mode) => rpc.notify("mode", { mode }));
  // 会话进了索引、改了名、模型起了名：外壳重新取侧栏的列表
  const offIndex = index?.subscribe?.((id) => rpc.notify("sessions/changed", { session: id }));

  let interrupted = false;
  const ended = new Promise<void>((resolve) => {
    stdin.setEncoding("utf8");
    stdin.on("data", (d: string | Buffer) => rpc.feed(typeof d === "string" ? d : d.toString("utf8")));
    stdin.on("end", () => resolve());
    stdin.on("close", () => resolve());
    stdin.on("error", () => resolve());
    opts.signal.addEventListener(
      "abort",
      () => {
        interrupted = true;
        resolve();
      },
      { once: true },
    );
  });
  try {
    await ended;
    // stdin 关了：发来的请求先做完、回复出去（被中断时不等）
    while (!interrupted && pending.size > 0) await Promise.allSettled([...pending]);
    rpc.close(new Error("the desktop app closed the connection"));
    ui.detach();
    offModel?.();
    offMode?.();
    offIndex?.();
    children.onOpen = children.onClose = undefined;
    for (const id of [...watches.keys()]) unwatch(id);
    for (const tab of [...tabs.values()]) await closeTab(tab).catch(() => {});
  } finally {
    console.log = saved.log;
    console.info = saved.info;
  }
  return interrupted ? 130 : 0;
}

/** 展开的内容最多 MAX_DETAILS 个字符：只截字符串，带样式的片段截到总长 */
function clip(t: Text): Text {
  let left = MAX_DETAILS;
  let cut = false;
  const walk = (x: Text): Text => {
    if (cut) return "";
    if (typeof x === "string") {
      if (x.length <= left) {
        left -= x.length;
        return x;
      }
      cut = true;
      return x.slice(0, left);
    }
    if (Array.isArray(x)) return (x as readonly Text[]).map(walk);
    const span = x as { text: string; style: never };
    const text = walk(String(span.text ?? "")) as string;
    return { ...span, text };
  };
  const out = walk(t);
  return cut ? [out, { text: `\n… cut at ${MAX_DETAILS} characters`, style: "dim" }] : out;
}

/** 完整的卡片里的长文字（代码、diff、命令输出、markdown）合起来最多 MAX_DETAILS 个字符；图片不截 */
function clipCard(card: CardBlock[]): CardBlock[] {
  let left = MAX_DETAILS;
  const note = `\n… cut at ${MAX_DETAILS} characters`;
  return card.map((b) => {
    if (b.type === "text") return { ...b, text: clip(b.text) };
    const field = b.type === "diff" ? "patch" : b.type === "terminal" ? "output" : b.type === "code" || b.type === "markdown" ? "text" : undefined;
    if (!field) return b;
    const s = String((b as Record<string, unknown>)[field] ?? "");
    const kept = s.slice(0, Math.max(0, left));
    left -= kept.length;
    return { ...b, [field]: kept.length < s.length ? kept + note : kept };
  });
}

/** 当前分支；不在仓库里或没有 git 时 undefined */
function gitBranch(cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeout: 2000, windowsHide: true }, (err, out) => resolve(err ? undefined : out.trim() || undefined));
  });
}
