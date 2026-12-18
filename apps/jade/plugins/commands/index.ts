// jade/commands：斜杠命令的注册表。只登记，不执行：前端解析输入、带着自己的上下文调用 run。
// 每个调用方一个实例，调用方关闭（停用、被隔离、换会话时的会话作用域）时它注册的命令自动撤销。
// 层级覆盖规则（与前端插槽一致）：user > bundled，project 不得覆盖 bundled/user；撤销胜者时低层备选自动恢复。

import { definePlugin, type Caller } from "@uncarved/jade-api";
import type { CommandEntry, Commands } from "./types.ts";

const NAME = /^[a-z0-9][a-z0-9_-]*$/i;
const LAYER_RANK: Record<Caller["layer"], number> = { project: 0, bundled: 1, core: 1, user: 2 };

interface StackedCommand {
  entry: CommandEntry;
  layer: Caller["layer"];
}

/** 命令名（小写）→ 按层级从低到高排列的栈，栈顶为当前生效项 */
const registry = new Map<string, StackedCommand[]>();
/** 简写字符 → 登记项栈（按层级从低到高） */
const prefixes = new Map<string, { key: string; item: StackedCommand }[]>();

const activeCommand = (key: string): StackedCommand | undefined => registry.get(key)?.at(-1);

const activePrefix = (prefix: string): { key: string; item: StackedCommand } | undefined => {
  const stack = prefixes.get(prefix);
  if (!stack) return undefined;
  for (let i = stack.length - 1; i >= 0; i--) {
    const p = stack[i]!;
    if (activeCommand(p.key) === p.item) return p;
  }
  return undefined;
};

export default definePlugin({
  process(ctx) {
    ctx.provide("commands@1", (caller): Commands => ({
      register(command) {
        if (typeof command?.name !== "string" || !NAME.test(command.name)) throw new Error(`invalid command name ${JSON.stringify(command?.name)}`);
        if (typeof command.run !== "function") throw new Error(`command /${command.name} has no run function`);
        const key = command.name.toLowerCase();
        // 高层（user > bundled）可覆盖低层并保留低层作备选；同层或低层（含 project）重名则跳过并报告
        const taken = activeCommand(key);
        if (taken && LAYER_RANK[caller.layer] <= LAYER_RANK[taken.layer]) {
          ctx.report(`/${command.name} from ${caller.plugin} was skipped: ${taken.entry.plugin} already registered it`);
          return () => {};
        }
        if (command.prefix !== undefined && (typeof command.prefix !== "string" || [...command.prefix].length !== 1 || /[\p{L}\p{N}\s/]/u.test(command.prefix))) {
          throw new Error(`command /${command.name}: prefix must be one character that is not a letter, digit, space or "/"`);
        }
        let entry: CommandEntry = { command, plugin: caller.plugin };
        let prefix = command.prefix;
        const owner = prefix === undefined ? undefined : activePrefix(prefix);
        if (prefix !== undefined && owner !== undefined && LAYER_RANK[caller.layer] <= LAYER_RANK[owner.item.layer]) {
          // 简写被同层或更高层占了：命令照常注册，只是没有简写
          ctx.report(`the ${prefix} shortcut for /${command.name} from ${caller.plugin} was skipped: /${owner.key} already uses it`);
          const { prefix: _, prefixHint: __, ...rest } = command;
          entry = { command: rest as typeof command, plugin: caller.plugin };
          prefix = undefined;
        }
        const item: StackedCommand = { entry, layer: caller.layer };
        let stack = registry.get(key);
        if (!stack) registry.set(key, (stack = []));
        stack.push(item);
        let pItem: { key: string; item: StackedCommand } | undefined;
        if (prefix !== undefined) {
          let pStack = prefixes.get(prefix);
          if (!pStack) prefixes.set(prefix, (pStack = []));
          pItem = { key, item };
          pStack.push(pItem);
          pStack.sort((a, b) => LAYER_RANK[a.item.layer] - LAYER_RANK[b.item.layer]);
        }
        const revoke = () => {
          const s = registry.get(key);
          if (s) {
            const i = s.indexOf(item);
            if (i !== -1) s.splice(i, 1);
            if (s.length === 0) registry.delete(key);
          }
          if (prefix !== undefined && pItem) {
            const ps = prefixes.get(prefix);
            if (ps) {
              const i = ps.indexOf(pItem);
              if (i !== -1) ps.splice(i, 1);
              if (ps.length === 0) prefixes.delete(prefix);
            }
          }
        };
        caller.onDispose(revoke);
        return revoke;
      },
      get: (name) => activeCommand(name.toLowerCase())?.entry,
      byPrefix: (prefix) => activePrefix(prefix)?.item.entry,
      list: () =>
        [...registry.values()]
          .map((stack) => {
            const item = stack.at(-1)!;
            const { command: c, plugin } = item.entry;
            const ownsPrefix = c.prefix !== undefined && activePrefix(c.prefix)?.item === item;
            return {
              name: c.name,
              ...(c.args ? { args: c.args } : {}),
              ...(c.description ? { description: c.description } : {}),
              ...(c.instant ? { instant: true } : {}),
              ...(ownsPrefix && c.prefix ? { prefix: c.prefix } : {}),
              ...(ownsPrefix && c.prefixHint ? { prefixHint: c.prefixHint } : {}),
              ...(c.suggest ? { suggest: { ...c.suggest } } : {}),
              plugin,
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name)),
    }));
  },
});
