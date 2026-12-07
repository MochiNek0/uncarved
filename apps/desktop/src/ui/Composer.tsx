// 输入框：回车发送（和终端里一样：命令、简写、运行中交给 steer、否则排队，都在 jade 那边），Shift+回车换行，
// Esc 中止（session/abort）。插件改输入框（draft/set、draft/insert）时照着改；变了就告诉 jade（draft/changed）。

import { createEffect, createSignal, For, on, Show } from "solid-js";
import type { App } from "../app.ts";
import type { SessionState } from "../store.ts";
import { Txt } from "./Txt.tsx";

export function Composer(props: { app: App; s?: SessionState }) {
  const [text, setText] = createSignal("");
  let area!: HTMLTextAreaElement;

  const set = (value: string) => {
    setText(value);
    if (props.s) props.app.draftChanged(props.s.id, value);
  };

  // jade 改输入框
  createEffect(
    on(
      () => props.s?.draft.version,
      () => {
        const d = props.s?.draft;
        if (!d || d.version === 0) return;
        if (!d.insert) set(d.text);
        else {
          const at = area.selectionStart ?? text().length;
          set(text().slice(0, at) + d.text + text().slice(at));
        }
        area.focus();
      },
      { defer: true },
    ),
  );
  // 换了会话：输入框清空
  createEffect(on(() => props.s?.id, () => setText(""), { defer: true }));

  const send = () => {
    const t = text();
    if (!t.trim()) return;
    set("");
    void props.app.submit(t);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    } else if (e.key === "Escape" && props.s) {
      e.preventDefault();
      props.app.abort(props.s.id);
    }
  };

  return (
    <div class="composer">
      <Show when={props.s && Object.keys(props.s.panels).length > 0}>
        <div class="panels">
          <For each={Object.entries(props.s!.panels)}>
            {([, t]) => (
              <div class="panel">
                <Txt t={t} />
              </div>
            )}
          </For>
        </div>
      </Show>
      <Show when={props.s?.queued.length}>
        <div class="queued">
          <For each={props.s!.queued}>{(q) => <div class="queued-msg">{q}</div>}</For>
          <button class="link" onClick={() => props.app.unqueue(props.s!.id)}>
            Take back
          </button>
        </div>
      </Show>
      <div class="input-row">
        <textarea
          ref={area}
          rows={3}
          value={text()}
          placeholder={props.s?.hint ?? "Ask jade to do something, or type / for commands"}
          onInput={(e) => set(e.currentTarget.value)}
          onKeyDown={onKey}
        />
        <Show
          when={props.s?.busy}
          fallback={
            <button class="primary" disabled={!text().trim()} onClick={send}>
              Send
            </button>
          }
        >
          <div class="busy-actions">
            <button onClick={send} disabled={!text().trim()} title="Sent to the agent while it works, or queued">
              Send
            </button>
            <button class="danger" onClick={() => props.app.abort(props.s!.id)} title="Esc">
              Stop
            </button>
          </div>
        </Show>
      </div>
    </div>
  );
}
