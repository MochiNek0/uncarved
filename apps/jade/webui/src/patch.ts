// 流式输出时换掉末尾几块：和上次画的比，没变的元素留在页面里，只动变了的那一点。
// 整块换掉的话，每一帧文件链接、表格的横向滚动、选中的文字都从头来，看着在闪。

/** 除了里面的内容都一样：可以留着这个元素，只改里面 */
const sameShell = (a: Node, b: Node): boolean => {
  if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) return false;
  return a.nodeType === Node.TEXT_NODE || a.cloneNode(false).isEqualNode(b.cloneNode(false));
};

/**
 * live 是页面里的一串兄弟节点（在 parent 的末尾），was 是上次画它们用的原样，next 是这次的；返回现在页面里的那一串。
 * 和 was 比而不和 live 比：画上去以后 live 被改过（文件链接加了 ok、代码块关了换行）。
 * 流式输出只在末尾变：找到第一个不一样的，能留就进到里面接着比，它后面的整个换掉。was、next 不会被改
 */
export function patchNodes(parent: Node, live: readonly ChildNode[], was: readonly ChildNode[], next: readonly ChildNode[]): ChildNode[] {
  // 页面里的被别处增减过，对不上号：全部换掉
  let keep = 0;
  if (live.length === was.length) while (keep < was.length && keep < next.length && was[keep]!.isEqualNode(next[keep]!)) keep++;
  const out = live.slice(0, keep);
  if (live.length === was.length && keep < was.length && keep < next.length) {
    const [l, w, n] = [live[keep]!, was[keep]!, next[keep]!];
    // 文件不在的链接在页面里换成了 span：里面的字照样能改
    if (sameShell(w, n)) {
      if (n.nodeType === Node.TEXT_NODE) l.nodeValue = n.nodeValue;
      else patchNodes(l, [...l.childNodes], [...w.childNodes], [...n.childNodes]);
      out.push(l);
      keep++;
    }
  }
  for (const old of live.slice(keep)) old.remove();
  for (const add of next.slice(keep)) {
    const node = document.importNode(add, true);
    parent.appendChild(node);
    out.push(node);
  }
  return out;
}
