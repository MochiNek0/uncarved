// 请求里的文字：发出前去掉半个字符。emoji 之类在 JavaScript 里占两个单元（一对 surrogate），按长度截断工具输出、
// 文件的长行、MCP 的结果时可能从中间切开。剩下的半个写不成合法的 UTF-8，有的服务会拒绝整个请求；
// 它已经在会话的历史里，不去掉的话之后每次请求都失败。所有请求都经 jade/models 发出，在这里做一次，
// 不管是哪个插件切的，以前留下的会话也能接着用。日志里存的不变。

import type { Block, Message, ModelRequest } from "uncarved";

const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** isWellFormed 在 Node 20 起就有，tsconfig 的 lib 里还没有 */
const clean = (s: string): string => ((s as string & { isWellFormed(): boolean }).isWellFormed() ? s : s.replace(LONE, ""));

/** 逐个换，都没变时返回原来的数组 */
function each<T>(list: readonly T[], fn: (x: T) => T): T[] {
  let changed = false;
  const out = list.map((x) => {
    const y = fn(x);
    if (y !== x) changed = true;
    return y;
  });
  return changed ? out : (list as T[]);
}

/** 模型自己的输出不动：provider 靠原始块（ext）原样发回去（I-6） */
function block(b: Block): Block {
  if (b.kind === "text" && b.origin.by !== "model") {
    const text = clean(b.text);
    return text === b.text ? b : { ...b, text };
  }
  if (b.kind === "tool_result") {
    const content = each(b.content, block);
    return content === b.content ? b : { ...b, content };
  }
  return b;
}

/** 没有半个字符时（几乎总是）原样返回同一个对象 */
export function wellFormed(request: ModelRequest): ModelRequest {
  const messages = each(request.messages, (m: Message) => {
    const content = each(m.content, block);
    return content === m.content ? m : { ...m, content };
  });
  const system = each(request.system, (s) => {
    const text = clean(s.text);
    return text === s.text ? s : { ...s, text };
  });
  return messages === request.messages && system === request.system ? request : { ...request, messages, system };
}
