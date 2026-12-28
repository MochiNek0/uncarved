// 拖边缘改宽窄：左边栏、右栏共用

import { onCleanup } from "solid-js";

/** 在组件里调用一次，返回在 pointerdown 里调用的函数。松手、被系统打断（触屏手势、切走窗口）、组件卸掉时都停下 */
export function createResize(): (e: PointerEvent, move: (dx: number) => void) => void {
  let stop = () => {};
  onCleanup(() => stop());
  return (e, move) => {
    e.preventDefault();
    stop();
    const start = e.clientX;
    const onMove = (m: PointerEvent) => move(m.clientX - start);
    const ends = ["pointerup", "pointercancel", "blur"] as const;
    stop = () => {
      window.removeEventListener("pointermove", onMove);
      for (const t of ends) window.removeEventListener(t, stop);
      document.body.classList.remove("resizing");
      stop = () => {};
    };
    document.body.classList.add("resizing");
    window.addEventListener("pointermove", onMove);
    for (const t of ends) window.addEventListener(t, stop);
  };
}
