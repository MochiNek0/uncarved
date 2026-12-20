// jade/keys：快捷键的注册表。前端在输入框有焦点时按下自己不用的键，查这里找到插件的处理函数。
// 层级覆盖规则（与前端插槽一致）：user > bundled，与登记先后无关；project 不得覆盖 bundled/user；撤销胜者时低层备选自动恢复。

import { definePlugin, type Caller } from "@uncarved/jade-api";
import type { Key, Keys } from "./types.ts";

/** "ctrl+<字母>"、"alt+<字母或数字>" 或 "shift+tab" */
export const KEY_SPEC = /^(ctrl\+[a-z]|alt\+[a-z0-9]|shift\+tab)$/;
/**
 * 前端自己用的键，插件不能用：编辑（ctrl+a/e/d/w/u/k，按词移动的 alt+f/b）、搜索历史（ctrl+r）、重画（ctrl+l）、展开（ctrl+o）、后台的事（ctrl+t）、
 * 中断和退出（ctrl+c），以及终端里等同于退格、Tab、回车的 ctrl+h/i/j/m
 */
export const RESERVED_KEYS: ReadonlySet<string> = new Set([..."acdehijklmortuw"].map((c) => `ctrl+${c}`).concat("alt+f", "alt+b"));

const LAYER_RANK: Record<Caller["layer"], number> = { project: 0, bundled: 1, core: 1, user: 2 };
const registry = new Map<string, { entry: { key: Key; plugin: string }; layer: Caller["layer"] }[]>();

export default definePlugin({
  process(ctx) {
    ctx.provide("keys@1", (caller): Keys => ({
      register(key) {
        const spec = String(key?.key ?? "").toLowerCase();
        if (!KEY_SPEC.test(spec)) throw new Error(`invalid key ${JSON.stringify(key?.key)}: use ctrl+<letter>, alt+<letter or digit> or shift+tab`);
        if (RESERVED_KEYS.has(spec)) throw new Error(`key ${spec} is reserved by the frontend`);
        // 同层重名、或 project 层遇上已登记的，跳过并报告；高层覆盖低层，晚到的低层（非 project）静默当备选（同 commands@1）
        const stack = registry.get(spec) ?? [];
        const taken = caller.layer === "project" ? stack.at(-1) : stack.find((s) => LAYER_RANK[s.layer] === LAYER_RANK[caller.layer]);
        if (taken) {
          ctx.report(`key ${spec} from ${caller.plugin} was skipped: ${taken.entry.plugin} already registered it`);
          return () => {};
        }
        const item = { entry: { key, plugin: caller.plugin }, layer: caller.layer };
        if (!registry.has(spec)) registry.set(spec, stack);
        const at = stack.findIndex((s) => LAYER_RANK[s.layer] > LAYER_RANK[caller.layer]);
        stack.splice(at === -1 ? stack.length : at, 0, item);
        const revoke = () => {
          const s = registry.get(spec);
          if (!s) return;
          const i = s.indexOf(item);
          if (i !== -1) s.splice(i, 1);
          if (s.length === 0) registry.delete(spec);
        };
        caller.onDispose(revoke);
        return revoke;
      },
      get: (spec) => registry.get(spec.toLowerCase())?.at(-1)?.entry,
      list: () =>
        [...registry.entries()]
          .map(([k, stack]) => {
            const { key, plugin } = stack.at(-1)!.entry;
            return { key: k, ...(key.description ? { description: key.description } : {}), plugin };
          })
          .sort((a, b) => a.key.localeCompare(b.key)),
    }));
  },
});
