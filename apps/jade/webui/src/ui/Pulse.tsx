// 正在做的事的动画，每种不一样（参考 assistant-ui）：等回复是三个跳的点，思考是呼吸的脑袋，写字是闪的点，
// 跑工具是来回扫的一小段进度条（文字也扫光），等你回答是向外扩的环

import { Match, Switch } from "solid-js";
import type { Doing } from "../steps.ts";
import { I } from "./icons.tsx";

export function Pulse(props: { doing: Doing; size?: number }) {
  return (
    <Switch>
      <Match when={props.doing === "waiting"}>
        <span class="pulse dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      </Match>
      <Match when={props.doing === "thinking"}>
        <I.thinking size={props.size ?? 13} class="pulse breathe" />
      </Match>
      <Match when={props.doing === "writing"}>
        <span class="pulse caret-dot" aria-hidden="true" />
      </Match>
      <Match when={props.doing === "tool"}>
        <span class="pulse sweep" aria-hidden="true">
          <i />
        </span>
      </Match>
      <Match when={props.doing === "awaiting"}>
        <span class="pulse ping" aria-hidden="true" />
      </Match>
    </Switch>
  );
}
