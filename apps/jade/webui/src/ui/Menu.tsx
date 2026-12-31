// 下拉的小面板：点按钮打开，点外面或按 Esc 收起。模型、权限模式、后台任务都用它

import { createEffect, createSignal, type JSX, onCleanup, Show } from "solid-js";

/** 弹出的面板会被裁掉的那一层：最近的不让内容溢出的祖先，没有就是窗口 */
function clipOf(el: HTMLElement): DOMRect {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p);
    if (o.overflowX !== "visible" || o.overflowY !== "visible") return p.getBoundingClientRect();
  }
  return new DOMRect(0, 0, window.innerWidth, window.innerHeight);
}

/** 离窗口的边至少这么远 */
const EDGE = 8;
const watched = new WeakSet<Element>();

/** 弹出的面板伸到窗口外面时横着挪回来；内容后来变宽了（列表取到了）再挪一次。插件自己画的 .menu-pop 由 Shell 叫 */
export function keepInView(pop: HTMLElement): void {
  pop.style.translate = "";
  const r = pop.getBoundingClientRect();
  const right = Math.min(0, window.innerWidth - EDGE - r.right);
  const dx = Math.max(right, EDGE - r.left);
  if (dx) pop.style.translate = `${dx}px 0`;
  if (watched.has(pop)) return;
  watched.add(pop);
  const ro = new ResizeObserver(() => (pop.isConnected ? keepInView(pop) : ro.disconnect()));
  ro.observe(pop);
}

export function Menu(props: {
  button: JSX.Element;
  title?: string;
  disabled?: boolean;
  class?: string;
  align?: "left" | "right";
  up?: boolean;
  onOpen?: () => void;
  /** 悬停或聚焦按钮时预取菜单内容，减少首次打开时的加载跳变 */
  onPrefetch?: () => void;
  /** Esc 先给它：返回 true 表示处理了（例如从下一层回到上一层），菜单不收起 */
  onEscape?: () => boolean;
  children: (close: () => void) => JSX.Element;
}) {
  const [open, setOpen] = createSignal(false);
  /** 打开后量一下：照 align 摆会被裁掉时换到另一边；测完前先 hidden，避免第一帧在错位闪一下 */
  const [flip, setFlip] = createSignal(false);
  const [placed, setPlaced] = createSignal(false);
  let box!: HTMLDivElement;
  let pop: HTMLDivElement | undefined;
  createEffect(() => {
    if (!open()) {
      setPlaced(false);
      return;
    }
    setFlip(false);
    setPlaced(false);
    // Solid 在 DOM 插入后、浏览器首帧绘制前执行 effect：同步量边界并决定是否翻转，避免首帧闪跳
    queueMicrotask(() => {
      if (!open() || !pop) return;
      const r = pop.getBoundingClientRect();
      const clip = clipOf(box);
      if (r.right > clip.right - 4 || r.left < clip.left + 4) setFlip(true);
      keepInView(pop);
      setPlaced(true);
    });
  });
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
  // 开着时才听（触屏上侧栏每一行都有一个菜单）。pointerdown：iOS 上点在不能点的地方没有 mousedown
  createEffect(() => {
    if (!open()) return;
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", esc, true);
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", esc, true);
    });
  });
  return (
    <div class={`menu ${props.class ?? ""}`} ref={box}>
      <button
        class="menu-button"
        title={props.title}
        disabled={props.disabled}
        onPointerEnter={() => props.onPrefetch?.()}
        onFocus={() => props.onPrefetch?.()}
        onClick={() => {
          if (!open()) props.onOpen?.();
          setOpen(!open());
        }}
      >
        {props.button}
      </button>
      <Show when={open()}>
        <div
          ref={pop}
          class={`menu-pop ${(props.align === "right") !== flip() ? "right" : ""} ${props.up ? "up" : ""}`}
          style={placed() ? undefined : { visibility: "hidden" }}
        >
          {props.children(close)}
        </div>
      </Show>
    </div>
  );
}
