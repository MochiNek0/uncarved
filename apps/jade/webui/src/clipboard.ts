// 局域网直连是 http：浏览器在那里没有 navigator.clipboard。补一个只会写文字的（老办法 execCommand，要在点击里调用），
// 各处的复制按钮照常用，不用各自判断

export function installClipboard(): void {
  if (navigator.clipboard) return;
  const writeText = async (text: string) => {
    const el = document.createElement("textarea");
    el.value = text;
    el.readOnly = true;
    // 不挪动页面，也不让 iOS 放大
    el.style.cssText = "position:fixed;top:0;left:0;opacity:0;font-size:16px";
    const focused = document.activeElement;
    document.body.append(el);
    el.select();
    el.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    el.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    if (!ok) throw new Error("copying is not allowed here");
  };
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}
