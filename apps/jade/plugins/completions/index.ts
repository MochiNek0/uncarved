// jade/completions：输入框补全的注册表（completions@1）。前端在输入框里遇到触发字符时查这里取候选；
// 候选是什么、发送时拿它做什么归登记的插件（例如 jade/mentions 的 @ 文件）。只登记，不知道谁在用。
// 层级覆盖规则（同 commands@1）：user > bundled，与登记先后无关；project 不得覆盖 bundled/user；撤销胜者时低层备选自动恢复。

import { definePlugin, type Caller } from "@uncarved/jade-api";
import type { Completion, Completions } from "./types.ts";

const LAYER_RANK: Record<Caller["layer"], number> = { project: 0, bundled: 1, core: 1, user: 2 };
/** 触发字符 → 按层级从低到高排列的栈，栈顶为当前生效项 */
const registry = new Map<string, { entry: { completion: Completion; plugin: string }; layer: Caller["layer"] }[]>();

export default definePlugin({
  process(ctx) {
    ctx.provide("completions@1", (caller): Completions => ({
      register(completion) {
        const trigger = completion?.trigger;
        if (typeof trigger !== "string" || [...trigger].length !== 1 || /[\p{L}\p{N}\s/]/u.test(trigger)) {
          throw new Error(`invalid completion trigger ${JSON.stringify(trigger)}: use one character that is not a letter, digit, space or "/"`);
        }
        if (typeof completion.candidates !== "function") throw new Error(`completion ${trigger} has no candidates function`);
        // 同层重名、或 project 层遇上已登记的，跳过并报告；高层覆盖低层，晚到的低层（非 project）静默当备选（同 commands@1）
        const stack = registry.get(trigger) ?? [];
        const taken = caller.layer === "project" ? stack.at(-1) : stack.find((s) => LAYER_RANK[s.layer] === LAYER_RANK[caller.layer]);
        if (taken) {
          ctx.report(`completion ${trigger} from ${caller.plugin} was skipped: ${taken.entry.plugin} already registered it`);
          return () => {};
        }
        const item = { entry: { completion, plugin: caller.plugin }, layer: caller.layer };
        if (!registry.has(trigger)) registry.set(trigger, stack);
        const at = stack.findIndex((s) => LAYER_RANK[s.layer] > LAYER_RANK[caller.layer]);
        stack.splice(at === -1 ? stack.length : at, 0, item);
        const revoke = () => {
          const s = registry.get(trigger);
          if (!s) return;
          const i = s.indexOf(item);
          if (i !== -1) s.splice(i, 1);
          if (s.length === 0) registry.delete(trigger);
        };
        caller.onDispose(revoke);
        return revoke;
      },
      list: () => [...registry.values()].map((stack) => stack.at(-1)!.entry),
    }));
  },
});
