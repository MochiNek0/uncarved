// 设置里的"模型"页（照 deepseek-harness 的 Settings → Models）：保存过的服务一行一个，点开在原地改；
// 名字、协议、地址、密钥、模型（上下文窗口、输出上限、能不能看图），"取可用的模型"问服务要列表勾选。
// 服务和密钥记在 $JADE_HOME（models.json、.env），所有文件夹共用；经现在这个文件夹的 jade 改（desktop.md 5.3）

import { createMemo, createSignal, For, Index, onMount, Show } from "solid-js";
import type { App } from "../app.ts";
import type { ModelPrice, ModelService, ServiceEdit, ServiceKind } from "../protocol.ts";
import { type PriceDraft, priceDraft, priceFromDraft, priceSummary } from "../price.ts";
import { PriceEditor } from "./Price.tsx";
import { I } from "./icons.tsx";
import { Menu } from "./Menu.tsx";
import { ModelPicker } from "./Toolbar.tsx";

const KINDS: { key: ServiceKind; label: string; url: string }[] = [
  { key: "openai-compat", label: "OpenAI-compatible", url: "https://example.com/v1" },
  { key: "anthropic", label: "Anthropic", url: "empty for https://api.anthropic.com" },
  { key: "openai", label: "OpenAI", url: "empty for https://api.openai.com/v1" },
];

const kindLabel = (k: ServiceKind) => KINDS.find((x) => x.key === k)?.label ?? k;

/** 编辑中的一个模型；vision 用 "" 表示按服务的默认 */
interface Row {
  name: string;
  contextWindow: string;
  maxTokens: string;
  vision: "" | "yes" | "no";
  /** 单价（编辑中的写法）；saved 是打开时保存过的，用来分清"没填"和"删掉" */
  price: PriceDraft;
  saved?: ModelPrice;
  /** 上下文窗口这些展开着 */
  more?: boolean;
}

const blankRow = (): Row => ({ name: "", contextWindow: "", maxTokens: "", vision: "", price: priceDraft(undefined) });

/** 收起时模型右边的一句：改过的那几项和单价 */
const rowSummary = (r: Row) => {
  let price = "";
  try {
    price = priceSummary(priceFromDraft(r.price));
  } catch {
    price = "price not valid";
  }
  return [r.contextWindow.trim() && `${r.contextWindow.trim()} context`, r.maxTokens.trim() && `${r.maxTokens.trim()} output`, r.vision && (r.vision === "yes" ? "images" : "no images"), price]
    .filter(Boolean)
    .join(" · ");
};

export function ModelsPage(props: { app: App; ws: string }) {
  const [services, setServices] = createSignal<ModelService[]>();
  const [failed, setFailed] = createSignal<string>();
  /** 展开编辑的那个服务的 id；"new" 是在加的 */
  const [open, setOpen] = createSignal<string>();
  const load = () =>
    props.app.modelServices(props.ws).then(
      (s) => {
        setFailed(undefined);
        setServices(s);
      },
      (e: unknown) => setFailed(e instanceof Error ? e.message : String(e)),
    );
  onMount(load);
  const done = () => {
    setOpen(undefined);
    void load();
  };
  const w = () => props.app.state.workspaces[props.ws];

  return (
    <>
      <section class="set-section">
        <div class="set-row">
          <div class="set-row-text">
            <div class="set-row-title">Model in use</div>
            <div class="set-row-hint">New requests in every folder use this model.</div>
          </div>
          <ModelPicker app={props.app} ws={props.ws} down />
        </div>
      </section>
      <section class="set-section">
        <div class="set-head">
          <div>
            <div class="set-title">Model providers</div>
            <div class="set-row-hint" title={w()?.info?.home}>
              Saved in the jade home folder (models.json and .env), shared by every folder.
            </div>
          </div>
          <Show when={open() !== "new"}>
            <button class="primary small" onClick={() => setOpen("new")}>
              <I.new size={14} /> Add provider
            </button>
          </Show>
        </div>
        <Show when={failed()}>
          <p class="t-error">
            {failed()}{" "}
            <button class="link" onClick={() => void load()}>
              Retry
            </button>
          </p>
        </Show>
        <Show
          when={services()}
          fallback={
            <Show when={!failed()}>
              <div class="t-dim set-loading">
                <I.busy spin /> Loading
              </div>
            </Show>
          }
        >
          {(list) => (
            <>
              <Show when={open() === "new"}>
                <ServiceEditor app={props.app} ws={props.ws} done={done} cancel={() => setOpen(undefined)} />
              </Show>
              <Show
                when={list().length > 0}
                fallback={
                  <Show when={open() !== "new"}>
                    <div class="set-empty">
                      <I.model size={20} />
                      <div>No model providers yet</div>
                      <div class="set-row-hint">Add one with its address and API key to start using jade.</div>
                    </div>
                  </Show>
                }
              >
                <div class="list-card">
                  <For each={list()}>
                    {(s) => (
                      <Show
                        when={open() === s.id}
                        fallback={
                          <button class="provider-row" onClick={() => setOpen(s.id)}>
                            <span class={`key-dot ${s.hasKey ? "ok" : "missing"}`} title={s.hasKey ? "API key saved" : "No API key"} />
                            <span class="provider-text">
                              <span class="provider-name">{s.label}</span>
                              <span class="provider-meta">
                                {[kindLabel(s.kind), hostOf(s.baseURL), `${s.models.length} model${s.models.length === 1 ? "" : "s"}`].filter(Boolean).join(" · ")}
                              </span>
                            </span>
                            <Show when={s.current}>
                              <span class="tag">In use</span>
                            </Show>
                            <I.collapsed size={14} class="chev" />
                          </button>
                        }
                      >
                        <ServiceEditor app={props.app} ws={props.ws} service={s} done={done} cancel={() => setOpen(undefined)} />
                      </Show>
                    )}
                  </For>
                </div>
              </Show>
            </>
          )}
        </Show>
      </section>
    </>
  );
}

const VISION: { key: Row["vision"]; label: string; hint: string }[] = [
  { key: "", label: "Default", hint: "What jade knows about this model" },
  { key: "yes", label: "Can see images", hint: "Images are sent to the model" },
  { key: "no", label: "Text only", hint: "Messages with images are refused" },
];

/** 能不能看图：和别处一样的弹出菜单，不用系统的下拉框 */
function VisionMenu(props: { value: Row["vision"]; set: (v: Row["vision"]) => void }) {
  const current = () => VISION.find((v) => v.key === props.value)!;
  return (
    <Menu
      class="select-menu"
      align="right"
      title="Can the model see images"
      button={
        <>
          <span class="label">{current().label}</span>
          <I.menu size={13} />
        </>
      }
    >
      {(close) => (
        <div class="menu-list">
          <For each={VISION}>
            {(v) => (
              <button
                class={`menu-item ${v.key === props.value ? "on" : ""}`}
                onClick={() => {
                  close();
                  props.set(v.key);
                }}
              >
                <span class="check">
                  <Show when={v.key === props.value}>
                    <I.done />
                  </Show>
                </span>
                <span class="menu-text">
                  <span>{v.label}</span>
                  <span class="hint">{v.hint}</span>
                </span>
              </button>
            )}
          </For>
        </div>
      )}
    </Menu>
  );
}

/** 地址的主机名；不是网址时原样 */
const hostOf = (url: string | undefined) => {
  if (!url) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** 一个服务的编辑卡片：Apply 保存（出错时留在卡片上），Cancel 收起；保存过的、不在用的可以删 */
function ServiceEditor(props: { app: App; ws: string; service?: ModelService; done: () => void; cancel: () => void }) {
  const s = props.service;
  const [name, setName] = createSignal(s?.name ?? "");
  const [kind, setKind] = createSignal<ServiceKind>(s?.kind ?? "openai-compat");
  const [url, setUrl] = createSignal(s?.baseURL ?? "");
  /** undefined：密钥不变 */
  const [key, setKey] = createSignal<string>();
  const [rows, setRows] = createSignal<Row[]>(
    s?.models.map((m) => ({
      name: m.name,
      contextWindow: m.contextWindow ?? "",
      maxTokens: m.maxTokens ?? "",
      vision: m.vision === undefined ? "" : m.vision ? "yes" : "no",
      price: priceDraft(m.price),
      ...(m.price ? { saved: m.price } : {}),
    })) ?? [blankRow()],
  );
  const [error, setError] = createSignal<string>();
  const [busy, setBusy] = createSignal<"save" | "fetch" | "delete">();
  const [confirmDelete, setConfirmDelete] = createSignal(false);
  /** 取到的模型列表和勾选；勾选一开始是已经有的 */
  const [fetched, setFetched] = createSignal<{ models: string[]; checked: Set<string>; query: string }>();

  const service = (): Omit<ServiceEdit, "models"> => ({
    ...(s ? { id: s.id } : {}),
    ...(name().trim() ? { name: name().trim() } : {}),
    kind: kind(),
    ...(url().trim() ? { baseURL: url().trim() } : {}),
    ...(key() !== undefined ? { apiKey: key() } : {}),
  });
  const setRow = (i: number, patch: Partial<Row>) => setRows(rows().map((r, j) => (j === i ? { ...r, ...patch } : r)));

  const save = async () => {
    setBusy("save");
    setError(undefined);
    let models: ServiceEdit["models"];
    try {
      models = rows()
        .filter((r) => r.name.trim())
        .map((r) => {
          // 单价：填了就给；没填、打开时有的给 null（删掉）
          let price: ModelPrice | undefined;
          try {
            price = priceFromDraft(r.price);
          } catch (e) {
            throw new Error(`${r.name.trim()}: ${e instanceof Error ? e.message : String(e)}`);
          }
          return {
            name: r.name.trim(),
            ...(r.contextWindow.trim() ? { contextWindow: r.contextWindow.trim() } : {}),
            ...(r.maxTokens.trim() ? { maxTokens: r.maxTokens.trim() } : {}),
            ...(r.vision ? { vision: r.vision === "yes" } : {}),
            ...(price ? { price } : r.saved ? { price: null } : {}),
          };
        });
    } catch (e) {
      setBusy(undefined);
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    const r = await props.app.saveService(props.ws, { ...service(), models });
    setBusy(undefined);
    if ("error" in r) setError(r.error);
    else props.done();
  };
  const remove = async () => {
    if (!s) return;
    setBusy("delete");
    const failed = await props.app.forgetService(props.ws, s.id);
    setBusy(undefined);
    setConfirmDelete(false);
    if (failed) setError(failed);
    else props.done();
  };
  const fetchList = async () => {
    setBusy("fetch");
    setError(undefined);
    const r = await props.app.fetchModelList(props.ws, service());
    setBusy(undefined);
    if ("error" in r) return setError(r.error);
    setFetched({ models: r.models, checked: new Set(rows().map((x) => x.name.trim()).filter((n) => r.models.includes(n))), query: "" });
  };
  /** 勾选的换进模型列表：取消勾选的去掉，新勾的加在后面，列表里没有的（自己填的）留着 */
  const applyFetched = () => {
    const f = fetched();
    if (!f) return;
    const kept = rows().filter((r) => r.name.trim() && (!f.models.includes(r.name.trim()) || f.checked.has(r.name.trim())));
    const have = new Set(kept.map((r) => r.name.trim()));
    const added = f.models.filter((m) => f.checked.has(m) && !have.has(m)).map((m) => ({ ...blankRow(), name: m }));
    setRows([...kept, ...added]);
    setFetched(undefined);
  };
  const shownFetched = createMemo(() => {
    const f = fetched();
    if (!f) return [];
    const q = f.query.trim().toLowerCase();
    return q ? f.models.filter((m) => m.toLowerCase().includes(q)) : f.models;
  });
  const toggle = (m: string, on: boolean) => {
    const f = fetched()!;
    const checked = new Set(f.checked);
    if (on) checked.add(m);
    else checked.delete(m);
    setFetched({ ...f, checked });
  };

  return (
    <div class="provider-card">
      <div class="provider-card-head">
        <span class="provider-name">{s ? s.label : "New model provider"}</span>
        <Show when={s?.current}>
          <span class="tag">In use</span>
        </Show>
        <span class="spacer" />
        <button class="icon-button" title="Close" onClick={props.cancel}>
          <I.close />
        </button>
      </div>
      <div class="form-grid">
        <label class="form-field">
          <span class="form-label">Name</span>
          <input value={name()} placeholder="optional, e.g. DeepSeek" onInput={(e) => setName(e.currentTarget.value)} />
        </label>
        <div class="form-field">
          <span class="form-label">Protocol</span>
          <div class="segmented fill">
            <For each={KINDS}>
              {(k) => (
                <button class={kind() === k.key ? "on" : ""} onClick={() => setKind(k.key)}>
                  {k.label}
                </button>
              )}
            </For>
          </div>
        </div>
        <label class="form-field wide">
          <span class="form-label">Base URL</span>
          <input value={url()} placeholder={KINDS.find((k) => k.key === kind())!.url} spellcheck={false} onInput={(e) => setUrl(e.currentTarget.value)} />
        </label>
        <div class="form-field wide">
          <span class="form-label">
            API key
            <Show when={s?.hasKey && key() === undefined}>
              <span class="key-saved">
                <span class="key-dot ok" /> saved
              </span>
            </Show>
          </span>
          <div class="key-field">
            <input
              type="password"
              value={key() ?? ""}
              placeholder={key() === "" ? "will be removed when you apply" : s?.hasKey ? "type a new key to replace it" : kind() === "openai-compat" ? "leave empty if the service needs none" : ""}
              autocomplete="off"
              spellcheck={false}
              onInput={(e) => setKey(e.currentTarget.value || undefined)}
            />
            <Show when={s?.hasKey && key() === undefined}>
              <button class="link danger" onClick={() => setKey("")}>
                Remove
              </button>
            </Show>
            <Show when={key() === ""}>
              <button class="link" onClick={() => setKey(undefined)}>
                Keep
              </button>
            </Show>
          </div>
        </div>
      </div>

      <div class="model-section">
        <span class="form-label">Models</span>
        <div class="model-list">
          <Index each={rows()} fallback={<div class="model-empty">No models yet. Add one by its ID, or fetch the provider's list.</div>}>
            {(r, i) => (
              <div class={`model-entry ${r().more ? "open" : ""}`}>
                <div class="model-line">
                  <input class="mono" value={r().name} placeholder="model id, e.g. deepseek-chat" spellcheck={false} onInput={(e) => setRow(i, { name: e.currentTarget.value })} />
                  <Show when={!r().more && rowSummary(r())}>
                    <span class="model-summary">{rowSummary(r())}</span>
                  </Show>
                  <button class={`icon-button ${r().more ? "on" : ""}`} title="Context window, output limit, images and price" onClick={() => setRow(i, { more: !r().more })}>
                    <I.settings size={14} />
                  </button>
                  <button class="icon-button danger-hover" title="Remove this model" onClick={() => setRows(rows().filter((_, j) => j !== i))}>
                    <I.remove size={14} />
                  </button>
                </div>
                <Show when={r().more}>
                  <div class="model-more">
                    <label class="form-field">
                      <span class="model-more-label">Context window</span>
                      <input value={r().contextWindow} placeholder="default, e.g. 128K" onInput={(e) => setRow(i, { contextWindow: e.currentTarget.value })} />
                    </label>
                    <label class="form-field">
                      <span class="model-more-label">Output limit</span>
                      <input value={r().maxTokens} placeholder="default, e.g. 32K" onInput={(e) => setRow(i, { maxTokens: e.currentTarget.value })} />
                    </label>
                    <div class="form-field">
                      <span class="model-more-label">Images</span>
                      <VisionMenu value={r().vision} set={(vision) => setRow(i, { vision })} />
                    </div>
                    <PriceEditor draft={r().price} set={(price) => setRow(i, { price })} />
                  </div>
                </Show>
              </div>
            )}
          </Index>
        </div>
        <div class="model-actions">
          <button class="small" onClick={() => setRows([...rows(), blankRow()])}>
            <I.new size={13} /> Add a model
          </button>
          <button class="small" disabled={!!busy()} onClick={() => void fetchList()}>
            <Show when={busy() === "fetch"} fallback={<I.download size={13} />}>
              <I.busy spin size={13} />
            </Show>
            Fetch available models
          </button>
        </div>
        <Show when={fetched()}>
          {(f) => (
            <div class="fetched">
              <div class="fetched-head">
                <I.search size={14} />
                <input value={f().query} placeholder={`Search ${f().models.length} models`} onInput={(e) => setFetched({ ...f(), query: e.currentTarget.value })} />
                <button class="link" onClick={() => setFetched({ ...f(), checked: new Set([...f().checked, ...shownFetched()]) })}>
                  Select all
                </button>
                <button class="link" onClick={() => setFetched({ ...f(), checked: new Set([...f().checked].filter((m) => !shownFetched().includes(m))) })}>
                  Deselect all
                </button>
              </div>
              <div class="fetched-list">
                <For each={shownFetched()} fallback={<div class="t-dim">No match</div>}>
                  {(m) => (
                    <label class="check-row mono">
                      <input type="checkbox" checked={f().checked.has(m)} onChange={(e) => toggle(m, e.currentTarget.checked)} />
                      {m}
                    </label>
                  )}
                </For>
              </div>
              <div class="fetched-foot">
                <span class="t-dim">{f().checked.size} selected</span>
                <span class="spacer" />
                <button class="small" onClick={() => setFetched(undefined)}>
                  Cancel
                </button>
                <button class="primary small" onClick={applyFetched}>
                  Update list
                </button>
              </div>
            </div>
          )}
        </Show>
      </div>

      <Show when={error()}>
        <div class="form-error">
          <I.error size={14} /> <span>{error()}</span>
        </div>
      </Show>
      <div class="provider-card-foot">
        <Show when={s && !s.current}>
          <Show
            when={confirmDelete()}
            fallback={
              <button class="link danger" disabled={!!busy()} onClick={() => setConfirmDelete(true)}>
                <I.remove size={14} /> Delete provider
              </button>
            }
          >
            <span class="t-dim">Delete {s!.label} and its API key?</span>
            <button class="danger small" disabled={!!busy()} onClick={() => void remove()}>
              Delete
            </button>
            <button class="small" onClick={() => setConfirmDelete(false)}>
              Keep
            </button>
          </Show>
        </Show>
        <span class="spacer" />
        <button onClick={props.cancel}>Cancel</button>
        <button class="primary" disabled={!!busy()} onClick={() => void save()}>
          <Show when={busy() === "save"}>
            <I.busy spin size={13} />{" "}
          </Show>
          Apply
        </button>
      </div>
    </div>
  );
}
