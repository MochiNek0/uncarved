// 窗口里的图标：全部用 Lucide（ISC 许可，线条风格），经这里统一大小和线宽；窗口里不用 emoji 和符号字符当图标。
// 一个图标一个模块地引入，打包时只带用到的

import type { LucideProps } from "lucide-solid";
import Activity from "lucide-solid/icons/activity";
import ArrowDown from "lucide-solid/icons/arrow-down";
import ArrowRight from "lucide-solid/icons/arrow-right";
import ArrowLeft from "lucide-solid/icons/arrow-left";
import ArrowUp from "lucide-solid/icons/arrow-up";
import Ban from "lucide-solid/icons/ban";
import RefreshCw from "lucide-solid/icons/refresh-cw";
import Bot from "lucide-solid/icons/bot";
import Brain from "lucide-solid/icons/brain";
import BriefcaseBusiness from "lucide-solid/icons/briefcase-business";
import Calendar from "lucide-solid/icons/calendar";
import Check from "lucide-solid/icons/check";
import ChevronDown from "lucide-solid/icons/chevron-down";
import ChevronLeft from "lucide-solid/icons/chevron-left";
import ChevronRight from "lucide-solid/icons/chevron-right";
import ChevronUp from "lucide-solid/icons/chevron-up";
import Clock from "lucide-solid/icons/clock";
import CircleAlert from "lucide-solid/icons/circle-exclamation-point";
import CircleQuestionMark from "lucide-solid/icons/circle-question-mark";
import CircleX from "lucide-solid/icons/circle-x";
import Copy from "lucide-solid/icons/copy";
import Cpu from "lucide-solid/icons/cpu";
import Download from "lucide-solid/icons/download";
import Ellipsis from "lucide-solid/icons/ellipsis";
import ExternalLink from "lucide-solid/icons/external-link";
import FileText from "lucide-solid/icons/file-text";
import Folder from "lucide-solid/icons/folder";
import FolderPlus from "lucide-solid/icons/folder-plus";
import Gauge from "lucide-solid/icons/gauge";
import GitBranch from "lucide-solid/icons/git-branch";
import Hash from "lucide-solid/icons/hash";
import Info from "lucide-solid/icons/info";
import Layers from "lucide-solid/icons/layers";
import LoaderCircle from "lucide-solid/icons/loader-circle";
import MessageCircleQuestion from "lucide-solid/icons/message-circle-question-mark";
import MessageSquare from "lucide-solid/icons/message-square";
import Maximize2 from "lucide-solid/icons/maximize-2";
import Minimize2 from "lucide-solid/icons/minimize-2";
import Minus from "lucide-solid/icons/minus";
import Monitor from "lucide-solid/icons/monitor";
import Moon from "lucide-solid/icons/moon";
import FileDiff from "lucide-solid/icons/file-diff";
import PanelLeft from "lucide-solid/icons/panel-left";
import PanelRight from "lucide-solid/icons/panel-right";
import Paperclip from "lucide-solid/icons/paperclip";
import Pause from "lucide-solid/icons/pause";
import Play from "lucide-solid/icons/play";
import Pencil from "lucide-solid/icons/pencil";
import Plus from "lucide-solid/icons/plus";
import Puzzle from "lucide-solid/icons/puzzle";
import WrapText from "lucide-solid/icons/text-wrap";
import ScrollText from "lucide-solid/icons/scroll-text";
import Coins from "lucide-solid/icons/coins";
import Compass from "lucide-solid/icons/compass";
import FolderOpen from "lucide-solid/icons/folder-open";
import Search from "lucide-solid/icons/search";
import Settings from "lucide-solid/icons/settings";
import Smartphone from "lucide-solid/icons/smartphone";
import Shield from "lucide-solid/icons/shield";
import Square from "lucide-solid/icons/square";
import SquarePen from "lucide-solid/icons/square-pen";
import SquareTerminal from "lucide-solid/icons/square-terminal";
import Sun from "lucide-solid/icons/sun";
import Trash2 from "lucide-solid/icons/trash";
import TriangleAlert from "lucide-solid/icons/triangle-exclamation-point";
import User from "lucide-solid/icons/user";
import Wrench from "lucide-solid/icons/wrench";
import X from "lucide-solid/icons/x";
import type { JSX } from "solid-js";

type Raw = (props: LucideProps) => JSX.Element;

/** 统一的样式：15 px、线宽 1.75，跟着文字的颜色；spin 的转起来（表示在跑） */
const make =
  (C: Raw) =>
  (props: { size?: number; class?: string; spin?: boolean; title?: string }): JSX.Element => (
    <C size={props.size ?? 15} strokeWidth={1.75} class={`icon${props.spin ? " spin" : ""}${props.class ? ` ${props.class}` : ""}`} aria-hidden={props.title ? undefined : "true"} aria-label={props.title} />
  );

export const I = {
  attach: make(Paperclip),
  chat: make(MessageSquare),
  copy: make(Copy),
  folder: make(Folder),
  effort: make(Gauge),
  light: make(Sun),
  dark: make(Moon),
  system: make(Monitor),
  newSession: make(SquarePen),
  remove: make(Trash2),
  search: make(Search),
  /** 系统提示词 */
  prompt: make(ScrollText),
  settings: make(Settings),
  remote: make(Smartphone),
  sidebar: make(PanelLeft),
  /** 右边的改动（diff 审阅） */
  changes: make(PanelRight),
  diff: make(FileDiff),
  thinking: make(Brain),
  tool: make(Wrench),
  trace: make(Activity),
  user: make(User),
  left: make(ChevronLeft),
  attention: make(MessageCircleQuestion),
  awaiting: make(CircleQuestionMark),
  back: make(ArrowLeft),
  branch: make(GitBranch),
  busy: make(LoaderCircle),
  close: make(X),
  collapsed: make(ChevronRight),
  denied: make(Ban),
  download: make(Download),
  update: make(RefreshCw),
  done: make(Check),
  error: make(CircleX),
  event: make(Puzzle),
  expanded: make(ChevronDown),
  more: make(Ellipsis),
  up: make(ChevronUp),
  /** 复制会话 id */
  id: make(Hash),
  /** 输入框放大、还原 */
  grow: make(Maximize2),
  shrink: make(Minimize2),
  pencil: make(Pencil),
  file: make(FileText),
  folderAdd: make(FolderPlus),
  info: make(Info),
  interrupted: make(CircleAlert),
  jobs: make(BriefcaseBusiness),
  menu: make(ChevronDown),
  mode: make(Shield),
  /** 会话的模式（标准、聊天……，jade/roles） */
  role: make(Layers),
  model: make(Cpu),
  new: make(Plus),
  open: make(ExternalLink),
  send: make(ArrowUp),
  /** 手机上终端下面的方向键（左、上是 back、send） */
  downKey: make(ArrowDown),
  rightKey: make(ArrowRight),
  stop: make(Square),
  /** 自己画的标题栏：最小化、最大化、还原 */
  minimize: make(Minus),
  maximize: make(Square),
  restore: make(Copy),
  subagent: make(Bot),
  wrap: make(WrapText),
  warning: make(TriangleAlert),
  /** 定时任务；立即运行、暂停 */
  schedule: make(Clock),
  calendar: make(Calendar),
  run: make(Play),
  pause: make(Pause),
  plugin: make(Puzzle),
  price: make(Coins),
  folderOpen: make(FolderOpen),
  /** 右栏的终端 */
  terminal: make(SquareTerminal),
  /** 右栏没有 tab 时的水印 */
  compass: make(Compass),
};
