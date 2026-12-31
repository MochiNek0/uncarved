// 看图：对话里的图片（工具结果、截图、发出去的图片）和输入框里的附件点一下，盖在窗口上看大图。
// 对话里的图片只有缩略图（最长边 256 px），原图经 item/details 取：先显示缩略图，原图到了换上。
// Esc、点空白处、底部正中的关闭都关掉。关闭不放右上角：那里是窗口的关闭，关掉看图后鼠标停在旁边，容易顺手把应用关了

import { type Accessor, createSignal, onCleanup, onMount, Show } from "solid-js";
import { messages } from "../i18n.ts";
import { I } from "./icons.tsx";

const m = messages({ close: "Close (Esc)" }, { close: "关闭（Esc）" });

interface Shown {
  /** 现在能显示的：原图到了是原图，没到是缩略图 */
  src: Accessor<string>;
  alt: string;
}

const [shown, setShown] = createSignal<Shown>();
/** 正在看图 */
export const viewing = () => shown() !== undefined;

/** 打开看图；src 可以是会变的（原图取到后变成原图） */
export function viewImage(src: string | Accessor<string>, alt = "") {
  setShown({ src: typeof src === "string" ? () => src : src, alt });
}

export function Viewer() {
  return (
    <Show when={shown()} keyed>
      {(v) => <Open v={v} />}
    </Show>
  );
}

function Open(props: { v: Shown }) {
  const close = () => setShown(undefined);
  // 捕获阶段先拿到 Esc：不然输入框里的 Esc 会停掉在跑的会话
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  onMount(() => window.addEventListener("keydown", onKey, true));
  onCleanup(() => window.removeEventListener("keydown", onKey, true));
  return (
    <div class="viewer" role="dialog" aria-label={props.v.alt || undefined} onClick={close}>
      <img src={props.v.src()} alt={props.v.alt} onClick={(e) => e.stopPropagation()} />
      <button class="icon-button viewer-close" title={m().close} onClick={close}>
        <I.close size={18} />
      </button>
    </div>
  );
}
