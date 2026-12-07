// 窗口里的图标：全部用 Lucide（ISC 许可，线条风格），经这里统一大小和线宽；窗口里不用 emoji 和符号字符当图标。
// 一个图标一个模块地引入，打包时只带用到的

import type { LucideProps } from "lucide-solid";
import ArrowLeft from "lucide-solid/icons/arrow-left";
import ArrowUp from "lucide-solid/icons/arrow-up";
import Ban from "lucide-solid/icons/ban";
import Bot from "lucide-solid/icons/bot";
import BriefcaseBusiness from "lucide-solid/icons/briefcase-business";
import Check from "lucide-solid/icons/check";
import ChevronDown from "lucide-solid/icons/chevron-down";
import ChevronRight from "lucide-solid/icons/chevron-right";
import CircleAlert from "lucide-solid/icons/circle-exclamation-point";
import CircleQuestionMark from "lucide-solid/icons/circle-question-mark";
import CircleX from "lucide-solid/icons/circle-x";
import Columns2 from "lucide-solid/icons/columns-2";
import Cpu from "lucide-solid/icons/cpu";
import ExternalLink from "lucide-solid/icons/external-link";
import FileText from "lucide-solid/icons/file-text";
import FolderPlus from "lucide-solid/icons/folder-plus";
import GitBranch from "lucide-solid/icons/git-branch";
import Info from "lucide-solid/icons/info";
import LoaderCircle from "lucide-solid/icons/loader-circle";
import MessageCircleQuestion from "lucide-solid/icons/message-circle-question-mark";
import Paperclip from "lucide-solid/icons/paperclip";
import Plus from "lucide-solid/icons/plus";
import Puzzle from "lucide-solid/icons/puzzle";
import Rows3 from "lucide-solid/icons/rows-3";
import Shield from "lucide-solid/icons/shield";
import Square from "lucide-solid/icons/square";
import TriangleAlert from "lucide-solid/icons/triangle-exclamation-point";
import WrapText from "lucide-solid/icons/text-wrap";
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
  attention: make(MessageCircleQuestion),
  awaiting: make(CircleQuestionMark),
  back: make(ArrowLeft),
  branch: make(GitBranch),
  busy: make(LoaderCircle),
  close: make(X),
  collapsed: make(ChevronRight),
  denied: make(Ban),
  done: make(Check),
  error: make(CircleX),
  event: make(Puzzle),
  expanded: make(ChevronDown),
  file: make(FileText),
  folderAdd: make(FolderPlus),
  info: make(Info),
  interrupted: make(CircleAlert),
  jobs: make(BriefcaseBusiness),
  menu: make(ChevronDown),
  mode: make(Shield),
  model: make(Cpu),
  new: make(Plus),
  open: make(ExternalLink),
  send: make(ArrowUp),
  split: make(Columns2),
  stop: make(Square),
  subagent: make(Bot),
  unified: make(Rows3),
  warning: make(TriangleAlert),
  wrap: make(WrapText),
};
