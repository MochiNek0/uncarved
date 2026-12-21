// 启动页和标题栏按钮用到的几个 Lucide 图标

import type { LucideProps } from "lucide-solid";
import Check from "lucide-solid/icons/check";
import CircleX from "lucide-solid/icons/circle-x";
import Copy from "lucide-solid/icons/copy";
import Download from "lucide-solid/icons/download";
import ExternalLink from "lucide-solid/icons/external-link";
import LoaderCircle from "lucide-solid/icons/loader-circle";
import Minus from "lucide-solid/icons/minus";
import Square from "lucide-solid/icons/square";
import X from "lucide-solid/icons/x";
import type { JSX } from "solid-js";

type Raw = (props: LucideProps) => JSX.Element;

const make =
  (C: Raw) =>
  (props: { size?: number; class?: string; spin?: boolean; title?: string }): JSX.Element => (
    <C size={props.size ?? 15} strokeWidth={1.75} class={`icon${props.spin ? " spin" : ""}${props.class ? ` ${props.class}` : ""}`} aria-hidden={props.title ? undefined : "true"} aria-label={props.title} />
  );

export const I = {
  busy: make(LoaderCircle),
  close: make(X),
  copy: make(Copy),
  done: make(Check),
  download: make(Download),
  error: make(CircleX),
  maximize: make(Square),
  minimize: make(Minus),
  open: make(ExternalLink),
  restore: make(Copy),
};
