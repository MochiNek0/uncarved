// 下拉的小面板：点按钮打开，点外面或按 Esc 收起。模型、权限模式、后台任务都用它

import { createSignal, type JSX, onCleanup, Show } from "solid-js";

export function Menu(props: {
  button: JSX.Element;
  title?: string;
  class?: string;
  align?: "left" | "right";
  up?: boolean;
  onOpen?: () => void;
  /** Esc 先给它：返回 true 表示处理了（例如从下一层回到上一层），菜单不收起 */
  onEscape?: () => boolean;
  children: (close: () => void) => JSX.Element;
}) {
  const [open, setOpen] = createSignal(false);
  let box!: HTMLDivElement;
  const close = () => setOpen(false);
  const outside = (e: MouseEvent) => {
    if (!box.contains(e.target as Node)) close();
  };
  const esc = (e: KeyboardEvent) => {
    if (e.key === "Escape" && open()) {
      e.stopPropagation();
      if (!props.onEscape?.()) close();
    }
  };
  document.addEventListener("mousedown", outside);
  document.addEventListener("keydown", esc, true);
  onCleanup(() => {
    document.removeEventListener("mousedown", outside);
    document.removeEventListener("keydown", esc, true);
  });
  return (
    <div class={`menu ${props.class ?? ""}`} ref={box}>
      <button
        class="menu-button"
        title={props.title}
        onClick={() => {
          if (!open()) props.onOpen?.();
          setOpen(!open());
        }}
      >
        {props.button}
      </button>
      <Show when={open()}>
        <div class={`menu-pop ${props.align === "right" ? "right" : ""} ${props.up ? "up" : ""}`}>{props.children(close)}</div>
      </Show>
    </div>
  );
}
