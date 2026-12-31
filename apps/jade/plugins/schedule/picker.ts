// 日期、时刻的输入框：打字还是浏览器自己的（分段、按本机的格式），弹出的面板是自己画的，和别处的菜单一个样子。
// 触屏上不换：手机系统的滚轮更好用

import type { WebContext } from "@uncarved/jade-api/web";
import { dateOf, monthDays } from "./when.ts";

export interface PickerText {
  label: string;
  /** 周日在前的七个短名字 */
  days: readonly string[];
  prevMonth: string;
  nextMonth: string;
  hourLabel: string;
  minuteLabel: string;
}

export interface Picker {
  node: HTMLElement;
  close(): void;
}

const pad = (n: number) => String(n).padStart(2, "0");

function button(className: string, text: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = className;
  b.textContent = text;
  b.addEventListener("click", onClick);
  return b;
}

function div(className: string, ...children: (Node | string)[]): HTMLElement {
  const d = document.createElement("div");
  d.className = className;
  d.append(...children);
  return d;
}

/** draw 往面板里画，返回输入框里的值被打字改了时怎么跟着变 */
function field(ctx: WebContext, type: "date" | "time", value: string, text: PickerText, onChange: (v: string) => void, draw: (el: HTMLElement, input: HTMLInputElement, pick: (v: string, done: boolean) => void) => () => void): Picker {
  const input = document.createElement("input");
  input.type = type;
  input.value = value;
  input.setAttribute("aria-label", text.label);
  const node = div("picker-field", input);
  let sync: (() => void) | undefined;
  input.addEventListener("input", () => {
    onChange(input.value);
    sync?.();
  });
  if (window.matchMedia("(hover: none) and (pointer: coarse)").matches) return { node, close: () => {} };

  node.classList.add("own");
  let close: (() => void) | undefined;
  const toggle = button("icon-button", "", () => (close ? close() : open()));
  toggle.append(ctx.icon(type === "date" ? "calendar" : "schedule", { size: 14 }));
  toggle.title = text.label;
  toggle.setAttribute("aria-label", text.label);
  toggle.setAttribute("aria-haspopup", "dialog");
  toggle.setAttribute("aria-expanded", "false");
  node.append(toggle);

  function open() {
    if (close) return;
    close = ctx.menu(
      node,
      (el, done) => {
        el.setAttribute("role", "dialog");
        el.setAttribute("aria-label", text.label);
        sync = draw(el, input, (v, finished) => {
          input.value = v;
          onChange(v);
          if (finished) {
            done();
            toggle.focus();
          } else sync?.();
        });
      },
      {
        class: `picker-pop ${type}`,
        onClose: () => {
          close = undefined;
          sync = undefined;
          toggle.setAttribute("aria-expanded", "false");
        },
      },
    );
    toggle.setAttribute("aria-expanded", "true");
    node.querySelector(".menu-pop")?.scrollIntoView({ block: "nearest" });
  }
  // 浏览器用这几个键弹它自己的面板：换成这里的
  input.addEventListener("keydown", (e) => {
    if (e.key !== "F4" && e.key !== " " && !(e.altKey && e.key === "ArrowDown")) return;
    e.preventDefault();
    open();
  });
  return { node, close: () => close?.() };
}

/** 选一天；今天以前的不能选 */
export function dateField(ctx: WebContext, value: string, text: PickerText, onChange: (v: string) => void): Picker {
  return field(ctx, "date", value, text, onChange, (el, input, pick) => {
    const now = new Date();
    const today = dateOf(now);
    let year = 0;
    let month = 0;
    const show = () => {
      // 年份打到一半（0002 年）时还停在现在
      const from = input.value >= today ? input.value : today;
      year = Number(from.slice(0, 4));
      month = Number(from.slice(5, 7)) - 1;
    };
    const title = div("picker-title");
    title.setAttribute("aria-live", "polite");
    const move = (by: number) => {
      const d = new Date(year, month + by, 1);
      year = d.getFullYear();
      month = d.getMonth();
      paint();
    };
    const step = (icon: string, label: string, by: number) => {
      const b = button("icon-button", "", () => move(by));
      b.append(ctx.icon(icon, { size: 14 }));
      b.title = label;
      b.setAttribute("aria-label", label);
      return b;
    };
    const prev = step("left", text.prevMonth, -1);
    const next = step("collapsed", text.nextMonth, 1);
    const grid = div("picker-days");
    const paint = () => {
      title.textContent = new Date(year, month, 1).toLocaleDateString(ctx.intlLocale, { year: "numeric", month: "long" });
      prev.disabled = year === now.getFullYear() && month === now.getMonth();
      grid.replaceChildren(
        ...[1, 2, 3, 4, 5, 6, 0].map((d) => div("picker-weekday", text.days[d]!)),
        ...monthDays(year, month).map((d) => {
          const v = dateOf(d);
          const on = v === input.value;
          const b = button(["picker-day", on ? "on" : "", v === today ? "today" : "", d.getMonth() === month ? "" : "other"].filter(Boolean).join(" "), String(d.getDate()), () => pick(v, true));
          b.disabled = v < today;
          b.setAttribute("aria-label", d.toLocaleDateString(ctx.intlLocale, { dateStyle: "full" }));
          b.setAttribute("aria-pressed", String(on));
          return b;
        }),
      );
    };
    el.append(div("picker-head", prev, title, next), grid);
    show();
    paint();
    return () => {
      show();
      paint();
    };
  });
}

/** 选时、分：选了时接着选分，选了分收起 */
export function timeField(ctx: WebContext, value: string, text: PickerText, onChange: (v: string) => void): Picker {
  return field(ctx, "time", value, text, onChange, (el, input, pick) => {
    const now = () => /^(\d{2}):(\d{2})/.exec(input.value)?.slice(1) ?? [];
    const column = (label: string, count: number, choose: (v: string) => void) => {
      const col = div("picker-column", ...Array.from({ length: count }, (_, i) => button("picker-cell", pad(i), () => choose(pad(i)))));
      col.setAttribute("role", "group");
      col.setAttribute("aria-label", label);
      return col;
    };
    const hours = column(text.hourLabel, 24, (h) => pick(`${h}:${now()[1] ?? "00"}`, false));
    const minutes = column(text.minuteLabel, 60, (m) => pick(`${now()[0] ?? "09"}:${m}`, true));
    const paint = (scroll: boolean) => {
      for (const [col, v] of [
        [hours, now()[0]],
        [minutes, now()[1]],
      ] as const)
        for (const b of col.children as HTMLCollectionOf<HTMLElement>) {
          const on = b.textContent === v;
          b.classList.toggle("on", on);
          b.setAttribute("aria-pressed", String(on));
          if (on && scroll) col.scrollTop = b.offsetTop - (col.clientHeight - b.offsetHeight) / 2;
        }
    };
    el.append(hours, minutes);
    paint(true);
    // 打字改的滚过去；点的本来就看得见，不滚
    return () => paint(!el.contains(document.activeElement));
  });
}
