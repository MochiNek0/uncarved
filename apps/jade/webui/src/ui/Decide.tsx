// jade 在一个开着的会话里要用户决定的事（ui/select、ui/input）：审批（"Allow write_file?"）、/model 问服务和密钥、插件变了要不要继续……
// 和 ask_user 的问题一样画在输入框的位置（Shell 的 Bottom），不盖住对话：上面是标题，下面是预览（命令、diff）和选项。
// 选一项就回答；数字键选第几项，上下移动、Enter 确认，Esc 或右上角的 × 是取消（审批里取消算拒绝）。
// 要输入一行字的（"拒绝并说明"之后、密钥）是同一张卡片里的输入框

import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { App } from "../app.ts";
import type { InputParams, SelectParams } from "../protocol.ts";
import { hostDetail, hostText, optionText } from "../host-text.ts";
import { messages } from "../i18n.ts";
import { I } from "./icons.tsx";
import { Txt } from "./Txt.tsx";

const m = messages(
  { waiting: "Jade is waiting for you", cancel: "Cancel", ok: "OK", close: "Cancel (Esc)" },
  { waiting: "Jade 在等你决定", cancel: "取消", ok: "确定", close: "取消 (Esc)" },
);

/** 输入框、文本框里的按键不归卡片管 */
const typing = (e: KeyboardEvent) => {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable);
};

function Head(props: { title: string; onClose: () => void }) {
  return (
    <>
      <header class="ask-head">
        <div class="ask-heading">
          <div class="ask-eyebrow">{m().waiting}</div>
        </div>
        <div class="ask-head-actions">
          <button class="ask-icon-btn" title={m().close} aria-label={m().close} onClick={() => props.onClose()}>
            <I.close size={15} />
          </button>
        </div>
      </header>
      <h2 class="ask-title decide-title">{props.title}</h2>
    </>
  );
}

/** 显示出来就能直接按键；上面盖着设置、窗口自己的确认时不抢它们的焦点，等它们收起 */
const focusUncovered = (app: App, focus: () => void) => {
  const covered = createMemo(() => !!app.state.settings || app.state.dialogs.some((d) => d.confirm));
  createEffect(() => !covered() && focus());
};

export function DecideSelect(props: { app: App; key: number; p: SelectParams }) {
  const options = () => props.p.options;
  const [at, setAt] = createSignal(Math.max(0, options().findIndex((o) => o.current)));
  const pick = (value?: string) => props.app.answer(props.key, value);
  let card!: HTMLElement;

  const onKey = (e: KeyboardEvent) => {
    // 上面盖着窗口自己的确认：键是给它的
    if (props.app.state.settings || props.app.state.dialogs.some((d) => d.confirm) || e.isComposing || typing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
    const n = options().length;
    if (/^[1-9]$/.test(e.key) && Number(e.key) <= n) pick(options()[Number(e.key) - 1]!.value);
    else if (e.key === "ArrowDown") setAt((at() + 1) % n);
    else if (e.key === "ArrowUp") setAt((at() + n - 1) % n);
    else if (e.key === "Enter") {
      // 焦点在按钮上（例如 ×）：让按钮自己处理
      const t = e.target as HTMLElement | null;
      if (t?.tagName === "BUTTON") return;
      pick(options()[at()]?.value);
    } else if (e.key === "Escape") pick();
    else return;
    e.preventDefault();
  };
  onMount(() => window.addEventListener("keydown", onKey));
  focusUncovered(props.app, () => card.focus({ preventScroll: true }));
  onCleanup(() => window.removeEventListener("keydown", onKey));

  return (
    <section class="ask decide" ref={card} tabIndex={-1} aria-label={hostText(props.p.title)}>
      <Head title={hostText(props.p.title)} onClose={() => pick()} />
      <div class="ask-body">
        <Show when={props.p.detail !== undefined}>
          <pre class="decide-detail">
            <Txt t={hostDetail(props.p.detail)} />
          </pre>
        </Show>
        <div class="ask-options" role="listbox" aria-label={hostText(props.p.title)}>
          <For each={options()}>
            {(o, i) => (
              <>
                <Show when={o.group && o.group !== options()[i() - 1]?.group}>
                  <div class="decide-group">{o.group}</div>
                </Show>
                <button
                  class={`ask-option ${i() === at() ? "cursor" : ""} ${o.current ? "current" : ""}`}
                  role="option"
                  aria-selected={i() === at()}
                  tabIndex={-1}
                  onMouseEnter={() => setAt(i())}
                  onClick={() => pick(o.value)}
                >
                  <span class="ask-number">{i() < 9 ? i() + 1 : ""}</span>
                  <span class="ask-copy">
                    <span class="ask-line">
                      <span class="ask-label">{optionText(props.p.title, o.label)}</span>
                    </span>
                    <Show when={o.hint}>
                      <span class="ask-desc">{hostText(o.hint!)}</span>
                    </Show>
                  </span>
                </button>
              </>
            )}
          </For>
        </div>
      </div>
    </section>
  );
}

export function DecideInput(props: { app: App; key: number; p: InputParams }) {
  const [value, setValue] = createSignal(props.p.initial ?? "");
  const done = (v?: string) => props.app.answer(props.key, v);
  let input!: HTMLInputElement;
  focusUncovered(props.app, () => input.focus());
  return (
    <section class="ask decide" aria-label={hostText(props.p.title)}>
      <Head title={hostText(props.p.title)} onClose={() => done()} />
      <div class="decide-input">
        <input
          ref={input}
          type={props.p.mask ? "password" : "text"}
          value={value()}
          placeholder={hostText(props.p.placeholder ?? "")}
          onInput={(e) => setValue(e.currentTarget.value)}
          onKeyDown={(e) => {
            // 上面盖着设置：看不见的输入框不接键
            if (e.isComposing || e.keyCode === 229 || props.app.state.settings) return;
            if (e.key === "Enter") done(value());
            else if (e.key === "Escape") done();
          }}
        />
      </div>
      <footer class="ask-foot">
        <div class="ask-feedback" />
        <div class="ask-actions">
          <button onClick={() => done()}>{m().cancel}</button>
          <button class="primary" onClick={() => done(value())}>
            {m().ok}
          </button>
        </div>
      </footer>
    </section>
  );
}
