// 浏览器一侧的插槽契约（web@1，docs/design/web.md 6.2）。
// 只有类型，没有运行时代码：插件的浏览器一半（plugin.json 的 "client"）只 `import type` 用，
// 入口导出 `export default function (web: WebAPI) { ... }`。
//
// 规则：
// - render 收到的是一个 DOM 元素，插件用什么框架都行；返回一个清理函数。
// - 审批、ask_user 的问题、插件清单变化这些对话框由界面自己画，不开插槽。
// - single / 优先级：同一个 id（或 block.type）只留一个，用户层 > bundled，同层按 plugin.json 的 replaces，否则先登记的胜。
// - 稳定性：`page` 已经由内置插件（schedule、models、settings、modes、update）在真实页面上验证，`composer` 由 models（模型选择器）、modes（权限模式）验证，`status` 由 cost（用量段）验证，`overview` 由 activity（方块图）验证，`view` 由 trace（轨迹）验证，`panel` 由 undo（diff 审阅）验证；其余插槽目前标为 `@experimental`，
//   在出现真实插件用法并冻结之前可能调整。

import type { Text } from "./index.ts";

/** 一个改了的文件：卡片里的文件列表、桌面版"这一轮改了哪些文件" */
export interface FileChange {
  path: string;
  status: "added" | "modified" | "deleted";
  added: number;
  removed: number;
}

/**
 * 卡片里的一块（docs/design/desktop.md 4.3）：宿主的画法，renderers@1 的渲染器、`WebContext.renderBlock` 用的都是它。外壳只认这几种，每种有固定的画法；
 * 不认识的 type 先问浏览器的 block 插槽，都没有再当 text 画，所以以后加种类不用改协议。路径用工作目录里的相对路径（正斜杠），其余用绝对路径
 */
export type CardBlock =
  /** 带样式的文字，退路 */
  | { type: "text"; text: Text }
  | { type: "markdown"; text: string }
  /** 代码：高亮、行号从 startLine 开始（默认 1） */
  | { type: "code"; lang?: string; path?: string; text: string; startLine?: number }
  /** unified diff 的各段（"@@ … @@" 开头，不带 ---/+++ 文件头） */
  | { type: "diff"; path: string; added: number; removed: number; patch: string }
  /** 命令的输出，等宽显示；ANSI 颜色由 jade 这一侧去掉 */
  | { type: "terminal"; command?: string; output: string; exitCode?: number }
  /** ref 是缩略图的 data URL（最长边 256 px） */
  | { type: "image"; ref: string; width?: number; height?: number; alt?: string }
  | { type: "files"; files: FileChange[] }
  | { type: "table"; columns: string[]; rows: Text[][] }
  /**
   * 用户对一组问题的回答（ask_user）：桌面版画成用户那一边的气泡，问题淡色、回答在下面；没有 answer 的是跳过了。
   * text 是同样内容的纯文字，不认识这一种的前端画它
   */
  | { type: "answers"; text: string; answers: { question: string; header?: string; answer?: string }[] };

/** 清理函数，卸载或撤销时调用 */
export type WebCleanup = void | (() => void);

/** 撤销一次插槽登记 */
export type WebDisposer = () => void;

/** 界面文字：静态字符串，或按当前语言（"en"、"zh" 等）返回字符串 */
export type WebText = string | ((locale: string) => string);

/** 插槽：设置里或侧栏里的一整页 */
export interface WebPage {
  id: string;
  /** 放在哪：sidebar（侧栏"新会话"下面，占中间区域，默认）或 settings（设置窗口里的一个标签页） */
  where?: "sidebar" | "settings";
  title: WebText;
  /** 图标名（宿主内置图标，例如 "schedule"、"puzzle"） */
  icon?: string;
  /** 排序，小的在前（默认 0） */
  order?: number;
  /** 由这一页替代的斜杠命令名（输入框 "/" 补全里不列，打出来照样能用） */
  commands?: readonly string[];
  render(el: HTMLElement, ctx: WebContext): WebCleanup;
}

/**
 * 插槽：侧栏里的一节
 * @experimental 尚无内置插件验证，冻结前形状可能调整
 */
export interface WebSidebarSection {
  id: string;
  title?: WebText;
  order?: number;
  render(el: HTMLElement, ctx: WebContext): WebCleanup;
}

/**
 * 插槽：会话标题栏（工具栏）右边的按钮或自定义控件，打开着会话时才有；管整个会话、不是往输入框里写东西的放这里（jade/voice 的朗读、通话用它）
 * @experimental 冻结前形状可能调整
 */
export interface WebToolbarAction {
  id: string;
  title: WebText;
  icon?: string;
  order?: number;
  /** 返回 false 时隐藏按钮 */
  when?(ctx: WebContext): boolean;
  /** 按钮模式：点一下执行；和 render 二选一 */
  run?(ctx: WebContext): void | Promise<void>;
  /** 自定义控件模式（会变样子的开关、弹出菜单）；给了 render 时按它画 */
  render?(el: HTMLElement, ctx: WebContext): WebCleanup;
}

/**
 * 插槽：右栏的 tab 种类（jade/undo 的 diff 审阅用它）。
 * `openPanel(id, args)` 打开时 render 的第三个参数是 args（要能 JSON 序列化）；同一种 tab 已经开着时：给了 args 就换成新的 args 重新挂载，不给只是切过去（照旧用原来的 args）
 */
export interface WebPanelKind {
  id: string;
  title: WebText;
  /** 右栏空白页入口卡片的一行说明；不给时不列在空白页上（只经 openPanel 或 turnChanges 打开） */
  description?: WebText;
  icon?: string;
  order?: number;
  /**
   * 这种 tab 看一轮改了的文件（diff 审阅）：用户在对话里点一轮改了的某个文件时，宿主打开它，args 是 `WebTurnChanges`。
   * 只跟着那个会话：换到别的会话时不显示。没有这样的 tab 种类时，点改了的文件是在右栏预览它
   */
  turnChanges?: boolean;
  /**
   * 这种 tab 能看哪些文件：扩展名，小写、不带点（jade/documents 的 Office 文件用它）。在右栏打开这样的文件时，宿主把它画在文件预览里，
   * 代替内置的预览；args 是 `WebFilePreview`，文件名、刷新、"用默认程序打开"仍由宿主画。文件可能变了时重新挂载。
   * 没有文件画不了，所以不列在右栏的"+"菜单和空白页上
   */
  files?: readonly string[];
  render(el: HTMLElement, ctx: WebContext, args?: unknown): WebCleanup;
}

/** 有 `files` 的 tab 种类画文件预览时收到的 args */
export interface WebFilePreview {
  /** 上下文的工作区里的相对路径（正斜杠）；工作区之外的文件是绝对路径 */
  path: string;
}

/** `turnChanges` 的 tab 打开时收到的 args */
export interface WebTurnChanges {
  session: string;
  /** 对话里 turn 项的 id */
  turn: string;
  /** 选中的文件（工作目录里的相对路径，正斜杠） */
  path: string;
  /** 这一轮改了的文件，同 turn 项的 changes */
  changes: { path: string; status: "added" | "deleted" | "modified"; added: number; removed: number }[];
}

/**
 * 插槽：卡片块的画法。优先于宿主内置块画法（code、diff、markdown、terminal 等）匹配，
 * 既可为新 CardBlock.type 提供渲染，也可覆盖内置块；不认识且无插件接管时退回按 text 画
 * @experimental 尚无内置插件验证，冻结前形状可能调整
 */
export interface WebBlockRenderer {
  /** 要画的 CardBlock.type */
  type: string;
  render(el: HTMLElement, block: Record<string, unknown>, ctx: WebContext): WebCleanup;
}

/** 插槽：输入框底部操作栏（`.input-actions`）里或输入框上方的按钮、自定义控件（jade/models 的模型选择器、jade/modes 的权限模式菜单用它） */
export interface WebComposerAction {
  id: string;
  title: WebText;
  icon?: string;
  order?: number;
  /**
   * 放在操作栏左侧（附件/模式旁，默认）还是右侧（模型选择器旁）。
   * "above"：操作栏上面自己占一行（要给 render），没画东西时不占地方；正在进行的事用它（jade/voice 录音时的波形和听到的字）。
   * "top"：输入框外面、紧挨着它的上方，靠左排成一行，没画东西时不占地方；整个会话的选择用它（jade/roles 的模式）
   */
  align?: "left" | "right" | "above" | "top";
  /** 由这个控件替代的斜杠命令名（输入框 "/" 补全里不列，打出来照样能用；同 WebPage.commands） */
  commands?: readonly string[];
  /** 返回 false 时隐藏 */
  when?(ctx: WebContext): boolean;
  /** 按钮模式：点一下执行；和 render 二选一 */
  run?(ctx: WebContext): void | Promise<void>;
  /** 自定义控件模式（如开关、弹出菜单）；给了 render 时按它画 */
  render?(el: HTMLElement, ctx: WebContext): WebCleanup;
}

/**
 * 插槽：底部状态栏里的自定义组件（jade/cost 的用量段用它）。终端界面也要显示的纯文字状态仍请用服务端 `ctx.status`。
 *
 * 状态栏一行放不下时一段段收起来、放进 ⋯ 菜单：render 画的元素里带 `data-status-part="名字"` 的可以收，
 * `data-status-order` 是收的先后（小的先收，默认 100；宿主自己的压缩 10、分支 20、花费 40，别的插件的文字段 100）。
 * 收起时宿主给元素加 `status-hidden` 类，⋯ 菜单里的文字是元素的 textContent，`t-warn` 等类当作语气。没标的元素不收
 */
export interface WebStatusItem {
  id: string;
  /** 同一侧按它排；靠右的小于 0 时排在插件的文字段（ctx.status，例如花费）前面，否则在后面 */
  order?: number;
  /** 放在左侧（分支/后台任务旁）还是右侧（默认，用量/状态段旁） */
  align?: "left" | "right";
  /** 由这一段替代的斜杠命令名（输入框 "/" 补全里不列，打出来照样能用；同 WebPage.commands） */
  commands?: readonly string[];
  render(el: HTMLElement, ctx: WebContext): WebCleanup;
}

/**
 * 插槽：概览页（未选中工作区时的首页）上的卡片（jade/activity 的活跃度方块图用它），按 order 排在宿主的文件夹卡片前面。
 * 宿主画卡片的边框；render 收到的元素是纵向排列、间距同宿主卡片的容器，没给 title 时插件自己画标题行（类 `overview-card-head`）
 */
export interface WebOverviewCard {
  id: string;
  title?: WebText;
  order?: number;
  render(el: HTMLElement, ctx: WebContext): WebCleanup;
}

/**
 * 插槽：会话的另一种看法（jade/trace 的"轨迹"用它）。标题栏里"对话"后面多一个标签，选中时代替对话占满会话的区域，
 * 输入框收起。render 收到的上下文的 `session` 固定是这个会话（子 Agent 的会话也是）；换了会话重新挂载
 */
export interface WebSessionView {
  id: string;
  title: WebText;
  /** 标签上的提示 */
  description?: WebText;
  /** 排序，小的在前（默认 0） */
  order?: number;
  render(el: HTMLElement, ctx: WebContext): WebCleanup;
}

/** 传给 `messageAction` 的消息只读快照 */
export interface WebMessageInfo {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
}

/**
 * 插槽：对话里每条用户或助手消息上的快捷操作按钮
 * @experimental 尚无内置插件验证，冻结前形状可能调整
 */
export interface WebMessageAction {
  id: string;
  title: WebText;
  icon?: string;
  order?: number;
  /** 出现在哪种消息上（默认 "assistant"） */
  role?: "user" | "assistant" | "both";
  /** 返回 false 时在这条消息上隐藏 */
  when?(message: WebMessageInfo, ctx: WebContext): boolean;
  run(message: WebMessageInfo, ctx: WebContext): void | Promise<void>;
}

/**
 * 插槽：主题。只收 CSS 变量的值，不收任意 CSS，免得盖住或冒充审批对话框
 * @experimental 尚无内置插件验证，冻结前形状可能调整
 */
export interface WebTheme {
  id: string;
  label: WebText;
  /** 浅色还是暗色（决定 color-scheme 和未覆盖的变量底色） */
  scheme: "light" | "dark";
  /** CSS 自定义属性，键必须以 "--" 开头 */
  vars: Readonly<Record<string, string>>;
}

/**
 * 插槽：界面文案和翻译
 * @experimental 尚无内置插件验证，冻结前形状可能调整
 */
export interface WebStrings {
  /** 语言代码，例如 "en"、"zh"、"ja" */
  locale: string;
  /** 新增语言在设置里的显示名（用那种语言自己的写法，例如 "日本語"） */
  label?: string;
  messages: Readonly<Record<string, string>>;
}

/** 传给 render / run / when 的运行时上下文 */
export interface WebContext {
  /** 本插件的 id */
  readonly plugin: string;
  /** 当前界面语言（例如 "en"、"zh"） */
  readonly locale: string;
  /** 交给 Intl 的 BCP 47 语言标签（例如 "en-US"、"zh-CN"） */
  readonly intlLocale: string;
  /** 侧栏列出的文件夹路径（按侧栏顺序） */
  readonly folders: readonly string[];
  /** 当前选中或正在看的工作区路径；在概览页时为 undefined */
  readonly cwd: string | undefined;
  /** 当前打开的会话 id；没有时为 undefined */
  readonly session: string | undefined;
  /**
   * 经协议的 `plugin/call` 调用本插件自己在服务端提供的服务（只在 plugin.json 的 `provides` 里的服务被放行，调用照常过膜）。
   * 参数和返回值必须能 JSON 序列化。
   * `start: false`：那个工作区的 jade 没在运行（也没在起）时不为这次调用起它，直接 reject（概览页这类随时会挂载的卡片用，
   * 不把闲置时结束了的 jade 又拉起来）；默认会起
   */
  call<T = unknown>(service: string, method: string, args?: readonly unknown[], opts?: { cwd?: string; start?: boolean }): Promise<T>;
  /**
   * 订阅本插件自己的服务推送的事件（协议的 `plugin/subscribe` / `plugin/event`）：服务要有 `subscribe(fn)`，
   * 并在 plugin.json 的 `exposes[service]` 里列出 `"subscribe"`。服务每调用一次 `fn(data)`，这里的 `fn` 收到同一个 `data`
   * （不能 JSON 序列化时是 undefined）。跟着上下文的工作区走：换了工作区、工作区的 jade 重启后自动重订；
   * 工作区的 jade 还没起时不会为此起它。返回取消订阅函数，插槽卸载时也自动取消
   */
  on<T = unknown>(service: string, fn: (data: T | undefined) => void): WebDisposer;
  /**
   * 在 `anchor` 旁边弹出宿主风格的下拉面板（和模型、权限模式菜单同一套样式），点外面或按 Esc 收起。
   * `anchor` 会加上 `menu` 类（定位用），面板是它的子元素 `.menu-pop`；`render` 往面板里画，`close` 收起。
   * `onEscape` 返回 true 时 Esc 只交给它（例如从下一层回到上一层），面板不收起。返回的函数也收起面板
   */
  menu(
    anchor: HTMLElement,
    render: (el: HTMLElement, close: () => void) => WebCleanup,
    opts?: { align?: "left" | "right"; up?: boolean; class?: string; onEscape?: () => boolean; onClose?: () => void },
  ): WebDisposer;
  /**
   * 向会话发送一条消息。
   * `newSession: true` 时在 `cwd`（或当前工作区）打开新会话并发送；否则发给当前会话
   */
  send(text: string, opts?: { cwd?: string; newSession?: boolean }): Promise<void>;
  /**
   * 在当前显示的输入框的光标处插入一段文字，不发送；还没开会话（选了文件夹、空着的输入框）时也行。没有输入框时什么都不做。
   * 知道是哪个会话时用服务端的 `ctx.input`：它不怕这时候换了会话。旧版界面没有这个方法
   */
  insertDraft?(text: string): void;
  /**
   * 在 `cwd`（或当前工作区）打开新会话，把一段文字写进输入框，不发送：用户改完自己发。
   * 那里空白的输入框里已经写了字时，接在后面另起一行。text 是空的时只开新会话，写了的字带过去。旧版界面没有这个方法
   */
  newDraft?(text: string, opts?: { cwd?: string }): void;
  /**
   * 用户在任何窗口里按住一个键（不只是界面自己的窗口）：按住一小会儿后 "down"，松开 "up"；
   * 按着时又按了别的键（那是快捷键）是 "cancel"。能用的键由宿主定死，别的键插件看不到。
   * 只有桌面版有，现在只有 Windows 的右 Ctrl；没有时没有这个方法。插槽卸载时自动取消
   */
  onHoldKey?(key: "ControlRight", fn: (state: "down" | "up" | "cancel") => void): WebDisposer;
  /**
   * 在所有窗口上面、屏幕底部显示一行字，不抢焦点、点得穿、不出现在截图里；undefined 收起。
   * 给用户正在别的窗口里时看的；同时只有一行，后来的盖掉前面的。只有桌面版有
   */
  screenNote?(text: string | undefined): void;
  /** 显示一条提示 */
  toast(message: string, level?: "info" | "warning" | "error"): void;
  /** 打开一个已登记的页：侧栏页占中间区域，设置页（`where: "settings"`）在设置窗口里打开；传 undefined 关掉当前侧栏页 */
  openPage(id: string | undefined): void;
  /** 在当前工作区的右栏打开一个已登记的 tab 种类；args 交给它的 render（见 WebPanelKind） */
  openPanel(id: string, args?: unknown): void;
  /**
   * 用宿主的画法把一个卡片块（CardBlock：diff、code、markdown……）画进 el，返回卸载函数。
   * `diff` 块认 opts：split（左右并排）、wrap（长行换行）、head（文件名那一行，默认有）
   */
  renderBlock(el: HTMLElement, block: { type: string; [key: string]: unknown }, opts?: { split?: boolean; wrap?: boolean; head?: boolean }): WebDisposer;
  /** 用系统的默认程序打开上下文工作区里的一个文件（path 是相对路径）；宿主做不到时没有这个方法 */
  openWithDefault?(path: string): Promise<void>;
  /**
   * 看一个会话：开着的切过去；上下文的会话里开的子 Agent 会话（例如轨迹里一次 task 调用的 child）打开它只读的对话，
   * "返回"回到上下文的会话。给了 `cwd` 时，没开着的 id 当作那个文件夹里以前的会话恢复；否则别的不做。
   * 旧版界面不认 `cwd`
   */
  openSession(id: string, opts?: { cwd?: string }): void;
  /** 按当前语言查 `strings` 插槽登记的文案；找不到时用 fallback 或 key */
  t(key: string, fallback?: string): string;
  /** 创建宿主风格的内置图标 DOM 元素 */
  icon(name: string, opts?: { size?: number; spin?: boolean }): HTMLElement;
  /**
   * 重启 jade，让新装的版本生效（jade/update 的"更新"页用）。重启的范围由宿主定，见 `restarts`；
   * 有回复或后台任务在跑时先问用户。用户取消或没有重启成时返回 false。重启后插槽随工作区重连重新挂上
   */
  restart(): Promise<boolean>;
  /**
   * `restart()` 重启什么："app" 是桌面版，连 jade --web 一起重启（窗口重新加载，所有工作区都重启）；
   * "workspace" 只重启上下文的工作区的 jade（浏览器里打开的 jade --web 本身要用户自己重启）
   */
  readonly restarts: "app" | "workspace";
  /** 订阅上下文变化（文件夹、当前工作区、当前会话、语言、文案变化时触发）；返回取消订阅函数 */
  subscribe(fn: () => void): WebDisposer;
}

/** 传给插件浏览器入口 `export default function (web: WebAPI)` 的注册表 */
export interface WebAPI {
  readonly plugin: string;
  page(spec: WebPage): WebDisposer;
  /** @experimental 尚无内置插件验证，冻结前形状可能调整 */
  sidebar(spec: WebSidebarSection): WebDisposer;
  /** @experimental 尚无内置插件验证，冻结前形状可能调整 */
  toolbar(spec: WebToolbarAction): WebDisposer;
  panel(spec: WebPanelKind): WebDisposer;
  /** @experimental 尚无内置插件验证，冻结前形状可能调整 */
  block(spec: WebBlockRenderer): WebDisposer;
  /** @experimental 尚无内置插件验证，冻结前形状可能调整 */
  theme(spec: WebTheme): WebDisposer;
  /** @experimental 尚无内置插件验证，冻结前形状可能调整 */
  strings(spec: WebStrings): WebDisposer;
  composer(spec: WebComposerAction): WebDisposer;
  status(spec: WebStatusItem): WebDisposer;
  overview(spec: WebOverviewCard): WebDisposer;
  view(spec: WebSessionView): WebDisposer;
  /** @experimental 尚无内置插件验证，冻结前形状可能调整 */
  messageAction(spec: WebMessageAction): WebDisposer;
}

/** 插件浏览器入口模块默认导出的函数签名 */
export type WebPlugin = (web: WebAPI) => void | Promise<void>;
