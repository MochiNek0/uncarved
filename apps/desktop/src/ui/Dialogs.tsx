// jade 问的问题（ui/select、ui/input；desktop.md 第 7 节）：同一个会话一次只显示一个，后来的排队。
// 别的会话的问题不在这里显示，侧栏标"等你回答"（session/attention）。取消就是不带 value 回答。
// ask_user 的问题（ui/ask）显示在那个会话的输入框的位置（Shell 的 Bottom），这里只管它的会话没开着的时候

import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { App } from "../app.ts";
import type { AskParams, InputParams, SelectParams } from "../protocol.ts";
import { type Dialog, shownDialog } from "../store.ts";
import { Ask } from "./Ask.tsx";
import { I } from "./icons.tsx";
import { messages } from "../i18n.ts";
import { Txt } from "./Txt.tsx";

const m = messages(
  { cancel: "Cancel", ok: "OK", toChoose: "to choose", toConfirm: "to confirm", toCancel: "to cancel" },
  { cancel: "取消", ok: "确定", toChoose: "选择", toConfirm: "确认", toCancel: "取消" },
);

export function Dialogs(props: { app: App }) {
  /** 现在该显示的：不属于任何会话的，或者属于正在看的会话的，最早的那个；开着的会话的 ask_user 不在这里 */
  const shown = createMemo(() => {
    const d = shownDialog(props.app.state);
    return d?.kind === "ask" && d.session !== undefined && props.app.state.sessions[d.session] ? undefined : d;
  });
  return (
    <Show when={shown()} keyed>
      {(d: Dialog) => (
        <div class="overlay">
          <Show when={d.kind !== "ask"} fallback={<Ask app={props.app} key={d.key} p={d.params as AskParams} />}>
          <Show
            when={d.confirm}
            fallback={
              <div class="dialog">
                <Show when={d.kind === "select"} fallback={<InputDialog app={props.app} key={d.key} p={d.params as InputParams} />}>
                  <SelectDialog app={props.app} key={d.key} p={d.params as SelectParams} />
                </Show>
              </div>
            }
          >
            <ConfirmDialog app={props.app} key={d.key} p={d.params as SelectParams} />
          </Show>
          </Show>
        </div>
      )}
    </Show>
  );
}

/** 窗口自己问的确认（删除前）：图标、标题、说明，右下角取消和红色的确认；默认是取消，Esc 也是取消 */
function ConfirmDialog(props: { app: App; key: number; p: SelectParams }) {
  const action = props.p.options.find((o) => !o.current) ?? props.p.options[0]!;
  const cancel = props.p.options.find((o) => o.current);
  const pick = (value?: string) => props.app.answer(props.key, value);
  let no!: HTMLButtonElement;
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    pick(cancel?.value);
  };
  onMount(() => {
    no.focus();
    window.addEventListener("keydown", onKey);
  });
  onCleanup(() => window.removeEventListener("keydown", onKey));
  return (
    <div class="dialog confirm" role="alertdialog" aria-labelledby="confirm-title">
      <div class="confirm-icon">
        <I.remove size={18} />
      </div>
      <div class="confirm-body">
        <div class="dialog-title" id="confirm-title">
          {props.p.title}
        </div>
        <Show when={props.p.detail !== undefined}>
          <p class="dialog-text">
            <Txt t={props.p.detail} />
          </p>
        </Show>
      </div>
      <div class="confirm-actions">
        <button ref={no} onClick={() => pick(cancel?.value)}>
          {cancel?.label ?? m().cancel}
        </button>
        <button class="danger solid" onClick={() => pick(action.value)}>
          {action.label}
        </button>
      </div>
    </div>
  );
}

function SelectDialog(props: { app: App; key: number; p: SelectParams }) {
  const first = Math.max(0, props.p.options.findIndex((o) => o.current));
  const [at, setAt] = createSignal(first);
  const pick = (value?: string) => props.app.answer(props.key, value);
  const onKey = (e: KeyboardEvent) => {
    const n = props.p.options.length;
    if (e.key === "ArrowDown") setAt((at() + 1) % n);
    else if (e.key === "ArrowUp") setAt((at() - 1 + n) % n);
    else if (e.key === "Enter") pick(props.p.options[at()]?.value);
    else if (e.key === "Escape") pick();
    else return;
    e.preventDefault();
  };
  onMount(() => window.addEventListener("keydown", onKey));
  onCleanup(() => window.removeEventListener("keydown", onKey));
  return (
    <>
      <div class="dialog-title">{props.p.title}</div>
      <Show when={props.p.detail !== undefined}>
        <pre class="dialog-detail">
          <Txt t={props.p.detail} />
        </pre>
      </Show>
      <div class="options">
        <For each={props.p.options}>
          {(o, i) => (
            <>
              <Show when={o.group && o.group !== props.p.options[i() - 1]?.group}>
                <div class="group">{o.group}</div>
              </Show>
              <button class={`option ${i() === at() ? "selected" : ""}`} onMouseEnter={() => setAt(i())} onClick={() => pick(o.value)}>
                <span>{o.label}</span>
                <Show when={o.hint}>
                  <span class="hint">{o.hint}</span>
                </Show>
              </button>
            </>
          )}
        </For>
      </div>
      <div class="dialog-foot t-dim">
        <kbd>Up</kbd> <kbd>Down</kbd> {m().toChoose} · <kbd>Enter</kbd> {m().toConfirm} · <kbd>Esc</kbd> {m().toCancel}
      </div>
    </>
  );
}

function InputDialog(props: { app: App; key: number; p: InputParams }) {
  const [value, setValue] = createSignal(props.p.initial ?? "");
  let input!: HTMLInputElement;
  onMount(() => input.focus());
  const done = (v?: string) => props.app.answer(props.key, v);
  return (
    <>
      <div class="dialog-title">{props.p.title}</div>
      <input
        ref={input}
        type={props.p.mask ? "password" : "text"}
        value={value()}
        placeholder={props.p.placeholder ?? ""}
        onInput={(e) => setValue(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") done(value());
          else if (e.key === "Escape") done();
        }}
      />
      <div class="dialog-actions">
        <button onClick={() => done()}>{m().cancel}</button>
        <button class="primary" onClick={() => done(value())}>
          {m().ok}
        </button>
      </div>
    </>
  );
}
