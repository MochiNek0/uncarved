// 触摸板的滑动几乎总是斜的：竖着划也带一点横向分量。WebView 会把它分给能横向滚的元素
// （代码块、diff、表格、系统提示词），于是竖着翻对话时里面的东西左右偏。这里按主方向锁轴：
// 两个方向都有分量时只滚占大头的那个方向，滚的是指针下面这个方向上还能滚的最近的元素。
// 鼠标滚轮只有一个方向的分量，不经过这里；Ctrl+滚轮是缩放，也不管。
//
// 能拦下的 wheel 监听（passive: false）会让它管的那块地方每次滚动都先等主线程。所以不挂在 window 上：
// 指针移进能横着滚的元素时才挂到那个元素上，别处（整列对话）照旧由合成线程滚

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

function lock(e: WheelEvent): void {
  // defaultPrevented：里面那一层能横着滚的已经滚过了
  if (e.defaultPrevented || e.ctrlKey || e.deltaMode !== WheelEvent.DOM_DELTA_PIXEL || e.deltaX === 0 || e.deltaY === 0) return;
  e.preventDefault();
  const vertical = Math.abs(e.deltaY) >= Math.abs(e.deltaX);
  const delta = vertical ? e.deltaY : e.deltaX;
  const el = scroller(e.target, vertical, delta);
  if (!el) return;
  if (vertical) el.scrollTop += delta;
  else el.scrollLeft += delta;
}

export function lockWheelAxis(): void {
  /** 挂过的元素：挂它时祖先也看过了，不用再往上走 */
  const seen = new WeakSet<Element>();
  document.addEventListener(
    "pointerover",
    (e) => {
      if (e.pointerType !== "mouse") return;
      for (let el = e.target instanceof Element ? e.target : null; el; el = el.parentElement) {
        const x = getComputedStyle(el).overflowX;
        if (x !== "auto" && x !== "scroll") continue;
        // 样式会变（换不换行），所以只记挂过的，不记没挂的
        if (seen.has(el)) return;
        seen.add(el);
        (el as HTMLElement).addEventListener("wheel", lock, { passive: false });
      }
    },
    { capture: true, passive: true },
  );
}
