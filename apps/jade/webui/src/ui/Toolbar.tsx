// 会话标题栏上的工具：模型选择器、权限模式（desktop.md 5.3），状态栏上的后台任务（job）

import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import type { App } from "../app.ts";
import { rankModels } from "../format.ts";
import { I } from "./icons.tsx";
import { Menu } from "./Menu.tsx";
import { Txt } from "./Txt.tsx";
import type { ModelOptions, ModelPrice, Text } from "../protocol.ts";
import { priceShort, priceSummary } from "../price.ts";
import { messages } from "../i18n.ts";
import { jobsInSession, modelOf } from "../store.ts";

const m = messages(
  {
    model: "Model",
    noModel: "No model",
    modelMissing: "Model missing",
    modelMissingHint: "This session's model is no longer saved, so its requests fail. Choose another model.",
    default: "default",
    retry: "Retry",
    effort: "Reasoning effort",
    none: "None",
    loading: "Loading",
    manageModels: "Manage models…",
    searchModels: "Search models",
    noMatch: "No match",
    noModels: "No models yet.",
    addProvider: "Add a model provider",
    perMillion: (summary: string) => `Per million tokens: ${summary}`,
    defaultEffort: "Default",
    serviceDefault: "service default",
    permissionMode: "Permission mode",
    mode: "mode",
    jobsTitle: "Background jobs",
    jobs: (n: number) => `${n} job${n === 1 ? "" : "s"}`,
    hideOutput: "Hide output",
    output: "Output",
    stop: "Stop",
    loadingOutput: "Loading…",
  },
  {
    model: "模型",
    noModel: "没有模型",
    modelMissing: "模型不在了",
    modelMissingHint: "这个会话用的模型已经不在保存的模型里，它的请求会失败。请换一个模型。",
    default: "默认",
    retry: "重试",
    effort: "思考力度",
    none: "无",
    loading: "正在加载",
    manageModels: "管理模型…",
    searchModels: "搜索模型",
    noMatch: "没有匹配的",
    noModels: "还没有模型。",
    addProvider: "添加模型服务商",
    perMillion: (summary) => `每百万 token：${summary}`,
    defaultEffort: "默认",
    serviceDefault: "服务商默认",
    permissionMode: "权限模式",
    mode: "模式",
    jobsTitle: "后台任务",
    jobs: (n) => `${n} 个任务`,
    hideOutput: "收起输出",
    output: "输出",
    stop: "停止",
    loadingOutput: "正在加载…",
  },
);

/** 一行模型：分组（服务）、名字 */
interface ModelRow {
  group: string;
  name: string;
  current?: boolean;
  efforts?: string[];
  effort?: string;
  defaultEffort?: string;
}

/**
 * 模型选择（照 deepseek-harness）：按钮上是模型和思考力度；打开后第一层是"模型""思考力度"两行，各自点进去选。
 * 模型按服务分组，多于 4 个时有搜索（上下键选、回车确定）。保存过的模型经 model/choose 直接换，不弹对话框：
 * 给了 session 时换的是这个会话的（同时成为新会话的默认），别的会话不变；没有会话时只换默认。
 * 加服务、加模型在设置的"模型"页（"管理模型…"），down 是设置里的那个，没有这一项
 */
export function ModelPicker(props: { app: App; ws: string; down?: boolean; session?: string }) {
  const w = () => props.app.state.workspaces[props.ws];
  /** 显示的模型：给了会话时是它用的（每个会话用自己的模型），否则是新会话的默认；会话记着的模型不在了时没有，显示"模型不在了" */
  const shownModel = () => modelOf(props.app.state, props.session, props.ws);
  const model = () => shownModel().model;
  const [options, setOptions] = createSignal<ModelOptions>();
  const [failed, setFailed] = createSignal<string>();
  const [pane, setPane] = createSignal<"root" | "model" | "effort">("root");
  const [query, setQuery] = createSignal("");
  const [hi, setHi] = createSignal(0);
  /** 正在换的那一行（"分组\0名字"） */
  const [pending, setPending] = createSignal<string>();
  let close = () => {};
  let search: HTMLInputElement | undefined;

  /** 填了单价的模型（"服务\u0000模型" → 单价）：model/services 里的，和 catalog 的分组同名 */
  const [prices, setPrices] = createSignal<Map<string, ModelPrice>>(new Map());
  /** 仅在 options 仍为空且持续等待超过 150ms 时才显示加载提示，避免本地快速返回时闪一下 */
  const [showLoading, setShowLoading] = createSignal(false);
  let loadingTimer: ReturnType<typeof setTimeout> | undefined;
  let reqSeq = 0;
  onCleanup(() => clearTimeout(loadingTimer));

  const load = () => {
    const seq = ++reqSeq;
    setFailed(undefined);
    clearTimeout(loadingTimer);
    if (!options()) {
      loadingTimer = setTimeout(() => {
        if (!options() && !failed()) setShowLoading(true);
      }, 150);
    }
    props.app
      .modelOptions(props.ws, props.session)
      .then((res) => {
        if (seq !== reqSeq) return;
        clearTimeout(loadingTimer);
        setShowLoading(false);
        setOptions(res);
      })
      .catch((e: unknown) => {
        if (seq !== reqSeq) return;
        clearTimeout(loadingTimer);
        setShowLoading(false);
        setFailed(e instanceof Error ? e.message : String(e));
      });
    if (w()?.info?.services.models)
      props.app
        .modelServices(props.ws)
        .then((list) => {
          if (seq !== reqSeq) return;
          setPrices(new Map(list.flatMap((s) => s.models.flatMap((x) => (x.price ? [[`${s.label}\u0000${x.name}`, x.price] as const] : [])))));
        })
        .catch(() => {});
  };

  // 工作区就绪后延迟静默预取模型列表，首次点击下拉框时已就绪，不再先弹“加载中”再跳高度
  createEffect(() => {
    const ready = w()?.process === "ready";
    const _ws = props.ws;
    const _session = props.session;
    void _ws;
    void _session;
    if (!ready) return;
    const timer = setTimeout(() => load(), 150);
    onCleanup(() => clearTimeout(timer));
  });
  const rows = createMemo<ModelRow[]>(() => {
    const o = options();
    if (!o) return [];
    return (o.groups ?? []).flatMap((g) => g.models.map((x) => ({ group: g.name, ...x })));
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
  const effortOf = (r: ModelRow | undefined) => (r?.efforts ? (r.effort ?? (r.defaultEffort ? `${r.defaultEffort}` : m().default)) : undefined);
  /** 按钮上：模型名，有思考力度时加上 */
  const label = () => {
    const cur = model();
    if (!cur) return shownModel().missing ? m().modelMissing : m().noModel;
    const e = cur.effort ?? effortOf(current());
    return e ? `${cur.model} · ${e}` : cur.model;
  };

  const key = (r: ModelRow) => `${r.group}\u0000${r.name}`;
  const choose = async (r: ModelRow) => {
    if (pending()) return;
    if (r.current) return close();
    setPending(key(r));
    const ok = await props.app.chooseModel(props.ws, r.group, r.name, undefined, props.session);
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
    const ok = await props.app.chooseModel(props.ws, r.group, r.name, effort ?? null, props.session);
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
      title={shownModel().missing ? m().modelMissingHint : m().model}
      align={props.down ? "left" : "right"}
      up={!props.down}
      onPrefetch={() => {
        if (!options() && w()?.process === "ready") load();
      }}
      onOpen={() => {
        setPane(model() ? "root" : "model");
        setQuery("");
        setHi(0);
        load();
        if (!model()) queueMicrotask(() => search?.focus());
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
                  {m().retry}
                </button>
              </div>
            </Show>
            <Switch>
              <Match when={pane() === "root"}>
                <button class="menu-item drill" onClick={() => drill("model")}>
                  <span class="menu-key">{m().model}</span>
                  <span class="menu-value">{model()?.model ?? m().none}</span>
                  <I.collapsed size={14} />
                </button>
                <Show when={current()?.efforts}>
                  <button class="menu-item drill" onClick={() => drill("effort")}>
                    <span class="menu-key">{m().effort}</span>
                    <span class="menu-value">{effortOf(current())}</span>
                    <I.collapsed size={14} />
                  </button>
                </Show>
                <Show when={!options() && !failed() && showLoading()}>
                  <div class="menu-note t-dim">
                    <I.busy spin /> {m().loading}
                  </div>
                </Show>
                <Show when={!props.down}>
                  <div class="menu-sep" />
                  <button
                    class="menu-item"
                    onClick={() => {
                      close();
                      props.app.openSettings("models");
                    }}
                  >
                    <span class="check">
                      <I.settings />
                    </span>
                    <span>{m().manageModels}</span>
                  </button>
                </Show>
              </Match>
              <Match when={pane() === "model"}>
                <Show when={model()}>
                  <button class="menu-item back" onClick={() => setPane("root")}>
                    <I.left size={14} /> <span>{m().model}</span>
                  </button>
                </Show>
                <Show when={rows().length > 4}>
                  <div class="menu-search">
                    <I.search size={14} />
                    <input
                      ref={search}
                      value={query()}
                      placeholder={m().searchModels}
                      onInput={(e) => {
                        setQuery(e.currentTarget.value);
                        setHi(0);
                      }}
                      onKeyDown={onSearchKey}
                    />
                  </div>
                </Show>
                <div class="menu-scroll">
                  <Show when={!options() && !failed() && showLoading()}>
                    <div class="menu-note t-dim">
                      <I.busy spin /> {m().loading}
                    </div>
                  </Show>
                  <Show when={options() && !flat().length}>
                    <div class="menu-note t-dim">
                      {query() ? (
                        m().noMatch
                      ) : (
                        <>
                          {m().noModels}{" "}
                          <button
                            class="link"
                            onClick={() => {
                              close();
                              props.app.openSettings("models");
                            }}
                          >
                            {m().addProvider}
                          </button>
                        </>
                      )}
                    </div>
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
                              <Show when={prices().get(key(r))}>
                                {(p) => (
                                  <span class="hint price-hint" title={m().perMillion(priceSummary(p()))}>
                                    {priceShort(p())}
                                  </span>
                                )}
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
                  <I.left size={14} /> <span>{m().effort}</span>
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
                  <span class="menu-text">{m().defaultEffort}</span>
                  <span class="hint">{current()?.defaultEffort ?? m().serviceDefault}</span>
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
        title={m().permissionMode}
        up
        button={
          <>
            <I.mode /> <span class="label">{w()?.mode ?? m().mode}</span> <I.menu size={13} />
          </>
        }
      >
        {(close) => (
          <div class="menu-list modes">
            <For each={w()!.modes}>
              {(md) => (
                <button
                  class={`menu-item ${md.name === w()?.mode ? "on" : ""}`}
                  onClick={() => {
                    close();
                    void props.app.setMode(props.ws, md.name);
                  }}
                >
                  <span class="check">
                    <Show when={md.name === w()?.mode}>
                      <I.done />
                    </Show>
                  </span>
                  <span class="menu-text">
                    <span>{md.name}</span>
                    <span class="hint">{md.description}</span>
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

/** 状态栏上的后台任务：当前会话的 job，末尾的输出；可以停、看完整的输出 */
export function Jobs(props: { app: App; session?: string }) {
  const jobs = () => jobsInSession(props.app.state.jobs, props.session);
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
        title={m().jobsTitle}
        up
        button={
          <>
            <Show when={running()} fallback={<I.jobs />}>
              <I.busy spin />
            </Show>
            <span>{m().jobs(jobs().length)}</span>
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
                      {output()?.key === key ? m().hideOutput : m().output}
                    </button>
                    <Show when={j.canStop && !j.done}>
                      <button class="link danger" onClick={() => void props.app.stopJob(key)}>
                        {m().stop}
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
                      <Show when={output()?.text !== undefined} fallback={<span class="t-dim">{m().loadingOutput}</span>}>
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
