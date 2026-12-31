// 手机的返回键（手势）：有东西盖着时先收起它，不离开页面。盖着东西时在浏览历史里多放一条，返回时用掉它；
// 自己关掉的也把那一条退掉，不然下次返回没有反应

/** @param o.open 有没有东西盖着；o.close 收起最上面的一个。open 变了要叫 changed */
export function backCloses(o: { open: () => boolean; close: () => void }): { changed: () => void; dispose: () => void } {
  const marked = () => (history.state as { layer?: unknown } | null)?.layer === true;
  /** 自己退的那一条还没退完 */
  let leaving = false;
  const sync = () => {
    if (leaving || o.open() === marked()) return;
    if (o.open()) history.pushState({ layer: true }, "");
    // 下面没有别的了（恢复的标签页只带着这一条）：退不动，也等不到 popstate
    else if (history.length <= 1) history.replaceState(null, "");
    else {
      leaving = true;
      history.back();
    }
  };
  const onPop = () => {
    if (leaving) leaving = false;
    else if (!marked() && o.open()) o.close();
    // 下面还有一层时再放一条
    changed();
  };
  // 一次点击里先关一个再开一个：等都改完再看
  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(sync, 0);
  };
  window.addEventListener("popstate", onPop);
  return { changed, dispose: () => (clearTimeout(timer), window.removeEventListener("popstate", onPop)) };
}
