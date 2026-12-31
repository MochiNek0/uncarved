// jade/modes 的浏览器一半（docs/design/web.md 第 6、9 节）：
// 经 web.page 登记设置里的"权限"页，经 web.composer 登记输入框下面的权限模式菜单（原来写在界面里，decoupling.md 4.2），
// 经 ctx.call("modes@1", …) 读写当前权限模式，经 ctx.on("modes@1") 跟着别处的切换（/mode、Shift+Tab）。
// 停用 jade/modes 时这一页自然不存在。

import type { WebAPI, WebContext } from "@uncarved/jade-api/web";

const EN = {
  title: "Permissions",
  permissionMode: "Permission mode",
  permissionModeHint: "What jade may do without asking. The same choice is under the message box.",
  noModes: "This jade has no permission modes.",
  loading: "Loading",
  retry: "Retry",
  /** 内置模式的说明，按英文原文查；查不到（别的插件的模式）照原样显示 */
  about: {} as Record<string, string>,
};

const ZH: typeof EN = {
  title: "权限",
  permissionMode: "权限",
  permissionModeHint: "jade 不用问就能做哪些事。输入框下面也能选。",
  noModes: "这个 jade 没有权限设置。",
  loading: "加载中",
  retry: "重试",
  about: {
    "ask before edits and commands": "改文件、运行命令前先问",
    "never asks: edits in this directory and harmless commands run; a model reviews the rest and blocks risky ones": "从不问你：这个目录里的改动和无害的命令直接执行，其余的由模型审查，拦下有风险的",
    "change nothing: research read-only and propose a plan": "什么都不改：只读地调查，给出计划",
    "never ask": "从不询问，全部直接执行",
  },
};

const msg = (loc: string) => (loc === "zh" ? ZH : EN);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: { className?: string; text?: string; role?: string; ariaChecked?: string; ariaLabel?: string; disabled?: boolean },
  ...children: (Node | string | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs?.className) el.className = attrs.className;
  if (attrs?.text !== undefined) el.textContent = attrs.text;
  if (attrs?.role) el.setAttribute("role", attrs.role);
  if (attrs?.ariaChecked !== undefined) el.setAttribute("aria-checked", attrs.ariaChecked);
  if (attrs?.ariaLabel !== undefined) el.setAttribute("aria-label", attrs.ariaLabel);
  if (attrs?.disabled && "disabled" in el) (el as HTMLButtonElement).disabled = true;
  for (const c of children) {
    if (!c) continue;
    el.append(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return el;
}

interface ModesState {
  /** 还没取到时没有 */
  current?: string | undefined;
  modes: { name: string; description: string }[];
}

/** 重画以后，变了的开关、单选从原来的样子滑过去：元素是新的，不这样过渡放不出来 */
function redrawMoving(root: HTMLElement, draw: () => void): void {
  const all = () => [...root.querySelectorAll<HTMLElement>('[role="switch"], [role="radio"]')];
  const before = all().map((el) => el.getAttribute("aria-checked"));
  draw();
  const now = all();
  if (now.length !== before.length) return;
  const moved = now.filter((el, i) => el.getAttribute("aria-checked") !== before[i]);
  for (const el of moved) el.classList.toggle("on");
  if (moved.length) void root.offsetWidth;
  for (const el of moved) el.classList.toggle("on");
}

function renderPermissionsPage(root: HTMLElement, ctx: WebContext): () => void {
  let data: ModesState | undefined;
  let failed: string | undefined;
  let busy = false;
  let disposed = false;
  let loadSeq = 0;
  let drawnLocale = "";

  const load = () => {
    const mine = ++loadSeq;
    return ctx
      .call<ModesState>("modes@1", "state")
      .then((s) => {
        if (disposed || mine !== loadSeq) return;
        const same = !failed && drawnLocale === ctx.locale && JSON.stringify(s) === JSON.stringify(data);
        failed = undefined;
        data = s;
        // 刚选的又从 jade 通知回来一遍：没变就不重画，单选的过渡不断
        if (!same) draw();
      })
      .catch((e: unknown) => {
        if (disposed || mine !== loadSeq) return;
        failed = errMsg(e);
        draw();
      });
  };

  const pick = async (name: string) => {
    if (busy || data?.current === name) return;
    busy = true;
    const mine = ++loadSeq;
    try {
      await ctx.call("modes@1", "set", [name]);
      if (disposed || mine !== loadSeq) return;
      if (data) data = { ...data, current: name };
      redrawMoving(root, draw);
    } catch (e) {
      if (!disposed && mine === loadSeq) ctx.toast(errMsg(e), "error");
    } finally {
      busy = false;
    }
  };

  const draw = () => {
    drawnLocale = ctx.locale;
    root.textContent = "";
    const m = msg(ctx.locale);

    const section = h(
      "section",
      { className: "set-section" },
      h("div", { className: "set-head" }, h("div", undefined, h("div", { className: "set-title", text: m.permissionMode }), h("div", { className: "set-row-hint", text: m.permissionModeHint }))),
    );

    if (!data) {
      if (failed) {
        const retry = h("button", { className: "link", text: m.retry });
        retry.addEventListener("click", () => void load());
        section.append(h("p", { className: "t-error" }, `${failed} `, retry));
      } else {
        section.append(h("div", { className: "t-dim set-loading" }, ctx.icon("busy", { spin: true }), ` ${m.loading}`));
      }
      root.append(section);
      return;
    }

    if (data.modes.length === 0) {
      section.append(h("div", { className: "set-empty", text: m.noModes }));
      root.append(section);
      return;
    }

    const card = h("div", { className: "list-card", role: "radiogroup", ariaLabel: m.permissionMode });
    const btns: HTMLButtonElement[] = [];
    for (const item of data.modes) {
      const on = data.current === item.name;
      const btn = h(
        "button",
        { className: `set-item option ${on ? "on" : ""}`, role: "radio", ariaChecked: String(on) },
        h("span", { className: "radio" }),
        h("span", { className: "set-row-text" }, h("span", { className: "set-row-title", text: item.name }), h("span", { className: "set-row-hint", text: m.about[item.description] ?? item.description })),
      );
      btn.addEventListener("click", () => void pick(item.name));
      btn.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowRight") {
          e.preventDefault();
          const next = btns[(btns.indexOf(btn) + 1) % btns.length];
          next?.focus();
        } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
          e.preventDefault();
          const next = btns[(btns.indexOf(btn) + btns.length - 1) % btns.length];
          next?.focus();
        }
      });
      btns.push(btn);
      card.append(btn);
    }
    section.append(card);
    root.append(section);
  };

  const unsub = ctx.subscribe(() => {
    if (disposed) return;
    void load();
  });

  // 别处换了模式（输入框下面的菜单、/mode、Shift+Tab）
  const offEvents = ctx.on("modes@1", () => {
    if (!disposed && !busy) void load();
  });

  draw();
  void load();

  return () => {
    disposed = true;
    unsub();
    offEvents();
  };
}

/** 每个工作区上回取到的：重新画按钮时（换页、新会话）先用上，不先没有再冒出来 */
const known = new Map<string, ModesState>();
/** 上回显示的，存在浏览器里：工作区的 jade 还在起时先用它，按钮不过一会儿才冒出来。起好以后以取到的为准 */
const LAST_KEY = "jade.modes.last";
/** 别的工作区的：只借它的列表，不写模式名 */
function lastState(cwd: string): ModesState | undefined {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_KEY) ?? "null") as (ModesState & { cwd?: string }) | null;
    return Array.isArray(v?.modes) && v.modes.every((x) => typeof x?.name === "string" && typeof x.description === "string") ? { modes: v.modes, current: v.cwd === cwd ? v.current : undefined } : undefined;
  } catch {
    return undefined;
  }
}
function remember(cwd: string, s: ModesState): void {
  known.set(cwd, s);
  try {
    localStorage.setItem(LAST_KEY, JSON.stringify({ ...s, cwd }));
  } catch {
    // 存不了：下回等 jade 起好再显示
  }
}

/** 输入框下面的权限模式菜单：整个进程（工作区）一个；没有模式时不显示 */
function renderModeMenu(root: HTMLElement, ctx: WebContext): () => void {
  root.classList.add("mode-menu");
  let data = known.get(ctx.cwd ?? "") ?? lastState(ctx.cwd ?? "");
  /** data 是这个工作区的 jade 说的，不是上回记着的 */
  let sure = known.has(ctx.cwd ?? "");
  let disposed = false;
  let seq = 0;
  let close: (() => void) | undefined;

  const button = h("button", { className: "menu-button" });
  button.addEventListener("click", () => {
    if (close) return close();
    if (!data) return;
    close = ctx.menu(
      root,
      (el, done) => {
        const list = h("div", { className: "menu-list modes" });
        for (const md of data?.modes ?? []) {
          const on = md.name === data?.current;
          const item = h(
            "button",
            { className: `menu-item ${on ? "on" : ""}` },
            h("span", { className: "check" }, on ? ctx.icon("done") : undefined),
            h("span", { className: "menu-text" }, h("span", { text: md.name }), h("span", { className: "hint", text: msg(ctx.locale).about[md.description] ?? md.description })),
          );
          item.addEventListener("click", () => {
            done();
            void pick(md.name);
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
    const m = msg(ctx.locale);
    root.style.display = data?.modes.length ? "" : "none";
    button.title = m.permissionMode;
    button.replaceChildren(ctx.icon("mode"), " ", h("span", { className: "label", text: data?.current ?? m.permissionMode }), " ", ctx.icon("menu", { size: 13 }));
  };

  const load = () => {
    const mine = ++seq;
    const cwd = ctx.cwd ?? "";
    ctx
      .call<ModesState>("modes@1", "state")
      .then((s) => {
        if (disposed || mine !== seq) return;
        data = s;
        sure = true;
        remember(cwd, s);
        draw();
      })
      .catch(() => {
        if (disposed || mine !== seq) return;
        data = undefined;
        known.delete(cwd);
        draw();
      });
  };

  const setMode = (current: string) => {
    if (data) remember(ctx.cwd ?? "", (data = { ...data, current }));
    sure = true;
    draw();
  };

  const pick = async (name: string) => {
    if (sure && data?.current === name) return;
    const mine = ++seq;
    try {
      await ctx.call("modes@1", "set", [name]);
      if (disposed || mine !== seq) return;
      setMode(name);
    } catch (e) {
      if (!disposed && mine === seq) ctx.toast(errMsg(e), "error");
    }
  };

  // 换了工作区、工作区的 jade 重启：重新取；别处换了模式：事件带着新的模式名
  let { cwd } = ctx;
  const offCtx = ctx.subscribe(() => {
    if (ctx.cwd !== cwd) {
      ({ cwd } = ctx);
      // 先用它上回的；没取到过的不写模式名，不把上一个工作区的当成它的
      data = known.get(cwd ?? "") ?? (data && { ...data, current: undefined });
      sure = known.has(cwd ?? "");
      draw();
    }
    load();
  });
  const offEvents = ctx.on<string>("modes@1", (mode) => {
    if (typeof mode === "string" && data) {
      ++seq;
      setMode(mode);
    } else load();
  });
  draw();
  load();
  return () => {
    disposed = true;
    offCtx();
    offEvents();
    close?.();
  };
}

export default function (web: WebAPI) {
  web.page({
    id: "permissions",
    where: "settings",
    order: 30,
    icon: "mode",
    title: (loc) => msg(loc).title,
    commands: ["mode"],
    render: renderPermissionsPage,
  });
  web.composer({
    id: "mode",
    title: (loc) => msg(loc).permissionMode,
    align: "left",
    order: 0,
    when: (ctx) => ctx.cwd !== undefined,
    render: renderModeMenu,
  });
}
