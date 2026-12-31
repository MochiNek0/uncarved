// 外壳的状态：普通的对象，加上把 jade 的通知落进去的函数（desktop.md 第 6 节）。
// 这些函数直接改传进来的对象，界面用 Solid 的 produce 调它们；测试直接拿普通对象测，不用窗口。

import { unwrap } from "solid-js/store";
import type { AskParams, CardBlock, FileChange, InitializeResult, InputParams, Item, Live, SelectParams, SessionSummary, StatusSegment, Text } from "./protocol.ts";

/** 一个会话最多留这么多项，更早的丢掉，往上翻时再用 session/items 取（desktop.md 第 9 节） */
export const MAX_ITEMS = 500;

/**
 * 发出去了、jade 还没回话的那条消息：先画在对话最后，不等一个来回（新会话还要等 jade 开好）。
 * 正式的到了就换成它（putItem），是命令、排了队、没发出去时收起（app.ts 的 submit）
 */
export interface Sending {
  item: Item & { kind: "user" };
  /** 发的时候对话到哪了：这之后的用户消息才是它 */
  after: number;
  /** jade 收下了，这一轮开始了 */
  taken?: boolean;
}

export interface SessionState {
  id: string;
  /** 它在哪个工作区（workspaces 的键） */
  ws: string;
  title?: string;
  /** 按日志顺序：有 seq 的按 seq，print 放在它的 after 之后 */
  items: Item[];
  /** 还有更早的项没取 */
  more: boolean;
  /** 最多留几项：平时 MAX_ITEMS；往上翻过时加上翻来的，新项到了不把它们挤掉 */
  cap?: number;
  /** 正在打开（session/open 和第一页还没回来）：先显示它的标题和"加载中"，不闪别的页面 */
  loading?: boolean;
  /** 正在生成的回复，按顺序一段一段的，画在 items 后面；正式的到了一段一段地换过去 */
  live: Live[];
  /** 从 live 换过来的项：项的 id → 那一段的 id。画的时候按它认，组件留着，不拆掉重画 */
  keys: Record<string, string>;
  busy?: string;
  /** 正在跑的这一轮从什么时候开始（毫秒时间戳）：jade 给了 since 就用它，没给时从窗口收到 busy 时算 */
  busySince?: number;
  queued: string[];
  sending?: Sending | undefined;
  /** 正在跑的工具的进度行：toolUseId → 一行 */
  progress: Record<string, Text>;
  commandProgress?: Text;
  /** 状态栏：插件 → 它的一段 */
  status: Record<string, StatusSegment>;
  /** 输入框上方：插件 → 它的一块 */
  panels: Record<string, Text>;
  /** 有对话框在等回答 */
  attention: boolean;
  /** jade 要改输入框（draft/set、draft/insert）：每次改 version 加一，输入框据此照着改 */
  draft: { text: string; version: number; insert?: boolean };
  /** 重连后代替了哪个还没说过话的会话：输入框把它的草稿接过来 */
  was?: string;
  /** 点了新会话、jade 还没开好时写在工作区的草稿里的字归它：输入框接过来以后去掉（app.tookDraft） */
  draftFrom?: string;
  hint?: string;
  /** 展开过的项：item/details 取来的完整内容 */
  details: Record<string, { details?: Text; card?: CardBlock[] }>;
  /** 子 Agent 的对话（session/watch，只读）：从哪个会话打开的 */
  watch?: { parent: string };
  /** 看的是对话（"chat"，默认）还是插件的会话视图（会话视图插槽的 id，例如 jade/trace 的 "trace"） */
  view?: string;
}

/**
 * 窗口自己问的确认（例如删除前）：第一个选项是要做的事（危险的，红色），标着 current 的是取消（默认）；
 * 说明是普通文字，不是 jade 发来的终端文本。subject 是要处理的东西的名字（会话标题、文件夹名），在标题下面单独一块显示；
 * icon 是左边的图标，默认是删除；pending：说明还没取到（要删几个会话），取到之前不能确认
 */
export type Confirm = { subject?: string; icon?: "remove" | "update"; pending?: boolean };
/** 等用户回答的对话框（ui/select、ui/input）。ws 是问的那个 jade 的工作区；confirm 见 Confirm */
export type Dialog = { key: number; ws?: string; session?: string; confirm?: Confirm } & (
  | { kind: "select"; params: SelectParams }
  | { kind: "input"; params: InputParams }
  | { kind: "ask"; params: AskParams }
);

/**
 * 现在该显示的对话框：不属于任何会话的，或者属于正在看的会话的，最早的那个（同一个会话一次只显示一个，后来的排队）。
 * 是 ask_user 的问题（kind ask）而且它的会话开着时，问题显示在输入框的位置，不是盖在窗口上。
 * 窗口自己问的确认是用户刚点出来的：不排在 jade 的问题后面，不然点了删除什么都不出现
 */
export const shownDialog = (a: AppState): Dialog | undefined => a.dialogs.find((d) => d.confirm) ?? asked(a);
const asked = (a: AppState): Dialog | undefined => a.dialogs.find((d) => !d.confirm && (d.session === undefined || d.session === a.current || !a.sessions[d.session]));

/**
 * 画在输入框位置的对话框：jade 在一个开着的会话里问的（ask_user、审批、/model 的提问……），不盖住对话。
 * 窗口自己问的确认（删除前）和不属于开着的会话的，照旧盖在窗口上（Dialogs）
 */
export const inlineDialog = (a: AppState): Dialog | undefined => {
  // 盖着确认的时候也还在：卸掉的话，回答了一半的就没了
  const d = asked(a);
  return d && d.session !== undefined && a.sessions[d.session] ? d : undefined;
};

/** 盖在窗口上的对话框：窗口自己问的确认、不属于开着的会话的 */
export const overlayDialog = (a: AppState): Dialog | undefined => {
  const d = shownDialog(a);
  return d?.confirm || !inlineDialog(a) ? d : undefined;
};

export interface Toast {
  key: number;
  message: string;
  level: string;
  /** UI.notice 的 id：同一个 id 原地改写 */
  id?: string;
  /** 带一个按钮：打开网页（桌面版的下载页）或者做一件事（重启并更新）；有它的提示留得久一些 */
  link?: { label: string; url?: string; run?: () => void };
}

export interface Job {
  job: number;
  ws: string;
  canStop?: boolean;
  session?: string;
  kind?: string;
  title: string;
  status?: string;
  done?: boolean;
  tail?: Text;
}

/**
 * 一个工作区（文件夹，desktop.md 2.2）：用户加的，或者会话索引里出现过的。有会话开着时有它自己的 jade 进程；
 * 模型和模式是进程的，所以记在这里
 */
export interface WorkspaceState {
  /** 在空白页上发的，会话还没开好：开好了交给它 */
  sending?: Sending | undefined;
  /** 显示和起 jade 用的路径（用户选的、或者索引里记的写法） */
  cwd: string;
  process: "stopped" | "starting" | "ready" | "failed";
  info?: InitializeResult;
  /** 和 jade --web 的连接断了，正在重连（app.ts 的 recover）：会话和草稿都留着 */
  lost?: boolean;
  /** 起不来、退出了：给用户看的原因 */
  failure?: string;
  /** 会话索引里这个目录的会话，最近的在前 */
  sessions: SessionSummary[];
  /** 索引里还有更早的 */
  more: boolean;
  /** 用户加的文件夹（只从索引来的是 false） */
  pinned: boolean;
  /** 握手后取的：命令（"/" 的列表）、补全的触发字符、插件的键 */
  commands?: CommandInfo[];
  completions?: CompletionInfo[];
  keys?: string[];
}

export interface CommandInfo {
  name: string;
  args?: string;
  description?: string;
  prefix?: string;
  prefixHint?: string;
  /** 能做同一件事的页的 id（commands@1 的 Command.page）；有这一页时不列 */
  page?: string;
}

export interface CompletionInfo {
  trigger: string;
  label: string;
  hint?: string;
}

/** 右侧的 diff 审阅（desktop.md 5.5）：一个会话的一轮、选中的文件；diff 由声明了 turnChanges 的插件 tab（jade/undo）取、画 */
export interface Review {
  session: string;
  turn: string;
  /** 这一轮改了的文件（打开时从 turn 项抄来：那一项之后可能被挤出对话） */
  changes: FileChange[];
  path: string;
}

/** 开着的会话处在哪一步：侧栏标题左边的点按它上色 */
export type Phase = "attention" | "busy" | "failed" | "idle";

export interface AppState {
  /** 键是 keyOf(路径) */
  workspaces: Record<string, WorkspaceState>;
  /** 用户加的文件夹，按加的顺序 */
  folders: string[];
  /** 选中的工作区：没有会话开着时"新会话"开在这里 */
  selected?: string;
  /** 打开着的会话（全部工作区的） */
  sessions: Record<string, SessionState>;
  /** jade --web 报告的全部开着的会话（sessions/open），包括别的设备开的：会话 → 工作区、状态 */
  live: Record<string, { ws: string; phase: Phase; title?: string; jobs?: true }>;
  /** 点了删除、jade 还没删完的会话和文件夹（键是会话 ID、工作区）：侧栏那一行写着"正在删除" */
  removing: Record<string, true>;
  /** 没在看的时候跑完了一轮、还没点开看的会话 */
  unread: Record<string, true>;
  current?: string;
  dialogs: Dialog[];
  toasts: Toast[];
  /** 最近弹过的提示（级别 + 文字）和时间：同一条不反复弹，见 REPEAT_MS */
  toasted: Record<string, number>;
  /** 键是 "工作区键#job"：每个 jade 的 job 编号各自从 1 开始 */
  jobs: Record<string, Job>;
  review?: Review;
  /** 侧栏的列表还没取到（启动时）：侧栏显示加载动画 */
  listing?: boolean;
  /** 用户目录的工作区：没选文件夹时新会话开在这里（同 deepseek-harness 在用户目录起它的服务），它自己不列在侧栏 */
  home?: string;
  /** 开着的设置和它的哪一页 */
  settings?: SettingsPage;
  /** 中间显示的是插件注册的侧栏页（例如 jade/schedule 的定时任务页），盖住会话和空白页；选会话、文件夹、回方块图时关掉 */
  page?: string;
  /** 找不到 jade：中间是装 jade 的页（ui/Setup.tsx），装好、找到了就没有 */
  setup?: SetupState;
}

/** 装 jade 的页 */
export interface SetupState {
  /** missing：等用户选；checking：在重新找；installing：npm 在装；failed：npm 装失败了 */
  phase: "missing" | "checking" | "installing" | "failed";
  /** node --version（v22.18.0），没有 Node 时没有 */
  node?: string;
  /** 有没有 npm：有才能在窗口里装 */
  npm: boolean;
  /** npm 输出的最后几行 */
  log: string[];
}

export type SettingsPage = "general" | "remote" | "about" | (string & {});

export const emptyApp = (): AppState => ({ workspaces: {}, folders: [], sessions: {}, live: {}, removing: {}, unread: {}, dialogs: [], toasts: [], toasted: {}, jobs: {} });

/** 工作区的键：同一个目录的不同写法（大小写、斜杠、末尾的分隔符）算一个 */
export function keyOf(cwd: string): string {
  const p = cwd.replace(/[\\/]+$/, "");
  // 根目录：空的键会被当成没有工作区
  if (!p && cwd.startsWith("/")) return "/";
  return /^[A-Za-z]:/.test(p) || p.startsWith("\\\\") ? p.replace(/\//g, "\\").toLowerCase() : p;
}

export const emptyWorkspace = (cwd: string, pinned: boolean): WorkspaceState => ({ cwd, process: "stopped", sessions: [], more: false, pinned });

/**
 * 侧栏列出的工作区：用户加的按加的顺序在前，只从索引来的按最近用过排在后面。
 * 既不是用户加的、索引里也没有会话、也没开着会话、也没选中的不列；用户目录选中了也不列（它是没选文件夹时的默认）
 */
export function shownWorkspaces(a: AppState): string[] {
  const recent = (k: string) => a.workspaces[k]?.sessions[0]?.at ?? "";
  // 别的设备开着的也算；还没说过话的（没有标题）不算
  const open = new Set([...Object.values(a.sessions), ...Object.values(a.live).filter((x) => x.title)].map((s) => s.ws));
  const others = Object.keys(a.workspaces)
    .filter((k) => !a.folders.includes(k))
    .filter((k) => a.workspaces[k]!.sessions.length > 0 || open.has(k) || (a.selected === k && k !== a.home))
    .sort((x, y) => recent(y).localeCompare(recent(x)));
  return [...a.folders.filter((k) => a.workspaces[k]), ...others];
}

/** 状态栏只显示当前会话的任务；没有会话或任务时不显示入口 */
export function jobsInSession(jobs: AppState["jobs"], session: string | undefined): [string, Job][] {
  return session === undefined ? [] : Object.entries(jobs).filter(([, job]) => job.session === session);
}

export const emptySession = (id: string, ws: string, title?: string): SessionState => ({
  id,
  ws,
  ...(title ? { title } : {}),
  items: [],
  live: [],
  keys: {},
  more: false,
  queued: [],
  progress: {},
  status: {},
  panels: {},
  attention: false,
  draft: { text: "", version: 0 },
  details: {},
});

let sendingKey = 0;
/** 发这条时先画出来的样子；不该先画的 undefined：命令不是对话里的一条消息，在跑时发的可能是排队，正在打开的还不知道对话到哪了 */
export function sendingOf(w: WorkspaceState | undefined, s: SessionState | undefined, text: string, images: readonly { url: string; name: string }[]): Sending | undefined {
  if ((s ?? w)?.sending || s?.busy || s?.loading || s?.queued.length) return undefined;
  const first = [...text][0];
  // 命令的列表还没取到：不是字开头的都可能是简写（"!ls"）
  if (first === "/" || (first !== undefined && (w?.commands ? w.commands.some((c) => c.prefix === first) : !/[\p{L}\p{N}\s]/u.test(first)))) return undefined;
  const after = s?.items.reduce((n, i) => ("seq" in i ? Math.max(n, i.seq) : n), -1) ?? -1;
  const card: CardBlock[] = images.map((i) => ({ type: "image", ref: i.url, alt: i.name }));
  return { after, item: { kind: "user", id: `sending:${++sendingKey}`, seq: Number.MAX_SAFE_INTEGER, text, ...(card.length ? { card } : {}) } };
}

/** 一项在对话里的位置：有 seq 的就是 seq，print 排在它的 after 那一项之后 */
const position = (i: Item) => ("seq" in i ? i.seq : i.after + 0.5);

/** 放进一项：同 id 的换掉，否则按位置插进去（同位置的排在后面） */
export function putItem(s: SessionState, item: Item): void {
  const at = s.items.findIndex((i) => i.id === item.id);
  if (at !== -1) {
    const old = s.items[at]!;
    // 还在跑的时候取的完整内容，跑完就旧了：展开着的会重新取
    if (old.kind === "tool" && item.kind === "tool" && old.state !== item.state) delete s.details[item.id];
    s.items[at] = item;
    return;
  }
  // 界面上是同一个组件，不拆掉重画
  if (item.kind === "user" && s.sending && item.seq > s.sending.after) {
    s.keys[item.id] = s.sending.item.id;
    s.sending = undefined;
  }
  const p = position(item);
  let i = s.items.length;
  while (i > 0 && position(s.items[i - 1]!) > p) i--;
  s.items.splice(i, 0, item);
  const cap = s.cap ?? MAX_ITEMS;
  if (s.items.length > cap) {
    // 取来的完整内容（可能有原图）一起丢掉，再翻回来、点开时重新取
    for (const old of s.items.splice(0, s.items.length - cap)) {
      delete s.details[old.id];
      delete s.keys[old.id];
    }
    s.more = true;
  }
}

/** 一页取来的项（session/items 从新往旧）：和已经有的合在一起 */
export function putPage(s: SessionState, items: Item[], more: boolean, older: boolean): void {
  // 往上翻来的一页放在最前面：上限加上它，不然一放进去就被当成最旧的丢掉
  if (older) s.cap = Math.max(s.cap ?? MAX_ITEMS, s.items.length + items.length);
  for (const item of items) putItem(s, item);
  // 往上翻的一页决定还有没有更早的；打开时的第一页也是（窗口自己加的说明行不算）
  if (older || s.items.filter((i) => !isNote(i)).length === items.filter((i) => !isNote(i)).length) s.more = more;
}

/** 重连之前：只经通知来的状态清掉，接上时 jade --web 会补发现在的（hub.ts）；断着的时候变没了的不会有通知 */
export function resetLive(s: SessionState): void {
  s.live = [];
  s.busy = undefined;
  s.busySince = undefined;
  s.commandProgress = undefined;
  s.queued = [];
  s.progress = {};
  s.status = {};
  s.panels = {};
  s.attention = false;
}

/**
 * 重连后最近的一页：断着的时候错过了更新，这一页盖住的范围以它为准（窗口里的输出和说明行不在日志里，留着；
 * 比这一页还新的是刚到的通知，也留着）。和已有的接不上（错过的比一页还多）时更早的不要了，往上翻再取，免得中间缺一段
 */
export function refreshPage(s: SessionState, items: Item[], more: boolean): void {
  const real = items.filter((i) => !isNote(i));
  if (!real.length) return putPage(s, items, more, false);
  const ids = new Set(items.map((i) => i.id));
  const first = Math.min(...real.map(position));
  const last = Math.max(...real.map(position));
  const joined = s.items.some((i) => !isNote(i) && ids.has(i.id));
  const had = new Map(s.items.map((i) => [i.id, unwrap(i)]));
  s.items = s.items.filter((i) => {
    if (ids.has(i.id)) return false;
    const p = position(i);
    if (p > last) return true;
    return p < first ? joined : i.kind === "print";
  });
  if (!joined) s.more = more;
  for (const item of items) {
    // 断着的时候变了的：以前取的完整内容旧了
    if (had.get(item.id) !== unwrap(item)) delete s.details[item.id];
    putItem(s, item);
  }
  // 不再留着的那些，完整内容也不留
  const kept = new Set(s.items.map((i) => i.id));
  for (const id of had.keys()) if (!kept.has(id)) delete s.details[id];
}

/** 正式的对话项到了：去掉它顶替的那一段，记下是哪一段 */
function settleLive(s: SessionState, item: Item): void {
  if (!s.live.length) return;
  // 一轮结束了还没换掉的（被中断、出错）：没有正式的了
  if (item.kind === "turn") s.live = [];
  // 工具开始时回复已经完整：没有正式的文字留不下来
  else if (item.kind === "tool") s.live = s.live.filter((x) => x.kind === "tool");
  else if (item.kind !== "assistant" && item.kind !== "thinking") return;
  let at = item.kind === "tool" ? s.live.findIndex((x) => x.kind === "tool" && x.name === item.name) : -1;
  if (at === -1) at = s.live.findIndex((x) => x.kind === item.kind);
  if (at === -1) return;
  s.keys[item.id] = s.live[at]!.id;
  s.live.splice(at, 1);
}

/** 每一段在界面里的编号：jade 重启后它的 part 从头数，不能直接拿来认组件 */
let liveKey = 0;

/** 正在生成的回复来了一段（jade 那边怎么分段见 plugins/desktop/live.ts） */
function growLive(s: SessionState, p: Record<string, unknown>): void {
  if (p.kind === "reset") {
    s.live = [];
    return;
  }
  const kind = p.kind === "text" ? "assistant" : (p.kind as "thinking" | "tool");
  const part = p.part as number | undefined;
  const had = s.live.find((x) => x.part === part && x.kind === kind);
  if (kind === "tool") {
    const now = { name: p.name as string, call: p.call as Text, chars: p.chars as number };
    if (had) return void Object.assign(had, now);
    const id = `live:${++liveKey}`;
    push(s, { kind, id, seq: Number.MAX_SAFE_INTEGER, toolUseId: id, state: "running", live: true, part, ...now } as Live);
  } else if (had?.kind === kind) had.text += p.text as string;
  else push(s, { kind, id: `live:${++liveKey}`, seq: Number.MAX_SAFE_INTEGER, text: p.text as string, live: true, part } as Live);
}
function push(s: SessionState, x: Live): void {
  for (const was of s.live) if (was.kind !== "tool") was.done = true;
  s.live.push(x);
}

/** 落一条和会话有关的通知；不认识的忽略（desktop.md 3：双方都要忽略不认识的通知） */
export function applySession(s: SessionState, method: string, p: Record<string, unknown>): void {
  switch (method) {
    case "item/add":
    case "item/update": {
      const item = p.item as Item;
      if (method === "item/add" && !s.items.some((i) => i.id === item.id)) settleLive(s, item);
      putItem(s, item);
      // 工具不在跑了：去掉它的进度行
      if (item.kind === "tool" && item.state !== "running") delete s.progress[item.toolUseId];
      return;
    }
    case "delta":
      return growLive(s, p);
    case "progress": {
      const id = p.toolUseId as string;
      if (p.line === undefined) delete s.progress[id];
      else s.progress[id] = p.line as Text;
      return;
    }
    case "command/progress":
      s.commandProgress = p.text as Text | undefined;
      return;
    case "session/phase":
      if (!p.busy) s.busySince = undefined;
      else if (typeof p.since === "number") s.busySince = p.since;
      else if (!s.busy) s.busySince = Date.now();
      s.busy = p.busy as string | undefined;
      s.queued = (p.queued as string[] | undefined) ?? [];
      if (!s.busy) s.commandProgress = undefined;
      // 这一轮没留下这条消息就结束了（马上中断、出错）
      if (!s.busy && s.sending?.taken) s.sending = undefined;
      return;
    case "status": {
      const plugin = p.plugin as string;
      if (p.segment === undefined) delete s.status[plugin];
      else s.status[plugin] = p.segment as StatusSegment;
      return;
    }
    case "panel": {
      const plugin = p.plugin as string;
      if (p.text === undefined) delete s.panels[plugin];
      else s.panels[plugin] = p.text as Text;
      return;
    }
    case "session/attention":
      s.attention = p.waiting === true;
      return;
    case "draft/set":
      s.draft = { text: (p.text as string | undefined) ?? "", version: s.draft.version + 1 };
      return;
    case "draft/insert":
      s.draft = { text: (p.text as string | undefined) ?? "", version: s.draft.version + 1, insert: true };
      return;
    case "draft/hint":
      s.hint = p.text as string | undefined;
      return;
    default:
      return;
  }
}

/** 正看着的会话：子 Agent 的对话算在打开它的会话上；插件的页盖住时没有 */
export function viewed(app: AppState): string | undefined {
  if (app.page || !app.current) return undefined;
  return app.sessions[app.current]?.watch?.parent ?? app.current;
}

/** 一个会话跑完了一轮：没在看它就记成未读 */
export function finishedUnseen(app: AppState, id: string): void {
  if (app.sessions[id] && !app.sessions[id].watch && viewed(app) !== id) app.unread[id] = true;
}

/** 最近结束的一轮；重连前后比一比，知道断着的时候有没有跑完 */
export const lastTurn = (s: SessionState): string | undefined => {
  const t = s.items.findLast((i) => i.kind === "turn");
  return t?.kind === "turn" && t.reason !== "aborted" ? t.id : undefined;
};

/** 一个会话从窗口里去掉：连同从它打开的子 Agent 的对话、它的审阅；正看着的换成"没有会话" */
export function dropSession(app: AppState, id: string): void {
  for (const s of Object.values(app.sessions)) if (s.watch?.parent === id) dropSession(app, s.id);
  delete app.sessions[id];
  delete app.unread[id];
  if (app.current === id) app.current = undefined;
  if (app.review?.session === id) app.review = undefined;
}

let toastKey = 0;
/** 同一条提示（不是错误）这么久之内只弹一次：每个文件夹的 jade 启动时会各说一遍同样的话 */
const REPEAT_MS = 10 * 60_000;

/** 不在日志里的项：窗口自己加的说明行（会话的 info 通知，例如"loaded instructions"）和系统提示词，翻页时不算 */
export const isNote = (i: Item) => i.id.startsWith("note:") || i.kind === "system";

/**
 * 会话的 info 通知、会话的 notice 放进对话，成一行字（同终端界面），不弹提示；同一个 id 的 notice 原地改写，
 * 例如模型请求失败后重试的倒计时只占一行。警告、错误按 level 着色
 */
function note(s: SessionState, id: string, message: Text) {
  // 放在最后一项之后，系统提示词也算（请求失败的重试说明在它下面）
  const last = s.items.filter((i) => !i.id.startsWith("note:")).at(-1);
  const after = last ? ("seq" in last ? last.seq : last.after) : 0;
  const at = s.items.findIndex((i) => i.id === id);
  if (at !== -1) s.items[at] = { ...(s.items[at] as Extract<Item, { kind: "print" }>), text: message };
  else putItem(s, { kind: "print", id, after, text: message });
}

/** 通知的文字按 level 着色：info 照常（说明行本身是淡色的） */
const leveled = (message: string, level: string | undefined): Text =>
  level === "warning" ? { text: message, style: "warn" } : level === "error" ? { text: message, style: "error" } : message;

/** 落一条通知（ws 是发来它的那个 jade 的工作区）：带 session 的交给那个会话，不带 session 的模型是这个工作区的，其余是整个窗口的 */
export function apply(app: AppState, ws: string, method: string, params: unknown): void {
  const p = (params ?? {}) as Record<string, unknown>;
  const w = app.workspaces[ws];
  switch (method) {
    case "notify": {
      const s = typeof p.session === "string" ? app.sessions[p.session] : undefined;
      const message = p.message as string;
      const level = (p.level as string) ?? "info";
      // 会话里的提示和警告是对话里的一行，不弹出来；只有错误才弹（出错的会话可能不是正看着的）
      if (s && level !== "error") {
        const text = leveled(message, level);
        const last = s.items.at(-1);
        const same = last?.kind === "print" && last.id.startsWith("note:") && JSON.stringify(last.text) === JSON.stringify(text);
        return same ? undefined : note(s, `note:notify:${++toastKey}`, text);
      }
      if (app.toasts.some((t) => t.message === message && t.level === level)) return;
      const key = `${level}:${message}`;
      const now = Date.now();
      if (level !== "error" && now - (app.toasted[key] ?? -Infinity) < REPEAT_MS) return;
      // 过了时间的不用再记
      for (const [k, at] of Object.entries(app.toasted)) if (now - at >= REPEAT_MS) delete app.toasted[k];
      app.toasted[key] = now;
      app.toasts.push({ key: ++toastKey, message, level });
      return;
    }
    case "notice": {
      // id 是发来它的 jade 进程里的编号（每个进程从 1 开始）：提示按工作区分开；对话里的说明行和 notify 的分开（都从 1 数）
      const id = `${ws}#${p.id as string}`;
      const s = typeof p.session === "string" ? app.sessions[p.session] : undefined;
      if (s) return note(s, `note:notice:${p.id as string}`, leveled(p.message as string, p.level as string | undefined));
      const at = app.toasts.findIndex((t) => t.id === id);
      const toast = { key: at === -1 ? ++toastKey : app.toasts[at]!.key, id, message: p.message as string, level: (p.level as string) ?? "info" };
      if (at === -1) app.toasts.push(toast);
      else app.toasts[at] = toast;
      return;
    }
    case "job/add":
    case "job/update": {
      const key = `${ws}#${p.job as number}`;
      app.jobs[key] = { ...app.jobs[key], ...(p as unknown as Job), ws };
      return;
    }
    case "job/remove":
      delete app.jobs[`${ws}#${p.job as number}`];
      return;
    case "session/replaced": {
      // /clear、/resume、/rewind：标签页里换了会话。新会话的对话由外壳接着取（app.ts 的 session/replaced），这之前是"加载中"
      const old = p.session as string;
      const next = p.next as { session: string; title?: string };
      const current = app.current === old;
      dropSession(app, old);
      app.sessions[next.session] = { ...emptySession(next.session, ws, next.title), loading: true };
      if (current) app.current = next.session;
      return;
    }
    case "session/closed": {
      const id = p.session as string;
      dropSession(app, id);
      return;
    }
    default: {
      const id = p.session as string | undefined;
      const s = id === undefined ? undefined : app.sessions[id];
      if (!s) return;
      applySession(s, method, p);
      const item = method === "item/add" ? (p.item as Item) : undefined;
      // 用户自己中断的：知道它停了
      if (item?.kind === "turn" && item.reason !== "aborted") finishedUnseen(app, s.id);
    }
  }
}
