// 外壳的状态：普通的对象，加上把 jade 的通知落进去的函数（desktop.md 第 6 节）。
// 这些函数直接改传进来的对象，界面用 Solid 的 produce 调它们；测试直接拿普通对象测，不用窗口。

import type { ActivityData } from "./activity.ts";
import type { AskParams, CardBlock, FileChange, InitializeResult, InputParams, Item, ModelInfo, SelectParams, SessionSummary, StatusSegment, Step, StepDetails, Text } from "./protocol.ts";

/** 一个会话最多留这么多项，更早的丢掉，往上翻时再用 session/items 取（desktop.md 第 9 节） */
export const MAX_ITEMS = 500;
/** 轨迹最多留这么多步（同 jade 的 session/trace 一次给的），更早的丢掉 */
export const MAX_STEPS = 5000;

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
  /** 正在流式输出的文字（模型的回复完整到了就丢掉） */
  delta?: { kind: "text" | "thinking"; text: string };
  busy?: string;
  /** 正在跑的这一轮从什么时候开始（毫秒时间戳）：jade 给了 since 就用它，没给时从窗口收到 busy 时算 */
  busySince?: number;
  queued: string[];
  /** 正在跑的工具的进度行：toolUseId → 一行 */
  progress: Record<string, Text>;
  commandProgress?: Text;
  /** 状态栏：插件 → 它的一段 */
  status: Record<string, StatusSegment>;
  /** 状态栏的用量（usage 通知）：上下文、输出速度、缓存命中率、累计输入输出 */
  usage: UsageInfo;
  /** 这个会话用的模型（session/open 的 model，之后跟着带 session 的 model 通知）；没有时看工作区的默认 */
  model?: ModelInfo;
  /**
   * 这个会话记着的模型已经不在保存的模型里了（jade 发来带 session、不带 model 的 model 通知，或者 session/open 没给 model）：
   * 它的请求会失败，界面显示"模型不在了"，不拿工作区的默认顶替
   */
  modelMissing?: boolean;
  /** 输入框上方：插件 → 它的一块 */
  panels: Record<string, Text>;
  /** 有对话框在等回答 */
  attention: boolean;
  /** jade 要改输入框（draft/set、draft/insert）：每次改 version 加一，输入框据此照着改 */
  draft: { text: string; version: number; insert?: boolean };
  hint?: string;
  /** 展开过的项：item/details 取来的完整内容 */
  details: Record<string, { details?: Text; card?: CardBlock[] }>;
  /** 子 Agent 的对话（session/watch，只读）：从哪个会话打开的 */
  watch?: { parent: string };
  /** 看的是对话还是轨迹 */
  view?: "chat" | "trace";
  /** 轨迹：第一次切过去时取（session/trace），之后跟着 trace 通知 */
  trace?: TraceState;
}

/** usage 通知（jade/desktop 的 usage.ts）：没带的部分不变 */
export interface UsageInfo {
  /** 最近一次回复的输入加输出 */
  context?: number;
  /** token/s；live 是还在输出、按字数估的 */
  speed?: { tps: number; live?: true };
  /** 缓存命中率 0–1：这一次的、本会话当前模型累计的 */
  cache?: { last: number; avg: number };
  /** 本会话累计的输入和输出（含插件请求、子 Agent 和压缩） */
  spent?: { input: number; output: number };
}

export interface TraceState {
  steps: Step[];
  /** 更早的步骤没取（太长的会话只给最近的） */
  more: boolean;
  /** 选中的一步，和取来的展开内容 */
  selected?: string;
  details: Record<string, StepDetails | { error: string }>;
}

/** 轨迹的几步到了：已有的换掉，新的按 seq 放进去 */
export function putSteps(t: TraceState, steps: Step[]): void {
  for (const step of steps) {
    const at = t.steps.findIndex((x) => x.id === step.id);
    if (at !== -1) {
      t.steps[at] = step;
      continue;
    }
    let i = t.steps.length;
    while (i > 0 && t.steps[i - 1]!.seq > step.seq) i--;
    t.steps.splice(i, 0, step);
  }
  if (t.steps.length > MAX_STEPS) {
    t.steps.splice(0, t.steps.length - MAX_STEPS);
    t.more = true;
  }
}

/**
 * 窗口自己问的确认（例如删除前）：第一个选项是要做的事（危险的，红色），标着 current 的是取消（默认）；
 * 说明是普通文字，不是 jade 发来的终端文本。subject 是要处理的东西的名字（会话标题、文件夹名），在标题下面单独一块显示；
 * icon 是左边的图标，默认是删除
 */
export type Confirm = { subject?: string; icon?: "remove" | "update" };
/** 等用户回答的对话框（ui/select、ui/input）。ws 是问的那个 jade 的工作区；confirm 见 Confirm */
export type Dialog = { key: number; ws?: string; session?: string; confirm?: Confirm } & (
  | { kind: "select"; params: SelectParams }
  | { kind: "input"; params: InputParams }
  | { kind: "ask"; params: AskParams }
);

/**
 * 现在该显示的对话框：不属于任何会话的，或者属于正在看的会话的，最早的那个（同一个会话一次只显示一个，后来的排队）。
 * 是 ask_user 的问题（kind ask）而且它的会话开着时，问题显示在输入框的位置，不是盖在窗口上
 */
export const shownDialog = (a: AppState): Dialog | undefined => a.dialogs.find((d) => d.session === undefined || d.session === a.current || !a.sessions[d.session]);

/**
 * 画在输入框位置的对话框：jade 在一个开着的会话里问的（ask_user、审批、/model 的提问……），不盖住对话。
 * 窗口自己问的确认（删除前）和不属于开着的会话的，照旧盖在窗口上（Dialogs）
 */
export const inlineDialog = (a: AppState): Dialog | undefined => {
  const d = shownDialog(a);
  return d && !d.confirm && d.session !== undefined && a.sessions[d.session] ? d : undefined;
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
  /** 显示和起 jade 用的路径（用户选的、或者索引里记的写法） */
  cwd: string;
  process: "stopped" | "starting" | "ready" | "failed";
  info?: InitializeResult;
  /** 起不来、退出了：给用户看的原因 */
  failure?: string;
  model?: ModelInfo;
  mode?: string;
  /** 会话索引里这个目录的会话，最近的在前 */
  sessions: SessionSummary[];
  /** 索引里还有更早的 */
  more: boolean;
  /** 用户加的文件夹（只从索引来的是 false） */
  pinned: boolean;
  /** 握手后取的：命令（"/" 的列表）、补全的触发字符、插件的键、权限模式 */
  commands?: CommandInfo[];
  completions?: CompletionInfo[];
  keys?: string[];
  modes?: { name: string; description: string }[];
}

export interface CommandInfo {
  name: string;
  args?: string;
  description?: string;
  prefix?: string;
  prefixHint?: string;
}

export interface CompletionInfo {
  trigger: string;
  label: string;
  hint?: string;
}

/** diff 审阅里一个文件的 diff（turn/diff 取来的） */
export interface ReviewFile {
  loading?: true;
  patch?: string;
  binary?: true;
  tooLarge?: true;
  error?: string;
}

/** 右侧的 diff 审阅（desktop.md 5.5）：一个会话的一轮，选中的文件，取过的文件 */
export interface Review {
  session: string;
  turn: string;
  /** 这一轮改了的文件（打开时从 turn 项抄来：那一项之后可能被挤出对话） */
  changes: FileChange[];
  path: string;
  files: Record<string, ReviewFile>;
}

export interface AppState {
  /** 键是 keyOf(路径) */
  workspaces: Record<string, WorkspaceState>;
  /** 用户加的文件夹，按加的顺序 */
  folders: string[];
  /** 选中的工作区：没有会话开着时"新会话"开在这里 */
  selected?: string;
  /** 打开着的会话（全部工作区的） */
  sessions: Record<string, SessionState>;
  current?: string;
  dialogs: Dialog[];
  toasts: Toast[];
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
  /** 空白页的方块图（activity）：几个指标各自按日期分组；还没取到时没有 */
  activity?: ActivityData;
  /** 插件的按钮正在做的：插件 → 最近一行进度（plugins/progress） */
  pluginProgress: Record<string, Text>;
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

export type SettingsPage = "general" | "models" | "plugins" | "permissions" | "about" | (string & {});

export const emptyApp = (): AppState => ({ workspaces: {}, folders: [], sessions: {}, dialogs: [], toasts: [], jobs: {}, pluginProgress: {} });

/** 工作区的键：同一个目录的不同写法（大小写、斜杠、末尾的分隔符）算一个 */
export function keyOf(cwd: string): string {
  const p = cwd.replace(/[\\/]+$/, "");
  return /^[A-Za-z]:/.test(p) || p.startsWith("\\\\") ? p.replace(/\//g, "\\").toLowerCase() : p;
}

export const emptyWorkspace = (cwd: string, pinned: boolean): WorkspaceState => ({ cwd, process: "stopped", sessions: [], more: false, pinned });

/**
 * 侧栏列出的工作区：用户加的按加的顺序在前，只从索引来的按最近用过排在后面。
 * 既不是用户加的、索引里也没有会话、也没开着会话、也没选中的不列；用户目录选中了也不列（它是没选文件夹时的默认）
 */
export function shownWorkspaces(a: AppState): string[] {
  const recent = (k: string) => a.workspaces[k]?.sessions[0]?.at ?? "";
  const open = new Set(Object.values(a.sessions).map((s) => s.ws));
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
  more: false,
  queued: [],
  progress: {},
  status: {},
  usage: {},
  panels: {},
  attention: false,
  draft: { text: "", version: 0 },
  details: {},
});

/** 一项在对话里的位置：有 seq 的就是 seq，print 排在它的 after 那一项之后 */
const position = (i: Item) => ("seq" in i ? i.seq : i.after + 0.5);

/** 放进一项：同 id 的换掉，否则按位置插进去（同位置的排在后面） */
export function putItem(s: SessionState, item: Item): void {
  const at = s.items.findIndex((i) => i.id === item.id);
  if (at !== -1) {
    s.items[at] = item;
    return;
  }
  const p = position(item);
  let i = s.items.length;
  while (i > 0 && position(s.items[i - 1]!) > p) i--;
  s.items.splice(i, 0, item);
  const cap = s.cap ?? MAX_ITEMS;
  if (s.items.length > cap) {
    s.items.splice(0, s.items.length - cap);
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

/** 落一条和会话有关的通知；不认识的忽略（desktop.md 3：双方都要忽略不认识的通知） */
export function applySession(s: SessionState, method: string, p: Record<string, unknown>): void {
  switch (method) {
    case "item/add":
    case "item/update": {
      const item = p.item as Item;
      putItem(s, item);
      // 模型的回复完整到了：攒着的增量不要了
      if (item.kind === "assistant" || item.kind === "thinking") s.delta = undefined;
      // 工具不在跑了：去掉它的进度行
      if (item.kind === "tool" && item.state !== "running") delete s.progress[item.toolUseId];
      return;
    }
    case "delta": {
      const kind = p.kind as "text" | "thinking" | "reset";
      if (kind === "reset") s.delta = undefined;
      else if (s.delta?.kind === kind) s.delta.text += p.text as string;
      else s.delta = { kind, text: p.text as string };
      return;
    }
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
      return;
    case "status": {
      const plugin = p.plugin as string;
      if (p.segment === undefined) delete s.status[plugin];
      else s.status[plugin] = p.segment as StatusSegment;
      return;
    }
    case "usage": {
      const { session: _, ...info } = p as unknown as UsageInfo & { session: string };
      s.usage = { ...s.usage, ...info };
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
    case "trace":
      if (s.trace) putSteps(s.trace, p.steps as Step[]);
      return;
    default:
      return;
  }
}

/** session/open、session/replaced 给的模型：没给而工作区有默认模型时是会话记着的模型不在了（jade 不拿默认顶替） */
export const modelFields = (model: ModelInfo | undefined, w: WorkspaceState | undefined): Pick<SessionState, "model" | "modelMissing"> =>
  model ? { model } : w?.model ? { modelMissing: true } : {};

/**
 * 界面上显示的一个会话的模型：它自己的；子 Agent 的对话（watch）用打开它的会话的（子 Agent 用父会话那一轮的模型）；
 * 不知道会话的模型时用工作区的默认。missing：会话记着的模型不在了，不显示默认
 */
export function modelOf(a: AppState, session: string | undefined, ws: string): { model?: ModelInfo; missing?: true } {
  let s = session === undefined ? undefined : a.sessions[session];
  for (let i = 0; s?.watch && i < 10; i++) s = a.sessions[s.watch.parent];
  if (s?.modelMissing) return { missing: true };
  const model = s?.model ?? a.workspaces[ws]?.model;
  return model ? { model } : {};
}

/** 一个会话从窗口里去掉：连同从它打开的子 Agent 的对话、它的审阅；正看着的换成"没有会话" */
export function dropSession(app: AppState, id: string): void {
  for (const s of Object.values(app.sessions)) if (s.watch?.parent === id) dropSession(app, s.id);
  delete app.sessions[id];
  if (app.current === id) app.current = undefined;
  if (app.review?.session === id) app.review = undefined;
}

let toastKey = 0;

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

/** 落一条通知（ws 是发来它的那个 jade 的工作区）：带 session 的交给那个会话，不带 session 的模型和模式是这个工作区的，其余是整个窗口的 */
export function apply(app: AppState, ws: string, method: string, params: unknown): void {
  const p = (params ?? {}) as Record<string, unknown>;
  const w = app.workspaces[ws];
  switch (method) {
    case "model": {
      // 带 session 的是那个会话用的模型，不带的是这个工作区新会话的默认
      const s = typeof p.session === "string" ? app.sessions[p.session] : undefined;
      if (s) {
        s.model = p.model as ModelInfo | undefined;
        s.modelMissing = p.model === undefined ? true : undefined;
      } else if (w && p.session === undefined) w.model = p.model as ModelInfo | undefined;
      return;
    }
    case "mode":
      if (w) w.mode = p.mode as string;
      return;
    case "notify": {
      const s = typeof p.session === "string" ? app.sessions[p.session] : undefined;
      if (s && (p.level ?? "info") === "info") return note(s, `note:notify:${++toastKey}`, p.message as string);
      app.toasts.push({ key: ++toastKey, message: p.message as string, level: (p.level as string) ?? "info" });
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
      // /clear、/resume、/rewind：标签页里换了会话。新会话的对话由外壳接着取（app.ts 的 session/replaced），这之前是"加载中"；
      // 它用自己的模型（恢复的是它原来用的）
      const old = p.session as string;
      const next = p.next as { session: string; title?: string; model?: ModelInfo };
      const current = app.current === old;
      dropSession(app, old);
      app.sessions[next.session] = { ...emptySession(next.session, ws, next.title), loading: true, ...modelFields(next.model, w) };
      if (current) app.current = next.session;
      return;
    }
    case "session/closed": {
      const id = p.session as string;
      dropSession(app, id);
      return;
    }
    case "plugins/progress":
      app.pluginProgress[p.plugin as string] = p.line as Text;
      return;
    default: {
      const id = p.session as string | undefined;
      const s = id === undefined ? undefined : app.sessions[id];
      if (s) applySession(s, method, p);
    }
  }
}
