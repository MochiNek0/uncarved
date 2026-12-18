// jade/modes 的浏览器一半（docs/design/web.md 第 6、9 节）：
// 经 web.page 登记设置里的"权限"页，经 ctx.call("modes@1", …) 读写当前权限模式。
// 停用 jade/modes 时这一页自然不存在。

import type { WebAPI, WebContext } from "@uncarved/jade-api/web";

const EN = {
  title: "Permissions",
  permissionMode: "Permission mode",
  permissionModeHint: "What jade may do without asking. The same choice is under the message box.",
  noModes: "This jade has no permission modes.",
  loading: "Loading",
  retry: "Retry",
};

const ZH: typeof EN = {
  title: "权限",
  permissionMode: "权限模式",
  permissionModeHint: "jade 不用问就能做哪些事。输入框下面也能选。",
  noModes: "这个 jade 没有权限模式。",
  loading: "加载中",
  retry: "重试",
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
  current: string;
  modes: { name: string; description: string }[];
}

function renderPermissionsPage(root: HTMLElement, ctx: WebContext): () => void {
  let data: ModesState | undefined;
  let failed: string | undefined;
  let busy = false;
  let disposed = false;
  let loadSeq = 0;

  const load = () => {
    const mine = ++loadSeq;
    return ctx
      .call<ModesState>("modes@1", "state")
      .then((s) => {
        if (disposed || mine !== loadSeq) return;
        failed = undefined;
        data = s;
        draw();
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
    ++loadSeq;
    try {
      await ctx.call("modes@1", "set", [name]);
      if (disposed) return;
      if (data) data = { ...data, current: name };
      draw();
    } catch (e) {
      if (!disposed) ctx.toast(errMsg(e), "error");
    } finally {
      busy = false;
    }
  };

  const draw = () => {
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
        h("span", { className: "set-row-text" }, h("span", { className: "set-row-title", text: item.name }), h("span", { className: "set-row-hint", text: item.description })),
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

  draw();
  void load();

  return () => {
    disposed = true;
    unsub();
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
}
