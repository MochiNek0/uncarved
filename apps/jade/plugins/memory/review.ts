// 后台回顾：每隔几个用户轮次，回头看一遍对话，决定要不要存记忆、哪些记忆还在用、哪些不常用了该归档。
//
// 做法和 jade/compact 的就地总结相同：沿用主对话最后一次请求的系统提示词、工具和消息，后面接上它的回复和一条回顾要求，
// 用同一个模型发出去，读得到主对话的提示缓存。回复里的工具调用由这里执行，只认 memory 工具的 add、confirm、archive、search：
// 回顾没人看着，删除和改写留给主对话（归档能挪回来，不算丢）。主对话的日志和投影都不动。

import type { Block, Message, ModelRequest, ModelResponse, Usage } from "uncarved";
import { MEMORY_SCOPES, runMemory, type Memory, type MemoryInput } from "./memory.ts";

/** 这么多天没有保存、改写或确认过的条目，交给回顾判断要不要归档 */
export const STALE_DAYS = 90;
/** 回顾里能用的 memory 操作 */
const ACTIONS = new Set(["add", "confirm", "archive", "search"]);
/** 回顾最多来回几次（模型调工具、看结果、再调） */
const MAX_ROUNDS = 4;

export function instruction(current: string, stale: string): string {
  return [
    "Background memory review. The user does not see this exchange. Do not continue the task and call no tool other than memory; " +
      "only its add, confirm, archive and search actions work here.",
    "",
    "1. Save (add) what a future session needs: a lasting preference or correction the user stated (scope user), " +
      "or a non-obvious fact about this project that you verified (scope project). " +
      "Save only what is grounded in this conversation: something the user said or a tool result you can point to. " +
      "Never infer the user's traits or preferences from the topic, tone or tools used, and never turn a one-off request into a standing preference " +
      "unless the user marked it general (\"always\", \"from now on\", \"remember\") or stated a standing like or dislike. " +
      "Skip what the code or the instruction files already say, task progress, and anything already in memory. If unsure, leave it out.",
    "2. Confirm each memory entry that this conversation relied on or that the user reaffirmed, so its date shows it is still in use.",
    ...(stale
      ? [
          `3. These entries have not been saved or confirmed for over ${STALE_DAYS} days. Archive the ones unlikely to matter in future sessions ` +
            "(archiving takes them out of the system prompt; they stay searchable). Keep standing preferences that simply have not come up again, such as the reply language.",
          stale,
        ]
      : []),
    "",
    "Current memory (it may be newer than the system prompt):",
    current || "(empty)",
    "",
    "Make each change with its own memory call; several calls in one reply are fine. When nothing is worth changing, reply only: Nothing to change.",
  ].join("\n");
}

export interface ReviewOptions {
  memory: Memory;
  /** 主对话最后一次发出的请求 */
  request: ModelRequest;
  /** 它的回复（这一轮的最后一次回复） */
  response: ModelResponse;
  complete(request: ModelRequest, options: { signal: AbortSignal }): Promise<ModelResponse>;
  signal: AbortSignal;
  /** 插件 id，标在回顾要求的来源上 */
  id: string;
}

export interface ReviewResult {
  /** 改了什么，一条一句（给用户看） */
  changes: string[];
  usage?: Usage;
}

const line = (e: { scope: string; text: string; date?: string }) => `- ${e.scope}${e.date ? `, ${e.date}` : ""}: ${e.text}`;

export async function review(opts: ReviewOptions): Promise<ReviewResult> {
  const { memory } = opts;
  const current = (await Promise.all(MEMORY_SCOPES.map(async (scope) => (await memory.entries(scope)).map((e) => line({ scope, ...e }))))).flat().join("\n");
  const stale = (await memory.stale(STALE_DAYS)).map(line).join("\n");
  const ask: Block = { kind: "text", text: instruction(current, stale), origin: { by: "plugin", id: opts.id }, trust: "trusted" };
  const messages: Message[] = [...opts.request.messages, { role: "assistant", content: opts.response.content }, { role: "user", content: [ask] }];
  const changes: string[] = [];
  const usages: Usage[] = [];

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const res = await opts.complete({ ...opts.request, messages }, { signal: opts.signal });
    if (res.usage) usages.push(res.usage);
    const uses = res.content.filter((b) => b.kind === "tool_use");
    if (!uses.length) break;
    const results: Block[] = [];
    for (const use of uses) {
      const input = (use.input ?? {}) as MemoryInput;
      let result: { content: string; isError?: boolean };
      if (use.name !== "memory") result = { content: "Only the memory tool is available in this review.", isError: true };
      else if (!ACTIONS.has(input.action)) result = { content: `${input.action} is not available in this review; use add, confirm, archive or search.`, isError: true };
      else {
        result = await runMemory(memory, input);
        if (!result.isError && input.action !== "search" && !result.content.includes("already has")) changes.push(result.content.startsWith("Saved") ? `saved to ${input.scope} memory: ${input.text}` : result.content);
      }
      results.push({
        kind: "tool_result",
        toolUseId: use.id,
        content: [{ kind: "text", text: result.content, origin: { by: "tool", name: "memory" }, trust: "trusted" }],
        isError: result.isError ?? false,
        origin: { by: "tool", name: "memory" },
        trust: "trusted",
      });
    }
    messages.push({ role: "assistant", content: res.content }, { role: "user", content: results });
  }
  return { changes, ...(usages.length ? { usage: sumUsage(usages) } : {}) };
}

function sumUsage(all: Usage[]): Usage {
  const out: Usage = {};
  for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
    if (all.some((u) => u[k] !== undefined)) out[k] = all.reduce((n, u) => n + (u[k] ?? 0), 0);
  }
  return out;
}
