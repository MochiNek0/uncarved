// model.requested 里的 requestHash：请求内容的指纹。

import { createHash } from "node:crypto";
import { isDeepFrozen } from "./freeze.ts";
import type { ModelRequest } from "./types.ts";

/**
 * 算过的消息、块。只记冻结了的对象：交给 hook 的值和 hook 的输出都是深度冻结的（freeze.ts），内容不会再变。
 * 按对象记，对象没人引用了就跟着回收
 */
const digests = new WeakMap<object, string>();

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * 一条消息、一个块的指纹。content 是数组时（消息、tool_result）里面的块各算各的：hook 重新拼过的消息里，没动过的块不用再算。
 * 图片的 base64 只在第一次见到时序列化，也不会把整段历史拼成一个超过引擎上限的字符串
 */
function digest(v: unknown): string {
  if (typeof v !== "object" || v === null) return sha256(JSON.stringify(v) ?? "null");
  const known = digests.get(v);
  if (known !== undefined) return known;
  const { content } = v as { content?: unknown };
  const out = sha256(JSON.stringify(Array.isArray(content) ? { ...v, content: content.map(digest) } : v));
  if (isDeepFrozen(v)) digests.set(v, out);
  return out;
}

/** 内容相同的请求指纹相同（键的顺序算内容，和 JSON.stringify 一样）；每次只需算新增的消息 */
export function requestHash(request: ModelRequest): string {
  return sha256(JSON.stringify({ ...request, messages: request.messages.map(digest) }));
}
