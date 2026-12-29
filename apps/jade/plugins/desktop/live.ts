// 正在生成的回复，一段一段的：思考、正文、一次工具调用各是一段，按出现的顺序。
// 每段有个只增不减的编号（part），外壳按它认同一段；回复完整了，正式的对话项按同样的顺序一段一段地接上（items.ts 的 model.responded）。

import type { Delta } from "uncarved";
import type { Text } from "@uncarved/jade-api";

/** 发给外壳的 delta 通知（不带 session）。工具的 text 总是空的：旧的页面不认识它，也画不出乱码 */
export type LiveNote =
  | { kind: "text" | "thinking"; text: string; part: number }
  | { kind: "tool"; text: ""; part: number; name: string; call: Text; chars: number };

/** 参数的开头这么长里找得到的字段才用来显示（路径、命令一般在最前面） */
const HEAD = 2048;

interface ToolPart {
  part: number;
  index: number | undefined;
  name: string;
  head: string;
  call: Text;
  /** 开头里已经写完的字段有几个：多了才重算调用行 */
  fields: number;
  chars: number;
  dirty: boolean;
}

export class LiveReply {
  readonly #call: (name: string, input: Record<string, unknown>) => Text;
  #next = 0;
  #open: { kind: "text" | "thinking"; index: number | undefined; part: number; pending: string } | undefined;
  #tools: ToolPart[] = [];

  /** call：工具的调用行，参数可能只有前几个字段 */
  constructor(call: (name: string, input: Record<string, unknown>) => Text) {
    this.#call = call;
  }

  /** 来了一段增量。返回要马上发的（换了一段时，前一段攒着的） */
  push(d: Exclude<Delta, { kind: "reset" }>): LiveNote[] {
    if (d.kind === "tool_input") return this.#tool(d.text, d.index, d.name);
    const out = this.#open?.kind === d.kind ? [] : this.take();
    if (this.#open?.kind !== d.kind) {
      // 工具调用前只有几个换行的正文不算一段，日志里也不留
      const text = d.text.trimStart();
      if (!text) return out;
      this.#open = { kind: d.kind, index: d.index, part: this.#next++, pending: text };
      return out;
    }
    const open = this.#open;
    // 同一种的两块接在一起时中间换行，和日志里算出来的一样
    open.pending += (d.index !== open.index ? "\n" : "") + d.text;
    open.index = d.index;
    return out;
  }

  #tool(text: string, index: number | undefined, name: string | undefined): LiveNote[] {
    // 没有编号的：带着名字、前一个已经有参数了，是新的调用
    let t = index !== undefined ? this.#tools.find((x) => x.index === index) : this.#tools.at(-1);
    if (t && index === undefined && name && t.chars > 0) t = undefined;
    let out: LiveNote[] = [];
    if (!t) {
      out = this.take();
      this.#open = undefined;
      t = { part: this.#next++, index, name: "", head: "", call: "", fields: 0, chars: 0, dirty: true };
      this.#tools.push(t);
    }
    if (name && name !== t.name) {
      t.name = name;
      t.call = this.#call(name, partialInput(t.head));
    }
    t.chars += text.length;
    t.dirty = true;
    if (text && t.head.length < HEAD) {
      t.head += text.slice(0, HEAD - t.head.length);
      const input = partialInput(t.head);
      const fields = Object.keys(input).length;
      if (fields > t.fields && t.name) {
        t.fields = fields;
        t.call = this.#call(t.name, input);
      }
    }
    return out;
  }

  /** 攒着还没发的 */
  take(): LiveNote[] {
    const out: LiveNote[] = [];
    if (this.#open?.pending) {
      out.push({ kind: this.#open.kind, text: this.#open.pending, part: this.#open.part });
      this.#open.pending = "";
    }
    for (const t of this.#tools) {
      // 名字还不知道的先不显示
      if (!t.dirty || !t.name) continue;
      t.dirty = false;
      out.push({ kind: "tool", text: "", part: t.part, name: t.name, call: t.call, chars: t.chars });
    }
    return out;
  }

  /** 回复完整了，或者作废了：下一段是新的回复的 */
  end(): void {
    this.#open = undefined;
    this.#tools = [];
  }
}

/** 没写完的参数 JSON 里已经写完的顶层字段（只要字符串、数字和 true/false） */
export function partialInput(json: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const field = /\s*("(?:[^"\\]|\\.)*")\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?=\s*[,}])|true|false)\s*(,|\})?/y;
  field.lastIndex = json.indexOf("{") + 1;
  if (field.lastIndex === 0) return out;
  for (let hit = field.exec(json); hit; hit = field.exec(json)) {
    try {
      out[JSON.parse(hit[1]!) as string] = JSON.parse(hit[2]!);
    } catch {
      break;
    }
    if (hit[3] !== ",") break;
  }
  return out;
}
