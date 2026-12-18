// 触摸板的滑动几乎总是斜的：竖着划也带一点横向分量。WebView 会把它分给能横向滚的元素
// （代码块、diff、表格、系统提示词），于是竖着翻对话时里面的东西左右偏。这里按主方向锁轴：
// 两个方向都有分量时只滚占大头的那个方向，滚的是指针下面这个方向上还能滚的最近的元素。
// 鼠标滚轮只有一个方向的分量，不经过这里；Ctrl+滚轮是缩放，也不管。

function scrolls(el: Element, vertical: boolean, delta: number): boolean {
  const style = getComputedStyle(el);
  const overflow = vertical ? style.overflowY : style.overflowX;
  if (overflow !== "auto" && overflow !== "scroll") return false;
  if (vertical) return delta > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0;
  return delta > 0 ? el.scrollLeft + el.clientWidth < el.scrollWidth - 1 : el.scrollLeft > 0;
}

function scroller(target: EventTarget | null, vertical: boolean, delta: number): Element | undefined {
  for (let el = target instanceof Element ? target : null; el; el = el.parentElement) {
    if (scrolls(el, vertical, delta)) return el;
  }
  return undefined;
}

export function lockWheelAxis(): void {
  window.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || e.deltaMode !== WheelEvent.DOM_DELTA_PIXEL || e.deltaX === 0 || e.deltaY === 0) return;
      e.preventDefault();
      const vertical = Math.abs(e.deltaY) >= Math.abs(e.deltaX);
      const delta = vertical ? e.deltaY : e.deltaX;
      const el = scroller(e.target, vertical, delta);
      if (!el) return;
      if (vertical) el.scrollTop += delta;
      else el.scrollLeft += delta;
    },
    { passive: false },
  );
}
