// jade/roles：模式——jade 在一个会话里扮演什么角色（提示词、工具、skill）。设计见 docs/design/modes-and-skills.md 第 5 节。
// 代码里叫 role：modes@1 已经是权限模式的名字了。
//
// 第一条消息之前选，之后不能换：换了系统提示词和工具，提示缓存全部失效。不是标准的在第一次请求模型时记进日志，恢复会话时照旧。
// 子会话（子 Agent）不归这里管：它的提示词和工具由开它的插件定。

import { definePlugin, type UI } from "@uncarved/jade-api";
import type { Commands } from "../commands/types.ts";
import type { Prompts } from "../prompts/types.ts";
import type { Skills } from "../skills/types.ts";
import { CHAT, STANDARD } from "./builtin.ts";
import type { Role, Roles, RoleState, RoleText } from "./types.ts";

const KEY = "jade/roles/role";

const registry: { role: Role; plugin: string }[] = [];
const listeners = new Set<(session: string) => void>();

interface Open {
  /** 选了还没记进日志的，或者日志里的 */
  id(): string;
  locked(): boolean;
  has(tool: string): boolean;
  choose(id: string): void;
}
/** 开着的顶层会话 */
const open = new Map<string, Open>();

const find = (id: string) => registry.find((r) => r.role.id === id)?.role;
const en = (t: RoleText) => (typeof t === "string" ? t : t.en);
const isText = (t: unknown) => (typeof t === "string" && t !== "") || (typeof t === "object" && t !== null && typeof (t as { en?: unknown }).en === "string");
const changed = (session: string) => {
  for (const fn of [...listeners]) {
    try {
      fn(session);
    } catch {
      // 订阅者的错误经过膜归它自己，不影响别的订阅者
    }
  }
};

function check(role: Role): void {
  if (typeof role?.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(role.id)) throw new Error("roles.add: id must be lowercase letters, digits and hyphens");
  if (!isText(role.title) || !isText(role.description)) throw new Error("roles.add: a role needs a title and a description");
  if (role.project === false && !role.prompt) throw new Error("roles.add: project: false needs a prompt of its own");
}

function state(session: string): RoleState {
  const s = open.get(session);
  return {
    current: current(session),
    locked: s?.locked() ?? true,
    roles: registry.map(({ role }) => ({
      id: role.id,
      title: role.title,
      description: role.description,
      ...(role.needs && s && !s.has(role.needs.tool) ? { disabled: role.needs.hint } : {}),
    })),
  };
}

const current = (session: string) => {
  const id = open.get(session)?.id();
  return id !== undefined && find(id) ? id : STANDARD.id;
};

function choose(session: string, id: string): void {
  const s = open.get(session);
  if (!s) throw new Error(`no open session ${String(session)}`);
  const r = state(session).roles.find((x) => x.id === id);
  if (!r) throw new Error(`unknown role ${String(id)}; one of ${registry.map((x) => x.role.id).join(", ")}`);
  if (id === current(session)) return;
  if (s.locked()) throw new Error("the role is chosen before the first message; start a new session to use another one");
  if (r.disabled) throw new Error(en(r.disabled));
  s.choose(id);
  changed(session);
}

export default definePlugin({
  process(ctx) {
    registry.length = 0;
    listeners.clear();
    for (const role of [STANDARD, CHAT]) registry.push({ role, plugin: ctx.plugin });

    ctx.provide("roles@1", (caller): Roles => ({
      add(role) {
        if (caller.layer === "project") throw new Error("roles.add: plugins that come with the repository cannot add roles");
        check(role);
        const taken = registry.find((r) => r.role.id === role.id);
        if (taken) {
          ctx.report(`the role ${role.id} from ${caller.plugin} was skipped: ${taken.plugin} already added it`);
          return () => {};
        }
        const entry = { role, plugin: caller.plugin };
        registry.push(entry);
        const remove = () => {
          const i = registry.indexOf(entry);
          if (i !== -1) registry.splice(i, 1);
        };
        caller.onDispose(remove);
        return remove;
      },
      current,
      state,
      choose,
      subscribe(fn) {
        if (typeof fn !== "function") throw new Error("subscribe listener must be a function");
        listeners.add(fn);
        const off = () => void listeners.delete(fn);
        caller.onDispose(off);
        return off;
      },
    }));

    ctx.service<Commands>("commands@1")?.register({
      name: "role",
      args: "[name]",
      description: "what jade is in this session: standard, chat, …; chosen before the first message",
      instant: true,
      async run(args, c) {
        const session = c.sessions.current?.id;
        if (session === undefined) return "there is no session yet";
        const s = state(session);
        let want: string | undefined = args.trim() || undefined;
        if (!want) {
          if (s.locked) return `role: ${s.current} (chosen before the first message; /clear starts a new session)`;
          want = await c.ui.select(
            {
              title: "Role of this session",
              options: s.roles.filter((r) => !r.disabled).map((r) => ({ label: en(r.title), value: r.id, hint: r.id === s.current ? "current" : en(r.description) })),
            },
            c.signal,
          );
          if (!want) return;
        }
        choose(session, want);
        return `role: ${current(session)}`;
      },
    });
  },

  session(ctx) {
    if (ctx.session.parent) return;
    const prompts = ctx.service<Prompts>("prompts@1");
    const skills = ctx.service<Skills>("skills@1");
    const id = ctx.session.id;
    let chosen: string | undefined;
    // session() 执行期间、会话还没建好时读不到
    const read = () => {
      try {
        return ctx.session.state();
      } catch {
        return undefined;
      }
    };
    const logged = () => {
      const v = read()?.derived[KEY];
      return typeof v === "string" ? v : undefined;
    };
    // 还读不到时（正在恢复）当作锁着：不能趁这时换掉日志里记着的模式
    const locked = () => (read()?.messages.length ?? 1) > 0;
    const idOf = () => chosen ?? logged() ?? STANDARD.id;

    /** 现在生效的模式，和据此加上的东西 */
    let applied: Role = STANDARD;
    let undo: (() => void)[] = [];
    const apply = (role: Role) => {
      if (role === applied) return;
      applied = role;
      for (const fn of undo) fn();
      undo = [];
      if (role.prompt && prompts?.base) undo.push(prompts.base(id, { text: role.prompt, ...(role.project === false ? { project: false } : {}) }));
      if (role.extra && prompts) undo.push(prompts.add({ text: role.extra }));
      if (role.skills && skills?.only) undo.push(skills.only(id, role.skills));
      // 桌面版、网页有自己的菜单（role: "mode" 的段落它们不显示），这是给终端界面看的
      ctx.status?.(role === STANDARD ? undefined : { text: en(role.title), role: "mode" });
    };
    let told = false;
    const sync = () => {
      const role = find(idOf());
      if (!role && !told) {
        told = true;
        ctx.service<UI>("ui@1")?.notify(`the role ${idOf()} of this session is not available any more (its plugin is disabled or removed); going on as standard`, "warning");
      }
      apply(role ?? STANDARD);
      return applied;
    };

    void ctx.effect(() => {
      const entry: Open = {
        id: idOf,
        locked,
        has: (tool) => ctx.session.tool(tool) !== undefined,
        choose(next) {
          chosen = next;
          sync();
        },
      };
      open.set(id, entry);
      return () => {
        // 同一个会话关了又恢复：旧的收尾晚到时不能带走新的
        if (open.get(id) === entry) open.delete(id);
        for (const fn of undo) fn();
      };
    });
    // 恢复的会话：日志读得到了，告诉界面是什么模式
    ctx.session.afterTurn(() => {
      sync();
      changed(id);
    });

    const allows = (tool: string) => !applied.tools || applied.tools.includes(tool);
    ctx.kernel.hook({
      kind: "transform",
      point: "context.project",
      // 在 jade/skills 重新找 skill 之前：恢复的会话第一次请求就要是对的
      order: -10,
      async fn(messages, hook) {
        sync();
        const now = idOf();
        // 标准不记：没有记录就是标准
        if (now !== STANDARD.id && hook.derived[KEY] !== now) await hook.record(KEY, now);
        return messages;
      },
    });
    ctx.kernel.hook({
      kind: "transform",
      point: "context.build",
      // 在 jade/prompts 之前：提示词的主体按请求里有的工具挑
      order: -5,
      fn: (req) => {
        sync();
        return applied.tools ? { ...req, tools: req.tools.filter((t) => allows(t.name)) } : req;
      },
    });
    ctx.kernel.hook({
      kind: "gate",
      point: "tool.gate",
      fn: (call) => {
        // 恢复会话时先执行上次没执行完的工具，那时还没有请求过模型、没有 sync 过
        sync();
        return allows(call.name) ? { decision: "abstain" } : { decision: "deny", reason: `${call.name} is not available in this session (role: ${applied.id}).` };
      },
    });
    let wasLocked = false;
    ctx.kernel.hook({
      kind: "observe",
      point: "event",
      fn: (e) => {
        if (wasLocked || e.type !== "input.received") return;
        wasLocked = true;
        changed(id);
      },
    });
  },
});
