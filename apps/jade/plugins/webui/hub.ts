// 一个工作区一个 jade --desktop，可以接任意多条 /ws（docs/design/remote.md 第 3 节）：桌面版的窗口、浏览器、手机看的是同一个 jade。
// - 请求：各页面的编号会重，换成自己的编号，回复时换回来；initialize 只发一次，后来的页面拿同一份结果；
// - 会话：别的页面已经开着的，session/open { resume } 直接接上；最后一个看着它的页面关掉时才真的 session/close；
// - 通知：带 session 的只给开着它的页面。只经通知来的状态（忙不忙、状态栏、后台任务、正在流的字）记着，页面接上时照原来的通知补发，
//   所以协议（plugins/desktop/protocol.ts）不用为此加方法；
// - jade 的提问：给全部看着那个会话的页面，第一个回答的算数，别的收起；没回答的记着，页面断了不算取消；
// - 页面都断了：有会话在跑、在等回答、有后台任务时 jade 一直留着，都没有时过 idleMs 才结束。

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { WebSocket } from "ws";

/** 子进程的 stderr 留最后这么多行，退出时交给界面 */
const STDERR_TAIL = 20;
/** stderr 单行最大留存长度，防止无换行巨行撑爆内存 */
const MAX_ERR_LINE = 8192;
/** 关子进程：先关 stdin，这么久还没退出就发 SIGTERM，再等一会儿仍未退出就 SIGKILL（严格小于桌面壳的 STOP_GRACE） */
const STOP_MS = 3500;
const KILL_MS = 1500;
/** 只有一个页面时，它的发送缓冲超过这么多就暂停读子进程 stdout */
const WS_HIGH_WATER = 4 * 1024 * 1024;
/**
 * 有几个页面时不为慢的那个停下别的：它积压超过 WS_DROP、这么久都没降下来，就断开它（重连后重新取）。
 * 不能一超过就断：一条消息自己就可能有这么大（带原图的 item/details），重连后再取又会断。超过 WS_DROP_MAX 时不等
 */
const WS_DROP = 16 * 1024 * 1024;
const WS_DROP_MS = 60_000;
const WS_DROP_MAX = 128 * 1024 * 1024;
/** 没有页面时，和会话无关的通知最多攒这么多条，给下一个接上的页面 */
const MAX_HELD = 64;
/** 子进程 stdout 单行最大长度（字符）：超过的整行丢掉，免得无换行的巨行撑爆内存 */
const MAX_LINE = 64 * 1024 * 1024;
/** 隔这么久 ping 一次页面；连着这么多次没有回应就当它断了（手机没了网络时 TCP 自己很久才发现） */
const PING_MS = 30_000;
const MAX_MISSED = 2;
/** 页面都断了、也没有事在做，这么久后结束 jade */
const IDLE_MS = 60_000;
/** 记着最近这么多次 session/submit 的回复：页面断线后带同一个 requestId 再发时，收过的不再交给 jade */
const MAX_SUBMITS = 200;

/** 回复那一行去掉编号之后的部分（`"result":…}`）：换编号时不用把整个结果解析再序列化一遍 */
const REPLY = /^\{"jsonrpc":"2\.0","id":(\d+),(?="(?:result|error)":)/;

type Json = Record<string, unknown>;

interface Client {
  readonly ws: WebSocket;
  /** 页面的请求编号 → 发给 jade 的编号（$/cancel 要换） */
  readonly calls: Map<number | string, number>;
  /** plugin/subscribe 订了的 */
  readonly subs: Set<string>;
  /** 还没回来的 session/open 有几个：这时不认识的会话的通知是给它的 */
  opening: number;
  /** 连着几次 ping 没有回应 */
  missed: number;
  /** 从它收到了多少字节；bytes 是上次 ping 时的 */
  readonly received?: () => number;
  bytes: number;
  gone: boolean;
  /** 积压太多，看着它降不降得下来 */
  behind?: ReturnType<typeof setInterval> | undefined;
}

/** 一个会话：谁在看，和只经通知来的状态（补给后来接上的页面，存的是原来那一行） */
interface SessionState {
  readonly id: string;
  open: boolean;
  closing: boolean;
  /** session/open 的结果（不带标题：之后可能改了，页面有侧栏里的） */
  result: Json;
  viewers: Set<Client>;
  /** 最后在这个会话里动手的页面：放回输入框的字给它，不盖掉别的设备上的草稿 */
  last?: Client;
  busy: boolean;
  waiting: boolean;
  /** 上一轮出错了 */
  failed: boolean;
  title?: string;
  phase?: string;
  attention?: string;
  command?: string;
  status: Map<string, string>;
  panels: Map<string, string>;
  progress: Map<string, string>;
  jobs: Map<unknown, { line: string; done: boolean }>;
  /** 正在生成的回复，一段一段的（desktop/live.ts）：每段是合起来的一条 delta 通知 */
  live: Record<string, unknown>[];
  timer?: ReturnType<typeof setTimeout>;
}

/** jade 发来、还没回答的请求 */
interface Ask {
  readonly id: number | string;
  readonly line: string;
  readonly session?: string;
  /** window/conceal：每个页面都要照做，全部答了才算 */
  readonly all: boolean;
  readonly sent: Set<Client>;
}

export interface HubOptions {
  cwd: string;
  /** 起一个 jade --desktop 的命令（--desktop 由这里加） */
  jade: { command: string; args: string[] };
  /** 页面都断了以后留多久（毫秒，默认 60 s） */
  idleMs?: number;
  /** 第一个页面接上之前最多留多久（预热的；默认同 idleMs） */
  firstMs?: number;
  pingMs?: number;
  /** 测试用：积压太多的页面等它多久（毫秒，默认 60 s） */
  dropMs?: number;
  /** jade 退出了（在页面收到 $exit 之前叫） */
  onExit: () => void;
  /** 会话索引变了（sessions/changed）。索引是全局的：别的工作区的页面也要知道，由 server.ts 转给它们（announce） */
  onIndex?: (line: string) => void;
  /** 开着的会话、它们的状态可能变了（openSessions）：由 server.ts 合起来告诉全部页面 */
  onOpen?: () => void;
  /** 删会话之前：别的工作区的 jade 也可能还占着没人看的，先放开（release） */
  onDelete?: (sessions: string[]) => Promise<unknown>;
}

/** 一个开着的会话，给别的设备的侧栏标上：在跑、在等回答、上一轮失败了、空闲 */
export interface OpenSession {
  session: string;
  cwd: string;
  phase: "attention" | "busy" | "failed" | "idle";
  /** 打开时的标题；还没说过话的没有 */
  title?: string;
  /** 有后台任务在跑（phase 不管它们）：别的设备重启之前要问 */
  jobs?: true;
}

const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const note = (method: string, params: Json) => JSON.stringify({ jsonrpc: "2.0", method, params });

/** 正式的对话项到了：去掉它顶替的那一段（和界面的 settleLive 一样，webui/src/store.ts） */
function settle(live: Record<string, unknown>[], { kind, name }: Json): void {
  if (kind === "turn") live.length = 0;
  if (kind === "tool") for (let i = live.length - 1; i >= 0; i--) if (live[i]!.kind !== "tool") live.splice(i, 1);
  let at = kind === "tool" ? live.findIndex((x) => x.name === name) : -1;
  if (at === -1) at = live.findIndex((x) => x.kind === (kind === "assistant" ? "text" : kind));
  if (at !== -1) live.splice(at, 1);
}

export class Hub {
  readonly #o: HubOptions;
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #clients = new Set<Client>();
  readonly #sessions = new Map<string, SessionState>();
  /** 子 Agent 的对话（session/watch）：id → 在看的页面 */
  readonly #watchers = new Map<string, Set<Client>>();
  readonly #asks = new Map<number | string, Ask>();
  /** 发给 jade、还没回复的请求 */
  readonly #calls = new Map<number, (tail: string) => void>();
  #nextId = 1;
  /** 等同一个会话开好、关好的 session/open */
  readonly #waiting = new Map<string, (() => void)[]>();
  #init: string | undefined;
  #initWaiters: ((tail: string) => void)[] | undefined;
  /** 没有页面时攒着的通知 */
  #held: string[] = [];
  #last: Client | undefined;
  #graceMs: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #resume: ReturnType<typeof setInterval> | undefined;
  readonly #pinger: ReturnType<typeof setInterval>;
  #stopping: Promise<void> | undefined;
  #exited = false;
  #ended!: () => void;
  readonly #over = new Promise<void>((r) => (this.#ended = r));
  readonly #tail: string[] = [];
  /** 要求重启的那个页面：它自己会再连，别的页面的 $exit 里说明是重启 */
  #restarter: Client | undefined;
  /** 这个 jade 进程的编号，随 initialize 的结果给页面：重连后还是同一个，才知道没回复的提交收没收到 */
  readonly #hubId = randomBytes(8).toString("hex");
  /** requestId → 回复；还没回复时是等着它的 */
  readonly #submits = new Map<string, { tail?: string; waiters: ((tail: string) => void)[] }>();

  /** 起不来时抛错 */
  constructor(o: HubOptions) {
    this.#o = o;
    this.#graceMs = o.firstMs ?? o.idleMs ?? IDLE_MS;
    this.#child = spawn(o.jade.command, [...o.jade.args, "--desktop"], { cwd: o.cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.#read();
    this.#pinger = setInterval(() => this.#ping(), o.pingMs ?? PING_MS);
    this.#pinger.unref?.();
    this.#settle();
  }

  /** 正在结束或已经结束：不能再接，等 stop() 完了起新的 */
  get stopping(): boolean {
    return this.#stopping !== undefined || this.#exited;
  }

  /** 结束 jade（关 stdin，不退就强行结束）；接着的页面都收到 $exit */
  stop(): Promise<void> {
    return (this.#stopping ??= stopChild(this.#child));
  }

  /** 接上一个页面；early 是接上之前它已经发来的，received 是这条连接收到的字节数 */
  attach(ws: WebSocket, early: readonly string[] = [], received?: () => number): void {
    const c: Client = { ws, calls: new Map(), subs: new Set(), opening: 0, missed: 0, ...(received ? { received } : {}), bytes: received?.() ?? 0, gone: false };
    this.#clients.add(c);
    this.#graceMs = this.#o.idleMs ?? IDLE_MS;
    ws.on("message", (data, binary) => {
      c.missed = 0;
      if (!binary) this.#fromClient(c, data.toString());
    });
    ws.on("pong", () => {
      c.missed = 0;
    });
    ws.on("error", () => this.#drop(c));
    ws.on("close", () => this.#leave(c));
    for (const line of this.#held.splice(0)) this.#send(c, line);
    for (const line of early) this.#fromClient(c, line);
    if (ws.readyState !== ws.OPEN) this.#leave(c);
    this.#settle();
  }

  // ---------- 页面 → jade ----------

  #write(line: string): void {
    if (!this.#exited) this.#child.stdin.write(line.endsWith("\n") ? line : `${line}\n`);
  }

  /** 给 jade 发请求；done 收到回复去掉编号的部分。返回编号 */
  #call(method: string, params: unknown, done: (tail: string) => void = () => {}): number {
    const id = this.#nextId++;
    this.#calls.set(id, done);
    this.#write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return id;
  }

  #fromClient(c: Client, text: string): void {
    if (this.#exited || c.gone) return;
    // 页面问连接还通不通（手机从后台回来）
    if (text.startsWith('{"$ping"')) return this.#send(c, '{"$pong":true}');
    // 页面用完了（true）：别的页面还在用、还有事在做时只是它走；"restart"：要换一个 jade，谁在用都结束
    if (text.startsWith('{"$close"')) {
      if (!text.includes('"restart"') && (this.#clients.size > 1 || this.#alive())) {
        this.#send(c, JSON.stringify({ $exit: 0, stderr: "" }));
        c.ws.close();
        this.#leave(c);
      } else {
        this.#restarter = c;
        void this.stop();
      }
      return;
    }
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!isRecord(msg)) return;
    const id = msg.id as number | string | undefined;
    const p = isRecord(msg.params) ? msg.params : {};
    if (typeof msg.method !== "string") return this.#answer(c, id, msg);
    if (msg.method === "$/cancel") {
      const mine = c.calls.get(p.id as number | string);
      if (mine !== undefined) this.#write(note("$/cancel", { id: mine }));
      return;
    }
    this.#touch(c, msg.method, p);
    // 重新写成一行：页面发来的里面可能有换行，原样转会变成几条
    if (id === undefined || id === null) return this.#write(JSON.stringify(msg));
    this.#request(c, id, msg.method, p);
  }

  /** 记下最后动手的页面（draft/set、copy 给它） */
  #touch(c: Client, method: string, p: Json): void {
    if (!["session/submit", "session/abort", "session/unqueue", "draft/changed", "keys/run"].includes(method)) return;
    this.#last = c;
    const st = typeof p.session === "string" ? this.#sessions.get(p.session) : undefined;
    if (st) st.last = c;
  }

  #reply(c: Client, id: number | string, tail: string): void {
    this.#send(c, `{"jsonrpc":"2.0","id":${JSON.stringify(id)},${tail}`);
  }

  #ok(c: Client, id: number | string, result: Json = {}): void {
    this.#reply(c, id, `"result":${JSON.stringify(result)}}`);
  }

  /** 原样转发，回复原样给回去；after 在回复给页面之前看一眼成没成 */
  #forward(c: Client, id: number | string, method: string, p: Json, after?: (ok: boolean) => void): void {
    c.calls.set(
      id,
      this.#call(method, p, (tail) => {
        c.calls.delete(id);
        after?.(tail.startsWith('"result"'));
        this.#reply(c, id, tail);
      }),
    );
  }

  #request(c: Client, id: number | string, method: string, p: Json): void {
    const session = typeof p.session === "string" ? p.session : "";
    switch (method) {
      case "initialize":
        return this.#initialize(c, id, p);
      case "session/open":
        return this.#open(c, id, p);
      case "session/close":
        return this.#close(c, id, session, p);
      case "session/plugins":
        return this.#forward(c, id, method, p, (ok) => {
          const st = this.#sessions.get(session);
          if (ok && p.approved === true && st) delete st.result.held;
        });
      case "session/submit": {
        const { requestId, ...rest } = p;
        if (typeof requestId !== "string") return this.#forward(c, id, method, p);
        const done = (tail: string) => this.#reply(c, id, tail);
        const known = this.#submits.get(requestId);
        if (known) return void (known.tail === undefined ? known.waiters.push(done) : done(known.tail));
        const entry: { tail?: string; waiters: ((tail: string) => void)[] } = { waiters: [done] };
        this.#submits.set(requestId, entry);
        if (this.#submits.size > MAX_SUBMITS) this.#submits.delete(this.#submits.keys().next().value!);
        this.#call(method, rest, (tail) => {
          entry.tail = tail;
          for (const fn of entry.waiters.splice(0)) fn(tail);
        });
        return;
      }
      case "session/delete": {
        const ids = Array.isArray(p.sessions) ? p.sessions.map(String) : [];
        void Promise.all([this.release(ids), this.#o.onDelete?.(ids)]).then(() => this.#forward(c, id, method, p));
        return;
      }
      case "session/watch": {
        // 回复之前就会有它的通知：先记上
        let set = this.#watchers.get(session);
        if (!set) this.#watchers.set(session, (set = new Set()));
        const had = set.has(c);
        set.add(c);
        return this.#forward(c, id, method, p, (ok) => {
          if (!ok && !had) this.#unwatch(c, session);
        });
      }
      case "session/unwatch": {
        const set = this.#watchers.get(session);
        set?.delete(c);
        if (set?.size) return this.#ok(c, id);
        this.#watchers.delete(session);
        return this.#forward(c, id, method, p);
      }
      case "plugin/subscribe": {
        const key = `${String(p.plugin)}\0${String(p.service)}`;
        c.subs.add(key);
        return this.#forward(c, id, method, p, (ok) => {
          if (!ok) c.subs.delete(key);
        });
      }
      case "plugin/unsubscribe": {
        const key = `${String(p.plugin)}\0${String(p.service)}`;
        c.subs.delete(key);
        if ([...this.#clients].some((x) => x.subs.has(key))) return this.#ok(c, id);
        return this.#forward(c, id, method, p);
      }
      default:
        return this.#forward(c, id, method, p);
    }
  }

  /** jade 只握手一次：第一个页面的转过去，别的等同一份结果。没成的下一个再试 */
  #initialize(c: Client, id: number | string, p: Json): void {
    const done = (tail: string) => {
      this.#reply(c, id, tail);
      // 和会话无关的提问：补给它
      for (const a of this.#asks.values()) if (a.session === undefined && !a.all) this.#put(a, c);
    };
    if (this.#init !== undefined) return done(this.#init);
    if (this.#initWaiters) return void this.#initWaiters.push(done);
    const waiters = (this.#initWaiters = [done]);
    this.#call("initialize", p, (reply) => {
      let tail = reply;
      if (reply.startsWith('"result"')) {
        const { result } = JSON.parse(`{${reply}`) as { result: Json };
        this.#init = tail = JSON.stringify({ result: { ...result, hub: this.#hubId } }).slice(1);
      }
      this.#initWaiters = undefined;
      for (const fn of waiters) fn(tail);
    });
  }

  #open(c: Client, id: number | string, p: Json): void {
    const resume = typeof p.resume === "string" ? p.resume : undefined;
    const st = resume === undefined ? undefined : this.#sessions.get(resume);
    // 别的页面正在开它，或者它正在关：等好了再说
    if (resume !== undefined && (this.#waiting.has(resume) || st?.closing)) {
      const list = this.#waiting.get(resume) ?? [];
      this.#waiting.set(resume, list);
      list.push(() => (c.gone ? undefined : this.#open(c, id, p)));
      return;
    }
    if (st?.open) {
      st.viewers.add(c);
      this.#ok(c, id, st.result);
      this.#catchUp(c, st);
      this.#settle();
      return;
    }
    if (resume !== undefined) this.#waiting.set(resume, []);
    c.opening++;
    const mine = this.#call("session/open", p, (tail) => {
      c.calls.delete(id);
      c.opening--;
      let opened: SessionState | undefined;
      if (tail.startsWith('"result"')) {
        const { title, ...result } = (JSON.parse(`{${tail}`) as { result: Json }).result;
        opened = this.#state(String(result.session));
        opened.open = true;
        if (typeof title === "string") opened.title = title;
        opened.result = result;
        if (!c.gone) opened.viewers.add(c);
      }
      this.#reply(c, id, tail);
      if (opened && !c.gone) for (const a of this.#asks.values()) if (a.session === opened.id) this.#put(a, c);
      if (resume !== undefined) this.#release(resume);
      this.#settle();
    });
    c.calls.set(id, mine);
  }

  /** 等着这个会话开好、关好的接着走 */
  #release(session: string): void {
    const list = this.#waiting.get(session);
    this.#waiting.delete(session);
    for (const fn of list ?? []) fn();
  }

  #close(c: Client, id: number | string, session: string, p: Json): void {
    const st = this.#sessions.get(session);
    if (!st?.open || st.closing) return this.#forward(c, id, "session/close", p);
    if ([...st.viewers].some((v) => v !== c)) {
      // 别的页面还开着：只是它不看了，它那边的对话框收起
      st.viewers.delete(c);
      for (const a of this.#asks.values()) if (a.session === session && a.sent.delete(c)) this.#send(c, note("$/cancel", { id: a.id }));
      return this.#ok(c, id);
    }
    this.#end(st, (tail) => this.#reply(c, id, tail));
  }

  /** 真的关掉一个会话；关好之前它的通知照旧给还在看的页面 */
  #end(st: SessionState, done: (tail: string) => void = () => {}): void {
    clearTimeout(st.timer);
    st.timer = undefined;
    st.closing = true;
    this.#o.onOpen?.();
    this.#call("session/close", { session: st.id }, (tail) => {
      if (this.#sessions.get(st.id) === st) this.#sessions.delete(st.id);
      done(tail);
      this.#release(st.id);
      this.#settle();
    });
  }

  /** 这些会话里正在关的都关好以后做 fn */
  #afterClosing(ids: string[], fn: () => void): void {
    const next = ids.find((x) => this.#sessions.get(x)?.closing);
    if (next === undefined) return fn();
    const list = this.#waiting.get(next) ?? [];
    this.#waiting.set(next, list);
    list.push(() => this.#afterClosing(ids, fn));
  }

  /** 这些会话里没人看着、只是还没到时间关的：现在就关，不然 jade 占着它、删不了。都关好了（或者 jade 退出了）才算完 */
  release(ids: string[]): Promise<void> {
    if (this.stopping) return this.stop();
    for (const id of ids) {
      const st = this.#sessions.get(id);
      if (st?.open && !st.closing && !st.viewers.size && !this.#busy(st)) this.#end(st);
    }
    return Promise.race([new Promise<void>((done) => this.#afterClosing(ids, done)), this.#over]);
  }

  #unwatch(c: Client, session: string): void {
    const set = this.#watchers.get(session);
    if (!set?.delete(c) || set.size) return;
    this.#watchers.delete(session);
    this.#call("session/unwatch", { session });
  }

  /** 页面回答 jade 的提问：第一个算数（window/conceal 要等全部） */
  #answer(c: Client, id: number | string | undefined, msg: Json): void {
    const a = id === undefined ? undefined : this.#asks.get(id);
    if (!a || !a.sent.delete(c)) return;
    if (a.all && a.sent.size) return;
    this.#asks.delete(a.id);
    for (const other of a.sent) this.#send(other, note("$/cancel", { id: a.id }));
    this.#write(JSON.stringify(msg));
    this.#settle();
  }

  // ---------- jade → 页面 ----------

  #send(c: Client, line: string): void {
    if (!c.gone && c.ws.readyState === c.ws.OPEN) c.ws.send(line);
  }

  #sendAll(to: Iterable<Client>, line: string): void {
    for (const c of [...to]) this.#send(c, line);
  }

  #put(a: Ask, c: Client): void {
    if (a.sent.has(c) || c.gone) return;
    a.sent.add(c);
    this.#send(c, a.line);
  }

  #fromChild(line: string): void {
    const m = REPLY.exec(line);
    if (m) return this.#replied(Number(m[1]), line.slice(m[0].length));
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      msg = undefined;
    }
    // 不是协议消息的行原样给页面（它自己忽略）
    if (!isRecord(msg)) return this.#global(line);
    const p = isRecord(msg.params) ? msg.params : {};
    if (typeof msg.method === "string") {
      if (msg.id === undefined || msg.id === null) this.#notice(msg.method, p, line);
      else this.#asked(msg.id as number | string, msg.method, p, line);
      return;
    }
    if (typeof msg.id === "number") {
      const { result, error } = msg;
      return this.#replied(msg.id, JSON.stringify(error === undefined ? { result: result ?? null } : { error }).slice(1));
    }
    this.#global(line);
  }

  #replied(id: number, tail: string): void {
    const done = this.#calls.get(id);
    this.#calls.delete(id);
    done?.(tail);
  }

  openSessions(): OpenSession[] {
    if (this.stopping) return [];
    return [...this.#sessions.values()]
      .filter((st) => st.open && !st.closing)
      .map((st) => ({
        session: st.id,
        cwd: this.#o.cwd,
        phase: st.waiting ? "attention" : st.busy ? "busy" : st.failed ? "failed" : "idle",
        ...(st.title ? { title: st.title } : {}),
        ...([...st.jobs.values()].some((j) => !j.done) ? { jobs: true as const } : {}),
      }));
  }

  /** 给现在连着的全部页面 */
  announce(line: string): void {
    this.#sendAll(this.#clients, line);
  }

  /** 和会话无关的：给全部页面，一个都没有时攒着 */
  #global(line: string): void {
    if (this.#clients.size) this.#sendAll(this.#clients, line);
    else if (this.#held.length < MAX_HELD) this.#held.push(line);
  }

  /** 一个会话的通知、提问给谁。还没开好的（通知比 session/open 的回复先到）给正在开会话的，或者最后动手的（/clear 换出来的） */
  #audience(session: string): Iterable<Client> {
    const watchers = this.#watchers.get(session);
    if (watchers) return watchers;
    const st = this.#sessions.get(session);
    if (st?.open) return st.viewers;
    const opening = [...this.#clients].filter((c) => c.opening > 0);
    if (opening.length) return opening;
    return this.#last && this.#clients.has(this.#last) ? [this.#last] : this.#clients;
  }

  #asked(id: number | string, method: string, p: Json, line: string): void {
    const session = typeof p.session === "string" ? p.session : undefined;
    const a: Ask = { id, line, ...(session === undefined ? {} : { session }), all: method === "window/conceal", sent: new Set() };
    // 没有窗口要藏
    if (a.all && !this.#clients.size) return this.#write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
    this.#asks.set(id, a);
    for (const c of [...(session === undefined ? this.#clients : this.#audience(session))]) this.#put(a, c);
    this.#settle();
  }

  #notice(method: string, p: Json, line: string): void {
    switch (method) {
      case "$/cancel": {
        const a = this.#asks.get(p.id as number | string);
        if (!a) return;
        this.#asks.delete(a.id);
        this.#sendAll(a.sent, line);
        return this.#settle();
      }
      case "sessions/changed":
        this.#o.onIndex?.(line);
        return this.announce(line);
      case "plugin/event": {
        const key = `${String(p.plugin)}\0${String(p.service)}`;
        for (const c of this.#clients) if (c.subs.has(key)) this.#send(c, line);
        return;
      }
      case "copy":
        return this.#sendAll(this.#last && this.#clients.has(this.#last) ? [this.#last] : this.#clients, line);
      // 插件在后台开的会话：没有页面看着，当作开着的记下来，忙不忙、要不要人回答照常算；页面不用知道，点开时 session/open 接上
      case "session/started": {
        const { title, ...result } = p;
        const st = this.#state(String(p.session));
        st.open = true;
        st.result = result;
        if (typeof title === "string") st.title = title;
        return this.#settle();
      }
      case "session/replaced":
        return this.#replaced(String(p.session), isRecord(p.next) ? p.next : {}, line);
    }
    if (typeof p.session !== "string") return this.#global(line);
    const session = p.session;
    if (method === "session/closed") {
      this.#sendAll(this.#audience(session), line);
      clearTimeout(this.#sessions.get(session)?.timer);
      this.#sessions.delete(session);
      return this.#settle();
    }
    if (!this.#watchers.has(session)) this.#record(session, method, p, line);
    const st = this.#sessions.get(session);
    // 放回输入框的字只给最后动手的那个页面
    if ((method === "draft/set" || method === "draft/insert") && st?.last && st.viewers.has(st.last)) return this.#send(st.last, line);
    this.#sendAll(this.#audience(session), line);
    if (method === "session/phase" || method === "session/attention" || method.startsWith("job/")) this.#settle();
  }

  /** 标签页里换了会话（/clear、/resume）：看着旧的都改看新的。新会话先到的状态只给了一部分页面，再补一遍 */
  #replaced(old: string, next: Json, line: string): void {
    const prev = this.#sessions.get(old);
    const { title, ...result } = next;
    const st = this.#state(String(result.session));
    st.open = true;
    if (typeof title === "string") st.title = title;
    st.result = result;
    if (prev) {
      clearTimeout(prev.timer);
      this.#sessions.delete(old);
      st.viewers = prev.viewers;
      st.last = prev.last;
    }
    for (const c of [...st.viewers]) {
      this.#send(c, line);
      this.#catchUp(c, st);
    }
    this.#settle();
  }

  #state(id: string): SessionState {
    let st = this.#sessions.get(id);
    if (!st) {
      st = { id, open: false, closing: false, result: { session: id }, viewers: new Set(), busy: false, waiting: false, failed: false, status: new Map(), panels: new Map(), progress: new Map(), jobs: new Map(), live: [] };
      this.#sessions.set(id, st);
    }
    return st;
  }

  /** 记下只经通知来的状态，规则和页面的 store（webui/src/store.ts 的 applySession）一样 */
  #record(session: string, method: string, p: Json, line: string): void {
    const put = (map: Map<string, string>, key: unknown, there: boolean) => void (there ? map.set(String(key), line) : map.delete(String(key)));
    switch (method) {
      case "session/phase": {
        const st = this.#state(session);
        st.phase = line;
        st.busy = Boolean(p.busy) || (Array.isArray(p.queued) && p.queued.length > 0);
        if (!p.busy) st.command = undefined;
        else st.failed = false;
        return;
      }
      case "session/attention": {
        const st = this.#state(session);
        st.waiting = p.waiting === true;
        st.attention = line;
        return;
      }
      case "status":
        return put(this.#state(session).status, p.plugin, p.segment !== undefined);
      case "panel":
        return put(this.#state(session).panels, p.plugin, p.text !== undefined);
      case "progress":
        return put(this.#state(session).progress, p.toolUseId, p.line !== undefined);
      case "command/progress":
        this.#state(session).command = p.text === undefined ? undefined : line;
        return;
      case "job/add":
      case "job/update":
        this.#state(session).jobs.set(p.job, { line, done: p.done === true });
        return;
      case "job/remove":
        this.#sessions.get(session)?.jobs.delete(p.job);
        return;
      case "delta": {
        const st = this.#state(session);
        if (p.kind === "reset") {
          st.live = [];
          return;
        }
        const had = st.live.find((x) => x.part === p.part && x.kind === p.kind);
        if (!had) st.live.push({ ...p });
        else if (p.kind === "tool") Object.assign(had, p);
        else had.text = String(had.text) + String(p.text);
        return;
      }
      case "item/add":
      case "item/update": {
        const st = this.#sessions.get(session);
        const item = p.item;
        if (!st || !isRecord(item)) return;
        if (item.kind === "turn") {
          st.failed = item.reason === "error";
          this.#o.onOpen?.();
        }
        if (method === "item/add") settle(st.live, item);
        if (item.kind === "tool" && item.state !== "running") st.progress.delete(String(item.toolUseId));
      }
    }
  }

  /** 刚接上这个会话的页面：补上状态和没回答的提问。对话本身它用 session/items 取 */
  #catchUp(c: Client, st: SessionState): void {
    for (const line of [st.phase, st.command, st.attention, ...st.status.values(), ...st.panels.values(), ...st.progress.values()]) if (line) this.#send(c, line);
    for (const j of st.jobs.values()) this.#send(c, j.line);
    for (const x of st.live) this.#send(c, note("delta", { ...x, session: st.id }));
    for (const a of this.#asks.values()) if (a.session === st.id) this.#put(a, c);
  }

  // ---------- 页面断开、什么时候结束 ----------

  #drop(c: Client): void {
    c.ws.terminate();
    this.#leave(c);
  }

  /** 一个页面走了：它没回答的提问留着，它开着的会话留着（#settle 决定什么时候关） */
  #leave(c: Client): void {
    if (c.gone) return;
    c.gone = true;
    clearInterval(c.behind);
    this.#clients.delete(c);
    if (this.#last === c) this.#last = undefined;
    for (const st of this.#sessions.values()) {
      st.viewers.delete(c);
      if (st.last === c) st.last = undefined;
    }
    if (this.#exited) return;
    for (const id of [...this.#watchers.keys()]) this.#unwatch(c, id);
    for (const key of c.subs) {
      if ([...this.#clients].some((x) => x.subs.has(key))) continue;
      const [plugin, service] = key.split("\0");
      this.#call("plugin/unsubscribe", { plugin, service });
    }
    for (const a of [...this.#asks.values()]) {
      if (!a.sent.delete(c) || !a.all || a.sent.size) continue;
      this.#asks.delete(a.id);
      this.#write(JSON.stringify({ jsonrpc: "2.0", id: a.id, result: {} }));
    }
    this.#settle();
  }

  /** 会话有没有事在做：在跑、有排队的消息、在等回答、有后台任务 */
  #busy(st: SessionState): boolean {
    return st.busy || st.waiting || [...st.jobs.values()].some((j) => !j.done) || [...this.#asks.values()].some((a) => a.session === st.id);
  }

  #alive(): boolean {
    return this.#calls.size > 0 || [...this.#sessions.values()].some((st) => st.open && this.#busy(st));
  }

  /** 状态变了：没人看又没事做的会话、整个没人用的 jade，开始计时；又有人、有事了就不计 */
  #settle(): void {
    this.#o.onOpen?.();
    if (this.stopping) return;
    for (const st of this.#sessions.values()) {
      if (!st.open || st.closing) continue;
      if (st.viewers.size || this.#busy(st)) {
        clearTimeout(st.timer);
        st.timer = undefined;
      } else if (!st.timer) {
        st.timer = setTimeout(() => this.#end(st), this.#o.idleMs ?? IDLE_MS);
        st.timer.unref?.();
      }
    }
    if (this.#clients.size || [...this.#sessions.values()].some((st) => st.open && this.#busy(st))) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    } else if (!this.#timer) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        // 还有请求没回来（最后一个页面刚发的）：再等一轮
        if (this.#alive()) this.#settle();
        else void this.stop();
      }, this.#graceMs);
      this.#timer.unref?.();
    }
  }

  #ping(): void {
    for (const c of [...this.#clients]) {
      // 正在传一条大的（网慢时发图片）：回应排在它后面，字节还在来就没有断
      const bytes = c.received?.() ?? 0;
      if (bytes !== c.bytes) c.missed = 0;
      c.bytes = bytes;
      if (c.missed >= MAX_MISSED) {
        this.#drop(c);
        continue;
      }
      c.missed++;
      try {
        c.ws.ping();
      } catch {}
    }
  }

  // ---------- 子进程 ----------

  #err(line: string): void {
    this.#tail.push(line.length > MAX_ERR_LINE ? `${line.slice(0, MAX_ERR_LINE)}…` : line);
    if (this.#tail.length > STDERR_TAIL) this.#tail.shift();
  }

  #read(): void {
    const child = this.#child;
    let errRest = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => {
      const lines = (errRest + d).split("\n");
      errRest = lines.pop()!;
      if (errRest.length > MAX_ERR_LINE) errRest = errRest.slice(0, MAX_ERR_LINE);
      for (const l of lines) this.#err(l.replace(/\r$/, ""));
    });
    // 按 LF 切分（不用 readline：它会在 U+2028/2029 处切开）。没收完的一行分块存着，收到换行时才拼起来
    // （一条大消息分成很多小块到达时不反复复制前面的部分，同 jade-api 的 rpc.ts）；超过 MAX_LINE 的整行丢掉
    let parts: string[] = [];
    let partsLen = 0;
    let dropping = false;
    const takeRest = (): string => {
      const line = parts.length === 1 ? parts[0]! : parts.join("");
      parts = [];
      partsLen = 0;
      return line;
    };
    const forward = (l: string) => {
      const line = l.replace(/\r$/, "");
      if (line) this.#fromChild(line);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      // 只在新来的这块里找换行：之前的块里一定没有
      let start = 0;
      for (let i = d.indexOf("\n"); i !== -1; i = d.indexOf("\n", start)) {
        const piece = d.slice(start, i);
        start = i + 1;
        if (dropping) {
          dropping = false;
          continue;
        }
        if (parts.length > 0) {
          parts.push(piece);
          forward(takeRest());
        } else forward(piece);
      }
      if (start < d.length && !dropping) {
        const piece = start === 0 ? d : d.slice(start);
        parts.push(piece);
        partsLen += piece.length;
        if (partsLen > MAX_LINE) {
          parts = [];
          partsLen = 0;
          dropping = true;
          this.#err(`dropped a line of jade's output longer than ${MAX_LINE} characters`);
        }
      }
      this.#pressure();
    });
    const report = (code: number | null, extra?: string) => {
      if (this.#exited) return;
      if (parts.length > 0 && !dropping) forward(takeRest());
      this.#exited = true;
      this.#ended();
      clearInterval(this.#pinger);
      clearInterval(this.#resume);
      clearTimeout(this.#timer);
      for (const st of this.#sessions.values()) clearTimeout(st.timer);
      if (errRest) this.#err(errRest.replace(/\r$/, ""));
      if (extra) this.#err(extra);
      this.#o.onExit();
      const exit = { $exit: code, stderr: this.#tail.join("\n") };
      for (const c of [...this.#clients]) {
        // 别的页面要求重启的：说明一声，它们自己连到新的
        this.#send(c, JSON.stringify(this.#restarter && this.#restarter !== c ? { ...exit, restart: true } : exit));
        c.ws.close();
      }
    };
    child.on("error", (e) => report(null, `cannot start jade: ${e.message}`));
    child.on("close", (code) => report(code));
    child.stdin.on("error", () => {});
  }

  /** 页面收得慢：只有它一个时暂停读 jade 的输出；有别的页面时不拖累它们，积压太多又一直降不下来就断开它 */
  #pressure(): void {
    if (this.#clients.size > 1) {
      for (const c of [...this.#clients]) {
        if (c.ws.bufferedAmount > WS_DROP_MAX) this.#drop(c);
        else if (c.ws.bufferedAmount > WS_DROP) this.#watchBehind(c);
      }
      return;
    }
    const slow = () => this.#clients.size === 1 && [...this.#clients][0]!.ws.bufferedAmount > WS_HIGH_WATER / 2;
    if (this.#resume || ![...this.#clients].some((c) => c.ws.bufferedAmount > WS_HIGH_WATER)) return;
    this.#child.stdout.pause();
    this.#resume = setInterval(() => {
      if (slow()) return;
      clearInterval(this.#resume);
      this.#resume = undefined;
      this.#child.stdout.resume();
    }, 50);
    this.#resume.unref?.();
  }

  /** 收得下去、只剩它一个页面了（改成暂停读 jade）就不管了；一直降不下来就断开 */
  #watchBehind(c: Client): void {
    if (c.behind) return;
    const ms = this.#o.dropMs ?? WS_DROP_MS;
    const since = Date.now();
    c.behind = setInterval(() => {
      const over = c.ws.bufferedAmount > WS_DROP && this.#clients.size > 1;
      if (over && Date.now() - since < ms) return;
      clearInterval(c.behind);
      c.behind = undefined;
      if (over) this.#drop(c);
    }, Math.min(1000, ms / 4));
    c.behind.unref?.();
  }
}

function stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return Promise.resolve();
  return new Promise((done) => {
    let finished = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let giveUpTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      if (giveUpTimer) clearTimeout(giveUpTimer);
      done();
    };
    const termTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        giveUpTimer = setTimeout(finish, 500);
      }, KILL_MS);
    }, STOP_MS);
    child.once("close", finish);
    child.once("error", finish);
    // 输出被慢的页面暂停着时，不接着读就等不到 close
    child.stdout.resume();
    try {
      child.stdin.end();
    } catch {}
  });
}
