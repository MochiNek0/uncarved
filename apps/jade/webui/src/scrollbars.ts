// 滚动条平时不显示：哪个元素在滚，就给它加 .scrolling（styles.css 里只有这时才画滑块），停下 HIDE_MS 后去掉

/** 停止滚动后滚动条还留这么久 */
const HIDE_MS = 1000;

/** 只有 Windows 桌面版的 WebView2 要逼它重画；别处白白多一次重排（长对话里不便宜） */
const REDRAW = "__TAURI_INTERNALS__" in globalThis && /Windows/.test(globalThis.navigator?.userAgent ?? "");

export function autoHideScrollbars(): void {
  const timers = new WeakMap<Element, ReturnType<typeof setTimeout>>();
  document.addEventListener(
    "scroll",
    (e) => {
      const el = e.target instanceof Element ? e.target : document.documentElement;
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
