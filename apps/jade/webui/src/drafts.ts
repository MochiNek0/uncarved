// 没发出去的字、图片和文件，按会话记着（没开会话时按工作区）：换会话、输入框换了位置（空会话在中间）都还在

import type { Attachment } from "./app.ts";
import { savedDraft, saveDraft } from "./resume.ts";
import type { Upload } from "./uploads.ts";

export interface Draft {
  text: string;
  images: Attachment[];
  files: Upload[];
}

export const drafts = new Map<string, Draft>();

/** 输入框里正在用输入法选字：选完的时候叫 done */
let picking: { over: Promise<void>; done: () => void } | undefined;
export function composing(on: boolean): void {
  if (on === !!picking) return;
  if (!on) {
    picking!.done();
    picking = undefined;
    return;
  }
  let done!: () => void;
  picking = { over: new Promise<void>((r) => (done = r)), done };
}
/** 没在选字，或者等选完 */
export const composed = (): Promise<void> => picking?.over ?? Promise.resolve();

/** 开着的输入框：key 是它现在显示的那个时收下，返回 true */
export type Taker = (key: string, add: (now: Draft) => Draft) => boolean;
export const takers = new Set<Taker>();

/**
 * 没发出去的放回它自己的会话：正看着那个会话时放进输入框，否则记成它的草稿，换回去时就在。
 * 这期间那里又写了别的（发送要等重连，可能很久）：两份都留，没发出去的在前面
 */
export function giveBack(key: string, sent: Draft): void {
  put(key, (now) => ({
    text: [sent.text, now.text].filter((t) => t.trim()).join("\n\n"),
    images: [...sent.images, ...now.images],
    files: [...sent.files, ...now.files],
  }));
}

/** 往一个草稿后面另起一行加字 */
export function appendDraft(key: string, text: string): void {
  put(key, (now) => ({ ...now, text: now.text.trim() ? `${now.text}\n${text}` : text }));
}

function put(key: string, add: (now: Draft) => Draft): void {
  for (const take of takers) if (take(key, add)) return;
  const next = add(drafts.get(key) ?? { text: savedDraft(key) ?? "", images: [], files: [] });
  drafts.set(key, next);
  // 页面重新加载后也还在
  saveDraft(key, next.text);
}
