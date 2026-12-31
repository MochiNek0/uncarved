// jade/roles 的浏览器一半：输入框上方的模式菜单（web.composer）。
// 第一条消息之前能选；之后只写着是什么模式，标准的不显示。

import type { WebAPI, WebContext } from "@uncarved/jade-api/web";
import type { RoleState, RoleText } from "./types.ts";

const EN = { title: "Mode", hint: "What jade is in this session. Chosen before the first message.", fixed: "The mode is chosen before the first message. Start a new session to use another one." };
const ZH: typeof EN = { title: "模式", hint: "jade 在这个会话里做什么。发第一条消息之前选。", fixed: "模式在第一条消息之前选。要换就开一个新会话。" };
const msg = (loc: string) => (loc.startsWith("zh") ? ZH : EN);
const text = (t: RoleText, loc: string) => (typeof t === "string" ? t : (t[loc] ?? t[loc.split("-")[0]!] ?? t.en));

const STANDARD = "standard";

function h<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, ...children: (Node | string | undefined)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  for (const c of children) if (c !== undefined) el.append(c);
  return el;
}

/** 还没有会话时选的（空白页）：先开会话，开好了再给它选。换了会话输入框会重新画，所以记在外面 */
let pending: { cwd: string; id: string; at: number } | undefined;
/** 新会话一直没开成：过了这么久就不算了，免得套到之后打开的别的会话上 */
const PENDING_MS = 60_000;
/** 上回取到的：重新画时先用上，不先没有再冒出来 */
const known = new Map<string, RoleState>();
/** 上回列出来的模式，存在浏览器里：工作区的 jade 还在起时先用它，这一行不过一会儿才冒出来、把输入框往下推 */
const LAST_KEY = "jade.roles.last";
function lastRoles(): RoleState["roles"] | undefined {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(LAST_KEY) ?? "null");
    return Array.isArray(v) && v.every((r) => typeof r?.id === "string" && r.title && r.description) ? (v as RoleState["roles"]) : undefined;
  } catch {
    return undefined;
  }
}
function remember(key: string, s: RoleState): void {
  known.set(key, s);
  try {
    localStorage.setItem(LAST_KEY, JSON.stringify(s.roles));
  } catch {
    // 存不了：下回等 jade 起好再显示
  }
}
/**
 * 还没取到时先显示什么。只猜空白页和刚开的空会话（输入框在页面中间，.stage）：说过话的会话可能不能选了，
 * 先显示再收起反而闪
 */
function guess(root: HTMLElement, ctx: WebContext): RoleState | undefined {
  if (ctx.session && !root.closest?.(".stage")) return undefined;
  const roles = known.get(`${ctx.cwd ?? ""}\u0000`)?.roles ?? lastRoles();
  return roles && { roles, current: (pending?.cwd === ctx.cwd ? pending?.id : undefined) ?? STANDARD, locked: false };
}
const keyOf = (ctx: WebContext) => `${ctx.cwd ?? ""}\u0000${ctx.session ?? ""}`;

function render(root: HTMLElement, ctx: WebContext): () => void {
  root.classList.add("role-menu");
  let data = known.get(keyOf(ctx)) ?? guess(root, ctx);
  let disposed = false;
  let seq = 0;
  let close: (() => void) | undefined;

  // 没有会话时服务说 locked（没有可选的会话），这里照样能选
  const open = () => !ctx.session || data?.locked === false;
  const currentId = () => (!ctx.session && pending?.cwd === ctx.cwd ? pending?.id : undefined) ?? data?.current ?? STANDARD;

  const button = h("button", "menu-button");
  button.addEventListener("click", () => {
    if (close) return close();
    if (!data || !open()) return;
    close = ctx.menu(
      root,
      (el, done) => {
        const list = h("div", "menu-list roles");
        for (const r of data?.roles ?? []) {
          const on = r.id === currentId();
          const item = h(
            "button",
            `menu-item ${on ? "on" : ""}`,
            h("span", "check", on ? ctx.icon("done") : undefined),
            h("span", "menu-text", h("span", undefined, text(r.title, ctx.locale)), h("span", "hint", text(r.disabled ?? r.description, ctx.locale))),
          );
          item.disabled = r.disabled !== undefined;
          item.addEventListener("click", () => {
            done();
            void pick(r.id);
          });
          list.append(item);
        }
        el.append(list);
      },
      { up: true, onClose: () => (close = undefined) },
    );
  });
  root.append(button);

  const draw = () => {
    const id = currentId();
    const role = data?.roles.find((r) => r.id === id);
    // 只有标准一个可选时没什么可选的
    root.style.display = role && (id !== STANDARD || (open() && data!.roles.length > 1)) ? "" : "none";
    if (!role) return;
    button.title = open() ? msg(ctx.locale).hint : msg(ctx.locale).fixed;
    button.setAttribute("aria-label", `${msg(ctx.locale).title}: ${text(role.title, ctx.locale)}`);
    button.setAttribute("aria-disabled", String(!open()));
    button.replaceChildren(ctx.icon("role"), " ", h("span", "label", text(role.title, ctx.locale)), ...(open() ? [" ", ctx.icon("menu", { size: 13 })] : []));
    if (!open()) close?.();
  };

  const load = async () => {
    const mine = ++seq;
    const key = keyOf(ctx);
    const { session, cwd } = ctx;
    try {
      let s = await ctx.call<RoleState>("roles@1", "state", [session ?? ""]);
      // 只给还没说过话的会话：新会话开好之前用户可能点开了同一个目录里别的会话
      if (session && !s.locked && pending?.cwd === cwd) {
        const { id, at } = pending!;
        pending = undefined;
        if (Date.now() - at < PENDING_MS) {
          await ctx.call("roles@1", "choose", [session, id]).catch((e: unknown) => ctx.toast(e instanceof Error ? e.message : String(e), "warning"));
          s = await ctx.call<RoleState>("roles@1", "state", [session]);
        }
      }
      // 后发的请求先回来了：这份是旧的
      if (mine !== seq) return;
      remember(key, s);
      if (disposed) return;
      data = s;
    } catch {
      if (disposed || mine !== seq) return;
      data = undefined;
    }
    draw();
  };

  const pick = async (id: string) => {
    if (id === currentId()) return;
    if (!ctx.session) {
      if (!ctx.cwd || !ctx.newDraft) return;
      pending = { cwd: ctx.cwd, id, at: Date.now() };
      draw();
      return ctx.newDraft("", { cwd: ctx.cwd });
    }
    try {
      await ctx.call("roles@1", "choose", [ctx.session, id]);
    } catch (e) {
      if (!disposed) ctx.toast(e instanceof Error ? e.message : String(e), "error");
    }
    if (!disposed) await load();
  };

  let key = keyOf(ctx);
  const offCtx = ctx.subscribe(() => {
    if (keyOf(ctx) !== key) {
      key = keyOf(ctx);
      close?.();
      data = known.get(key) ?? guess(root, ctx);
      draw();
    }
    void load();
  });
  const offEvents = ctx.on<string>("roles@1", (session) => {
    if (session === undefined || session === ctx.session) void load();
  });
  draw();
  void load();
  return () => {
    disposed = true;
    offCtx();
    offEvents();
    close?.();
  };
}

export default function (web: WebAPI) {
  web.composer({ id: "role", title: (loc) => msg(loc).title, align: "top", order: 0, commands: ["role"], when: (ctx) => ctx.cwd !== undefined, render });
}
