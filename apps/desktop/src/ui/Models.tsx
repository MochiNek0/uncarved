// 设置里的"模型"页（照 deepseek-harness 的 Settings → Models）：保存过的服务一行一个，点开在原地改；
// 名字、协议、地址、密钥、模型（上下文窗口、输出上限、能不能看图），"取可用的模型"问服务要列表勾选。
// 服务和密钥记在 $JADE_HOME（models.json、.env），所有文件夹共用；经现在这个文件夹的 jade 改（desktop.md 5.3）

import { createEffect, createMemo, createSignal, For, Index, on, onMount, Show } from "solid-js";
import type { App } from "../app.ts";
import { messages } from "../i18n.ts";
import type { ModelLimit, ModelPrice, ModelService, ServiceEdit, ServiceKind } from "../protocol.ts";
import { type PriceDraft, priceDraft, priceFromDraft, priceSummary } from "../price.ts";
import { PriceEditor } from "./Price.tsx";
import { I } from "./icons.tsx";
import { Menu } from "./Menu.tsx";
import { Toggle } from "./Settings.tsx";
import { ModelPicker } from "./Toolbar.tsx";

const m = messages(
  {
    openaiCompat: "OpenAI-compatible",
    emptyFor: (url: string) => `empty for ${url}`,
    priceInvalid: "price not valid",
    context: (n: string) => `${n} context`,
    output: (n: string) => `${n} output`,
    images: "images",
    noImages: "no images",
    modelInUse: "Model in use",
    modelInUseHint: "New requests in every folder use this model.",
    providers: "Model providers",
    providersHint: "Saved in the jade home folder (models.json and .env), shared by every folder.",
    addProvider: "Add provider",
    retry: "Retry",
    loading: "Loading",
    noProviders: "No model providers yet",
    noProvidersHint: "Add one with its address and API key to start using jade.",
    keySaved: "API key saved",
    noKey: "No API key",
    modelCount: (n: number) => `${n} model${n === 1 ? "" : "s"}`,
    inUse: "In use",
    visionDefault: "Default",
    visionDefaultHint: "What jade knows about this model",
    visionYes: "Can see images",
    visionYesHint: "Images are sent to the model",
    visionNo: "Text only",
    visionNoHint: "Messages with images are refused",
    visionTitle: "Can the model see images",
    newProvider: "New model provider",
    close: "Close",
    name: "Name",
    namePlaceholder: "optional, e.g. DeepSeek",
    protocol: "Protocol",
    baseURL: "Base URL",
    apiKey: "API key",
    saved: "saved",
    keyRemoved: "will be removed when you apply",
    keyReplace: "type a new key to replace it",
    keyNone: "leave empty if the service needs none",
    remove: "Remove",
    keep: "Keep",
    models: "Models",
    noModels: "No models yet. Add one by its ID, or fetch the provider's list.",
    modelId: "model id, e.g. deepseek-chat",
    moreTitle: "Context window, output limit, images and price",
    removeModel: "Remove this model",
    contextWindow: "Context window",
    contextPlaceholder: "default, e.g. 128K",
    outputLimit: "Output limit",
    outputPlaceholder: "default, e.g. 32K",
    imagesLabel: "Images",
    videoLabel: "Watches videos",
    videoHint: "Send video files to the model as they are (video_url). Turn it on only if the service accepts videos; otherwise jade sends frames taken with ffmpeg.",
    video: "videos",
    addModel: "Add a model",
    fetchModels: "Fetch available models",
    searchModels: (n: number) => `Search ${n} models`,
    selectAll: "Select all",
    deselectAll: "Deselect all",
    noMatch: "No match",
    selected: (n: number) => `${n} selected`,
    cancel: "Cancel",
    updateList: "Update list",
    deleteProvider: "Delete provider",
    deleteAsk: (label: string) => `Delete ${label} and its API key?`,
    delete: "Delete",
    apply: "Apply",
  },
  {
    openaiCompat: "OpenAI 兼容",
    emptyFor: (url) => `留空即 ${url}`,
    priceInvalid: "价格有误",
    context: (n) => `上下文 ${n}`,
    output: (n) => `输出 ${n}`,
    images: "能看图",
    noImages: "不看图",
    modelInUse: "在用的模型",
    modelInUseHint: "所有文件夹的新请求都用这个模型。",
    providers: "模型服务商",
    providersHint: "保存在 jade 主目录（models.json 和 .env），所有文件夹共用。",
    addProvider: "添加服务商",
    retry: "重试",
    loading: "加载中",
    noProviders: "还没有模型服务商",
    noProvidersHint: "填上地址和 API 密钥添加一个，就能开始用 jade。",
    keySaved: "已保存 API 密钥",
    noKey: "没有 API 密钥",
    modelCount: (n) => `${n} 个模型`,
    inUse: "在用",
    visionDefault: "默认",
    visionDefaultHint: "按 jade 对这个模型的了解",
    visionYes: "能看图",
    visionYesHint: "图片会发给模型",
    visionNo: "只看文字",
    visionNoHint: "带图片的消息会被拒绝",
    visionTitle: "模型能不能看图",
    newProvider: "新的模型服务商",
    close: "关闭",
    name: "名称",
    namePlaceholder: "可选，例如 DeepSeek",
    protocol: "协议",
    baseURL: "Base URL",
    apiKey: "API 密钥",
    saved: "已保存",
    keyRemoved: "应用后会删除",
    keyReplace: "输入新密钥替换",
    keyNone: "服务不需要密钥就留空",
    remove: "删除",
    keep: "保留",
    models: "模型",
    noModels: "还没有模型。按 ID 添加一个，或者取服务商的列表。",
    modelId: "模型 ID，例如 deepseek-chat",
    moreTitle: "上下文窗口、输出上限、图片和价格",
    removeModel: "删除这个模型",
    contextWindow: "上下文窗口",
    contextPlaceholder: "默认，例如 128K",
    outputLimit: "输出上限",
    outputPlaceholder: "默认，例如 32K",
    imagesLabel: "图片",
    videoLabel: "能看视频",
    videoHint: "把视频文件直接发给模型（video_url）。只在服务支持视频时打开；不打开时 jade 用 ffmpeg 抽帧发图片。",
    video: "能看视频",
    addModel: "添加模型",
    fetchModels: "获取可用的模型",
    searchModels: (n) => `搜索 ${n} 个模型`,
    selectAll: "全选",
    deselectAll: "全不选",
    noMatch: "没有匹配的",
    selected: (n) => `已选 ${n} 个`,
    cancel: "取消",
    updateList: "更新列表",
    deleteProvider: "删除服务商",
    deleteAsk: (label) => `删除 ${label} 和它的 API 密钥？`,
    delete: "删除",
    apply: "应用",
  },
);

const KINDS: { key: ServiceKind; label: () => string; url: () => string }[] = [
  { key: "openai-compat", label: () => m().openaiCompat, url: () => "https://example.com/v1" },
  { key: "anthropic", label: () => "Anthropic", url: () => m().emptyFor("https://api.anthropic.com") },
  { key: "openai", label: () => "OpenAI", url: () => m().emptyFor("https://api.openai.com/v1") },
];

const kindLabel = (k: ServiceKind) => KINDS.find((x) => x.key === k)?.label() ?? k;

/** 编辑中的一个模型；vision 用 "" 表示按服务的默认 */
interface Row {
  name: string;
  contextWindow: string;
  maxTokens: string;
  vision: "" | "yes" | "no";
  /** 直接发视频（只对 OpenAI 兼容服务） */
  video: boolean;
  /** 单价（编辑中的写法）；saved 是打开时保存过的，用来分清"没填"和"删掉" */
  price: PriceDraft;
  saved?: ModelPrice;
  /** 上下文窗口这些展开着 */
  more?: boolean;
}

const blankRow = (): Row => ({ name: "", contextWindow: "", maxTokens: "", vision: "", video: false, price: priceDraft(undefined) });

/** 填进输入框的 token 数：正好是整千、整百万时写成 128K、1M，否则原样（不四舍五入，填进去的就是服务说的） */
const tokenField = (n: number | undefined) => {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) return "";
  return n % 1_000_000 === 0 ? `${n / 1_000_000}M` : n % 1000 === 0 ? `${n / 1000}K` : String(n);
};

/** 取到的列表里服务写了的上下文窗口、输出上限，空着的格子用它们填上；自己填过的不动 */
const withLimit = (r: Row, limit: ModelLimit | undefined): Row => ({
  ...r,
  contextWindow: r.contextWindow.trim() || tokenField(limit?.contextWindow),
  maxTokens: r.maxTokens.trim() || tokenField(limit?.maxTokens),
});

/** 取到的列表里一个模型右边淡色的一句：服务写了的上下文窗口、输出上限 */
const limitSummary = (limit: ModelLimit | undefined) =>
  [tokenField(limit?.contextWindow) && m().context(tokenField(limit?.contextWindow)), tokenField(limit?.maxTokens) && m().output(tokenField(limit?.maxTokens))].filter(Boolean).join(" · ");

/** 收起时模型右边的一句：改过的那几项和单价 */
const rowSummary = (r: Row) => {
  let price = "";
  try {
    price = priceSummary(priceFromDraft(r.price));
  } catch {
    price = m().priceInvalid;
  }
  return [r.contextWindow.trim() && m().context(r.contextWindow.trim()), r.maxTokens.trim() && m().output(r.maxTokens.trim()), r.vision && (r.vision === "yes" ? m().images : m().noImages), r.video && m().video, price]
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
  // 上面换了模型（或别处换的）："在用"跟着变：每次换模型通知都换成新的 model 对象
  createEffect(on(() => w()?.model, () => void load(), { defer: true }));

  return (
    <>
      <section class="set-section">
        <div class="set-row">
          <div class="set-row-text">
            <div class="set-row-title">{m().modelInUse}</div>
            <div class="set-row-hint">{m().modelInUseHint}</div>
          </div>
          <ModelPicker app={props.app} ws={props.ws} down />
        </div>
      </section>
      <section class="set-section">
        <div class="set-head">
          <div>
            <div class="set-title">{m().providers}</div>
            <div class="set-row-hint" title={w()?.info?.home}>
              {m().providersHint}
            </div>
          </div>
          <Show when={open() !== "new"}>
            <button class="primary small" onClick={() => setOpen("new")}>
              <I.new size={14} /> {m().addProvider}
            </button>
          </Show>
        </div>
        <Show when={failed()}>
          <p class="t-error">
            {failed()}{" "}
            <button class="link" onClick={() => void load()}>
              {m().retry}
            </button>
          </p>
        </Show>
        <Show
          when={services()}
          fallback={
            <Show when={!failed()}>
              <div class="t-dim set-loading">
                <I.busy spin /> {m().loading}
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
                      <div>{m().noProviders}</div>
                      <div class="set-row-hint">{m().noProvidersHint}</div>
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
                            <span class={`key-dot ${s.hasKey ? "ok" : "missing"}`} title={s.hasKey ? m().keySaved : m().noKey} />
                            <span class="provider-text">
                              <span class="provider-name">{s.label}</span>
                              <span class="provider-meta">
                                {[kindLabel(s.kind), hostOf(s.baseURL), m().modelCount(s.models.length)].filter(Boolean).join(" · ")}
                              </span>
                            </span>
                            <Show when={s.current}>
                              <span class="tag">{m().inUse}</span>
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

const VISION: { key: Row["vision"]; label: () => string; hint: () => string }[] = [
  { key: "", label: () => m().visionDefault, hint: () => m().visionDefaultHint },
  { key: "yes", label: () => m().visionYes, hint: () => m().visionYesHint },
  { key: "no", label: () => m().visionNo, hint: () => m().visionNoHint },
];

/** 能不能看图：和别处一样的弹出菜单，不用系统的下拉框 */
function VisionMenu(props: { value: Row["vision"]; set: (v: Row["vision"]) => void }) {
  const current = () => VISION.find((v) => v.key === props.value)!;
  return (
    <Menu
      class="select-menu"
      align="right"
      title={m().visionTitle}
      button={
        <>
          <span class="label">{current().label()}</span>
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
                  <span>{v.label()}</span>
                  <span class="hint">{v.hint()}</span>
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
    s?.models.map((x) => ({
      name: x.name,
      contextWindow: x.contextWindow ?? "",
      maxTokens: x.maxTokens ?? "",
      vision: x.vision === undefined ? "" : x.vision ? "yes" : "no",
      video: x.video === true,
      price: priceDraft(x.price),
      ...(x.price ? { saved: x.price } : {}),
    })) ?? [blankRow()],
  );
  const [error, setError] = createSignal<string>();
  const [busy, setBusy] = createSignal<"save" | "fetch" | "delete">();
  const [confirmDelete, setConfirmDelete] = createSignal(false);
  /** 取到的模型列表和勾选；勾选一开始是已经有的。limits 是服务在列表里写了的上下文窗口、输出上限 */
  const [fetched, setFetched] = createSignal<{ models: string[]; limits: Record<string, ModelLimit>; checked: Set<string>; query: string }>();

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
            // 只有 OpenAI 兼容服务能直接发视频
            video: kind() === "openai-compat" && r.video,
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
    setFetched({ models: r.models, limits: r.limits, checked: new Set(rows().map((x) => x.name.trim()).filter((n) => r.models.includes(n))), query: "" });
  };
  /**
   * 勾选的换进模型列表：取消勾选的去掉，新勾的加在后面，列表里没有的（自己填的）留着。
   * 服务在列表里写了上下文窗口、输出上限的，新加的和留着的里空着的格子照它填上（Apply 之前都看得见、能改）
   */
  const applyFetched = () => {
    const f = fetched();
    if (!f) return;
    const kept = rows()
      .filter((r) => r.name.trim() && (!f.models.includes(r.name.trim()) || f.checked.has(r.name.trim())))
      .map((r) => withLimit(r, f.limits[r.name.trim()]));
    const have = new Set(kept.map((r) => r.name.trim()));
    const added = f.models.filter((x) => f.checked.has(x) && !have.has(x)).map((x) => withLimit({ ...blankRow(), name: x }, f.limits[x]));
    setRows([...kept, ...added]);
    setFetched(undefined);
  };
  const shownFetched = createMemo(() => {
    const f = fetched();
    if (!f) return [];
    const q = f.query.trim().toLowerCase();
    return q ? f.models.filter((x) => x.toLowerCase().includes(q)) : f.models;
  });
  const toggle = (id: string, on: boolean) => {
    const f = fetched()!;
    const checked = new Set(f.checked);
    if (on) checked.add(id);
    else checked.delete(id);
    setFetched({ ...f, checked });
  };

  return (
    <div class="provider-card">
      <div class="provider-card-head">
        <span class="provider-name">{s ? s.label : m().newProvider}</span>
        <Show when={s?.current}>
          <span class="tag">{m().inUse}</span>
        </Show>
        <span class="spacer" />
        <button class="icon-button" title={m().close} onClick={props.cancel}>
          <I.close />
        </button>
      </div>
      <div class="form-grid">
        <label class="form-field">
          <span class="form-label">{m().name}</span>
          <input value={name()} placeholder={m().namePlaceholder} onInput={(e) => setName(e.currentTarget.value)} />
        </label>
        <div class="form-field">
          <span class="form-label">{m().protocol}</span>
          <div class="segmented fill">
            <For each={KINDS}>
              {(k) => (
                <button class={kind() === k.key ? "on" : ""} onClick={() => setKind(k.key)}>
                  {k.label()}
                </button>
              )}
            </For>
          </div>
        </div>
        <label class="form-field wide">
          <span class="form-label">{m().baseURL}</span>
          <input value={url()} placeholder={KINDS.find((k) => k.key === kind())!.url()} spellcheck={false} onInput={(e) => setUrl(e.currentTarget.value)} />
        </label>
        <div class="form-field wide">
          <span class="form-label">
            {m().apiKey}
            <Show when={s?.hasKey && key() === undefined}>
              <span class="key-saved">
                <span class="key-dot ok" /> {m().saved}
              </span>
            </Show>
          </span>
          <div class="key-field">
            <input
              type="password"
              value={key() ?? ""}
              placeholder={key() === "" ? m().keyRemoved : s?.hasKey ? m().keyReplace : kind() === "openai-compat" ? m().keyNone : ""}
              autocomplete="off"
              spellcheck={false}
              onInput={(e) => setKey(e.currentTarget.value || undefined)}
            />
            <Show when={s?.hasKey && key() === undefined}>
              <button class="link danger" onClick={() => setKey("")}>
                {m().remove}
              </button>
            </Show>
            <Show when={key() === ""}>
              <button class="link" onClick={() => setKey(undefined)}>
                {m().keep}
              </button>
            </Show>
          </div>
        </div>
      </div>

      <div class="model-section">
        <span class="form-label">{m().models}</span>
        <div class="model-list">
          <Index each={rows()} fallback={<div class="model-empty">{m().noModels}</div>}>
            {(r, i) => (
              <div class={`model-entry ${r().more ? "open" : ""}`}>
                <div class="model-line">
                  <input class="mono" value={r().name} placeholder={m().modelId} spellcheck={false} onInput={(e) => setRow(i, { name: e.currentTarget.value })} />
                  <Show when={!r().more && rowSummary(r())}>
                    <span class="model-summary">{rowSummary(r())}</span>
                  </Show>
                  <button class={`icon-button ${r().more ? "on" : ""}`} title={m().moreTitle} onClick={() => setRow(i, { more: !r().more })}>
                    <I.settings size={14} />
                  </button>
                  <button class="icon-button danger-hover" title={m().removeModel} onClick={() => setRows(rows().filter((_, j) => j !== i))}>
                    <I.remove size={14} />
                  </button>
                </div>
                <Show when={r().more}>
                  <div class="model-more">
                    <label class="form-field">
                      <span class="model-more-label">{m().contextWindow}</span>
                      <input value={r().contextWindow} placeholder={m().contextPlaceholder} onInput={(e) => setRow(i, { contextWindow: e.currentTarget.value })} />
                    </label>
                    <label class="form-field">
                      <span class="model-more-label">{m().outputLimit}</span>
                      <input value={r().maxTokens} placeholder={m().outputPlaceholder} onInput={(e) => setRow(i, { maxTokens: e.currentTarget.value })} />
                    </label>
                    <div class="form-field">
                      <span class="model-more-label">{m().imagesLabel}</span>
                      <VisionMenu value={r().vision} set={(vision) => setRow(i, { vision })} />
                    </div>
                    <Show when={kind() === "openai-compat"}>
                      <div class="form-field" title={m().videoHint}>
                        <span class="model-more-label">{m().videoLabel}</span>
                        <Toggle checked={r().video} label={m().videoLabel} onChange={(video) => setRow(i, { video })} />
                      </div>
                    </Show>
                    <PriceEditor draft={r().price} set={(price) => setRow(i, { price })} />
                  </div>
                </Show>
              </div>
            )}
          </Index>
        </div>
        <div class="model-actions">
          <button class="small" onClick={() => setRows([...rows(), blankRow()])}>
            <I.new size={13} /> {m().addModel}
          </button>
          <button class="small" disabled={!!busy()} onClick={() => void fetchList()}>
            <Show when={busy() === "fetch"} fallback={<I.download size={13} />}>
              <I.busy spin size={13} />
            </Show>
            {m().fetchModels}
          </button>
        </div>
        <Show when={fetched()}>
          {(f) => (
            <div class="fetched">
              <div class="fetched-head">
                <I.search size={14} />
                <input value={f().query} placeholder={m().searchModels(f().models.length)} onInput={(e) => setFetched({ ...f(), query: e.currentTarget.value })} />
                <button class="link" onClick={() => setFetched({ ...f(), checked: new Set([...f().checked, ...shownFetched()]) })}>
                  {m().selectAll}
                </button>
                <button class="link" onClick={() => setFetched({ ...f(), checked: new Set([...f().checked].filter((x) => !shownFetched().includes(x))) })}>
                  {m().deselectAll}
                </button>
              </div>
              <div class="fetched-list">
                <For each={shownFetched()} fallback={<div class="t-dim">{m().noMatch}</div>}>
                  {(id) => (
                    <label class="check-row mono">
                      <input type="checkbox" checked={f().checked.has(id)} onChange={(e) => toggle(id, e.currentTarget.checked)} />
                      {id}
                      <Show when={limitSummary(f().limits[id])}>
                        <span class="fetched-limit">{limitSummary(f().limits[id])}</span>
                      </Show>
                    </label>
                  )}
                </For>
              </div>
              <div class="fetched-foot">
                <span class="t-dim">{m().selected(f().checked.size)}</span>
                <span class="spacer" />
                <button class="small" onClick={() => setFetched(undefined)}>
                  {m().cancel}
                </button>
                <button class="primary small" onClick={applyFetched}>
                  {m().updateList}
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
                <I.remove size={14} /> {m().deleteProvider}
              </button>
            }
          >
            <span class="t-dim">{m().deleteAsk(s!.label)}</span>
            <button class="danger small" disabled={!!busy()} onClick={() => void remove()}>
              {m().delete}
            </button>
            <button class="small" onClick={() => setConfirmDelete(false)}>
              {m().keep}
            </button>
          </Show>
        </Show>
        <span class="spacer" />
        <button onClick={props.cancel}>{m().cancel}</button>
        <button class="primary" disabled={!!busy()} onClick={() => void save()}>
          <Show when={busy() === "save"}>
            <I.busy spin size={13} />{" "}
          </Show>
          {m().apply}
        </button>
      </div>
    </div>
  );
}
