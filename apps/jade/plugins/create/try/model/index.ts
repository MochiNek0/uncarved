// 试运行用的假模型（见 ../../try.ts）：不联网。../run 要调用某个工具时把调用放在 globalThis.__jadeTry 上，
// 会话的下一次请求就回复这个调用；其余的请求（包括别的插件自己发的，例如起标题）都回一句固定的话。

import type { ModelRequest, ModelResponse } from "uncarved";
import type { ProcessContext } from "@uncarved/jade-api";

export interface Shared {
  /** 下一次请求要回复的工具调用 */
  call?: { name: string; input: unknown };
  /** 最近一次请求带的工具 */
  tools: string[];
  n: number;
}

const origin = { by: "model" as const, provider: "try", model: "try" };
const say = (): ModelResponse => ({ content: [{ kind: "text", text: "(reply from try_plugin's stand-in model)", origin, trust: "trusted" }], stopReason: "end" }) as unknown as ModelResponse;

export default {
  process(ctx: ProcessContext) {
    const shared: Shared = ((globalThis as { __jadeTry?: Shared }).__jadeTry ??= { tools: [], n: 0 });
    ctx.provide("provider@1", {
      id: "try",
      async complete(req: ModelRequest) {
        shared.tools = req.tools.map((t) => t.name);
        const { call } = shared;
        if (!call) return say();
        delete shared.call;
        return { content: [{ kind: "tool_use", id: `try${++shared.n}`, name: call.name, input: call.input, origin, trust: "trusted" }], stopReason: "tool_use" };
      },
    });
    ctx.provide("models@1", {
      current: () => ({ kind: "try", model: "try", via: "try_plugin", contextWindow: 200_000, vision: true }),
      complete: async () => say(),
      list: async () => [],
      saved: async () => [],
      options: async () => ({ current: "try", saved: [], groups: [{ name: "try", models: [{ name: "try", current: true }] }] }),
      catalog: async () => [{ name: "try", models: [{ name: "try", current: true }] }],
      services: async () => [],
      choose: async () => {},
      setEffort: async () => {},
      subscribe: () => () => {},
    });
  },
};
