// 下拉的小面板：点按钮打开，点外面或按 Esc 收起。模型、权限模式、后台任务都用它

import { createSignal, type JSX, onCleanup, Show } from "solid-js";

/** 弹出的面板会被裁掉的那一层：最近的不让内容溢出的祖先，没有就是窗口 */
function clipOf(el: HTMLElement): DOMRect {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p);
    if (o.overflowX !== "visible" || o.overflowY !== "visible") return p.getBoundingClientRect();
  }
  return new DOMRect(0, 0, window.innerWidth, window.innerHeight);
}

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
  /** 打开后量一下：照 align 摆会被裁掉时换到另一边 */
  const [flip, setFlip] = createSignal(false);
  let box!: HTMLDivElement;
  let pop: HTMLDivElement | undefined;
  const place = () => {
    setFlip(false);
    requestAnimationFrame(() => {
      if (!pop) return;
      const r = pop.getBoundingClientRect();
      const clip = clipOf(box);
      if (r.right > clip.right - 4 || r.left < clip.left + 4) setFlip(true);
    });
  };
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
          if (!open()) {
            props.onOpen?.();
            place();
          }
          setOpen(!open());
        }}
      >
        {props.button}
      </button>
      <Show when={open()}>
        <div ref={pop} class={`menu-pop ${(props.align === "right") !== flip() ? "right" : ""} ${props.up ? "up" : ""}`}>
          {props.children(close)}
        </div>
      </Show>
    </div>
  );
}
