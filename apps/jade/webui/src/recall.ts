// 输入框里按 ↑ 找回这个会话里发过的消息（和终端里一样），↓ 往回走，走过最近的一条就回到空的。

/** at：现在显示的是第几条（最近的是 0），没在翻时 undefined。返回该显示的；没有更多时 undefined */
export function recall(sent: readonly string[], at: number | undefined, up: boolean): { at: number | undefined; text: string } | undefined {
  if (!up) {
    if (at === undefined) return undefined;
    return at === 0 ? { at: undefined, text: "" } : { at: at - 1, text: sent[sent.length - at]! };
  }
  const next = at === undefined ? 0 : at + 1;
  return next < sent.length ? { at: next, text: sent[sent.length - 1 - next]! } : undefined;
}

/** 发过的话，旧的在前：空的不要，连着发的同样的只留一条 */
export function sentTexts(texts: readonly string[]): string[] {
  const all = texts.map((t) => t.trim()).filter(Boolean);
  return all.filter((t, i) => t !== all[i - 1]);
}
