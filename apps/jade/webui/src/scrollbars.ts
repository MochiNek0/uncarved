// 滚动条平时不显示：用户在滚哪个元素（跟着输出自己往下滚的不算，不然生成回复时一直亮着），就给它加 .scrolling（styles.css 里只有这时才画滑块），停下 HIDE_MS 后去掉

/** 停止滚动后滚动条还留这么久 */
const HIDE_MS = 1000;
/** 动过手之后这么久以内的滚动算用户滚的 */
const USER_MS = 400;

/** 只有 Windows 桌面版的 WebView2 要逼它重画；别处白白多一次重排（长对话里不便宜） */
const REDRAW = "__TAURI_INTERNALS__" in globalThis && /Windows/.test(globalThis.navigator?.userAgent ?? "");

export function autoHideScrollbars(): void {
  const timers = new WeakMap<Element, ReturnType<typeof setTimeout>>();
  /** 最近一次滚轮、手指、按下鼠标（可能在拖滑块）是在哪、什么时候；松开之前一直算 */
  let by: { target: Node | undefined; at: number; held?: boolean } | undefined;
  const input = (e: Event) => void (by = { target: e.target as Node, at: performance.now(), held: e.type === "pointerdown" });
  for (const type of ["wheel", "touchmove", "pointerdown"]) document.addEventListener(type, input, { capture: true, passive: true });
  for (const type of ["pointerup", "pointercancel"]) document.addEventListener(type, () => by && ((by.held = false), (by.at = performance.now())), { capture: true, passive: true });
  document.addEventListener(
    "keydown",
    (e) => {
      if (/^(Page(Up|Down)|Home|End|Arrow(Up|Down|Left|Right)| )$/.test(e.key) && !(e.target as Element).closest?.("input, textarea")) by = { target: undefined, at: performance.now() };
    },
    { capture: true, passive: true },
  );
  const byUser = (el: Element) => !!by && (by.held || performance.now() - by.at < USER_MS) && (!by.target || el.contains(by.target));
  document.addEventListener(
    "scroll",
    (e) => {
      const el = e.target instanceof Element ? e.target : document.documentElement;
      if (!byUser(el)) return;
      el.classList.add("scrolling");
      clearTimeout(timers.get(el));
      timers.set(
        el,
        setTimeout(() => {
          el.classList.remove("scrolling");
          // 只去掉类时 WebView2 不重画滚动条（要等下一次滚动、指上去）：overflow 换一下逼它重建，滚动位置不变
          if (REDRAW && el instanceof HTMLElement) {
            const was = el.style.overflow;
            el.style.overflow = "hidden";
            void el.offsetWidth;
            el.style.overflow = was;
          }
        }, HIDE_MS),
      );
    },
    { capture: true, passive: true },
  );
}
