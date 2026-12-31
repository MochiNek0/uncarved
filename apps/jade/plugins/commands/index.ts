// jade/commands：斜杠命令的注册表。只登记，不执行：前端解析输入、带着自己的上下文调用 run。
// 每个调用方一个实例，调用方关闭（停用、被隔离、换会话时的会话作用域）时它注册的命令自动撤销。
// 层级覆盖规则（与前端插槽一致）：user > bundled，与登记先后无关；project 不得覆盖 bundled/user；撤销胜者时低层备选自动恢复。

import { definePlugin, type Caller } from "@uncarved/jade-api";
import { InputController } from "./input.ts";
import type { CommandEntry, Commands, Withdraw } from "./types.ts";

const NAME = /^[a-z0-9][a-z0-9_-]*$/i;
const LAYER_RANK: Record<Caller["layer"], number> = { project: 0, bundled: 1, core: 1, user: 2 };

interface StackedCommand {
  entry: CommandEntry;
  layer: Caller["layer"];
  /** register 的 fallback：垫在同层的普通命令下面 */
  fallback?: boolean;
}

/** 栈里的位置：先按层，同层里 fallback 的在普通的下面 */
const rank = (s: { layer: Caller["layer"]; fallback?: boolean }) => LAYER_RANK[s.layer] * 2 + (s.fallback ? 0 : 1);

/** 命令名（小写）→ 按层级从低到高排列的栈，栈顶为当前生效项 */
const registry = new Map<string, StackedCommand[]>();
/** 简写字符 → 登记项栈（按层级从低到高） */
const prefixes = new Map<string, { key: string; item: StackedCommand }[]>();

/**
 * 挡住新登记项的已有项：同层（同是 fallback 或同不是）已有的；新来的是 project 层时，栈顶（任何一层已有的）。
 * 与前端插槽（webui/src/slots.ts）一致，同层先到先得，高层胜，与登记先后无关；fallback 的垫在同层普通的下面，也与先后无关
 */
function blocker<T extends { layer: Caller["layer"]; fallback?: boolean }>(stack: readonly T[], item: { layer: Caller["layer"]; fallback?: boolean }): T | undefined {
  return item.layer === "project" ? stack.at(-1) : stack.find((s) => rank(s) === rank(item));
}

/** 按位置插进栈（从低到高）：高层压在上面生效，晚到的低层、fallback 垫在下面作备选 */
function insertByLayer<T extends { layer: Caller["layer"]; fallback?: boolean }>(stack: T[], item: T): void {
  const i = stack.findIndex((s) => rank(s) > rank(item));
  stack.splice(i === -1 ? stack.length : i, 0, item);
}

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
    ctx.provide("commands@1", (caller): Commands => {
      const service: Commands = {
        register(command, opts) {
          if (typeof command?.name !== "string" || !NAME.test(command.name)) throw new Error(`invalid command name ${JSON.stringify(command?.name)}`);
          if (typeof command.run !== "function") throw new Error(`command /${command.name} has no run function`);
          const key = command.name.toLowerCase();
          // 同层重名、或 project 层遇上已登记的，跳过并报告；高层覆盖低层；低层（非 project）晚到的静默当备选（插件懒激活时先后不定）
          const fallback = opts?.fallback === true && caller.layer !== "project";
          const taken = blocker(registry.get(key) ?? [], { layer: caller.layer, fallback });
          if (taken) {
            ctx.report(`/${command.name} from ${caller.plugin} was skipped: ${taken.entry.plugin} already registered it`);
            return () => {};
          }
          if (command.prefix !== undefined && (typeof command.prefix !== "string" || [...command.prefix].length !== 1 || /[\p{L}\p{N}\s/]/u.test(command.prefix))) {
            throw new Error(`command /${command.name}: prefix must be one character that is not a letter, digit, space or "/"`);
          }
          let entry: CommandEntry = { command, plugin: caller.plugin };
          let prefix = command.prefix;
          const item: StackedCommand = { entry, layer: caller.layer, ...(fallback ? { fallback } : {}) };
          const owner =
            prefix === undefined ? undefined : caller.layer === "project" ? activePrefix(prefix) : prefixes.get(prefix)?.find((p) => rank(p.item) === rank(item));
          if (prefix !== undefined && owner !== undefined) {
            // 简写被同层同优先级占了（project 层：被任何一层占了）：命令照常注册，只是没有简写
            ctx.report(`the ${prefix} shortcut for /${command.name} from ${caller.plugin} was skipped: /${owner.key} already uses it`);
            const { prefix: _, prefixHint: __, ...rest } = command;
            entry = { command: rest as typeof command, plugin: caller.plugin };
            item.entry = entry;
            prefix = undefined;
          }
          let stack = registry.get(key);
          if (!stack) registry.set(key, (stack = []));
          insertByLayer(stack, item);
          let pItem: { key: string; item: StackedCommand } | undefined;
          if (prefix !== undefined) {
            let pStack = prefixes.get(prefix);
            if (!pStack) prefixes.set(prefix, (pStack = []));
            pItem = { key, item };
            pStack.push(pItem);
            pStack.sort((a, b) => rank(a.item) - rank(b.item));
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
        // 前端的输入处理：找命令用这里的注册表，撤回用 withdraw@1（每次中断时再取：它的提供者可能后激活、被停用）。
        // 返回的是 class 实例，膜原样交给调用方；setup 里的 getter（例如 sessions.current）经膜仍是实时的
        input: (setup) =>
          new InputController(
            Object.defineProperties(
              {
                commands: { get: service.get, byPrefix: service.byPrefix, list: service.list },
              },
              {
                ...Object.getOwnPropertyDescriptors(setup),
                withdraw: { get: () => (caller.layer === "project" ? undefined : ctx.service<Withdraw>("withdraw@1")), enumerable: true },
              },
            ) as ConstructorParameters<typeof InputController>[0],
          ),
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
                ...(typeof c.page === "string" && c.page ? { page: c.page } : {}),
                plugin,
              };
            })
            .sort((a, b) => a.name.localeCompare(b.name)),
      };
      return service;
    });
  },
});
