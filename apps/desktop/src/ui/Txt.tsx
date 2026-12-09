// 带样式的文字（desktop.md 4.1）：字符串、{ text, style }、或者它们的数组。样式换成 CSS 类 t-<样式>

import type { JSX } from "solid-js";
import type { Text } from "../protocol.ts";

function render(t: Text | undefined): JSX.Element {
  if (t === undefined || t === null) return null;
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return (t as readonly Text[]).map(render);
  const span = t as { text: string; style: string | readonly string[] };
  const styles = typeof span.style === "string" ? [span.style] : span.style;
  return <span class={styles.map((s) => `t-${s}`).join(" ")}>{span.text}</span>;
}

export function Txt(props: { t: Text | undefined }) {
  return <>{render(props.t)}</>;
}

/** 只要文字（标题、提示里用） */
export function plain(t: Text | undefined): string {
  if (t === undefined || t === null) return "";
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return (t as readonly Text[]).map(plain).join("");
  return (t as { text: string }).text;
}
