// 会话标题栏上的工具：模型选择器、权限模式（desktop.md 5.3），状态栏上的后台任务（job）

import { createSignal, For, Show } from "solid-js";
import type { App } from "../app.ts";
import type { SessionState } from "../store.ts";
import { I } from "./icons.tsx";
import { Menu } from "./Menu.tsx";
import { Txt } from "./Txt.tsx";
import type { Text } from "../protocol.ts";

/** 模型：打开时才取选项（available 要联网）；选一个就是在这个会话里 /model <name> */
export function ModelPicker(props: { app: App; s: SessionState }) {
  const w = () => props.app.state.workspaces[props.s.ws];
  const [options, setOptions] = createSignal<{ current?: string; saved: string[]; available: string[] }>();
  const [failed, setFailed] = createSignal<string>();
  const load = () => {
    setOptions(undefined);
    setFailed(undefined);
    props.app
      .modelOptions(props.s.ws)
      .then(setOptions)
      .catch((e: unknown) => setFailed(e instanceof Error ? e.message : String(e)));
  };
  const current = () => options()?.current ?? w()?.model?.model;
  const others = () => {
    const o = options();
    return o ? o.available.filter((m) => !o.saved.includes(m)) : [];
  };
  /** 用着的模型不在两个列表里（例如插件给的）：单独列出来 */
  const unlisted = () => {
    const o = options();
    const c = current();
    return o && c && !o.saved.includes(c) && !o.available.includes(c) ? c : undefined;
  };
  const Row = (p: { name: string; close: () => void }) => (
    <button
      class={`menu-item ${p.name === current() ? "on" : ""}`}
      onClick={() => {
        p.close();
        void props.app.useModel(props.s.id, p.name);
      }}
    >
      <span class="check">
        <Show when={p.name === current()}>
          <I.done />
        </Show>
      </span>
      <span>{p.name}</span>
    </button>
  );
  return (
    <Menu
      class="model-picker"
      title="Model"
      align="right"
      onOpen={load}
      button={
        <>
          <I.model /> <span class="label">{w()?.model?.model ?? "No model"}</span> <I.menu size={13} />
        </>
      }
    >
      {(close) => (
        <div class="menu-list">
          <Show when={failed()}>
            <div class="menu-note t-error">{failed()}</div>
          </Show>
          <Show when={!options() && !failed()}>
            <div class="menu-note t-dim">
              <I.busy spin /> Loading models…
            </div>
          </Show>
          <Show when={unlisted()}>{(m) => <Row name={m()} close={close} />}</Show>
          <Show when={options()?.saved.length}>
            <div class="menu-group">Saved</div>
            <For each={options()!.saved}>{(m) => <Row name={m} close={close} />}</For>
          </Show>
          <Show when={others().length}>
            <div class="menu-group">Available</div>
            <For each={others()}>{(m) => <Row name={m} close={close} />}</For>
          </Show>
          <Show when={unlisted() || options()?.saved.length || others().length}>
            <div class="menu-sep" />
          </Show>
          <button
            class="menu-item"
            onClick={() => {
              close();
              void props.app.useModel(props.s.id);
            }}
          >
            <span class="check">
              <I.new />
            </span>
            <span>Add a model…</span>
          </button>
        </div>
      )}
    </Menu>
  );
}

/** 权限模式：整个进程（工作区）一个 */
export function ModeMenu(props: { app: App; ws: string }) {
  const w = () => props.app.state.workspaces[props.ws];
  return (
    <Show when={w()?.modes?.length}>
      <Menu
        class="mode-menu"
        title="Permission mode"
        align="right"
        button={
          <>
            <I.mode /> <span class="label">{w()?.mode ?? "mode"}</span> <I.menu size={13} />
          </>
        }
      >
        {(close) => (
          <div class="menu-list">
            <For each={w()!.modes}>
              {(m) => (
                <button
                  class={`menu-item ${m.name === w()?.mode ? "on" : ""}`}
                  onClick={() => {
                    close();
                    void props.app.setMode(props.ws, m.name);
                  }}
                >
                  <span class="check">
                    <Show when={m.name === w()?.mode}>
                      <I.done />
                    </Show>
                  </span>
                  <span class="menu-text">
                    <span>{m.name}</span>
                    <span class="hint">{m.description}</span>
                  </span>
                </button>
              )}
            </For>
          </div>
        )}
      </Menu>
    </Show>
  );
}

/** 状态栏上的后台任务：这个工作区的 job，末尾的输出；可以停、看完整的输出 */
export function Jobs(props: { app: App; ws?: string }) {
  const jobs = () => Object.entries(props.app.state.jobs).filter(([, j]) => j.ws === props.ws);
  const running = () => jobs().filter(([, j]) => !j.done).length;
  const [output, setOutput] = createSignal<{ key: string; text?: Text }>();
  const show = async (key: string) => {
    if (output()?.key === key) return setOutput(undefined);
    setOutput({ key });
    const text = await props.app.jobOutput(key);
    if (output()?.key === key) setOutput({ key, text });
  };
  return (
    <Show when={jobs().length}>
      <Menu
        class="jobs"
        title="Background jobs"
        up
        button={
          <>
            <Show when={running()} fallback={<I.jobs />}>
              <I.busy spin />
            </Show>
            <span>
              {jobs().length} job{jobs().length === 1 ? "" : "s"}
            </span>
          </>
        }
      >
        {() => (
          <div class="menu-list jobs-list">
            <For each={jobs()}>
              {([key, j]) => (
                <div class="job">
                  <div class="job-head">
                    <Show when={!j.done} fallback={<I.done />}>
                      <I.busy spin />
                    </Show>
                    <span class="job-title">{j.title}</span>
                    <Show when={j.status}>
                      <span class="hint">{j.status}</span>
                    </Show>
                    <button class="link" onClick={() => void show(key)}>
                      {output()?.key === key ? "Hide output" : "Output"}
                    </button>
                    <Show when={j.canStop && !j.done}>
                      <button class="link danger" onClick={() => void props.app.stopJob(key)}>
                        Stop
                      </button>
                    </Show>
                  </div>
                  <Show
                    when={output()?.key === key}
                    fallback={
                      <Show when={j.tail !== undefined}>
                        <pre class="job-tail">
                          <Txt t={j.tail} />
                        </pre>
                      </Show>
                    }
                  >
                    <pre class="job-tail full">
                      <Show when={output()?.text !== undefined} fallback={<span class="t-dim">Loading…</span>}>
                        <Txt t={output()!.text} />
                      </Show>
                    </pre>
                  </Show>
                </div>
              )}
            </For>
          </div>
        )}
      </Menu>
    </Show>
  );
}
