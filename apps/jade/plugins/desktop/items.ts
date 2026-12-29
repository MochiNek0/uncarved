// 会话的日志事件换成桌面版显示的对话项（Item，见 docs/design/desktop.md 4.2）。工具和插件事件怎么显示来自 renderers@1，
// 外壳不认识工具，也不看日志事件。和终端界面的 transcript.ts 是同一套规则，只是产出数据而不是画出来。
//
// 展开的内容（工具的 details、完整结果）不随对话项发出，记在这里，外壳点开时用 item/details 取。

import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Block, EventDataMap, LogEvent, Usage } from "uncarved";
import type { Span, Text } from "@uncarved/jade-api";
import type { CardBlock, FileChange, Renderers, ToolRenderer } from "../renderers/types.ts";
import { type SystemSection, SystemTracker } from "@uncarved/jade-api";
import { dataUrl, type Thumbnail, thumbnail, thumbnailLater } from "./thumb.ts";

export type ToolState = "running" | "awaiting" | "done" | "error" | "denied" | "interrupted";

export type Item =
  | { kind: "user"; id: string; seq: number; text: string; card?: CardBlock[]; more?: boolean }
  | { kind: "assistant"; id: string; seq: number; text: string }
  | { kind: "thinking"; id: string; seq: number; text: string }
  | { kind: "tool"; id: string; seq: number; toolUseId: string; name: string; call: Text; state: ToolState; result?: Text; card?: CardBlock[]; child?: string; more?: boolean }
  | { kind: "event"; id: string; seq: number; plugin: string; line: Text; card?: CardBlock[]; more?: boolean; as?: "user" }
  | { kind: "print"; id: string; after: number; text: Text; more?: boolean }
  /** 发给模型的系统提示词，第一次请求和之后变了时各一项（changed）；不在日志里，从日志读的对话没有它 */
  | { kind: "system"; id: string; after: number; sections: SystemSection[]; changed?: true }
  /** ms：这一轮从开始（用户的消息或第一次请求模型）到结束用了多久，按日志事件的时间算，重新读日志也一样 */
  | { kind: "turn"; id: string; seq: number; reason: string; error?: string; usage?: Usage; changes?: FileChange[]; untracked?: true; ms?: number };

type ToolItem = Extract<Item, { kind: "tool" }>;

/** 工具结果展开后最多这么多行 */
const MAX_DETAIL_LINES = 2000;
/** 展开的内容最多这么多个字符（item/details 也按它截） */
export const MAX_DETAILS = 200_000;
/** 实时的那份最多记着这么多项的展开内容，最早的先丢；丢了的从日志重新算（replayOf，那份全留着，见 frontend.ts 的 item/details） */
const MAX_KEPT_DETAILS = 300;
/** 对话项里的卡片序列化后最多这么多字节：多的块从后往前换成 omitted，完整的经 item/details 取 */
export const MAX_CARD_BYTES = 16 * 1024;
/** 对话项里 terminal 块的输出只留最后这么多行 */
const MAX_TERMINAL_LINES = 200;
/** 块被省略时留下的标题字段 */
const TITLE_FIELDS = ["path", "command", "added", "removed", "exitCode"] as const;

/** 一项展开的内容：插件给的 details，和对话项里放不下的完整卡片 */
export interface Expanded {
  details?: Text;
  card?: CardBlock[];
  /** 卡片里有图片：它们在 seq 是这个数的日志事件里。原图不记在这里，item/details 只读那一条（withOriginals） */
  images?: number;
}

/** 去掉字符串里旧写法的 ANSI 颜色：外壳只认 Span 的样式。片段和嵌套照留 */
export function clean(t: Text | undefined | null): Text {
  if (t === undefined || t === null) return "";
  if (typeof t === "string") return stripVTControlCharacters(t);
  if (Array.isArray(t)) return (t as readonly Text[]).map(clean);
  const span = t as Span;
  return { text: stripVTControlCharacters(String(span.text ?? "")), style: span.style };
}

/** Text 里有没有字 */
export function hasText(t: Text | undefined | null): boolean {
  if (t === undefined || t === null) return false;
  if (typeof t === "string") return t.length > 0;
  if (Array.isArray(t)) return (t as readonly Text[]).some(hasText);
  return String((t as Span).text ?? "").length > 0;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const firstLine = (t: Text): Text => (typeof t === "string" ? t.split("\n")[0]! : t);
const textOf = (blocks: Block[]) => blocks.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n");
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 插件给的块去掉 ANSI 颜色；不是 { type: string } 的扔掉 */
function cleanCard(card: unknown): CardBlock[] {
  if (!Array.isArray(card)) return [];
  return card.flatMap((b): CardBlock[] => {
    if (b === null || typeof b !== "object" || typeof (b as { type?: unknown }).type !== "string") return [];
    const block = b as CardBlock;
    switch (block.type) {
      case "text":
        return [{ ...block, text: clean(block.text) }];
      case "terminal":
        return [{ ...block, output: stripVTControlCharacters(String(block.output ?? "")) }];
      case "table":
        return [{ ...block, rows: Array.isArray(block.rows) ? block.rows.map((r) => (Array.isArray(r) ? r.map(clean) : [])) : [] }];
      default:
        return [block];
    }
  });
}

/**
 * 对话项里放得下的卡片：terminal 只留最后 MAX_TERMINAL_LINES 行，整张超过 MAX_CARD_BYTES 时从后往前把块换成
 * 只有标题字段的 { omitted: true }。cut 说明有没有省略（这时完整的卡片要留着给 item/details）
 */
export function fitCard(card: CardBlock[]): { shown: CardBlock[]; cut: boolean } {
  let cut = false;
  const shown = card.map((b): CardBlock => {
    if (b.type !== "terminal") return b;
    const lines = b.output.split("\n");
    if (lines.length <= MAX_TERMINAL_LINES) return b;
    cut = true;
    return { ...b, output: lines.slice(-MAX_TERMINAL_LINES).join("\n") };
  });
  // 缩略图的大小有上限（thumb.ts），不算在里面：省略的只是文字一类的块
  const sizeOf = (b: unknown) => Buffer.byteLength(JSON.stringify(b, (k, v) => (k === "ref" ? "" : v)));
  // 每块只序列化一次：整张的大小是各块加上逗号和方括号
  const sizes = shown.map(sizeOf);
  let size = sizes.reduce((n, x) => n + x + 1, 1);
  for (let i = shown.length - 1; i >= 0 && size > MAX_CARD_BYTES; i--) {
    const b = shown[i] as Record<string, unknown>;
    if (b.type === "image") continue;
    const stub: Record<string, unknown> = { type: b.type, omitted: true };
    for (const k of TITLE_FIELDS) if (b[k] !== undefined) stub[k] = b[k];
    shown[i] = stub as unknown as CardBlock;
    size += sizeOf(stub) - sizes[i]!;
    cut = true;
  }
  return { shown, cut };
}

/** 显示用的路径：工作目录里的用相对路径，其余用绝对路径；都用正斜杠（同 tui 的 render.ts） */
function display(cwd: string, full: string): string {
  const rel = path.relative(cwd, full);
  const shown = rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel : full;
  return shown.split(path.sep).join("/");
}

/** 几段展开的内容接起来，中间空一行；都没有时 undefined */
function joinDetails(parts: (Text | undefined)[]): Text | undefined {
  const some = parts.filter((p): p is Text => hasText(p));
  if (some.length === 0) return undefined;
  return some.flatMap((p, i) => (i === 0 ? [p] : ["\n\n", p]));
}

export interface ItemsOptions {
  cwd: string;
  renderers: Renderers;
  emit(op: "add" | "update", item: Item): void;
  /** 插件的显示方式出错（每个插件的每个工具、事件只报一次） */
  warn(message: string): void;
  /** 跟着正在跑的会话（调用 renderer.before）；重新算日志里已有的内容时为 false：文件已经变了 */
  live: boolean;
  /** image 块放原图而不是缩略图（item/details 重新算一项时） */
  originals?: boolean;
  /** 展开的内容全留着，不按 MAX_KEPT_DETAILS 丢（replayOf）：丢了就没有别处可以算了 */
  keepAll?: boolean;
  /** 子会话（子 Agent）的对话：父会话交给它的话（origin 是 runtime）也显示成 user 项 */
  child?: boolean;
  /** 缩略图先不解码（itemsOf）：image 块上只记着图在哪条事件里，要发出去的那些再经 warmThumbs 读原图、解码 */
  lazy?: boolean;
}

/** 缩略图按"事件:第几块"记着，往回翻页、重新算日志时不用再解码；解不了的记 undefined */
const thumbs = new Map<string, Thumbnail | undefined>();
const MAX_THUMBS = 200;

/**
 * 还没解码的 image 块上挂的图的位置：Symbol 的键 JSON 不带、fitCard 也不算大小。
 * 不挂原图：算好的对话项会一直留着（frontend 的 replayed），图多的会话会多占几百 MB
 */
const PENDING = Symbol("pending thumbnail");
type Pending = { key: string; seq: number; block: number };

/** 记着的缩略图；用过的挪到最后：先丢最久没用的 */
function cachedThumb(key: string): Thumbnail | undefined {
  const thumb = thumbs.get(key);
  thumbs.delete(key);
  thumbs.set(key, thumb);
  return thumb;
}

function keepThumb(key: string, thumb: Thumbnail | undefined): Thumbnail | undefined {
  thumbs.set(key, thumb);
  while (thumbs.size > MAX_THUMBS) thumbs.delete(thumbs.keys().next().value!);
  return thumb;
}

/** 缩略图的 image 块；解不了又太大：只说有一张图，点开取原图 */
const imageBlock = (thumb: Thumbnail | undefined): CardBlock => (thumb ? { type: "image", ...thumb } : ({ type: "image", omitted: true } as unknown as CardBlock));

/** warmThumbs 解好的：图的 key → 缩略图 */
export type Warmed = ReadonlyMap<string, Thumbnail | undefined>;

/** lazy 算出的对话项、展开内容（有 card 的）：卡片里没解码的图片换成缩略图。warmed 和缓存里都没有的只说有一张图 */
export function withThumbs<T extends object>(x: T, warmed?: Warmed): T {
  const card = (x as { card?: CardBlock[] }).card;
  if (!card?.some((b) => PENDING in b)) return x;
  const thumb = ({ key }: Pending) => warmed?.get(key) ?? (thumbs.has(key) ? cachedThumb(key) : undefined);
  return { ...x, card: card.map((b) => (PENDING in b ? imageBlock(thumb((b as { [PENDING]: Pending })[PENDING])) : b)) };
}

/** 同时在读、在解的事件最多几条：一页图片多时原图不一起放进内存 */
const WARM_AT_ONCE = 4;

/**
 * 要发出去的这些项里没解码的图：用 load 读出原图所在的那条事件，在 worker 里解好、记下，返回给接着的 withThumbs。
 * 只读、只解要发出去的，一条事件用完就放掉；读不到的没有缩略图
 */
export async function warmThumbs(items: readonly object[], load: (seq: number) => Promise<LogEvent | undefined>): Promise<Warmed> {
  const out = new Map<string, Thumbnail | undefined>();
  const todo = new Map<number, Pending[]>();
  for (const x of items)
    for (const b of (x as { card?: CardBlock[] }).card ?? []) {
      if (!(PENDING in b)) continue;
      const p = (b as { [PENDING]: Pending })[PENDING];
      if (out.has(p.key)) continue;
      out.set(p.key, thumbs.has(p.key) ? cachedThumb(p.key) : undefined);
      if (!thumbs.has(p.key)) todo.set(p.seq, [...(todo.get(p.seq) ?? []), p]);
    }
  const left = [...todo];
  const work = async () => {
    for (let next = left.shift(); next; next = left.shift()) {
      const [seq, pictures] = next;
      const e = await load(seq).catch(() => undefined);
      const content = (e?.data as { content?: Block[] } | undefined)?.content;
      for (const p of pictures) {
        const source = content?.[p.block] && imageSource(content[p.block]!);
        // 读不到的不记：下次再试
        if (source) out.set(p.key, keepThumb(p.key, await thumbnailLater(source.mediaType, source.data)));
      }
    }
  };
  await Promise.all(Array.from({ length: WARM_AT_ONCE }, work));
  return out;
}

/** 一块 base64 的图片；别的块 undefined */
function imageSource(b: Block): { mediaType: string; data: string } | undefined {
  if (b.kind !== "image") return undefined;
  const source = b.source as { type?: unknown; media_type?: unknown; data?: unknown } | null;
  return source?.type === "base64" && typeof source.media_type === "string" && typeof source.data === "string" ? { mediaType: source.media_type, data: source.data } : undefined;
}

/** 用户的消息里要显示的图片所在的块 */
const userPictures = (content: Block[]) => content.filter((b) => b.origin.by === "user");

/**
 * 展开内容（有 images 的）里的缩略图换成原图：只在日志里找到那一项的那条事件，不用整段重放。
 * 图片总是卡片的最后几块；对不上时 undefined
 */
export function withOriginals(id: string, x: Expanded, events: readonly LogEvent[]): Expanded | undefined {
  let content: Block[] | undefined;
  for (let i = events.length - 1; i >= 0 && !content; i--) {
    const e = events[i]!;
    if (e.type === "tool.completed") {
      const d = e.data as EventDataMap["tool.completed"];
      if (d.toolUseId === id) content = d.content;
    } else if (e.type === "input.received" && id === `u${e.seq}`) {
      const d = e.data as EventDataMap["input.received"];
      if (d.kind === "message") content = userPictures(d.content);
    }
  }
  const pictures = (content ?? []).flatMap((b): CardBlock[] => {
    const s = imageSource(b);
    return s ? [{ type: "image", ref: dataUrl(s.mediaType, s.data) }] : [];
  });
  const at = (x.card?.length ?? 0) - pictures.length;
  if (!pictures.length || at < 0 || !x.card!.slice(at).every((b) => b.type === "image")) return undefined;
  return { ...x, card: [...x.card!.slice(0, at), ...pictures] };
}

export class Items {
  readonly #o: ItemsOptions;
  readonly #names = new Map<string, string>();
  readonly #tools = new Map<string, ToolItem>();
  /** 工具调用的参数，结果出来时交给 renderer.result */
  readonly #inputs = new Map<string, unknown>();
  readonly #befores = new Map<string, unknown>();
  /** 调用行省略了的参数（renderer.details），结果出来后放在展开内容的最前面 */
  readonly #callDetails = new Map<string, Text>();
  readonly #details = new Map<string, Expanded>();
  /** 正在跑的调用的决定在哪些事件里（linkChild 按它找） */
  readonly #decidedIn = new Map<string, string[]>();
  readonly #failed = new Set<string>();
  #turnUsage: Required<Usage> | undefined;
  /** 这一轮到目前的工具调用 */
  #turnCalls: { toolUseId: string; name: string }[] = [];
  /** turn 项的 id → 那一轮的工具调用：本轮改动（undo@1 的 changes）按它们找 */
  readonly #calls = new Map<string, { toolUseId: string; name: string }[]>();
  #turnStart: number | undefined;
  /** 最近一轮以 error、aborted 结束：随后抛出的同一个错误前端不必再显示 */
  turnFailed = false;
  /** 日志里记的系统提示词：第一次和变了时在那次请求处放一个 system 项 */
  readonly #system = new SystemTracker();

  constructor(options: ItemsOptions) {
    this.#o = options;
  }

  /** 一项展开的内容；没有或已经丢了时 undefined */
  details(id: string): Expanded | undefined {
    return this.#details.get(id);
  }

  /** 调用的工具名（进度要按它找显示方式） */
  toolName(toolUseId: string): string | undefined {
    return this.#names.get(toolUseId);
  }

  /** 一轮（turn 项的 id）的工具调用；不认识这一轮时 undefined */
  turnCalls(turnId: string): { toolUseId: string; name: string }[] | undefined {
    return this.#calls.get(turnId);
  }

  /** 记下一项展开的内容，返回有没有 */
  keep(id: string, details: Text | undefined): boolean {
    return this.#expand(id, details).more === true;
  }

  /** 记下一项展开的内容和放不下的完整卡片；返回对话项要加上的 card、more */
  #expand(id: string, details: Text | undefined, card?: unknown, images?: number): { card?: CardBlock[]; more?: true } {
    const full = cleanCard(card);
    const fit = full.length ? fitCard(full) : undefined;
    const kept: Expanded = {
      ...(hasText(details) ? { details: clean(details) } : {}),
      ...(fit?.cut || images !== undefined ? { card: full } : {}),
      ...(images !== undefined ? { images } : {}),
    };
    const shown = fit ? { card: fit.shown } : {};
    this.#details.delete(id);
    if (kept.details === undefined && kept.card === undefined) return shown;
    this.#details.set(id, kept);
    while (!this.#o.keepAll && this.#details.size > MAX_KEPT_DETAILS) this.#details.delete(this.#details.keys().next().value!);
    return { ...shown, more: true };
  }

  #renderer(name: string): { plugin: string; renderer: ToolRenderer } | undefined {
    try {
      return this.#o.renderers.forTool(name);
    } catch {
      return undefined;
    }
  }

  /** 调用插件的显示方式；没有、出错时 undefined（用默认的显示） */
  #custom<T>(name: string, use: (r: ToolRenderer) => T | undefined): T | undefined {
    const found = this.#renderer(name);
    if (!found) return undefined;
    try {
      return use(found.renderer);
    } catch (e) {
      this.#renderFailed(found.plugin, name, e);
      return undefined;
    }
  }

  #renderFailed(plugin: string, what: string, e: unknown): void {
    if (this.#failed.has(`${plugin}:${what}`)) return;
    this.#failed.add(`${plugin}:${what}`);
    this.#o.warn(`plugin ${plugin}: showing ${what} failed, using the default display: ${errorText(e)}`);
  }

  /** 调用行：renderer.call 的第一行，否则 "名字(摘要)" */
  #call(name: string, input: unknown): Text {
    const own = this.#custom(name, (r) => r.call?.(input));
    if (hasText(own)) return clean(firstLine(own!));
    const s = this.#custom(name, (r) => r.summary?.(input));
    const i = (input ?? {}) as Record<string, unknown>;
    const summary = hasText(s) ? clean(firstLine(s!)) : typeof i.path === "string" ? display(this.#o.cwd, i.path) : clip(JSON.stringify(input) ?? "", 120);
    return [{ text: name, style: "bold" }, "(", summary, ")"];
  }

  /** 参数还没写完的调用行。显示方式拿不到要的字段时会出错、写出 undefined：不报，只写名字 */
  callPreview(name: string, input: Record<string, unknown>): Text {
    const bare: Text = [{ text: name, style: "bold" }];
    if (Object.keys(input).length === 0) return bare;
    try {
      const r = this.#renderer(name)?.renderer;
      const own = r?.call?.(input);
      const s = hasText(own) ? undefined : r?.summary?.(input);
      const line: Text | undefined = hasText(own)
        ? clean(firstLine(own!))
        : hasText(s)
          ? [{ text: name, style: "bold" }, "(", clean(firstLine(s!)), ")"]
          : typeof input.path === "string"
            ? [{ text: name, style: "bold" }, "(", display(this.#o.cwd, input.path), ")"]
            : undefined;
      return line && !JSON.stringify(line).includes("undefined") ? line : bare;
    } catch {
      return bare;
    }
  }

  #tool(seq: number, toolUseId: string, input: unknown, state: ToolState): ToolItem {
    const name = this.#names.get(toolUseId) ?? "?";
    const existing = this.#tools.get(toolUseId);
    const item: ToolItem = existing ? { ...existing, state } : { kind: "tool", id: toolUseId, seq, toolUseId, name, call: this.#call(name, input), state };
    this.#tools.set(toolUseId, item);
    this.#o.emit(existing ? "update" : "add", item);
    return item;
  }

  #update(item: ToolItem, patch: Partial<ToolItem>): void {
    const next = { ...item, ...patch };
    this.#tools.set(item.toolUseId, next);
    this.#o.emit("update", next);
  }

  /** 工具调用的决定：允许的开始执行，要问的等回答，拒绝的到此为止 */
  #decided(seq: number, d: EventDataMap["tool.decided"]): void {
    const name = this.#names.get(d.toolUseId) ?? "?";
    this.#inputs.set(d.toolUseId, d.input);
    const full = this.#custom(name, (r) => r.details?.(d.input));
    if (hasText(full)) this.#callDetails.set(d.toolUseId, clean(full));
    if (d.decision === "ask") {
      this.#tool(seq, d.toolUseId, d.input, "awaiting");
      return;
    }
    if (d.decision === "deny") {
      const item = this.#tool(seq, d.toolUseId, d.input, "denied");
      const more = this.keep(d.toolUseId, joinDetails([this.#callDetails.get(d.toolUseId), d.reason]));
      this.#update(item, { ...(d.reason ? { result: clip(stripVTControlCharacters(d.reason), 200) } : {}), ...(more ? { more } : {}) });
      this.#forget(d.toolUseId);
      return;
    }
    // 执行前交给 renderer 的 before（例如按文件当时的内容算 diff）；重新算日志时文件已经变了，不调用
    if (this.#o.live) {
      const before = this.#custom(name, (r) => r.before?.(d.input));
      if (before !== undefined) this.#befores.set(d.toolUseId, before);
    }
    // auto 模式下审查放行的带着理由，放进展开的内容
    if (d.reason) this.#callDetails.set(d.toolUseId, joinDetails([this.#callDetails.get(d.toolUseId), d.reason])!);
    this.#tool(seq, d.toolUseId, d.input, "running");
  }

  #completed(e: LogEvent, d: EventDataMap["tool.completed"]): void {
    const seq = e.seq;
    let item = this.#tools.get(d.toolUseId);
    if (!item) return;
    const name = item.name;
    const text = textOf(d.content).trim();
    const call = this.#callDetails.get(d.toolUseId);
    const mine = this.#custom(name, (r) =>
      r.result?.({ toolUseId: d.toolUseId, input: this.#inputs.get(d.toolUseId), text, isError: d.isError === true, before: this.#befores.get(d.toolUseId) }),
    );
    const state: ToolState = d.isError ? "error" : "done";
    // 子 Agent 的对话：日志里的结果带着它（重新算的、恢复的会话也有）
    if (d.child && item.child !== d.child.sessionId) this.#tools.set(d.toolUseId, (item = { ...item, child: d.child.sessionId }));
    this.#forget(d.toolUseId);
    // 结果里的图片：卡片最后的 image 块
    const pictures = this.#pictures(e, d.toolUseId, d.content);
    const images = pictures.length ? seq : undefined;
    const withPictures = (card: unknown) => [...cleanCard(card), ...pictures];
    // null：插件不要显示结果；line 是 null：不显示结果行，只有卡片
    if (mine === null || mine?.line === null) {
      this.#update(item, { state, ...this.#expand(d.toolUseId, call, withPictures(mine?.card), images) });
      return;
    }
    if (mine && hasText(mine.line)) {
      this.#update(item, { state, result: clean(firstLine(mine.line!)), ...this.#expand(d.toolUseId, joinDetails([call, mine.details]), withPictures(mine.card), images) });
      return;
    }
    const lines = text.split("\n");
    const shown = d.isError ? 4 : 1;
    const width = d.isError ? 200 : 160;
    const hidden = lines.length > shown || lines.some((l) => l.length > width);
    const full = lines.length > MAX_DETAIL_LINES ? `${lines.slice(0, MAX_DETAIL_LINES).join("\n")}\n… ${lines.length - MAX_DETAIL_LINES} more lines` : text;
    const result: Text = d.isError
      ? { text: lines.slice(0, shown).map((l) => clip(l, width)).join("\n"), style: "error" }
      : `${clip(lines[0] ?? "", width)}${lines.length > 1 ? ` (+${lines.length - 1} lines)` : ""}`;
    // 只给了卡片（或者结果里有图片）：卡片代替完整的结果文字
    const card = withPictures(mine?.card);
    // 出错时展开的总是完整的原因（卡片头里的一行会被截断）
    const rest: Text | undefined = d.isError ? { text: full, style: "error" } : hidden ? full : undefined;
    const expanded = card.length ? this.#expand(d.toolUseId, call, card, images) : this.#expand(d.toolUseId, joinDetails([call, rest]));
    this.#update(item, { state, result, ...expanded });
  }

  /** 结果里的图片换成 image 块：平时是缩略图，originals 时是原图（item/details） */
  #pictures(e: LogEvent, id: string, content: Block[], user = false): CardBlock[] {
    const out: CardBlock[] = [];
    for (const [i, b] of content.entries()) {
      const source = !user || b.origin.by === "user" ? imageSource(b) : undefined;
      if (!source) continue;
      if (this.#o.originals) {
        out.push({ type: "image", ref: dataUrl(source.mediaType, source.data) });
        continue;
      }
      // 事件的 id 是全局唯一的；同一条事件从通知来的和从日志读的是同一张图
      const key = `${e.id}:${id}:${i}`;
      if (thumbs.has(key)) out.push(imageBlock(cachedThumb(key)));
      // 正在发生的（live）直接解：读日志时才推迟
      else if (this.#o.lazy && !this.#o.live) out.push({ type: "image", [PENDING]: { key, seq: e.seq, block: i } satisfies Pending } as unknown as CardBlock);
      else out.push(imageBlock(keepThumb(key, thumbnail(source.mediaType, source.data))));
    }
    return out;
  }

  /**
   * 正在跑的一次调用开了子会话（子 Agent）：子会话的 parent.eventId 是这次调用的决定所在的事件（tool.decided，
   * 或者审批的回答）。找到那次调用就给它的项加上 child，返回有没有找到
   */
  linkChild(eventId: string, child: string): boolean {
    for (const [toolUseId, events] of this.#decidedIn) {
      if (!events.includes(eventId)) continue;
      const item = this.#tools.get(toolUseId);
      if (!item) return false;
      if (item.child !== child) this.#update(item, { child });
      return true;
    }
    return false;
  }

  #decidedAt(eventId: string, toolUseId: string): void {
    this.#decidedIn.set(toolUseId, [...(this.#decidedIn.get(toolUseId) ?? []), eventId]);
  }

  #forget(toolUseId: string): void {
    this.#decidedIn.delete(toolUseId);
    this.#inputs.delete(toolUseId);
    this.#befores.delete(toolUseId);
    this.#callDetails.delete(toolUseId);
    this.#tools.delete(toolUseId);
  }

  /** 正在跑的这一轮从什么时候开始（毫秒时间戳，日志事件的时间）；没在跑、还没记到开始时 undefined */
  get turnStart(): number | undefined {
    return this.#turnStart;
  }

  /** 一个日志事件 */
  event(e: LogEvent): void {
    // 一轮从用户的消息（没有消息时从第一次请求模型）算起；一轮中间追加的消息不算新的开始
    if ((e.type === "input.received" && (e.data as EventDataMap["input.received"]).kind === "message") || e.type === "model.requested") {
      const at = Date.parse(e.at);
      if (Number.isFinite(at)) this.#turnStart ??= at;
    }
    switch (e.type) {
      case "input.received": {
        const d = e.data as EventDataMap["input.received"];
        if (d.kind === "message") {
          // 宿主附带的说明（例如自动续写）不是用户说的话
          const text = d.content.flatMap((b) => (b.kind === "text" && (b.origin.by === "user" || (this.#o.child === true && b.origin.by === "runtime")) ? [b.text] : [])).join("\n");
          // 用户贴进来的图片：缩略图，原图经 item/details
          const id = `u${e.seq}`;
          const pictures = this.#pictures(e, id, d.content, true);
          if (text || pictures.length) this.#o.emit("add", { kind: "user", id, seq: e.seq, text, ...(pictures.length ? this.#expand(id, undefined, pictures, e.seq) : {}) });
        } else if (d.kind === "approval") {
          // 对等待审批的调用的回答：和关卡直接决定的一样
          const input = this.#inputs.get(d.toolUseId);
          this.#decidedAt(e.id, d.toolUseId);
          this.#decided(e.seq, { toolUseId: d.toolUseId, decision: d.approved ? "allow" : "deny", input, ...(d.approved || !d.reason ? {} : { reason: d.reason }) });
        }
        return;
      }
      case "derived.recorded": {
        const d = e.data as EventDataMap["derived.recorded"];
        this.#system.recorded(d.key, d.value);
        return;
      }
      case "model.requested": {
        this.#turnUsage ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
        const sys = this.#system.take();
        if (sys) this.#o.emit("add", { kind: "system", id: `sys${e.seq}`, after: e.seq, sections: sys.sections, ...(sys.previous ? { changed: true as const } : {}) });
        return;
      }
      case "model.responded": {
        const d = e.data as EventDataMap["model.responded"];
        this.#count(d.usage);
        // 按回复里的顺序，连着的同一种是一项（和流式输出时分的段一样，live.ts）。同一种的第二项起，id 后面加 .1、.2
        const runs: { kind: "thinking" | "assistant"; texts: string[] }[] = [];
        let open = false;
        for (const b of d.content) {
          if (b.kind !== "text" && b.kind !== "thinking") {
            open = false;
            continue;
          }
          const kind = b.kind === "text" ? "assistant" : "thinking";
          const last = runs.at(-1);
          if (open && last?.kind === kind) last.texts.push(b.text);
          else if (b.text.trim()) {
            runs.push({ kind, texts: [b.text] });
            open = true;
          }
        }
        const nth = { thinking: 0, assistant: 0 };
        for (const r of runs) {
          const n = nth[r.kind]++;
          this.#o.emit("add", { kind: r.kind, id: `${r.kind === "thinking" ? "k" : "a"}${e.seq}${n ? `.${n}` : ""}`, seq: e.seq, text: r.texts.join("\n").trim() });
        }
        for (const b of d.content) {
          if (b.kind !== "tool_use") continue;
          this.#names.set(b.id, b.name);
          this.#turnCalls.push({ toolUseId: b.id, name: b.name });
        }
        return;
      }
      case "tool.decided":
        this.#decidedAt(e.id, (e.data as EventDataMap["tool.decided"]).toolUseId);
        return this.#decided(e.seq, e.data as EventDataMap["tool.decided"]);
      case "tool.completed":
        return this.#completed(e, e.data as EventDataMap["tool.completed"]);
      case "tool.interrupted": {
        const d = e.data as EventDataMap["tool.interrupted"];
        const item = this.#tools.get(d.toolUseId);
        this.#forget(d.toolUseId);
        if (item) this.#update(item, { state: "interrupted", result: { text: "interrupted before finishing; not retried", style: "warn" } });
        return;
      }
      case "turn.ended": {
        const d = e.data as EventDataMap["turn.ended"];
        this.turnFailed = d.reason === "error" || d.reason === "aborted";
        const usage = this.#turnUsage;
        this.#turnUsage = undefined;
        this.#calls.set(`t${e.seq}`, this.#turnCalls);
        this.#turnCalls = [];
        const end = Date.parse(e.at);
        const ms = this.#turnStart !== undefined && Number.isFinite(end) ? Math.max(0, end - this.#turnStart) : undefined;
        this.#turnStart = undefined;
        this.#o.emit("add", { kind: "turn", id: `t${e.seq}`, seq: e.seq, reason: d.reason, ...(d.error ? { error: d.error } : {}), ...(usage ? { usage } : {}), ...(ms !== undefined ? { ms } : {}) });
        return;
      }
      default:
        return this.#plugin(e);
    }
  }

  #count(u: Usage | undefined): void {
    if (!u) return;
    this.#turnUsage ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    for (const k of Object.keys(this.#turnUsage) as (keyof Usage)[]) this.#turnUsage[k] += u[k] ?? 0;
  }

  /**
   * 插件的事件：插件为它登记了显示方式时由它显示；否则只有 ctx.emit("notice", { text, level? }) 写入的提示显示成 [插件 id] 文本
   */
  #plugin(e: LogEvent): void {
    if (e.origin.by !== "plugin") return;
    const plugin = e.origin.id;
    let found: ReturnType<Renderers["forEvent"]>;
    try {
      found = this.#o.renderers.forEvent(e.type);
    } catch {
      found = undefined;
    }
    const id = `e${e.seq}`;
    if (found) {
      let shown: ReturnType<typeof found.renderer.render>;
      try {
        shown = found.renderer.render(e.data);
      } catch (err) {
        return this.#renderFailed(found.plugin, e.type, err);
      }
      if (!shown || !hasText(shown.line)) return;
      const user = found.renderer.as === "user";
      this.#o.emit("add", { kind: "event", id, seq: e.seq, plugin, line: clean(user ? shown.line : firstLine(shown.line)), ...this.#expand(id, shown.details, shown.card), ...(user ? { as: "user" as const } : {}) });
      return;
    }
    if (!e.type.endsWith("/notice")) return;
    const d = e.data as { text?: unknown; level?: unknown } | null;
    if (typeof d?.text !== "string" || !d.text) return;
    const line: Text = { text: `[${plugin}] ${clip(stripVTControlCharacters(d.text), 2000)}`, style: d.level === "warning" ? "warn" : "dim" };
    this.#o.emit("add", { kind: "event", id, seq: e.seq, plugin, line });
  }
}

/** 从日志算出的对话项，之后的事件可以接着喂进来（event），不用整段重算 */
export interface Replayed {
  details: Items;
  event(e: LogEvent): void;
  /** 现在的对话项，按第一次出现的顺序 */
  items(): Item[];
}

/** 同 itemsOf，但留着接着算 */
export function replayOf(events: Iterable<LogEvent>, opts: Omit<ItemsOptions, "emit" | "live" | "keepAll">): Replayed {
  const byId = new Map<string, Item>();
  const details = new Items({
    ...opts,
    live: false,
    lazy: true,
    keepAll: true,
    emit: (_op, item) => {
      byId.set(item.id, item);
    },
  });
  for (const e of events) details.event(e);
  return { details, event: (e) => details.event(e), items: () => [...byId.values()] };
}

/** 把一段日志整个算成对话项（恢复的会话、往回翻页、取丢了的展开内容）：后来的更新换掉同一项。卡片里的图片要发出去前经 withThumbs */
export function itemsOf(events: LogEvent[], opts: Omit<ItemsOptions, "emit" | "live" | "keepAll">): { items: Item[]; details: Items } {
  const r = replayOf(events, opts);
  return { items: r.items(), details: r.details };
}
