// 从浏览器传给这台电脑的文件（docs/design/remote.md 4.6）：图片随消息发，别的文件先传上来，消息里写上存在哪，由模型去读

import { createSignal, type Accessor } from "solid-js";

/** 输入框里的一个文件。状态是信号，不归输入框管：输入框换了位置、换了会话，照样传完 */
export interface Upload {
  name: string;
  size: number;
  /** 传了多少，0–1 */
  sent: Accessor<number>;
  /** 传完了：存在哪 */
  path: Accessor<string | undefined>;
  failed: Accessor<string | undefined>;
  cancel(): void;
}

export type SendFile = (file: File, sent: (ratio: number) => void, signal: AbortSignal) => Promise<{ path: string }>;

export function startUpload(file: File, send: SendFile): Upload {
  const [sent, setSent] = createSignal(0);
  const [path, setPath] = createSignal<string>();
  const [failed, setFailed] = createSignal<string>();
  const stop = new AbortController();
  send(file, setSent, stop.signal).then(
    (r) => setPath(r.path),
    (e: unknown) => {
      if (!stop.signal.aborted) setFailed(e instanceof Error ? e.message : String(e));
    },
  );
  return { name: file.name || "file", size: file.size, sent, path, failed, cancel: () => stop.abort() };
}

export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let n = bytes / 1024;
  let i = 0;
  while (n >= 1023.95 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

const LINE = /^\[Attached file: (.+) \((\d+(?:\.\d+)? [KMG]?B)\), saved at (.+)\]$/;

/** 消息里写上文件：给模型看的，也是对话里认出它们的依据（splitFiles） */
export function withFiles(text: string, files: readonly { name: string; size: number; path: string }[]): string {
  const lines = files.map((f) => `[Attached file: ${f.name.replace(/\s+/g, " ")} (${sizeText(f.size)}), saved at ${f.path}]`);
  return [text.trimEnd(), lines.join("\n")].filter(Boolean).join("\n\n");
}

/** 用户的消息末尾写着的文件，和前面的字 */
export function splitFiles(text: string): { text: string; files: { name: string; size: string; path: string }[] } {
  const lines = text.split("\n");
  const files: { name: string; size: string; path: string }[] = [];
  for (let m; lines.length && (m = LINE.exec(lines.at(-1)!)); lines.pop()) files.unshift({ name: m[1]!, size: m[2]!, path: m[3]! });
  return files.length ? { text: lines.join("\n").trimEnd(), files } : { text, files };
}
