// jade 问的问题（ui/select、ui/input；desktop.md 第 7 节）：同一个会话一次只显示一个，后来的排队。
// 别的会话的问题不在这里显示，侧栏标"等你回答"（session/attention）。取消就是不带 value 回答

import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { App } from "../app.ts";
import type { InputParams, SelectParams } from "../protocol.ts";
import type { Dialog } from "../store.ts";
import { Txt } from "./Txt.tsx";

export function Dialogs(props: { app: App }) {
  /** 现在该显示的：不属于任何会话的，或者属于正在看的会话的，最早的那个 */
  const shown = createMemo(() => props.app.state.dialogs.find((d) => d.session === undefined || d.session === props.app.state.current || !props.app.state.sessions[d.session]));
  return (
    <Show when={shown()} keyed>
      {(d: Dialog) => (
        <div class="overlay">
          <div class="dialog">
            <Show when={d.kind === "select"} fallback={<InputDialog app={props.app} key={d.key} p={d.params as InputParams} />}>
              <SelectDialog app={props.app} key={d.key} p={d.params as SelectParams} prose={d.prose} />
            </Show>
          </div>
        </div>
      )}
    </Show>
  );
}

function SelectDialog(props: { app: App; key: number; p: SelectParams; prose?: boolean }) {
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
        <Show
          when={props.prose}
          fallback={
            <pre class="dialog-detail">
              <Txt t={props.p.detail} />
            </pre>
          }
        >
          <p class="dialog-text">
            <Txt t={props.p.detail} />
          </p>
        </Show>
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
        <kbd>Up</kbd> <kbd>Down</kbd> to choose · <kbd>Enter</kbd> to confirm · <kbd>Esc</kbd> to cancel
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
        <button onClick={() => done()}>Cancel</button>
        <button class="primary" onClick={() => done(value())}>
          OK
        </button>
      </div>
    </>
  );
}
