// 读 XML：去掉命名空间前缀（不同程序写的前缀不一样）。小文件读成树，工作表太大，边读边处理。

import path from "node:path";
import type { Zip } from "./zip.ts";

export type Attrs = Record<string, string>;
export interface El {
  name: string;
  attrs: Attrs;
  kids: (El | string)[];
}

/** 一次交给解析器这么多字符，之间让出事件循环、看有没有取消 */
const CHUNK = 1 << 20;

/** 转出来的文字一共最多这么多字符：文件里只存一份的东西（共用字符串、图表、链接）可以被引用很多次 */
export const MAX_TEXT = 128 * 1024 * 1024;
/** 一张表格最多这么多格（补齐的空格子也算） */
const MAX_CELLS = 5_000_000;

export interface Handlers {
  open(name: string, attrs: Attrs): void;
  text?(text: string): void;
  close?(name: string): void;
  /** 不用再往下读了 */
  done?(): boolean;
}

const local = (name: string) => name.slice(name.indexOf(":") + 1);

export async function scan(xml: string, h: Handlers, signal?: AbortSignal): Promise<void> {
  const { Parser } = await import("htmlparser2");
  let failed: Error | undefined;
  const parser = new Parser(
    {
      onopentag: (name, attrs) => h.open(local(name), attrs),
      ontext: (t) => h.text?.(t),
      onclosetag: (name) => h.close?.(local(name)),
      onerror: (e) => void (failed = e),
    },
    { xmlMode: true, decodeEntities: true },
  );
  for (let i = 0; i < xml.length; i += CHUNK) {
    signal?.throwIfAborted();
    parser.write(xml.slice(i, i + CHUNK));
    if (failed) throw failed;
    if (h.done?.()) return;
    if (i + CHUNK < xml.length) await new Promise((r) => setImmediate(r));
  }
  parser.end();
}

export async function tree(xml: string, signal?: AbortSignal): Promise<El> {
  const top: El = { name: "", attrs: {}, kids: [] };
  const stack = [top];
  await scan(
    xml,
    {
      open(name, attrs) {
        const el: El = { name, attrs, kids: [] };
        stack.at(-1)!.kids.push(el);
        stack.push(el);
      },
      text: (t) => void stack.at(-1)!.kids.push(t),
      close: () => void stack.pop(),
    },
    signal,
  );
  return els(top)[0] ?? top;
}

/** 属性，不管前缀：val(el, "id") 认 w:id 和 id。关系的 r:id 用 rid */
export function val(el: { attrs: Attrs } | undefined, name: string): string | undefined {
  if (!el) return undefined;
  if (name in el.attrs) return el.attrs[name];
  for (const k in el.attrs) if (local(k) === name) return el.attrs[k];
  return undefined;
}

/** 列表、大纲的最深一级（从 0 数） */
export const MAX_LEVEL = 8;
/** 属性里的小整数：不是数字时 0，超出 0-max 时取边上的 */
export const small = (text: string | undefined, max: number): number => Math.min(Math.max(Math.trunc(Number(text)) || 0, 0), max);

/** 关系的 id：带前缀的 id（p:sldId 同时有 id 和 r:id），attr 是 embed、link 时同样 */
export function rid(attrs: Attrs, attr = "id"): string | undefined {
  for (const k in attrs) if (k.endsWith(`:${attr}`)) return attrs[k];
  return undefined;
}

export const els = (el: El | undefined): El[] => (el ? el.kids.filter((k): k is El => typeof k !== "string") : []);
export const child = (el: El | undefined, name: string): El | undefined => els(el).find((k) => k.name === name);

/** 下面所有叫这个名字的，文档里的顺序；不进 mc:Fallback（和 Choice 是同一样东西的两种写法） */
export function all(el: El | undefined, name: string, out: El[] = []): El[] {
  for (const k of els(el)) {
    if (k.name === name) out.push(k);
    else if (k.name !== "Fallback") all(k, name, out);
  }
  return out;
}

export function textOf(el: El | string | undefined): string {
  if (el === undefined) return "";
  return typeof el === "string" ? el : el.kids.map(textOf).join("");
}

export interface Rel {
  id: string;
  /** 类型的最后一段，例如 "slide"、"image" */
  type: string;
  /** 包里的路径；external 时是网址 */
  target: string;
  external: boolean;
}

/** 一个文件引用的其他文件 */
export async function rels(zip: Zip, part: string, signal?: AbortSignal): Promise<Map<string, Rel>> {
  const dir = path.posix.dirname(part);
  const out = new Map<string, Rel>();
  const xml = await zip.text(path.posix.join(dir, "_rels", `${path.posix.basename(part)}.rels`));
  if (!xml) return out;
  for (const r of els(await tree(xml, signal))) {
    const id = val(r, "Id") ?? "";
    const external = val(r, "TargetMode") === "External";
    const given = val(r, "Target") ?? "";
    const target = external ? given : given.replace(/\\/g, "/");
    out.set(id, { id, external, type: (val(r, "Type") ?? "").split("/").at(-1)!, target: external ? target : target.startsWith("/") ? target.slice(1) : path.posix.join(dir, target) });
  }
  return out;
}

/** 读一个文件成树；没有时 undefined */
export async function load(zip: Zip, part: string | undefined, signal?: AbortSignal): Promise<El | undefined> {
  const xml = part === undefined ? undefined : await zip.text(part);
  return xml === undefined ? undefined : tree(xml, signal);
}

/** 表格一格里的文字：放进一行，竖线转义 */
export const cell = (text: string): string => text.trim().replace(/\|/g, "\\|").replace(/\r?\n|\r/g, "<br>");

/** 第一行当表头 */
export function table(rows: string[][]): string[] {
  const width = rows.reduce((n, r) => Math.max(n, r.length), 0);
  if (width === 0) return [];
  if (width * rows.length > MAX_CELLS) throw new Error("a table in it is too large to read");
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
  return [line(rows[0]!), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)];
}

/** 读出来的一份文件 */
export interface Doc {
  kind: string;
  lines: string[];
  /** 一段从哪一行开始（下标）：表、幻灯片。从中间接着读时先说明在哪一段，表格带上列名 */
  sections: { title: string; start: number; head?: string }[];
  notes: string[];
}
