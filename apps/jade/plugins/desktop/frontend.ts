// jade --desktop 的前端：stdin/stdout 上一行一条 JSON-RPC，对面是桌面版的外壳。协议见 docs/design/desktop.md。
// 会话用核心的 sessions.start 开，彼此并存，没有"当前会话"（同 --serve）。每个会话一个 InputController（和终端界面同一份输入处理），
// 对话由 Items 换成对话项发给外壳。
//
// 外壳的一个标签页对应这里的一个 Tab：/clear、/resume、/rewind 在标签页里换会话，Tab 跟着换，外壳收到 session/replaced。

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { format } from "node:util";
import type { LogEvent, RuntimeNotice } from "uncarved";
import type { Frontend, OpenOptions, Session, SessionManager, StartedSession, Text } from "@uncarved/jade-api";
import { errorText, type ImageInput, InputController } from "@uncarved/jade-api/frontend";
import { Rpc, RpcFailure } from "@uncarved/jade-api/rpc";
import type { CardBlock, Commands, Completions, Keys, Models, Modes, Renderers, SessionIndex, Steer, Withdraw } from "@uncarved/jade-api/services";
import { clean, hasText, type Item, Items, itemsOf, MAX_DETAILS } from "./items.ts";
import type { DesktopUI } from "./ui.ts";

export const PROTOCOL = 1;

/** 错误码（desktop.md 第 8 节） */
export const NOT_FOUND = -32601;
export const BAD_PARAMS = -32602;
export const NOT_INITIALIZED = -32002;
export const NO_SESSION = 1001;
export const HELD = 1002;
export const NO_DETAILS = 1003;
export const NO_IMAGES = 1004;

/** 流式输出攒这么久发一次 */
const DELTA_FLUSH_MS = 30;
/** session/items 一页最多这么多项 */
const MAX_PAGE = 500;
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
  commands: Commands;
  renderers: Renderers;
  models?: Models;
  /** 取的时候再取：desktop、modes、approval 的可选依赖成环，desktop 的 process() 里还拿不到 */
  modes?: () => Modes | undefined;
  completions?: Completions;
  keys?: Keys;
  index?: SessionIndex;
  steer?: Steer;
  withdraw?: Withdraw;
}

/** 外壳的一个标签页：里面的会话会因为 /clear、/resume 换掉 */
interface Tab {
  s: StartedSession;
  items: Items;
  input: InputController;
  off: () => void;
  busy: string | undefined;
  queued: readonly string[];
  /** 攒着还没发的流式输出 */
  delta: { kind: "text" | "thinking"; text: string } | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  printed: number;
  /** 最后一个日志事件的 seq：命令的输出（print）记着它，外壳据此放在对的位置 */
  lastSeq: number;
  closed: boolean;
}

/** 测试用：换掉 stdin、stdout */
export const streams: { io?: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream } } = {};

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
  const { cwd, home, ui, commands, renderers, models, completions, keys, index, steer, withdraw } = services;
  const modes = services.modes?.();
  const stdin: NodeJS.ReadableStream = streams.io?.stdin ?? process.stdin;
  const stdout = streams.io?.stdout ?? process.stdout;

  // stdout 只能有协议：插件的 console.log 改到 stderr
  const saved = { log: console.log, info: console.info };
  console.log = console.info = (...args: unknown[]) => void process.stderr.write(`${format(...args)}\n`);

  let initialized = false;
  const tabs = new Map<string, Tab>();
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

  const flush = (tab: Tab) => {
    clearTimeout(tab.timer);
    tab.timer = undefined;
    if (!tab.delta) return;
    rpc.notify("delta", { session: tab.s.id, kind: tab.delta.kind, text: tab.delta.text });
    tab.delta = undefined;
  };

  const phase = (tab: Tab) => rpc.notify("session/phase", { session: tab.s.id, ...(tab.busy ? { busy: tab.busy } : {}), queued: [...tab.queued] });

  const print = (tab: Tab, text: Text, details?: Text) => {
    const id = `p${++tab.printed}`;
    const more = tab.items.keep(id, details);
    const item: Item = { kind: "print", id, after: tab.lastSeq, text: clean(text), ...(more ? { more } : {}) };
    rpc.notify("item/add", { session: tab.s.id, item });
  };

  const newItems = (tab: () => Tab) =>
    new Items({
      cwd,
      renderers,
      live: true,
      emit: (op, item) => {
        const t = tab();
        // 模型的回复到了：以它为准，攒着的增量不要了
        if (item.kind === "assistant" || item.kind === "thinking") {
          clearTimeout(t.timer);
          t.timer = undefined;
          t.delta = undefined;
        }
        rpc.notify(op === "add" ? "item/add" : "item/update", { session: t.s.id, item });
      },
      warn: (message) => print(tab(), { text: `[warning] ${message}`, style: "warn" }),
    });

  /** 会话的运行时通知：日志事件换成对话项，流式输出攒一下再发，工具进度换成一行 */
  const listen = (tab: Tab) =>
    tab.s.subscribe((n: RuntimeNotice) => {
      switch (n.type) {
        case "event":
          flushIfOther(tab, n.event);
          tab.lastSeq = n.event.seq;
          tab.items.event(n.event as LogEvent);
          return;
        case "delta": {
          const d = n.delta;
          if (d.kind === "reset") {
            flush(tab);
            rpc.notify("delta", { session: tab.s.id, kind: "reset" });
            return;
          }
          if (d.kind === "tool_input") return;
          if (tab.delta && tab.delta.kind !== d.kind) flush(tab);
          tab.delta = { kind: d.kind, text: (tab.delta?.text ?? "") + d.text };
          tab.timer ??= setTimeout(() => flush(tab), DELTA_FLUSH_MS);
          return;
        }
        case "tool-progress":
          return progress(tab, n.toolUseId, n.update);
        case "hook-error":
          return print(tab, { text: `[hook error] ${n.info.plugin} at ${n.info.point}: ${errorText(n.info.error)}`, style: "warn" });
        case "warning":
          return print(tab, { text: `[warning] ${n.code}`, style: "warn" });
        default:
          return;
      }
    });

  /** 别的事件到了时，攒着的增量先发出去，顺序不乱 */
  const flushIfOther = (tab: Tab, e: LogEvent) => {
    if (e.type !== "model.responded") flush(tab);
  };

  /** 工具的进度：有 renderer 的 progress 时由它换成一行；否则 { text } 形式的取最后一行 */
  const progress = (tab: Tab, toolUseId: string, update: unknown) => {
    const name = tab.items.toolName(toolUseId) ?? "?";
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
    if (hasText(line)) rpc.notify("progress", { session: tab.s.id, toolUseId, line: clean(line) });
  };

  /** 标签页里的会话管理器，交给命令：/clear、/resume、/rewind 换掉这个标签页的会话 */
  const manager = (tab: () => Tab): SessionManager => ({
    get current() {
      return tab().closed ? undefined : (tab().s as Session);
    },
    async open(o?: OpenOptions) {
      const t = tab();
      const next = await start(o);
      const prev = t.s;
      flush(t);
      t.off();
      tabs.delete(prev.id);
      ui.forget(prev.id);
      t.s = next;
      t.items = newItems(tab);
      t.lastSeq = next.state.lastSeq;
      t.off = listen(t);
      t.closed = false;
      tabs.set(next.id, t);
      // 换下来的会话离开（仍可恢复）；它正在跑的命令就是换会话的这条，不等
      void prev.close().catch(() => {});
      const old = prev.id;
      rpc.notify("session/replaced", { session: old, next: await describe(next, o) });
      if (o?.resume !== undefined || o?.fork !== undefined) await resumeWork(t);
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
    ui.forget(id);
    await tab.s.close();
  };

  const openTab = async (o: OpenOptions) => {
    const s = await start(o);
    let tab!: Tab;
    const get = () => tab;
    tab = {
      s,
      items: newItems(get),
      input: undefined as unknown as InputController,
      off: () => {},
      busy: undefined,
      queued: [],
      delta: undefined,
      timer: undefined,
      printed: 0,
      lastSeq: s.state.lastSeq,
      closed: false,
    };
    tab.input = new InputController({
      commands,
      ...(steer ? { steer } : {}),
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
    return tab;
  };

  async function handle(method: string, p: Record<string, unknown>, _signal: AbortSignal): Promise<unknown> {
    switch (method) {
      case "initialize": {
        if (initialized) throw new RpcFailure(BAD_PARAMS, "already initialized");
        initialized = true;
        ui.attach(rpc);
        const current = models?.current();
        const branch = await gitBranch(cwd);
        return {
          protocol: PROTOCOL,
          jade: VERSION,
          cwd,
          home,
          ...(branch ? { branch } : {}),
          ...(current ? { model: { kind: current.kind, model: current.model, contextWindow: current.contextWindow } } : {}),
          ...(modes ? { mode: modes.current() } : {}),
          services: { sessions: index !== undefined, steer: steer !== undefined, withdraw: withdraw !== undefined, completions: completions !== undefined, keys: keys !== undefined, modes: modes !== undefined },
        };
      }

      case "workspaces/list": {
        if (!index?.all) throw new RpcFailure(NOT_FOUND, "workspaces/list needs the jade/sessions plugin, which is not enabled");
        const limit = typeof p.limit === "number" && p.limit > 0 ? Math.floor(p.limit) : WORKSPACE_SESSIONS;
        const workspaces = (await index.all()).map((w) => ({ cwd: w.cwd, sessions: w.sessions.slice(0, limit), more: w.sessions.length > limit }));
        return { workspaces };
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
      case "session/items": {
        const tab = tabOf(p);
        const limit = typeof p.limit === "number" && p.limit > 0 ? Math.min(Math.floor(p.limit), MAX_PAGE) : 100;
        const before = typeof p.before === "number" ? p.before : Infinity;
        const { items } = itemsOf(await tab.s.history(), { cwd, renderers, warn: () => {} });
        const older = items.filter((i) => "seq" in i && i.seq < before);
        return { items: older.slice(-limit), more: older.length > limit };
      }
      case "item/details": {
        const tab = tabOf(p);
        const id = str(p, "id");
        // 丢了（或者是恢复之前的）：从日志重新算
        let found = tab.items.details(id) ?? itemsOf(await tab.s.history(), { cwd, renderers, warn: () => {} }).details.details(id);
        // 结果里的图片：原图不记着，从日志重新算这一项
        if (found?.images) found = itemsOf(await tab.s.history(), { cwd, renderers, warn: () => {}, originals: true }).details.details(id) ?? found;
        if (found === undefined) throw new RpcFailure(NO_DETAILS, `no details for ${id}`);
        return { ...(found.details !== undefined ? { details: clip(found.details) } : {}), ...(found.card ? { card: clipCard(found.card) } : {}) };
      }

      case "session/submit": {
        const tab = tabOf(p);
        const images = imagesOf(p.images);
        if (typeof p.text !== "string" || (!p.text.trim() && images.length === 0)) throw new RpcFailure(BAD_PARAMS, `"text" must be a non-empty string`);
        if (images.length > 0 && models?.current()?.vision !== true) throw new RpcFailure(NO_IMAGES, "the current model cannot see images");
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

      // 模型是整个进程（工作区）共用的配置
      case "model/options": {
        if (!models) throw new RpcFailure(NOT_FOUND, "model/options needs the jade/models plugin, which is not enabled");
        // list() 要联网：外壳打开选择器时才取
        const [saved, available] = await Promise.all([models.saved?.().catch(() => []) ?? [], models.list().catch(() => [])]);
        const current = models.current();
        return { ...(current ? { current: current.model } : {}), saved, available };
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
      default:
        throw new RpcFailure(NOT_FOUND, `unknown method ${method}`);
    }
  }

  const offModel = models?.subscribe?.(() => {
    const c = models.current();
    rpc.notify("model", c ? { model: { kind: c.kind, model: c.model, contextWindow: c.contextWindow } } : {});
  });
  const offMode = modes?.subscribe((mode) => rpc.notify("mode", { mode }));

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
