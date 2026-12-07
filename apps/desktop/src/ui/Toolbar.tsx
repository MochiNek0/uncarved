// 会话标题栏上的工具：模型选择器、权限模式（desktop.md 5.3），状态栏上的后台任务（job）

import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import type { App } from "../app.ts";
import { rankModels } from "../format.ts";
import { I } from "./icons.tsx";
import { Menu } from "./Menu.tsx";
import { Txt } from "./Txt.tsx";
import type { ModelOptions, Text } from "../protocol.ts";

/** 一行模型：分组（服务）、名字；unsaved 是当前服务上还没保存的（list()），要在会话里经 /model 换 */
interface ModelRow {
  group: string;
  name: string;
  current?: boolean;
  efforts?: string[];
  effort?: string;
  defaultEffort?: string;
  unsaved?: boolean;
}

/**
 * 模型选择（照 deepseek-harness）：按钮上是模型和思考力度；打开后第一层是"模型""思考力度"两行，各自点进去选。
 * 模型按服务分组，多于 4 个时有搜索（上下键选、回车确定）。保存过的模型经 model/choose 直接换，不弹对话框；
 * 当前服务上还没保存的、"添加模型…"要在会话里走 /model（经对话框问），没有会话时不列
 */
export function ModelPicker(props: { app: App; ws: string; session?: string; down?: boolean }) {
  const w = () => props.app.state.workspaces[props.ws];
  const [options, setOptions] = createSignal<ModelOptions>();
  const [failed, setFailed] = createSignal<string>();
  const [pane, setPane] = createSignal<"root" | "model" | "effort">("root");
  const [query, setQuery] = createSignal("");
  const [hi, setHi] = createSignal(0);
  /** 正在换的那一行（"分组\0名字"） */
  const [pending, setPending] = createSignal<string>();
  let close = () => {};
  let search: HTMLInputElement | undefined;

  const load = () => {
    setFailed(undefined);
    props.app
      .modelOptions(props.ws)
      .then(setOptions)
      .catch((e: unknown) => setFailed(e instanceof Error ? e.message : String(e)));
  };
  const rows = createMemo<ModelRow[]>(() => {
    const o = options();
    if (!o) return [];
    const saved: ModelRow[] = o.groups
      ? o.groups.flatMap((g) => g.models.map((m) => ({ group: g.name, ...m })))
      : // 旧的 jade：只有名字，经 /model 换
        o.saved.map((n) => ({ group: "Saved", name: n, ...(n === o.current ? { current: true } : {}), unsaved: true }));
    if (!props.session) return saved.filter((r) => !r.unsaved);
    const known = new Set(saved.map((r) => r.name));
    const here = saved.find((r) => r.current)?.group ?? "This service";
    return [...saved, ...o.available.filter((n) => !known.has(n)).map((n) => ({ group: `${here} · not saved`, name: n, unsaved: true }))];
  });
  const current = () => rows().find((r) => r.current);
  const shown = createMemo(() => {
    const list = rankModels(rows(), rows().length > 4 ? query() : "");
    // 分组的顺序照原来的，组里按排好的
    const groups: { name: string; rows: ModelRow[] }[] = [];
    for (const r of rows()) if (!groups.some((g) => g.name === r.group)) groups.push({ name: r.group, rows: [] });
    for (const r of list) groups.find((g) => g.name === r.group)!.rows.push(r);
    return groups.filter((g) => g.rows.length > 0);
  });
  const flat = () => shown().flatMap((g) => g.rows);
  const effortOf = (r: ModelRow | undefined) => (r?.efforts ? (r.effort ?? (r.defaultEffort ? `${r.defaultEffort}` : "default")) : undefined);
  /** 按钮上：模型名，有思考力度时加上 */
  const label = () => {
    const m = w()?.model;
    if (!m) return "No model";
    const e = m.effort ?? effortOf(current());
    return e ? `${m.model} · ${e}` : m.model;
  };

  const key = (r: ModelRow) => `${r.group}\u0000${r.name}`;
  const choose = async (r: ModelRow) => {
    if (pending()) return;
    if (r.current) return close();
    if (r.unsaved) {
      close();
      if (props.session) await props.app.useModel(props.session, r.name);
      return;
    }
    setPending(key(r));
    const ok = await props.app.chooseModel(props.ws, r.group, r.name);
    setPending(undefined);
    if (ok) {
      close();
      // 按钮上的思考力度跟着新的模型
      load();
    }
  };
  const chooseEffort = async (effort: string | undefined) => {
    const r = current();
    if (!r || pending()) return;
    if ((r.effort ?? undefined) === effort) return close();
    setPending(`effort\u0000${effort ?? ""}`);
    const ok = await props.app.chooseModel(props.ws, r.group, r.name, effort ?? null);
    setPending(undefined);
    if (ok) {
      close();
      load();
    }
  };
  const drill = (to: "model" | "effort") => {
    setQuery("");
    setHi(0);
    setPane(to);
    if (to === "model") queueMicrotask(() => search?.focus());
  };
  const onSearchKey = (e: KeyboardEvent) => {
    const list = flat();
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (list.length) setHi((hi() + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length);
    } else if (e.key === "Enter" || (e.key === "Tab" && !e.shiftKey && list.length)) {
      e.preventDefault();
      const r = list[hi()];
      if (r) void choose(r);
    }
  };
  const Check = (p: { on: boolean; busy: boolean }) => (
    <span class="check">
      <Show when={p.busy} fallback={<Show when={p.on}><I.done /></Show>}>
        <I.busy spin />
      </Show>
    </span>
  );

  return (
    <Menu
      class="model-picker"
      title="Model"
      align={props.down ? "left" : "right"}
      up={!props.down}
      onOpen={() => {
        setPane(w()?.model ? "root" : "model");
        setQuery("");
        setHi(0);
        load();
        if (!w()?.model) queueMicrotask(() => search?.focus());
      }}
      onEscape={() => {
        if (pane() === "root") return false;
        setPane("root");
        return true;
      }}
      button={
        <>
          <span class="label">{label()}</span>
          <Show when={pending()} fallback={<I.menu size={13} />}>
            <I.busy spin size={13} />
          </Show>
        </>
      }
    >
      {(c) => {
        close = c;
        return (
          <div class="menu-list picker">
            <Show when={failed()}>
              <div class="menu-note t-error">
                {failed()}{" "}
                <button class="link" onClick={load}>
                  Retry
                </button>
              </div>
            </Show>
            <Switch>
              <Match when={pane() === "root"}>
                <button class="menu-item drill" onClick={() => drill("model")}>
                  <span class="menu-key">Model</span>
                  <span class="menu-value">{w()?.model?.model ?? "None"}</span>
                  <I.collapsed size={14} />
                </button>
                <Show when={current()?.efforts}>
                  <button class="menu-item drill" onClick={() => drill("effort")}>
                    <span class="menu-key">Reasoning effort</span>
                    <span class="menu-value">{effortOf(current())}</span>
                    <I.collapsed size={14} />
                  </button>
                </Show>
                <Show when={!options() && !failed()}>
                  <div class="menu-note t-dim">
                    <I.busy spin /> Loading
                  </div>
                </Show>
                <Show when={props.session}>
                  <div class="menu-sep" />
                  <button
                    class="menu-item"
                    onClick={() => {
                      close();
                      void props.app.useModel(props.session!);
                    }}
                  >
                    <span class="check">
                      <I.new />
                    </span>
                    <span>Add a model…</span>
                  </button>
                </Show>
              </Match>
              <Match when={pane() === "model"}>
                <Show when={w()?.model}>
                  <button class="menu-item back" onClick={() => setPane("root")}>
                    <I.left size={14} /> <span>Model</span>
                  </button>
                </Show>
                <Show when={rows().length > 4}>
                  <div class="menu-search">
                    <I.search size={14} />
                    <input
                      ref={search}
                      value={query()}
                      placeholder="Search models"
                      onInput={(e) => {
                        setQuery(e.currentTarget.value);
                        setHi(0);
                      }}
                      onKeyDown={onSearchKey}
                    />
                  </div>
                </Show>
                <div class="menu-scroll">
                  <Show when={!options() && !failed()}>
                    <div class="menu-note t-dim">
                      <I.busy spin /> Loading
                    </div>
                  </Show>
                  <Show when={options() && !flat().length}>
                    <div class="menu-note t-dim">{query() ? "No match" : "No saved models"}</div>
                  </Show>
                  <For each={shown()}>
                    {(g) => (
                      <>
                        <div class="menu-group sticky">{g.name}</div>
                        <For each={g.rows}>
                          {(r) => (
                            <button class={`menu-item ${r.current ? "on" : ""} ${flat()[hi()] === r && rows().length > 4 ? "hi" : ""}`} disabled={!!pending() && pending() !== key(r)} onMouseEnter={() => setHi(flat().indexOf(r))} onClick={() => void choose(r)}>
                              <Check on={!!r.current} busy={pending() === key(r)} />
                              <span class="menu-text">{r.name}</span>
                              <Show when={effortOf(r) && r.effort}>
                                <span class="hint">{r.effort}</span>
                              </Show>
                            </button>
                          )}
                        </For>
                      </>
                    )}
                  </For>
                </div>
              </Match>
              <Match when={pane() === "effort"}>
                <button class="menu-item back" onClick={() => setPane("root")}>
                  <I.left size={14} /> <span>Reasoning effort</span>
                </button>
                <For each={current()?.efforts ?? []}>
                  {(e) => (
                    <button class={`menu-item ${current()?.effort === e ? "on" : ""}`} disabled={!!pending()} onClick={() => void chooseEffort(e)}>
                      <Check on={current()?.effort === e} busy={pending() === `effort\u0000${e}`} />
                      <span>{e}</span>
                    </button>
                  )}
                </For>
                <button class={`menu-item ${current()?.effort === undefined ? "on" : ""}`} disabled={!!pending()} onClick={() => void chooseEffort(undefined)}>
                  <Check on={current()?.effort === undefined} busy={pending() === "effort\u0000"} />
                  <span class="menu-text">Default</span>
                  <span class="hint">{current()?.defaultEffort ?? "service default"}</span>
                </button>
              </Match>
            </Switch>
          </div>
        );
      }}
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
        up
        button={
          <>
            <I.mode /> <span class="label">{w()?.mode ?? "mode"}</span> <I.menu size={13} />
          </>
        }
      >
        {(close) => (
          <div class="menu-list modes">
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
