// jade --desktop 的前端：stdin/stdout 上一行一条 JSON-RPC，对面是桌面版的外壳。协议见 docs/design/desktop.md。
// 会话用核心的 sessions.start 开，彼此并存，没有"当前会话"（同 --serve）。每个会话一个 commands@1.input（和终端界面同一份输入处理），
// 对话由 Items 换成对话项发给外壳。
//
// 外壳的一个标签页对应这里的一个 Tab：/clear、/resume、/rewind 在标签页里换会话，Tab 跟着换，外壳收到 session/replaced。

import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { format } from "node:util";
import type { LogEvent, RuntimeNotice, UserInput } from "uncarved";
import { errorText, type Frontend, type HistoryOptions, type Jade, type OpenOptions, type Session, type SessionManager, type StartedSession, type Text } from "@uncarved/jade-api";
import { Rpc, RpcFailure } from "@uncarved/jade-api/rpc";
import type { Commands, ImageInput, Input } from "../commands/types.ts";
import type { Completions } from "../completions/types.ts";
import type { Keys } from "../keys/types.ts";
import type { Models } from "../models/types.ts";
import type { CardBlock, FileChange, Renderers } from "../renderers/types.ts";
import type { SessionIndex } from "../sessions/types.ts";
import { sweepUploads, uploadLogs, uploadsOf } from "./uploads.ts";
import type { Undo } from "../undo/types.ts";
import type { Withdraw } from "../withdraw/types.ts";
import { clean, fitCard, hasText, type Item, Items, type ItemsOptions, itemsOf, MAX_DETAILS, type Replayed, replayOf, warmThumbs, withOriginals, withThumbs } from "./items.ts";
import type { Children } from "./children.ts";
import { LiveReply } from "./live.ts";
import { digest, isMethod, type Method, type Notification } from "./protocol.ts";
import type { DesktopUI } from "./ui.ts";

/** 3：协议冻住，模型/模式/用量/更新/方块图/轨迹/diff 审阅全部迁入插件（走 plugin/call 与 plugin/event） */
export const PROTOCOL = 4;

/** 错误码（desktop.md 第 8 节） */
export const NOT_FOUND = -32601;
export const BAD_PARAMS = -32602;
export const NOT_INITIALIZED = -32002;
export const NO_SESSION = 1001;
export const HELD = 1002;
export const NO_DETAILS = 1003;
export const NO_IMAGES = 1004;
// 1005（NO_CHANGES）原来是 turn/diff 的"这一轮没改文件"，turn/diff 搬进 jade/undo 后不再用；号码不再分给别的
/** plugin/call 被插件拒绝或失败：message 是原因 */
export const PLUGIN_FAILED = 1007;

/** 流式输出攒这么久发一次 */
const DELTA_FLUSH_MS = 30;
/** session/items 一页最多这么多项 */
const MAX_PAGE = 500;
/** 一个会话最多记着这么多次写文件的 diff（Feed.written），最久没用的先丢 */
const MAX_WRITTEN = 500;
/** workspaces/list 默认每个目录给这么多个会话 */
const WORKSPACE_SESSIONS = 30;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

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
  commands: Commands;
  renderers: Renderers;
  /** 取的时候再取：jade/models 可选地要 ui@1（desktop 提供），desktop 的 process() 里还拿不到 */
  models?: () => Models | undefined;
  completions?: Completions;
  keys?: Keys;
  index?: SessionIndex;
  withdraw?: Withdraw;
  /** 取的时候再取，desktop 的 process() 里还拿不到 */
  undo?: () => Undo | undefined;
  /** 每个插件的状态、服务提供者列表和 plugin/call（jade@1） */
  jade?: Jade;
}

/** 一个会话发给外壳的对话：标签页里的会话，或者被 session/watch 的子会话 */
interface Feed {
  readonly id: string;
  items: Items;
  /** 正在生成的回复；攒着的由 timer 发出去 */
  live: LiveReply;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** 最后一个日志事件的 seq：命令的输出（print）记着它，外壳据此放在对的位置 */
  lastSeq: number;
  /** 从日志算出的对话项（replayed），记着算到了哪个 seq；之后的事件到了接着算（notice），翻页、取展开内容不再读日志重放 */
  replay?: Replay;
  /** 工具调用写文件的 diff 块（withWritten），按 toolUseId；没写文件的是 undefined */
  written?: Map<string, Promise<CardBlock | undefined>>;
}

type TurnChanges = Promise<{ changes?: FileChange[]; untracked?: true } | undefined>;

interface Replay {
  seq: number;
  r: Replayed;
}

/** 外壳的一个标签页：里面的会话会因为 /clear、/resume 换掉 */
interface Tab extends Feed {
  s: StartedSession;
  input: Input;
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

export function desktopFrontend(services: DesktopServices): Frontend {
  return { run: (opts) => run(services, opts) };
}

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
  const models = services.models?.();
  const undo = services.undo?.();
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
      // 协议冻结在 protocol.ts 的表上：不在表里的一律没有这个方法
      if (!isMethod(method)) throw new RpcFailure(NOT_FOUND, `unknown method ${method}`);
      if (method !== "initialize" && !initialized) throw new RpcFailure(NOT_INITIALIZED, "send initialize first");
      const p = handle(method, obj(params), signal);
      pending.add(p);
      void p.catch(() => {}).finally(() => pending.delete(p));
      return p;
    },
    { cancelled: "cancelled by the desktop app" },
  );
  /** 发通知：只收 protocol.ts 里的名字 */
  const notify = (method: Notification, params: unknown) => rpc.notify(method, params);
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
    for (const n of feed.live.take()) notify("delta", { session: feed.id, ...n });
  };

  // since：正在跑的这一轮从什么时候开始（外壳显示已经跑了多久）；刚提交、日志里还没有这一轮时没有，外壳从收到 busy 时算
  const phase = (tab: Tab) => {
    const since = tab.busy ? tab.items.turnStart : undefined;
    notify("session/phase", { session: tab.s.id, ...(tab.busy ? { busy: tab.busy } : {}), ...(since !== undefined ? { since } : {}), queued: [...tab.queued] });
  };

  const print = (tab: Tab, text: Text, details?: Text) => {
    const id = `p${++tab.printed}`;
    const more = tab.items.keep(id, details);
    const item: Item = { kind: "print", id, after: tab.lastSeq, text: clean(text), ...(more ? { more } : {}) };
    notify("item/add", { session: tab.s.id, item });
  };

  /** 正在生成的那一段的调用行：参数不全时插件的显示方式可能出错，这时只写名字 */
  const liveReply = (items: () => Items) => new LiveReply((name, input) => items().callPreview(name, input));

  /** 对话项发给外壳 */
  const send = (feed: Feed, op: "add" | "update", item: Item) => {
    notify(op === "add" ? "item/add" : "item/update", { session: feed.id, item });
  };

  // ---------- 本轮改动（desktop.md 5.5） ----------

  /** 算过的本轮改动：会话 → turn 项的 id → 改了的文件，命令改的有没有算进去。会话离开标签页时去掉 */
  const turnChanges = new Map<string, Map<string, TurnChanges>>();

  /** 一轮的改动（items 是认识这一轮的那份对话项）；没有 undo@1 或这一轮没有工具调用时 undefined */
  const changesOf = (s: Session, items: Items, turnId: string) => {
    const calls = items.turnCalls(turnId);
    if (!undo?.changes || !calls?.length) return undefined;
    // 会话已经不在标签页里了（算到一半关掉的）：算，但不记
    const known = tabs.has(s.id) ? (turnChanges.get(s.id) ?? new Map<string, TurnChanges>()) : undefined;
    let found = known?.get(turnId);
    if (!found) {
      found = undo
        .changes(s.id, calls.map((c) => c.toolUseId))
        .then(({ files, snapshot }) => {
          // 没有工作区快照时命令改的文件算不出来：卡片上注明（同 /undo）
          const untracked = !snapshot && calls.some((c) => s.tool(c.name)?.meta?.shell !== undefined);
          return { ...(files.length ? { changes: files } : {}), ...(untracked ? { untracked: true as const } : {}) };
        })
        .catch(() => undefined);
      if (known) turnChanges.set(s.id, known.set(turnId, found));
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
    if (!undo?.written || !undo.patch || card?.some((b) => b.type === "diff")) return card;
    // 每页的每个工具项都要查一次：记着，往上翻、再翻回来不再读快照、算 diff（执行完的调用写了什么不会再变）
    const written = (feed.written ??= new Map());
    let block = written.get(toolUseId);
    if (!block) {
      block = undo
        .written(s.id, toolUseId)
        .then((w): CardBlock | undefined => {
          if (!w || w.before?.includes("\0") || w.after?.includes("\0")) return undefined;
          const { added, removed, patch } = undo.patch!(w.before ?? "", w.after ?? "");
          return { type: "diff", path: w.path, added, removed, patch };
        })
        .catch(() => undefined);
    } else written.delete(toolUseId);
    written.set(toolUseId, block);
    while (written.size > MAX_WRITTEN) written.delete(written.keys().next().value!);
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
            if (t.closed || t.s !== s) return;
            // 一轮刚结束就退出（stdin 结束、换会话）：作用域已关闭，再用 undo 会抛 StaleContext，这时不用补了
            withChanges(s, items, item).then(
              (next) => {
                if (next !== item && t.s === s && !t.closed) send(t, "update", next);
              },
              () => {},
            );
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
        else {
          // 完整的回复到了：以它为准，攒着的增量不要了
          clearTimeout(feed.timer);
          feed.timer = undefined;
          feed.live.end();
        }
        // 中断、出错的一轮没有完整的回复：写了一半的不接到下一轮上
        if (n.event.type === "turn.ended") feed.live.end();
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
        return;
      case "delta": {
        const d = n.delta;
        if (d.kind === "reset") {
          flush(feed);
          feed.live.end();
          notify("delta", { session: feed.id, kind: "reset" });
          return;
        }
        for (const x of feed.live.push(d)) notify("delta", { session: feed.id, ...x });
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

  const listen = (tab: Tab) =>
    tab.s.subscribe((n: RuntimeNotice) => {
      notice(tab, n, (text) => print(tab, text));
      // 插件在输入空闲时发起的一轮（后台命令结束了接着做、到期的定时任务）：input 不管它，忙不忙从事件知道。
      // 不说的话界面显示空闲，没有页面开着时 jade --web 还会把会话关掉
      if (n.type !== "event" || tab.input.running) return;
      const busy = n.event.type === "model.requested" ? "Working" : n.event.type === "turn.ended" ? undefined : tab.busy;
      if (busy === tab.busy) return;
      tab.busy = busy;
      phase(tab);
    });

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
    if (hasText(line)) notify("progress", { session: feed.id, toolUseId, line: clean(line) });
  };

  // ---------- 子 Agent 的对话（session/watch） ----------

  const readLog = opts.sessions.history?.bind(opts.sessions);

  /** 开着的会话（标签页）或被 watch 的子会话的对话项 */
  const feedOf = (id: string): Feed | undefined => tabs.get(id) ?? watches.get(id);

  /** 子会话开了：父会话里开它的那次调用带上 child */
  children.onOpen = (id, child) => {
    const feed = feedOf(child.parent);
    feed?.items.linkChild(child.eventId, id);
    feed?.replay?.r.details.linkChild(child.eventId, id);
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
      live: liveReply(() => w.items),
      timer: undefined,
      lastSeq: -1,
      off: () => {},
    };
    const early: RuntimeNotice[] = [];
    w.off = live ? live.subscribe((n) => (ready ? notice(w, n) : early.push(n))) : () => {};
    watches.set(id, w);
    try {
      const events = await readLog!(id, undefined, undefined, { media: false });
      for (const e of events) {
        w.items.event(e);
        w.lastSeq = e.seq;
      }
      // 第一页（session/watch）也从这一份算，不再读一遍日志
      if (events.length) w.replay = replayOfLog(id, events, w.lastSeq, true);
    } catch (e) {
      w.off();
      // 读日志时可能已经不看了、又重新看：不去掉后来的那个
      if (watches.get(id) === w) watches.delete(id);
      throw e;
    }
    // 之后的是正在发生的：调用 renderer.before（例如按执行前的文件算 diff）
    options.live = true;
    ready = true;
    for (const n of early) if (n.type !== "event" || n.event.seq > w.lastSeq) notice(w, n);
    return w;
  };

  const replayOfLog = (id: string, events: LogEvent[], seq: number, child: boolean): Replay => {
    const r = replayOf(events, { cwd, renderers, child, warn: () => {} });
    // 还在跑的子会话日志里没有（tool.completed 才记），不补上的话重新连上的界面点不开它
    for (const [sub, c] of children.of(id)) r.details.linkChild(c.eventId, sub);
    return { seq, r };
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
    const r = replayOfLog(feed.id, events, events.at(-1)?.seq ?? before, child);
    // 读完日志、回到这里之前又到了事件：它们已经过了 notice，没算进来。不记，下次重算
    if (r.seq >= feed.lastSeq) feed.replay = r;
    return r;
  };

  /** 日志里的一条事件，连同图片 */
  const eventAt = async (id: string, seq: number) => (await readLog?.(id, seq, seq))?.find((e) => e.seq === seq);

  /**
   * 一页对话项：pick 从全部的项里挑。页里没解码过的图先在 worker 里解好；等的时候又来了事件，所以解完再挑一次，
   * 发出去的不比已经发了的通知旧
   */
  const pageOf = async (feed: Feed, history: () => Promise<LogEvent[]>, child: boolean, pick: (all: Item[]) => Item[]) => {
    const warmed = await warmThumbs(pick((await replayed(feed, history, child)).r.items()), (seq) => eventAt(feed.id, seq));
    const { r } = await replayed(feed, history, child);
    const all = r.items();
    return { items: pick(all).map((i) => withThumbs(i, warmed)), all, details: r.details };
  };

  /**
   * 外壳重连时带着它已有的项的摘要（known：id → digest）：没变的只回 { id, same: true }。比的是内容，
   * 不管它的那份是什么时候、从哪个 jade 进程来的，都不会留下旧的
   */
  const unsent = (items: Item[], known: unknown): (Item | { id: string; same: true })[] => {
    const have = obj(known);
    return items.map((i) => (typeof have[i.id] === "string" && have[i.id] === digest(i) ? { id: i.id, same: true } : i));
  };

  /** session/items、item/details 的会话：开着的标签页，或者被 watch 的子会话 */
  const sourceOf = (p: Record<string, unknown>): { feed: Feed; history: (options?: HistoryOptions) => Promise<LogEvent[]>; child: boolean; session?: Session } => {
    const id = str(p, "session");
    const tab = tabs.get(id);
    if (tab) return { feed: tab, history: (o = { media: false }) => tab.s.history(o), child: false, session: tab.s };
    const w = watches.get(id);
    if (w && readLog) return { feed: w, history: (o = { media: false }) => readLog(id, undefined, undefined, o), child: true };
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
      t.live.end();
      t.off();
      tabs.delete(prev.id);
      turnChanges.delete(prev.id);
      ui.forget(prev.id);
      t.s = next;
      t.items = newItems(tab);
      t.lastSeq = next.state.lastSeq;
      t.replay = undefined;
      t.written = undefined;
      t.off = listen(t);
      tabs.set(next.id, t);
      notify("session/replaced", { session: prev.id, next: described });
      // 换下来的会话离开（仍可恢复）；它正在跑的命令就是换会话的这条，不等
      void prev.close().catch(() => {});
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
    return {
      session: s.id,
      ...(title ? { title } : {}),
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
    turnChanges.delete(id);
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
      input: undefined as unknown as Input,
      off: () => {},
      busy: undefined,
      queued: [],
      live: liveReply(() => tab.items),
      timer: undefined,
      printed: 0,
      lastSeq: s.state.lastSeq,
      closed: false,
    };
    tab.input = inputOf(commands)({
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
        progress: (text) => notify("command/progress", { session: tab.s.id, ...(text !== undefined ? { text: clean(text) } : {}) }),
        draft: {
          text: () => ui.draftText(tab.s.id),
          set: (text) => {
            ui.draft(tab.s.id, text);
            notify("draft/set", { session: tab.s.id, text });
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
        void closeTab(t).then(() => notify("session/closed", { session: t.s.id }));
      },
    });
    tab.off = listen(tab);
    tabs.set(s.id, tab);
    return tab;
  };

  /**
   * ui@1.startSession：插件在后台开一个会话，或者接着用 resume 那个（到点的定时任务）。没有页面开它，用 session/started 告诉 jade --web 有这个会话：
   * 它据此知道 jade 在忙、审批在等人，用户点开时接上（webui/hub.ts）。没人看的会话跑完由它关掉
   */
  let starting: Promise<unknown> = Promise.resolve();
  /** 页面正在恢复的会话（session/open）：后台要接着用同一个时等它开好，不然撞上"已经开着" */
  const resuming = new Map<string, Promise<unknown>>();
  /**
   * 日志已经不在了（删掉、过期清理了）。读不了的不算：history 读不了时也给空的，分不出来，所以看日志的列表。
   * 存储列不出来时当成还在：宁可下次再试，也不把任务换到别的会话
   */
  const gone = async (id: string) => {
    const logs = await services.jade?.logs?.().catch(() => undefined);
    return logs !== undefined && !logs.some((l) => l.session.toLowerCase() === id.toLowerCase());
  };
  const HELD_TASK = "its session has to be opened first: plugins changed and need your approval";
  const startInBackground = async (input: UserInput, onEnd: () => void, resume?: string): Promise<string> => {
    // 一个一个地开：攒通知（ui.hold）一次只管一个
    const opening = starting.then(async () => {
      if (resume !== undefined) await resuming.get(resume);
      const open = resume !== undefined ? tabs.get(resume) : undefined;
      if (open) {
        // 停着等用户答复插件的变化：现在发会被拒绝
        if (open.s.state.held) throw new Error(HELD_TASK);
        return { tab: open, was: "open" as const };
      }
      const release = ui.hold((id) => tabs.has(id));
      try {
        let o: OpenOptions = resume !== undefined ? { resume } : {};
        const t = await openTab(o).catch(async (e: unknown) => {
          if (resume === undefined || !(await gone(resume))) throw e;
          return openTab((o = {}));
        });
        if (t.s.state.held) {
          await closeTab(t);
          // 外壳没听说过这个会话：攒着的（连同关闭时发的）不放出去，不然它会当成一个新会话
          ui.forget(t.s.id);
          throw new Error(HELD_TASK);
        }
        notify("session/started", await describe(t.s, o));
        return { tab: t, was: o.resume !== undefined ? ("closed" as const) : ("new" as const) };
      } finally {
        release();
      }
    });
    starting = opening.catch(() => {});
    const { tab, was } = await opening;
    const deliver = async () => {
      await tab.s.send(input);
      await tab.s.idle();
    };
    let work: Promise<void>;
    // 正在跑：内核排在这一轮之后。空闲着的和新开的一样占住输入：马上就算在忙，hub 不会在请求模型之前把它当空闲的关掉
    if (was === "open" && tab.input.running) work = tab.input.guard(deliver);
    else {
      tab.busy = "Working";
      phase(tab);
      work = tab.input.occupy(async () => {
        // 上次没做完的先做完，和用户自己恢复它一样
        if (was === "closed") await tab.input.guard(() => tab.s.recover());
        await tab.input.guard(deliver);
      });
    }
    void work
      .catch(() => {})
      .then(onEnd)
      // 叫它的插件已经关了（jade 正在退出）
      .catch(() => {});
    return tab.s.id;
  };

  /** plugin/subscribe 订的事件："插件\0服务" → 取消订阅 */
  const pluginSubs = new Map<string, { off?: () => void; cancelled?: boolean; ready?: Promise<void> }>();

  async function handle(method: Method, p: Record<string, unknown>, _signal: AbortSignal): Promise<unknown> {
    switch (method) {
      case "initialize": {
        if (initialized) throw new RpcFailure(BAD_PARAMS, "already initialized");
        initialized = true;
        // features：外壳认识的可选请求（现在只有 ui/ask）。旧外壳不发，jade 照旧只用 ui/select、ui/input
        ui.attach(rpc, Array.isArray(p.features) ? p.features.filter((f): f is string => typeof f === "string") : []);
        ui.starter = startInBackground;
        const branch = gitBranch(cwd);
        const callablePlugins = new Set(
          (services.jade?.plugins() ?? [])
            .filter((x) => x.state === "active" && typeof x.id === "string" && (x.layer === "bundled" || x.layer === "user"))
            .map((x) => x.id!),
        );
        const providers = Object.fromEntries(
          (services.jade?.services() ?? [])
            .filter((s) => s.provider !== "jade" && (callablePlugins.size === 0 || callablePlugins.has(s.provider)))
            .map((s) => [s.service, s.provider]),
        );
        return {
          protocol: PROTOCOL,
          jade: VERSION,
          cwd,
          home,
          ...(branch ? { branch } : {}),
          ...(Object.keys(providers).length ? { providers } : {}),
          services: {
            sessions: index !== undefined,
            steer: true,
            withdraw: withdraw !== undefined,
            completions: completions !== undefined,
            keys: keys !== undefined,
            undo: undo?.changes !== undefined && undo?.diff !== undefined && undo?.patch !== undefined,
            delete: opts.sessions.delete !== undefined && opts.sessions.canDelete?.() !== false,
            rename: index?.rename !== undefined,
            models: models?.saveService !== undefined,
            plugins: providers["settings@1"] !== undefined,
            pluginCall: services.jade?.call !== undefined,
            pluginEvents: services.jade?.subscribe !== undefined,
          },
        };
      }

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
      // 删掉会话（侧栏）：日志连同子 Agent 的会话，删了恢复不了。开着的（这个 jade 的标签页里、别的 jade 里）不删，外壳先关掉自己开着的
      case "session/delete": {
        if (!opts.sessions.delete || opts.sessions.canDelete?.() === false) throw new RpcFailure(NOT_FOUND, "this jade cannot delete sessions");
        const ids = p.sessions;
        if (!Array.isArray(ids) || !ids.every((x) => typeof x === "string" && x)) throw new RpcFailure(BAD_PARAMS, '"sessions" must be a list of session ids');
        // 传上来的文件跟着对话删（uploads.ts）；看不了、删不掉只是多留着，不影响删对话
        const logs = uploadLogs(services.jade);
        const uploads = logs && (await uploadsOf(logs, ids as string[]).catch(() => undefined));
        const deleted = new Set((await opts.sessions.delete(ids as string[])).map((x) => x.toLowerCase()));
        if (logs && uploads && deleted.size) void sweepUploads(home, logs, uploads).catch((e: unknown) => process.stderr.write(`jade: cleaning up uploaded files failed: ${e instanceof Error ? e.message : String(e)}\n`));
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
        // 插件正在后台恢复它（startInBackground）：等它开好，接上
        for (let last: unknown; last !== starting; ) await (last = starting);
        const already = o.resume !== undefined ? tabs.get(o.resume) : undefined;
        if (already) return describe(already.s, o);
        const opening = openTab(o);
        if (o.resume !== undefined) {
          const id = o.resume;
          const settled = opening.then(() => {}, () => {}).then(() => void (resuming.get(id) === settled && resuming.delete(id)));
          resuming.set(id, settled);
        }
        const tab = await opening;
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
        let w = watches.get(id);
        if (!w) {
          w = await watch(id);
          // 子会话刚开、日志还没写的时候也能看：之后的事件经订阅来
          if (w.lastSeq < 0 && !children.get(id)) {
            unwatch(id);
            throw new RpcFailure(NO_SESSION, `no session ${id}`);
          }
        }
        const limit = typeof p.limit === "number" && p.limit > 0 ? Math.min(Math.floor(p.limit), MAX_PAGE) : 100;
        const { items, all } = await pageOf(w, () => readLog(id, undefined, undefined, { media: false }), true, (x) => x.slice(-limit));
        return { items: unsent(items, p.known), more: all.length > limit };
      }
      case "session/unwatch": {
        unwatch(str(p, "session"));
        return {};
      }
      case "session/items": {
        const src = sourceOf(p);
        const limit = typeof p.limit === "number" && p.limit > 0 ? Math.min(Math.floor(p.limit), MAX_PAGE) : 100;
        const before = typeof p.before === "number" ? p.before : Infinity;
        // system 项没有 seq，按它那次请求的 seq 算
        const older = (x: Item[]) => x.filter((i) => ("seq" in i ? i.seq : i.after) < before);
        const { items: page, all, details } = await pageOf(src.feed, src.history, src.child, (x) => older(x).slice(-limit));
        // 子会话的改动算在父会话那一轮里，它自己的 turn 项不带
        const s = src.session;
        const items = s ? await Promise.all(page.map(async (i) => withWrittenItem(src.feed, s, await withChanges(s, details, i)))) : page;
        return { items: unsent(items, p.known), more: older(all).length > limit };
      }
      case "item/details": {
        const src = sourceOf(p);
        const id = str(p, "id");
        // 丢了（或者是恢复之前的）：从日志重新算
        const live = src.feed.items.details(id);
        let found = live ?? (await replayed(src.feed, src.history, src.child)).r.details.details(id);
        // 结果里的图片：原图不记着，从日志里取
        if (found?.images !== undefined) {
          // 只读那一条事件；读不到、对不上时才读整份日志重算
          const at = found.images;
          const one = readLog ? withOriginals(id, found, await readLog(src.feed.id, at, at)) : undefined;
          const events = one ? [] : await src.history({ media: true });
          found = one ?? withOriginals(id, found, events) ?? itemsOf(events, { cwd, renderers, child: src.child, warn: () => {}, originals: true }).details.details(id) ?? found;
        }
        if (found) found = withThumbs(found, await warmThumbs([found], (seq) => eventAt(src.feed.id, seq)));
        // 从日志重新算的完整卡片代替对话项里的，也补上 diff（同 session/items）
        if (!live && found?.card && src.session) found = { ...found, card: await withWritten(src.feed, src.session, id, found.card) };
        if (found === undefined) throw new RpcFailure(NO_DETAILS, `no details for ${id}`);
        return { ...(found.details !== undefined ? { details: clip(found.details) } : {}), ...(found.card ? { card: clipCard(found.card) } : {}) };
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

      // 插件的浏览器一半调用自己提供的服务（docs/design/web.md 6.3）：经核心 jade@1.call 过膜调用，只放行这个插件自己的 provides
      case "plugin/call": {
        if (!services.jade?.call) throw new RpcFailure(NOT_FOUND, "plugin/call is not supported by this jade");
        const plugin = str(p, "plugin");
        const service = str(p, "service");
        const fn = str(p, "method");
        if (p.args !== undefined && !Array.isArray(p.args)) throw new RpcFailure(BAD_PARAMS, '"args" must be an array');
        // 哪些方法能调由目标插件 plugin.json 的 exposes 决定，宿主（jade@1.call）检查
        const args = (p.args as unknown[] | undefined) ?? [];
        try {
          const result = await services.jade.call(plugin, service, fn, args);
          const payload = result === undefined ? {} : { result };
          try {
            JSON.stringify(payload);
          } catch {
            throw new RpcFailure(PLUGIN_FAILED, `${service}.${fn} returned a non-JSON-serializable value`);
          }
          return payload;
        } catch (e) {
          if (e instanceof RpcFailure) throw e;
          const causeName = e instanceof Error && e.cause instanceof Error ? e.cause.name : undefined;
          const errName = e instanceof Error ? e.name : undefined;
          const code = errName === "ServiceUnavailable" || errName === "PluginCallNotFound" || causeName === "PluginCallNotFound" ? NOT_FOUND : PLUGIN_FAILED;
          throw new RpcFailure(code, reason(e));
        }
      }
      // 插件的浏览器一半订阅自己服务推送的事件（decoupling.md 4.2）：之后每个事件是一条 plugin/event 通知。同一个 plugin、service 只订一次
      case "plugin/subscribe": {
        if (!services.jade?.subscribe) throw new RpcFailure(NOT_FOUND, "plugin/subscribe is not supported by this jade");
        const plugin = str(p, "plugin");
        const service = str(p, "service");
        const key = `${plugin}\0${service}`;
        const existing = pluginSubs.get(key);
        if (existing) {
          if (existing.ready) await existing.ready;
          return {};
        }
        const pending: { off?: () => void; cancelled?: boolean; ready?: Promise<void> } = {};
        const ready = (async () => {
          try {
            const off = await services.jade!.subscribe!(plugin, service, (data) => {
              if (pending.cancelled) return;
              let payload: Record<string, unknown> = { plugin, service };
              if (data !== undefined) {
                try {
                  JSON.stringify(data);
                  payload = { ...payload, data };
                } catch {
                  // 送不过去的数据只说"有事件"，浏览器一半自己再来取
                }
              }
              notify("plugin/event", payload);
            });
            if (pending.cancelled) {
              try {
                off();
              } catch {}
            } else pending.off = off;
          } catch (e) {
            if (pluginSubs.get(key) === pending) pluginSubs.delete(key);
            const causeName = e instanceof Error && e.cause instanceof Error ? e.cause.name : undefined;
            const errName = e instanceof Error ? e.name : undefined;
            const code = errName === "ServiceUnavailable" || errName === "PluginCallNotFound" || causeName === "PluginCallNotFound" ? NOT_FOUND : PLUGIN_FAILED;
            throw new RpcFailure(code, reason(e));
          } finally {
            pending.ready = undefined;
          }
        })();
        pending.ready = ready;
        pluginSubs.set(key, pending);
        await ready;
        return {};
      }
      case "plugin/unsubscribe": {
        const key = `${str(p, "plugin")}\0${str(p, "service")}`;
        const sub = pluginSubs.get(key);
        pluginSubs.delete(key);
        if (sub) {
          sub.cancelled = true;
          try {
            sub.off?.();
          } catch {}
        }
        return {};
      }
      default:
        throw new RpcFailure(NOT_FOUND, `unknown method ${method}`);
    }
  }

  // 会话进了索引、改了名、模型起了名：外壳重新取侧栏的列表
  const offIndex = index?.subscribe?.((id) => notify("sessions/changed", { session: id }));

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
    ui.starter = undefined;
    ui.detach();
    try {
      offIndex?.();
    } catch {}
    for (const sub of pluginSubs.values()) {
      sub.cancelled = true;
      try {
        sub.off?.();
      } catch {}
    }
    pluginSubs.clear();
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

/** HEAD 文件的内容：ref 指出分支，否则是分离 HEAD 的提交 */
function headBranch(head: string): string | undefined {
  const line = head.split(/\r?\n/, 1)[0]!.trim();
  if (!line) return undefined;
  if (!line.startsWith("ref:")) return "HEAD";
  const ref = line.slice(4).trim();
  if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length) || undefined;
  return ref.replace(/^refs\//, "") || undefined;
}

/** 当前分支；不在仓库里时 undefined。直接读 .git/HEAD，省去启动 git 子进程的约 30 ms */
function gitBranch(cwd: string): string | undefined {
  const envGitDir = process.env.GIT_DIR;
  if (envGitDir) {
    try {
      return headBranch(readFileSync(path.resolve(cwd, envGitDir, "HEAD"), "utf8"));
    } catch {
      return undefined;
    }
  }
  let dir = path.resolve(cwd);
  for (;;) {
    const dotGit = path.join(dir, ".git");
    let st;
    try {
      st = statSync(dotGit);
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
      continue;
    }
    try {
      if (st.isDirectory()) return headBranch(readFileSync(path.join(dotGit, "HEAD"), "utf8"));
      if (!st.isFile()) return undefined;
      // worktree、子模块：.git 是文件，第一行写 gitdir: <目录>
      const line = readFileSync(dotGit, "utf8").split(/\r?\n/, 1)[0]!.trim();
      if (!line.startsWith("gitdir:")) return undefined;
      const gitDir = path.resolve(dir, line.slice("gitdir:".length).trim());
      return headBranch(readFileSync(path.join(gitDir, "HEAD"), "utf8"));
    } catch {
      return undefined;
    }
  }
}

/** 输入处理在 commands@1 里（jade/commands）；旧的提供者没有时前端起不来 */
function inputOf(commands: Commands): NonNullable<Commands["input"]> {
  if (typeof commands.input !== "function") throw new Error("the commands@1 provider has no input(); update it");
  return commands.input.bind(commands);
}
