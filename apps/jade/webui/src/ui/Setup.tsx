// 找不到 jade 时中间的页（app.state.setup）：桌面版只是窗口，干活的是 jade（npm 上的 @uncarved/jade），要另外装。
// 有合适的 Node 和 npm 时一键用 npm 全局装（app.installJade），也给出命令自己装；没有 Node 或太旧时指去 Node 的下载页。
// "重新检查"重新算 PATH 再找（用户在别处装好了）

import { createEffect, createSignal, For, Show } from "solid-js";
import type { App } from "../app.ts";
import { messages } from "../i18n.ts";
import type { SetupState } from "../store.ts";
import { I } from "./icons.tsx";
import mascot from "../../../assets/logo.svg";

/** jade 要的 Node（apps/jade/package.json 的 engines） */
const NODE_MIN = [22, 18] as const;
/** Node 的下载页（Rust 的 open_url 只放行它和桌面版的发布页） */
export const NODE_DOWNLOAD = "https://nodejs.org/en/download";
const COMMAND = "npm install -g @uncarved/jade";

/** v22.18.0 够不够新 */
export function nodeOk(version: string | undefined): boolean {
  const [major = 0, minor = 0] = (version ?? "").replace(/^v/, "").split(".").map(Number);
  return major > NODE_MIN[0] || (major === NODE_MIN[0] && minor >= NODE_MIN[1]);
}

const need = `${NODE_MIN[0]}.${NODE_MIN[1]}`;

const m = messages(
  {
    title: "Install jade to get started",
    intro: "This app is the window; the work is done by jade, the coding agent, which is installed on its own with npm.",
    noNode: `jade needs Node.js ${need} or newer, and Node.js is not installed. Install it, then Check again.`,
    oldNode: (v: string) => `jade needs Node.js ${need} or newer; this computer has ${v}. Update it, then Check again.`,
    noNpm: "Node.js is installed but npm is not found. Install jade with npm, then Check again.",
    ready: (v: string) => `Node.js ${v} is installed. Install jade now?`,
    install: "Install jade",
    installing: "Installing jade…",
    failed: "jade was not installed.",
    tryAgain: "Try again",
    check: "Check again",
    getNode: "Download Node.js",
    manual: "Or run this in a terminal:",
    copy: "Copy",
    copied: "Copied",
  },
  {
    title: "先装上 jade",
    intro: "这个应用只是窗口，干活的是 jade（编程 Agent），要用 npm 另外装。",
    noNode: `jade 需要 Node.js ${need} 或更新的版本，这台电脑还没有装 Node.js。装好后点“重新检查”。`,
    oldNode: (v) => `jade 需要 Node.js ${need} 或更新的版本，这台电脑上的是 ${v}。升级后点“重新检查”。`,
    noNpm: "装了 Node.js，但找不到 npm。用 npm 装好 jade 后点“重新检查”。",
    ready: (v) => `已经有 Node.js ${v}。现在装 jade 吗？`,
    install: "安装 jade",
    installing: "正在安装 jade…",
    failed: "jade 没有装上。",
    tryAgain: "重试",
    check: "重新检查",
    getNode: "下载 Node.js",
    manual: "也可以在终端里运行：",
    copy: "复制",
    copied: "已复制",
  },
);

export function Setup(props: { app: Pick<App, "installJade" | "recheck">; setup: SetupState; openUrl?: (url: string) => Promise<void> }) {
  const s = () => props.setup;
  const busy = () => s().phase === "installing" || s().phase === "checking";
  /** 能在窗口里装：Node 够新，有 npm */
  const canInstall = () => nodeOk(s().node) && s().npm;
  const say = () => (!s().node ? m().noNode : !nodeOk(s().node) ? m().oldNode(s().node!) : !s().npm ? m().noNpm : m().ready(s().node!));

  const [copied, setCopied] = createSignal(false);
  const copy = () =>
    void navigator.clipboard?.writeText(COMMAND).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});

  // npm 的输出跟着滚到最后
  let log: HTMLPreElement | undefined;
  createEffect(() => {
    void s().log.length;
    if (log) log.scrollTop = log.scrollHeight;
  });

  return (
    <div class="setup">
      <img class="logo" src={mascot} alt="" />
      <h2>{m().title}</h2>
      <p class="setup-intro">{m().intro}</p>
      <Show when={s().phase !== "installing" && s().phase !== "failed"}>
        <p>{say()}</p>
      </Show>
      <Show when={s().phase === "installing"}>
        <p class="setup-wait">
          <I.busy size={14} spin /> {m().installing}
        </p>
      </Show>
      <Show when={s().phase === "failed"}>
        <p class="setup-failed">
          <I.error size={14} /> {m().failed}
        </p>
      </Show>
      <Show when={s().log.length && (s().phase === "installing" || s().phase === "failed")}>
        <pre class="setup-log" ref={log}>
          <For each={s().log}>{(line) => <>{line}{"\n"}</>}</For>
        </pre>
      </Show>
      <div class="row">
        <Show
          when={canInstall()}
          fallback={
            <Show when={props.openUrl && !nodeOk(s().node)}>
              <button class="primary" onClick={() => void props.openUrl!(NODE_DOWNLOAD)}>
                <I.open size={14} /> {m().getNode}
              </button>
            </Show>
          }
        >
          <button class="primary" disabled={busy()} onClick={() => void props.app.installJade()}>
            <I.download size={14} /> {s().phase === "failed" ? m().tryAgain : m().install}
          </button>
        </Show>
        <button disabled={busy()} onClick={() => void props.app.recheck()}>
          <Show when={s().phase === "checking"}>
            <I.busy size={14} spin />
          </Show>
          {m().check}
        </button>
      </div>
      <Show when={nodeOk(s().node)}>
        <div class="setup-manual">
          <span>{m().manual}</span>
          <code>{COMMAND}</code>
          <button class="icon-button" title={copied() ? m().copied : m().copy} onClick={copy}>
            {copied() ? <I.done size={14} /> : <I.copy size={14} />}
          </button>
        </div>
      </Show>
    </div>
  );
}
