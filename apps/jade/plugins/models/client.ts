// jade/models 的浏览器一半（docs/design/web.md 第 6、9 节）：
// 经 web.page 登记设置里的"模型"页，经 ctx.call("models@1", …) 切换默认模型、管理模型服务商与单价；
// 经 web.composer 登记输入框下面的模型选择器（picker.ts）。
// 停用 jade/models 时这一页自然不存在。

import type { WebAPI, WebContext } from "@uncarved/jade-api/web";
import { type Currency, daysOfWeek, offPeak, type PriceDraft, priceDraft, priceFromDraft, priceShort, priceSummary, type RuleDraft, SYMBOL } from "./price-draft.ts";
import { modelsError } from "./zh.ts";
import { renderModelPicker as renderComposerPicker } from "./picker.ts";
import type { FetchedModel, ModelOptions, ModelPrice, ModelService, ModelServiceEdit } from "./types.ts";

type ServiceKind = ModelService["kind"];
interface ModelLimit {
  contextWindow?: number;
  maxTokens?: number;
}
interface Row {
  name: string;
  contextWindow: string;
  maxTokens: string;
  vision: "" | "yes" | "no";
  video: boolean;
  price: PriceDraft;
  saved?: ModelPrice;
  more?: boolean;
}

const EN = {
  title: "Models",
  openaiCompat: "OpenAI-compatible",
  emptyFor: (url: string) => `empty for ${url}`,
  priceInvalid: "price not valid",
  context: (n: string) => `${n} context`,
  output: (n: string) => `${n} output`,
  images: "images",
  noImages: "no images",
  modelInUse: "Model in use",
  modelInUseHint: "New requests in every folder use this model.",
  model: "Model",
  noModel: "No model",
  none: "None",
  default: "default",
  defaultEffort: "Default",
  serviceDefault: "service default",
  effort: "Reasoning effort",
  perMillionHint: (summary: string) => `Per million tokens: ${summary}`,
  providers: "Model providers",
  providersHint: "Saved in the jade home folder (models.json, with the API keys in .credentials.json), shared by every folder.",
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
  id: "ID",
  idPlaceholder: "required, e.g. deepseek",
  idHint: (key: string) => `Cannot be changed later. The API key is saved as ${key}`,
  savedAs: (key: string) => `Saved as ${key}`,
  idRules: "Letters, digits and hyphens; cannot be changed later",
  idRequired: "Give the provider an ID, for example deepseek",
  idInvalid: "The ID can only have letters, digits and single hyphens, for example my-service",
  idTaken: (id: string) => `The ID ${id} is already used by another provider`,
  name: "Display name",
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
  noModelsShort: "No models yet.",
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
  searchModels: (n?: number) => (n === undefined ? "Search models" : `Search ${n} models`),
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
  // PriceEditor
  input: "Input",
  outputLabel: "Output",
  cacheRead: "Cache read",
  cacheWrite: "Cache write",
  perMillion: "Price per million tokens",
  sameAsInput: "same as input",
  rulesHint: "Time-based prices: the first that matches the time of a request applies, otherwise the price above.",
  days: "Days (none: every day)",
  removeRule: "Remove this time-based price",
  times: "Times",
  timesPlaceholder: "all day, or e.g. 00:30-08:30",
  timeZone: "Time zone",
  thisComputer: "this computer's",
  share: "Share of the price",
  ownPrices: "Own prices",
  addRule: "Add a time-based price",
};

const ZH: typeof EN = {
  title: "模型",
  openaiCompat: "OpenAI 兼容",
  emptyFor: (url) => `留空即 ${url}`,
  priceInvalid: "价格有误",
  context: (n) => `上下文 ${n}`,
  output: (n) => `输出 ${n}`,
  images: "能看图",
  noImages: "不看图",
  modelInUse: "在用的模型",
  modelInUseHint: "所有文件夹的新请求都用这个模型。",
  model: "模型",
  noModel: "没有模型",
  none: "无",
  default: "默认",
  defaultEffort: "默认",
  serviceDefault: "服务商默认",
  effort: "思考力度",
  perMillionHint: (summary) => `每百万 token：${summary}`,
  providers: "模型服务商",
  providersHint: "保存在 jade 主目录（models.json，密钥在 .credentials.json），所有文件夹共用。",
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
  id: "ID",
  idPlaceholder: "必填，例如 deepseek",
  idHint: (key) => `保存后不能更改。API 密钥存成 ${key}`,
  savedAs: (key) => `存成 ${key}`,
  idRules: "字母、数字和连字符，保存后不能更改",
  idRequired: "请填写服务商的 ID，例如 deepseek",
  idInvalid: "ID 只能有字母、数字和单个连字符，例如 my-service",
  idTaken: (id) => `ID ${id} 已经被别的服务商用了`,
  name: "显示名称",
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
  noModelsShort: "还没有模型。",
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
  searchModels: (n) => (n === undefined ? "搜索模型" : `搜索 ${n} 个模型`),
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
  input: "输入",
  outputLabel: "输出",
  cacheRead: "缓存读取",
  cacheWrite: "缓存写入",
  perMillion: "每百万 token 的价格",
  sameAsInput: "同输入",
  rulesHint: "按时间的价格：按请求的时间用第一条符合的，都不符合时用上面的价格。",
  days: "星期（不选：每天）",
  removeRule: "删除这条按时间的价格",
  times: "时段",
  timesPlaceholder: "整天，或例如 00:30-08:30",
  timeZone: "时区",
  thisComputer: "本机时区",
  share: "按价格的百分比",
  ownPrices: "单独定价",
  addRule: "添加按时间的价格",
};

const msg = (loc: string) => (loc === "zh" ? ZH : EN);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** jade 报的错，按界面语言显示 */
const errText = (locale: string, e: unknown) => modelsError(locale, errMsg(e));

const KINDS: { key: ServiceKind; label: (m: typeof EN) => string; url: (m: typeof EN) => string }[] = [
  { key: "openai-compat", label: (m) => m.openaiCompat, url: () => "https://example.com/v1" },
  { key: "anthropic", label: () => "Anthropic", url: (m) => m.emptyFor("https://api.anthropic.com") },
  { key: "openai", label: () => "OpenAI", url: (m) => m.emptyFor("https://api.openai.com/v1") },
];

const kindLabel = (k: ServiceKind, m: typeof EN) => KINDS.find((x) => x.key === k)?.label(m) ?? k;

const blankRow = (): Row => ({ name: "", contextWindow: "", maxTokens: "", vision: "", video: false, price: priceDraft(undefined) });

const tokenField = (n: number | undefined) => {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) return "";
  return n % 1_000_000 === 0 ? `${n / 1_000_000}M` : n % 1000 === 0 ? `${n / 1000}K` : String(n);
};

const withLimit = (r: Row, limit: ModelLimit | undefined): Row => ({
  ...r,
  contextWindow: r.contextWindow.trim() || tokenField(limit?.contextWindow),
  maxTokens: r.maxTokens.trim() || tokenField(limit?.maxTokens),
});

const limitSummary = (limit: ModelLimit | undefined, m: typeof EN) =>
  [tokenField(limit?.contextWindow) && m.context(tokenField(limit?.contextWindow)), tokenField(limit?.maxTokens) && m.output(tokenField(limit?.maxTokens))].filter(Boolean).join(" · ");

const rowSummary = (r: Row, loc: string, kind: ServiceKind) => {
  const m = msg(loc);
  let price = "";
  try {
    price = priceSummary(priceFromDraft(r.price, loc), loc);
  } catch {
    price = m.priceInvalid;
  }
  return [
    r.contextWindow.trim() && m.context(r.contextWindow.trim()),
    r.maxTokens.trim() && m.output(r.maxTokens.trim()),
    r.vision && (r.vision === "yes" ? m.images : m.noImages),
    kind === "openai-compat" && r.video && m.video,
    price,
  ]
    .filter(Boolean)
    .join(" · ");
};

const hostOf = (url: string | undefined) => {
  if (!url) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

function rankModels<T extends { name: string }>(items: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  const score = (name: string) => {
    const lower = name.toLowerCase();
    if (lower.startsWith(q)) return 0;
    if (lower.includes(q)) return 1;
    let i = 0;
    for (const ch of lower) if (ch === q[i] && ++i === q.length) return 2;
    return 3;
  };
  return items
    .map((item, idx) => ({ item, idx, s: score(item.name) }))
    .filter((x) => x.s < 3)
    .sort((a, b) => a.s - b.s || a.idx - b.idx)
    .map((x) => x.item);
}

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: { className?: string; title?: string; text?: string; disabled?: boolean; type?: string; role?: string; ariaChecked?: string; ariaPressed?: string; ariaLabel?: string; ariaExpanded?: string; ariaHaspopup?: string },
  ...children: (Node | string | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs?.className) el.className = attrs.className;
  if (attrs?.title !== undefined) el.title = attrs.title;
  if (attrs?.text !== undefined) el.textContent = attrs.text;
  if (attrs?.disabled && "disabled" in el) (el as HTMLButtonElement).disabled = true;
  if (attrs?.type && "type" in el) (el as HTMLInputElement).type = attrs.type;
  if (attrs?.role) el.setAttribute("role", attrs.role);
  if (attrs?.ariaChecked !== undefined) el.setAttribute("aria-checked", attrs.ariaChecked);
  if (attrs?.ariaPressed !== undefined) el.setAttribute("aria-pressed", attrs.ariaPressed);
  if (attrs?.ariaLabel !== undefined) el.setAttribute("aria-label", attrs.ariaLabel);
  if (attrs?.ariaExpanded !== undefined) el.setAttribute("aria-expanded", attrs.ariaExpanded);
  if (attrs?.ariaHaspopup !== undefined) el.setAttribute("aria-haspopup", attrs.ariaHaspopup);
  for (const c of children) {
    if (!c) continue;
    el.append(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return el;
}

const RATE_KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const;

/** 弹出菜单小助手 */
function mountPopupMenu(
  wrap: HTMLElement,
  btn: HTMLButtonElement,
  side: "left" | "right",
  cleanups: (() => void)[],
  renderPop: (close: () => void) => HTMLElement,
  onEscape?: () => boolean,
  onClose?: () => void,
): () => void {
  let pop: HTMLElement | undefined;
  btn.setAttribute("aria-haspopup", "menu");
  btn.setAttribute("aria-expanded", "false");
  const close = () => {
    if (!pop) return;
    pop.remove();
    pop = undefined;
    btn.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", onOut);
    document.removeEventListener("keydown", onKey, true);
    onClose?.();
  };
  const onOut = (e: MouseEvent) => {
    if (!wrap.contains(e.target as Node)) close();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (onEscape && onEscape()) return;
      close();
    }
  };
  cleanups.push(close);
  btn.addEventListener("click", () => {
    if (pop) return close();
    pop = h("div", { className: `menu-pop ${side}` }, renderPop(close));
    wrap.append(pop);
    btn.setAttribute("aria-expanded", "true");
    // pointerdown：iOS 上点在不能点的地方没有 mousedown（同宿主的菜单）
    document.addEventListener("pointerdown", onOut);
    document.addEventListener("keydown", onKey, true);
  });
  return close;
}

/** 设置页顶上那个按钮上回写着什么 */
let lastTop = "";

/** 顶部"在用的模型"下拉选择器（和工具栏的模型选择器一样：模型 + 思考力度） */
function renderModelPicker(
  ctx: WebContext,
  getServices: () => ModelService[] | undefined,
  onChanged: () => void,
  cleanups: (() => void)[],
): { el: HTMLElement; refresh: () => void } {
  interface ModelRow {
    group: string;
    name: string;
    current?: boolean;
    efforts?: string[];
    effort?: string;
    defaultEffort?: string;
  }

  let options: ModelOptions | undefined;
  let failed: string | undefined;
  let pane: "root" | "model" | "effort" = "root";
  let query = "";
  let hi = 0;
  let pending: string | undefined;
  let disposed = false;

  const wrap = h("div", { className: "menu model-picker" });
  const labelEl = h("span", { className: "label" });
  const iconSlot = h("span");
  const btn = h("button", { className: "menu-button" }, labelEl, iconSlot);
  wrap.append(btn);

  let popContainer: HTMLElement | undefined;
  let closePop = () => {};
  let loadSeq = 0;

  const rows = (): ModelRow[] => (options?.groups ?? []).flatMap((g) => g.models.map((x) => ({ group: g.name, ...x })));
  const currentRow = () => rows().find((r) => r.current);
  const effortOf = (r: ModelRow | undefined) => (r?.efforts ? (r.effort ?? (r.defaultEffort ? `${r.defaultEffort}` : msg(ctx.locale).default)) : undefined);
  const rowKey = (r: ModelRow) => `${r.group}\u0000${r.name}`;

  const prices = (): Map<string, ModelPrice> =>
    new Map((getServices() ?? []).flatMap((s) => s.models.flatMap((x) => (x.price ? [[`${s.label}\u0000${x.name}`, x.price] as const] : []))));

  const updateButton = () => {
    const m = msg(ctx.locale);
    btn.title = m.model;
    const cur = options?.current;
    // 还没取到：先写上回的，不说"没有模型"
    if (!options && !failed) labelEl.textContent = lastTop || "…";
    else if (!cur) labelEl.textContent = m.noModel;
    else {
      const e = effortOf(currentRow());
      labelEl.textContent = lastTop = e ? `${cur} · ${e}` : cur;
    }
    iconSlot.textContent = "";
    iconSlot.append(pending ? ctx.icon("busy", { size: 13, spin: true }) : ctx.icon("menu", { size: 13 }));
  };

  const load = () => {
    const mine = ++loadSeq;
    failed = undefined;
    void ctx
      .call<ModelOptions>("models@1", "options")
      .then((o) => {
        if (disposed || mine !== loadSeq) return;
        options = o;
        updateButton();
        if (popContainer) drawPop();
      })
      .catch((e: unknown) => {
        if (disposed || mine !== loadSeq) return;
        failed = errText(ctx.locale, e);
        updateButton();
        if (popContainer) drawPop();
      });
  };

  const choose = async (r: ModelRow) => {
    if (pending) return;
    if (r.current) return closePop();
    pending = rowKey(r);
    updateButton();
    if (popContainer) drawPop();
    try {
      await ctx.call("models@1", "choose", [r.group, r.name]);
      if (disposed) return;
      pending = undefined;
      closePop();
      load();
      onChanged();
    } catch (e) {
      if (disposed) return;
      pending = undefined;
      ctx.toast(errText(ctx.locale, e), "error");
      updateButton();
      if (popContainer) drawPop();
    }
  };

  const chooseEffort = async (effort: string | undefined) => {
    const r = currentRow();
    if (!r || pending) return;
    if ((r.effort ?? undefined) === effort) return closePop();
    pending = `effort\u0000${effort ?? ""}`;
    updateButton();
    if (popContainer) drawPop();
    try {
      await ctx.call("models@1", "setEffort", effort === undefined ? [r.group, r.name] : [r.group, r.name, effort]);
      if (disposed) return;
      pending = undefined;
      closePop();
      load();
      onChanged();
    } catch (e) {
      if (disposed) return;
      pending = undefined;
      ctx.toast(errText(ctx.locale, e), "error");
      updateButton();
      if (popContainer) drawPop();
    }
  };

  const drawPop = () => {
    if (!popContainer) return;
    const m = msg(ctx.locale);
    // 模型那一层重画时（异步 load() 回来、订阅到变化）留着正在输入的搜索框：先取出来再清空容器，再原样放回去
    const existingInput = pane === "model" ? popContainer.querySelector<HTMLInputElement>(".menu-search input") : null;
    const keepFocus = existingInput !== null && document.activeElement === existingInput;
    const selStart = existingInput?.selectionStart ?? null;
    const selEnd = existingInput?.selectionEnd ?? null;
    popContainer.textContent = "";

    if (failed) {
      const retry = h("button", { className: "link", text: m.retry });
      retry.addEventListener("click", load);
      popContainer.append(h("div", { className: "menu-note t-error" }, `${failed} `, retry));
    }

    const checkIcon = (on: boolean, isBusy: boolean) =>
      h("span", { className: "check" }, isBusy ? ctx.icon("busy", { spin: true }) : on ? ctx.icon("done") : undefined);

    if (pane === "root") {
      const modelBtn = h(
        "button",
        { className: "menu-item drill" },
        h("span", { className: "menu-key", text: m.model }),
        h("span", { className: "menu-value", text: options?.current ?? m.none }),
        ctx.icon("collapsed", { size: 14 }),
      );
      modelBtn.addEventListener("click", () => {
        query = "";
        hi = 0;
        pane = "model";
        drawPop();
        popContainer?.querySelector<HTMLInputElement>("input")?.focus();
      });
      popContainer.append(modelBtn);

      const cur = currentRow();
      if (cur?.efforts) {
        const effBtn = h(
          "button",
          { className: "menu-item drill" },
          h("span", { className: "menu-key", text: m.effort }),
          h("span", { className: "menu-value", text: effortOf(cur) ?? "" }),
          ctx.icon("collapsed", { size: 14 }),
        );
        effBtn.addEventListener("click", () => {
          pane = "effort";
          drawPop();
        });
        popContainer.append(effBtn);
      }

      if (!options && !failed) {
        popContainer.append(h("div", { className: "menu-note t-dim" }, ctx.icon("busy", { spin: true }), ` ${m.loading}`));
      }
      return;
    }

    if (pane === "model") {

      if (options?.current) {
        const back = h("button", { className: "menu-item back" }, ctx.icon("left", { size: 14 }), " ", h("span", { text: m.model }));
        back.addEventListener("click", () => {
          pane = "root";
          drawPop();
        });
        popContainer.append(back);
      }

      const all = rows();
      const scroll = h("div", { className: "menu-scroll" });
      let flat: ModelRow[] = [];
      let itemBtns: HTMLButtonElement[] = [];
      const syncHi = (next: number) => {
        if (next === hi) return;
        if (all.length > 4) {
          itemBtns[hi]?.classList.remove("hi");
          itemBtns[next]?.classList.add("hi");
        }
        hi = next;
      };
      const drawScroll = () => {
        scroll.textContent = "";
        itemBtns = [];
        const list = rankModels(all, all.length > 4 ? query : "");
        const groups: { name: string; rows: ModelRow[] }[] = [];
        for (const r of all) if (!groups.some((g) => g.name === r.group)) groups.push({ name: r.group, rows: [] });
        for (const r of list) groups.find((g) => g.name === r.group)!.rows.push(r);
        const shown = groups.filter((g) => g.rows.length > 0);
        flat = shown.flatMap((g) => g.rows);
        if (hi >= flat.length) hi = 0;

        if (!options && !failed) {
          scroll.append(h("div", { className: "menu-note t-dim" }, ctx.icon("busy", { spin: true }), ` ${m.loading}`));
          return flat;
        }
        if (options && flat.length === 0) {
          scroll.append(h("div", { className: "menu-note t-dim", text: query ? m.noMatch : m.noModelsShort }));
          return flat;
        }
        const priceMap = prices();
        for (const g of shown) {
          scroll.append(h("div", { className: "menu-group sticky", text: g.name }));
          for (const r of g.rows) {
            const k = rowKey(r);
            const idx = itemBtns.length;
            const p = priceMap.get(k);
            const item = h(
              "button",
              {
                className: `menu-item ${r.current ? "on" : ""} ${idx === hi && all.length > 4 ? "hi" : ""}`,
                disabled: Boolean(pending && pending !== k),
              },
              checkIcon(Boolean(r.current), pending === k),
              h("span", { className: "menu-text", text: r.name }),
              effortOf(r) && r.effort ? h("span", { className: "hint", text: r.effort }) : undefined,
              p ? h("span", { className: "hint price-hint", title: m.perMillionHint(priceSummary(p, ctx.locale)), text: priceShort(p) }) : undefined,
            );
            item.addEventListener("mouseenter", () => syncHi(idx));
            item.addEventListener("click", () => void choose(r));
            itemBtns.push(item);
            scroll.append(item);
          }
        }
        return flat;
      };

      if (all.length > 4) {
        const input = existingInput ?? h("input");
        if (!existingInput) {
          input.value = query;
          input.placeholder = m.searchModels();
        }
        input.oninput = () => {
          query = input.value;
          hi = 0;
          drawScroll();
        };
        input.onkeydown = (e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (flat.length) syncHi((hi + (e.key === "ArrowDown" ? 1 : flat.length - 1)) % flat.length);
          } else if (e.key === "Enter" || (e.key === "Tab" && !e.shiftKey && flat.length)) {
            e.preventDefault();
            const r = flat[hi];
            if (r) void choose(r);
          }
        };
        popContainer.append(h("div", { className: "menu-search" }, ctx.icon("search", { size: 14 }), input));
        if (keepFocus) {
          input.focus();
          if (selStart !== null && selEnd !== null) {
            try {
              input.setSelectionRange(selStart, selEnd);
            } catch {}
          }
        }
      }
      drawScroll();
      popContainer.append(scroll);
      return;
    }

    // effort pane
    const back = h("button", { className: "menu-item back" }, ctx.icon("left", { size: 14 }), " ", h("span", { text: m.effort }));
    back.addEventListener("click", () => {
      pane = "root";
      drawPop();
    });
    popContainer.append(back);
    const cur = currentRow();
    for (const e of cur?.efforts ?? []) {
      const item = h(
        "button",
        { className: `menu-item ${cur?.effort === e ? "on" : ""}`, disabled: Boolean(pending) },
        checkIcon(cur?.effort === e, pending === `effort\u0000${e}`),
        h("span", { text: e }),
      );
      item.addEventListener("click", () => void chooseEffort(e));
      popContainer.append(item);
    }
    const def = h(
      "button",
      { className: `menu-item ${cur?.effort === undefined ? "on" : ""}`, disabled: Boolean(pending) },
      checkIcon(cur?.effort === undefined, pending === "effort\u0000"),
      h("span", { className: "menu-text", text: m.defaultEffort }),
      h("span", { className: "hint", text: cur?.defaultEffort ?? m.serviceDefault }),
    );
    def.addEventListener("click", () => void chooseEffort(undefined));
    popContainer.append(def);
  };

  closePop = mountPopupMenu(
    wrap,
    btn,
    "right",
    cleanups,
    () => {
      pane = options?.current ? "root" : "model";
      query = "";
      hi = 0;
      load();
      popContainer = h("div", { className: "menu-list picker" });
      drawPop();
      if (!options?.current) queueMicrotask(() => popContainer?.querySelector<HTMLInputElement>("input")?.focus());
      return popContainer;
    },
    () => {
      if (pane === "root") return false;
      pane = "root";
      drawPop();
      return true;
    },
    () => {
      popContainer = undefined;
    },
  );

  cleanups.push(() => {
    disposed = true;
    popContainer = undefined;
  });

  updateButton();
  load();
  return { el: wrap, refresh: () => { updateButton(); load(); } };
}

/** 价格编辑器（每百万 token 价格 + 按时间规则） */
function renderPriceEditor(draft: PriceDraft, ctx: WebContext, onChange: (next: PriceDraft) => void): HTMLElement {
  const wrap = h("div", { className: "price-editor" });

  const makeRates = (
    values: [string, string, string, string],
    placeholders: [string, string, string, string],
    currency: Currency,
    onSet: (i: number, v: string) => void,
  ) => {
    const m = msg(ctx.locale);
    const labels = [m.input, m.outputLabel, m.cacheRead, m.cacheWrite];
    const row = h("div", { className: "price-rates" });
    labels.forEach((label, i) => {
      const inp = h("input");
      inp.inputMode = "decimal";
      inp.value = values[i]!;
      inp.placeholder = placeholders[i]!;
      inp.addEventListener("input", () => onSet(i, inp.value));
      row.append(
        h(
          "label",
          { className: "form-field" },
          h("span", { className: "model-more-label", text: label }),
          h("span", { className: "money" }, h("span", { className: "money-symbol", text: SYMBOL[currency] }), inp),
        ),
      );
    });
    return row;
  };

  const draw = () => {
    wrap.textContent = "";
    const m = msg(ctx.locale);

    const curSeg = h("div", { className: "segmented small" });
    for (const c of ["USD", "CNY"] as Currency[]) {
      const b = h("button", { className: draft.currency === c ? "on" : "", text: `${SYMBOL[c]} ${c}` });
      b.addEventListener("click", () => {
        draft = { ...draft, currency: c };
        onChange(draft);
        draw();
      });
      curSeg.append(b);
    }

    wrap.append(
      h("div", { className: "price-head" }, h("span", { className: "model-more-label" }, ctx.icon("price", { size: 13 }), ` ${m.perMillion}`), curSeg),
      makeRates([draft.input, draft.output, draft.cacheRead, draft.cacheWrite], ["", "", m.sameAsInput, m.sameAsInput], draft.currency, (i, v) => {
        draft = { ...draft, [RATE_KEYS[i]!]: v };
        onChange(draft);
      }),
    );

    if (draft.rules.length > 0) {
      wrap.append(h("div", { className: "model-more-label", text: m.rulesHint }));
    }

    const dayNames = daysOfWeek(ctx.locale);
    draft.rules.forEach((rule, i) => {
      const putRule = (patch: Partial<RuleDraft>, redraw = false) => {
        draft = { ...draft, rules: draft.rules.map((r, j) => (j === i ? { ...r, ...patch } : r)) };
        onChange(draft);
        if (redraw) draw();
      };

      const chips = h("div", { className: "day-chips", title: m.days });
      dayNames.forEach((day, n) => {
        const on = rule.days.includes(n);
        const chip = h("button", { className: on ? "on" : "", text: day, ariaPressed: String(on) });
        chip.addEventListener("click", () => {
          const nextDays = rule.days.includes(n) ? rule.days.filter((x) => x !== n) : [...rule.days, n];
          putRule({ days: nextDays }, true);
        });
        chips.append(chip);
      });

      const delRule = h("button", { className: "icon-button danger-hover", title: m.removeRule }, ctx.icon("remove", { size: 14 }));
      delRule.addEventListener("click", () => {
        draft = { ...draft, rules: draft.rules.filter((_, j) => j !== i) };
        onChange(draft);
        draw();
      });

      const timesInp = h("input");
      timesInp.value = rule.times;
      timesInp.placeholder = m.timesPlaceholder;
      timesInp.spellcheck = false;
      timesInp.addEventListener("input", () => putRule({ times: timesInp.value }));

      const tzInp = h("input");
      tzInp.value = rule.tz;
      tzInp.placeholder = m.thisComputer;
      tzInp.spellcheck = false;
      tzInp.addEventListener("input", () => putRule({ tz: tzInp.value }));

      const modeSeg = h("div", { className: "segmented small" });
      const shareBtn = h("button", { className: rule.mode === "scale" ? "on" : "", text: m.share });
      shareBtn.addEventListener("click", () => putRule({ mode: "scale" }, true));
      const ratesBtn = h("button", { className: rule.mode === "rates" ? "on" : "", text: m.ownPrices });
      ratesBtn.addEventListener("click", () => putRule({ mode: "rates" }, true));
      modeSeg.append(shareBtn, ratesBtn);

      const modeLine = h("div", { className: "price-rule-line" }, modeSeg);
      if (rule.mode === "scale") {
        const pctInp = h("input");
        pctInp.inputMode = "decimal";
        pctInp.value = rule.scale;
        pctInp.placeholder = "50";
        pctInp.addEventListener("input", () => putRule({ scale: pctInp.value }));
        modeLine.append(h("span", { className: "money percent" }, pctInp, h("span", { className: "money-symbol", text: "%" })));
      }

      const ruleBox = h(
        "div",
        { className: "price-rule" },
        h("div", { className: "price-rule-line" }, chips, delRule),
        h(
          "div",
          { className: "price-rule-line" },
          h("label", { className: "form-field grow" }, h("span", { className: "model-more-label", text: m.times }), timesInp),
          h("label", { className: "form-field" }, h("span", { className: "model-more-label", text: m.timeZone }), tzInp),
        ),
        modeLine,
      );

      if (rule.mode === "rates") {
        const base = [draft.input, draft.output, draft.cacheRead, draft.cacheWrite] as [string, string, string, string];
        ruleBox.append(
          makeRates([rule.input, rule.output, rule.cacheRead, rule.cacheWrite], base, draft.currency, (n, v) => {
            putRule({ [RATE_KEYS[n]!]: v });
          }),
        );
      }
      wrap.append(ruleBox);
    });

    const addRule = h("button", { className: "small" }, ctx.icon("new", { size: 13 }), ` ${m.addRule}`);
    addRule.addEventListener("click", () => {
      draft = { ...draft, rules: [...draft.rules, offPeak()] };
      onChange(draft);
      draw();
    });
    wrap.append(h("div", undefined, addRule));
  };

  draw();
  return wrap;
}

/** 单个模型服务商的编辑卡片 */
function renderServiceEditor(
  ctx: WebContext,
  existing: ModelService | undefined,
  /** 保存过的服务的 ID（现在的：编辑时列表可能更新） */
  usedIds: () => string[],
  done: () => void,
  cancel: () => void,
  pageCleanups: (() => void)[],
): HTMLElement {
  let id = existing?.id ?? "";
  let name = existing?.name ?? "";
  let kind: ServiceKind = existing?.kind ?? "openai-compat";
  let url = existing?.baseURL ?? "";
  let key: string | undefined;
  let rows: Row[] =
    existing?.models.map((x) => ({
      name: x.name,
      contextWindow: x.contextWindow ?? "",
      maxTokens: x.maxTokens ?? "",
      vision: x.vision === undefined ? "" : x.vision ? "yes" : "no",
      video: x.video === true,
      price: priceDraft(x.price),
      ...(x.price ? { saved: x.price } : {}),
    })) ?? [blankRow()];
  let error: string | undefined;
  let busy: "save" | "fetch" | "delete" | undefined;
  let confirmDelete = false;
  let fetched: { models: string[]; limits: Record<string, ModelLimit>; checked: Set<string>; query: string } | undefined;
  let disposed = false;
  let cardCleanups: (() => void)[] = [];

  const clearCard = () => {
    for (const fn of cardCleanups) fn();
    cardCleanups = [];
  };
  pageCleanups.push(() => {
    disposed = true;
    clearCard();
  });

  const card = h("div", { className: "provider-card" });

  /** 保存时 ID 没填或写错：在改好之前一直说明（和别的服务重复是一输入就说明） */
  let idChecked = false;
  const cleanId = () => id.trim().toLowerCase();
  const validId = () => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(cleanId());
  const takenId = () => !existing && usedIds().includes(cleanId());

  const servicePayload = (): Omit<ModelServiceEdit, "models"> => ({
    ...(existing ? { id: existing.id } : { newId: cleanId() }),
    ...(name.trim() ? { name: name.trim() } : {}),
    kind,
    ...(url.trim() ? { baseURL: url.trim() } : {}),
    ...(key !== undefined ? { apiKey: key } : {}),
  });

  const save = async () => {
    if (!validId() || takenId()) {
      // 说明写在 ID 框下面：卡片底部的错误在焦点回到这里时看不见
      idChecked = true;
      error = undefined;
      draw();
      card.querySelector<HTMLInputElement>(".form-grid input")?.focus();
      return;
    }
    busy = "save";
    error = undefined;
    draw();
    let models: ModelServiceEdit["models"];
    try {
      models = rows
        .filter((r) => r.name.trim())
        .map((r) => {
          let price: ModelPrice | undefined;
          try {
            price = priceFromDraft(r.price, ctx.locale);
          } catch (e) {
            throw new Error(`${r.name.trim()}: ${errMsg(e)}`);
          }
          return {
            name: r.name.trim(),
            ...(r.contextWindow.trim() ? { contextWindow: r.contextWindow.trim() } : {}),
            ...(r.maxTokens.trim() ? { maxTokens: r.maxTokens.trim() } : {}),
            ...(r.vision ? { vision: r.vision === "yes" } : {}),
            video: kind === "openai-compat" && r.video,
            ...(price ? { price } : r.saved ? { price: null } : {}),
          };
        });
    } catch (e) {
      busy = undefined;
      error = errText(ctx.locale, e);
      draw();
      return;
    }
    try {
      await ctx.call<string>("models@1", "saveService", [{ ...servicePayload(), models }]);
      if (disposed) return;
      busy = undefined;
      done();
    } catch (e) {
      if (disposed) return;
      busy = undefined;
      error = errText(ctx.locale, e);
      draw();
    }
  };

  const remove = async () => {
    if (!existing) return;
    busy = "delete";
    draw();
    try {
      await ctx.call("models@1", "deleteService", [existing.id]);
      if (disposed) return;
      busy = undefined;
      confirmDelete = false;
      done();
    } catch (e) {
      if (disposed) return;
      busy = undefined;
      confirmDelete = false;
      error = errText(ctx.locale, e);
      draw();
    }
  };

  const fetchList = async () => {
    busy = "fetch";
    error = undefined;
    draw();
    try {
      const listed = await ctx.call<FetchedModel[]>("models@1", "listService", [servicePayload()]);
      if (disposed) return;
      const names = listed.map((x) => x.name);
      const limits: Record<string, ModelLimit> = {};
      for (const item of listed) {
        if (item.contextWindow || item.maxTokens) limits[item.name] = { ...(item.contextWindow ? { contextWindow: item.contextWindow } : {}), ...(item.maxTokens ? { maxTokens: item.maxTokens } : {}) };
      }
      fetched = { models: names, limits, checked: new Set(rows.map((x) => x.name.trim()).filter((n) => names.includes(n))), query: "" };
      busy = undefined;
      draw();
    } catch (e) {
      if (disposed) return;
      busy = undefined;
      error = errText(ctx.locale, e);
      draw();
    }
  };

  const applyFetched = () => {
    if (!fetched) return;
    const f = fetched;
    const kept = rows
      .filter((r) => r.name.trim() && (!f.models.includes(r.name.trim()) || f.checked.has(r.name.trim())))
      .map((r) => withLimit(r, f.limits[r.name.trim()]));
    const have = new Set(kept.map((r) => r.name.trim()));
    const added = f.models.filter((x) => f.checked.has(x) && !have.has(x)).map((x) => withLimit({ ...blankRow(), name: x }, f.limits[x]));
    rows = [...kept, ...added];
    fetched = undefined;
    draw();
  };

  const draw = () => {
    clearCard();
    card.textContent = "";
    const m = msg(ctx.locale);

    const tryCancel = () => {
      if (busy === "save" || busy === "delete") return;
      cancel();
    };
    const closeBtn = h("button", { className: "icon-button", title: m.close, disabled: busy === "save" || busy === "delete" }, ctx.icon("close"));
    closeBtn.addEventListener("click", tryCancel);
    card.append(
      h(
        "div",
        { className: "provider-card-head" },
        h("span", { className: "provider-name", text: existing ? existing.label : m.newProvider }),
        // 保存过的 ID 不能改：写在标题旁边，下面不放输入框（同 dsh）。名字就是 ID 时不重复写
        existing && existing.label !== existing.id ? h("span", { className: "provider-meta", text: `${m.id}: ${existing.id}` }) : undefined,
        existing?.current ? h("span", { className: "tag", text: m.inUse }) : undefined,
        h("span", { className: "spacer" }),
        closeBtn,
      ),
    );

    // ID、显示名、协议、Base URL、API Key
    const idInp = h("input");
    idInp.value = id;
    idInp.placeholder = m.idPlaceholder;
    idInp.spellcheck = false;
    idInp.required = true;
    const idHint = h("span", { className: "set-row-hint" });
    const keyName = () => `${cleanId().toUpperCase().replaceAll("-", "_")}_API_KEY`;
    // 原位更新，不重绘，输入时不丢焦点
    const syncIdHint = () => {
      const taken = takenId();
      const bad = taken || (idChecked && !validId());
      idHint.textContent = taken ? m.idTaken(cleanId()) : validId() ? m.idHint(keyName()) : bad ? (cleanId() ? m.idInvalid : m.idRequired) : m.idRules;
      idHint.style.color = bad ? "var(--error)" : "";
      idInp.setAttribute("aria-invalid", String(bad));
      // 显示名不填就是 ID
      nameInp.placeholder = cleanId() || m.namePlaceholder;
    };
    idInp.addEventListener("input", () => {
      id = idInp.value;
      syncIdHint();
    });

    const nameInp = h("input");
    nameInp.value = name;
    syncIdHint();
    nameInp.addEventListener("input", () => (name = nameInp.value));

    const kindSeg = h("div", { className: "segmented fill" });
    for (const k of KINDS) {
      const b = h("button", { className: kind === k.key ? "on" : "", text: k.label(m) });
      b.addEventListener("click", () => {
        kind = k.key;
        draw();
      });
      kindSeg.append(b);
    }

    const urlInp = h("input");
    urlInp.value = url;
    urlInp.placeholder = KINDS.find((k) => k.key === kind)!.url(m);
    urlInp.spellcheck = false;
    urlInp.addEventListener("input", () => (url = urlInp.value));

    // 原位更新 API Key 区域（saved 徽章、placeholder 与 Remove/Keep 按钮），避免输入第一个字符时整卡重绘丢焦点
    const keySavedEl = h("span", { className: "key-saved" }, h("span", { className: "key-dot ok" }), ` ${m.saved}`);
    const keyLabel = h("span", { className: "form-label" }, m.apiKey, keySavedEl);
    const keyInp = h("input", { type: "password" });
    keyInp.value = key ?? "";
    keyInp.autocomplete = "off";
    keyInp.spellcheck = false;
    const keyActionSlot = h("span");
    const syncKeyUi = () => {
      keySavedEl.style.display = existing?.hasKey && key === undefined ? "" : "none";
      keyInp.placeholder = key === "" ? m.keyRemoved : existing?.hasKey ? m.keyReplace : kind === "openai-compat" ? m.keyNone : "";
      keyActionSlot.textContent = "";
      if (existing?.hasKey && key === undefined) {
        const rmBtn = h("button", { className: "link danger", text: m.remove });
        rmBtn.addEventListener("click", () => {
          key = "";
          keyInp.value = "";
          syncKeyUi();
        });
        keyActionSlot.append(rmBtn);
        keyActionSlot.style.display = "";
      } else if (key === "") {
        const keepBtn = h("button", { className: "link", text: m.keep });
        keepBtn.addEventListener("click", () => {
          key = undefined;
          keyInp.value = "";
          syncKeyUi();
        });
        keyActionSlot.append(keepBtn);
        keyActionSlot.style.display = "";
      } else {
        keyActionSlot.style.display = "none";
      }
    };
    keyInp.addEventListener("input", () => {
      key = keyInp.value || undefined;
      syncKeyUi();
    });
    syncKeyUi();
    const keyField = h("div", { className: "key-field" }, keyInp, keyActionSlot);

    card.append(
      h(
        "div",
        { className: "form-grid" },
        existing ? undefined : h("label", { className: "form-field" }, h("span", { className: "form-label", text: m.id }), idInp, idHint),
        h("label", { className: `form-field ${existing ? "wide" : ""}` }, h("span", { className: "form-label", text: m.name }), nameInp),
        h("div", { className: "form-field wide" }, h("span", { className: "form-label", text: m.protocol }), kindSeg),
        h("label", { className: "form-field wide" }, h("span", { className: "form-label", text: m.baseURL }), urlInp),
        h("div", { className: "form-field wide" }, keyLabel, keyField, existing ? h("span", { className: "set-row-hint", text: m.savedAs(keyName()) }) : undefined),
      ),
    );

    // 模型列表
    const modelList = h("div", { className: "model-list" });
    if (rows.length === 0) {
      modelList.append(h("div", { className: "model-empty", text: m.noModels }));
    } else {
      const visionOptions: { key: Row["vision"]; label: string; hint: string }[] = [
        { key: "", label: m.visionDefault, hint: m.visionDefaultHint },
        { key: "yes", label: m.visionYes, hint: m.visionYesHint },
        { key: "no", label: m.visionNo, hint: m.visionNoHint },
      ];
      rows.forEach((r, i) => {
        const entry = h("div", { className: `model-entry ${r.more ? "open" : ""}` });
        const idInp = h("input", { className: "mono" });
        idInp.value = r.name;
        idInp.placeholder = m.modelId;
        idInp.spellcheck = false;
        idInp.addEventListener("input", () => (rows[i]!.name = idInp.value));

        const summary = !r.more ? rowSummary(r, ctx.locale, kind) : "";
        const moreBtn = h("button", { className: `icon-button ${r.more ? "on" : ""}`, title: m.moreTitle }, ctx.icon("settings", { size: 14 }));
        moreBtn.addEventListener("click", () => {
          rows[i]!.more = !rows[i]!.more;
          draw();
        });
        const delBtn = h("button", { className: "icon-button danger-hover", title: m.removeModel }, ctx.icon("remove", { size: 14 }));
        delBtn.addEventListener("click", () => {
          rows = rows.filter((_, j) => j !== i);
          draw();
        });

        entry.append(
          h("div", { className: "model-line" }, idInp, summary ? h("span", { className: "model-summary", text: summary }) : undefined, moreBtn, delBtn),
        );

        if (r.more) {
          const ctxInp = h("input");
          ctxInp.value = r.contextWindow;
          ctxInp.placeholder = m.contextPlaceholder;
          ctxInp.addEventListener("input", () => (rows[i]!.contextWindow = ctxInp.value));

          const outInp = h("input");
          outInp.value = r.maxTokens;
          outInp.placeholder = m.outputPlaceholder;
          outInp.addEventListener("input", () => (rows[i]!.maxTokens = outInp.value));

          // Vision 下拉菜单
          const curVision = visionOptions.find((v) => v.key === r.vision)!;
          const vWrap = h("div", { className: "menu select-menu" });
          const vBtn = h("button", { className: "menu-button", title: m.visionTitle }, h("span", { className: "label", text: curVision.label }), ctx.icon("menu", { size: 13 }));
          vWrap.append(vBtn);
          mountPopupMenu(vWrap, vBtn, "right", cardCleanups, (close) => {
            const popList = h("div", { className: "menu-list" });
            for (const v of visionOptions) {
              const item = h(
                "button",
                { className: `menu-item ${v.key === r.vision ? "on" : ""}` },
                h("span", { className: "check" }, v.key === r.vision ? ctx.icon("done") : undefined),
                h("span", { className: "menu-text" }, h("span", { text: v.label }), h("span", { className: "hint", text: v.hint })),
              );
              item.addEventListener("click", () => {
                close();
                rows[i]!.vision = v.key;
                draw();
              });
              popList.append(item);
            }
            return popList;
          });

          const moreBox = h(
            "div",
            { className: "model-more" },
            h("label", { className: "form-field" }, h("span", { className: "model-more-label", text: m.contextWindow }), ctxInp),
            h("label", { className: "form-field" }, h("span", { className: "model-more-label", text: m.outputLimit }), outInp),
            h("div", { className: "form-field" }, h("span", { className: "model-more-label", text: m.imagesLabel }), vWrap),
          );

          if (kind === "openai-compat") {
            const vidSw = h(
              "button",
              { className: `switch ${r.video ? "on" : ""}`, role: "switch", ariaChecked: String(r.video), ariaLabel: m.videoLabel },
              h("span", { className: "switch-knob" }),
            );
            vidSw.addEventListener("click", () => {
              const on = (rows[i]!.video = !rows[i]!.video);
              vidSw.classList.toggle("on", on);
              vidSw.setAttribute("aria-checked", String(on));
            });
            moreBox.append(h("div", { className: "form-field", title: m.videoHint }, h("span", { className: "model-more-label", text: m.videoLabel }), vidSw));
          }

          moreBox.append(
            renderPriceEditor(r.price, ctx, (nextPrice) => {
              rows[i]!.price = nextPrice;
            }),
          );
          entry.append(moreBox);
        }
        modelList.append(entry);
      });
    }

    const addModelBtn = h("button", { className: "small" }, ctx.icon("new", { size: 13 }), ` ${m.addModel}`);
    addModelBtn.addEventListener("click", () => {
      rows = [...rows, blankRow()];
      draw();
    });
    const fetchBtn = h(
      "button",
      { className: "small", disabled: Boolean(busy) },
      busy === "fetch" ? ctx.icon("busy", { size: 13, spin: true }) : ctx.icon("download", { size: 13 }),
      m.fetchModels,
    );
    fetchBtn.addEventListener("click", () => void fetchList());

    const modelSection = h("div", { className: "model-section" }, h("span", { className: "form-label", text: m.models }), modelList, h("div", { className: "model-actions" }, addModelBtn, fetchBtn));

    // 获取到的模型列表面板
    if (fetched) {
      const f = fetched;
      const fList = h("div", { className: "fetched-list" });
      const countEl = h("span", { className: "t-dim" });
      const shown = () => {
        const q = f.query.trim().toLowerCase();
        return q ? f.models.filter((x) => x.toLowerCase().includes(q)) : f.models;
      };
      const drawFetched = () => {
        fList.textContent = "";
        countEl.textContent = m.selected(f.checked.size);
        const items = shown();
        if (items.length === 0) {
          fList.append(h("div", { className: "t-dim", text: m.noMatch }));
          return;
        }
        for (const id of items) {
          const cb = h("input", { type: "checkbox" });
          cb.checked = f.checked.has(id);
          cb.addEventListener("change", () => {
            if (cb.checked) f.checked.add(id);
            else f.checked.delete(id);
            countEl.textContent = m.selected(f.checked.size);
          });
          const lim = limitSummary(f.limits[id], m);
          fList.append(h("label", { className: "check-row mono" }, cb, id, lim ? h("span", { className: "fetched-limit", text: lim }) : undefined));
        }
      };

      const searchInp = h("input");
      searchInp.value = f.query;
      searchInp.placeholder = m.searchModels(f.models.length);
      searchInp.addEventListener("input", () => {
        f.query = searchInp.value;
        drawFetched();
      });
      const selAll = h("button", { className: "link", text: m.selectAll });
      selAll.addEventListener("click", () => {
        for (const x of shown()) f.checked.add(x);
        drawFetched();
      });
      const deselAll = h("button", { className: "link", text: m.deselectAll });
      deselAll.addEventListener("click", () => {
        for (const x of shown()) f.checked.delete(x);
        drawFetched();
      });
      const cancelFetch = h("button", { className: "small", text: m.cancel });
      cancelFetch.addEventListener("click", () => {
        fetched = undefined;
        draw();
      });
      const applyFetchBtn = h("button", { className: "primary small", text: m.updateList });
      applyFetchBtn.addEventListener("click", applyFetched);

      drawFetched();
      modelSection.append(
        h(
          "div",
          { className: "fetched" },
          h("div", { className: "fetched-head" }, ctx.icon("search", { size: 14 }), searchInp, selAll, deselAll),
          fList,
          h("div", { className: "fetched-foot" }, countEl, h("span", { className: "spacer" }), cancelFetch, applyFetchBtn),
        ),
      );
    }

    card.append(modelSection);

    if (error) {
      card.append(h("div", { className: "form-error" }, ctx.icon("error", { size: 14 }), " ", h("span", { text: error })));
    }

    // 底部按钮
    const foot = h("div", { className: "provider-card-foot" });
    if (existing && !existing.current) {
      if (!confirmDelete) {
        const delBtn = h("button", { className: "link danger", disabled: Boolean(busy) }, ctx.icon("remove", { size: 14 }), ` ${m.deleteProvider}`);
        delBtn.addEventListener("click", () => {
          confirmDelete = true;
          draw();
        });
        foot.append(delBtn);
      } else {
        const yes = h("button", { className: "danger small", disabled: Boolean(busy), text: m.delete });
        yes.addEventListener("click", () => void remove());
        const no = h("button", { className: "small", text: m.keep });
        no.addEventListener("click", () => {
          confirmDelete = false;
          draw();
        });
        foot.append(h("span", { className: "t-dim", text: m.deleteAsk(existing.label) }), yes, no);
      }
    }

    const cancelBtn = h("button", { text: m.cancel, disabled: busy === "save" || busy === "delete" });
    cancelBtn.addEventListener("click", tryCancel);
    const applyBtn = h("button", { className: "primary", disabled: Boolean(busy) }, busy === "save" ? ctx.icon("busy", { size: 13, spin: true }) : undefined, busy === "save" ? ` ${m.apply}` : m.apply);
    applyBtn.addEventListener("click", () => void save());
    foot.append(h("span", { className: "spacer" }), cancelBtn, applyBtn);
    card.append(foot);
  };

  draw();
  return card;
}

function renderModelsPage(root: HTMLElement, ctx: WebContext): () => void {
  let services: ModelService[] | undefined;
  let failed: string | undefined;
  let openId: string | undefined;
  let disposed = false;
  let loadSeq = 0;
  let subCleanups: (() => void)[] = [];

  const clearSubs = () => {
    for (const fn of subCleanups) fn();
    subCleanups = [];
  };

  const pickerCleanups: (() => void)[] = [];
  const picker = renderModelPicker(
    ctx,
    () => services,
    () => void load(),
    pickerCleanups,
  );

  const load = () => {
    const mine = ++loadSeq;
    return ctx
      .call<ModelService[]>("models@1", "services")
      .then((list) => {
        if (disposed || mine !== loadSeq) return;
        failed = undefined;
        services = list;
        picker.refresh();
        // 正在编辑某个服务时不重绘整页，免得打断用户输入
        if (!openId) drawProviders();
      })
      .catch((e: unknown) => {
        if (disposed || mine !== loadSeq) return;
        failed = errText(ctx.locale, e);
        if (!openId) drawProviders();
      });
  };

  const usedIds = () => (services ?? []).map((s) => s.id);

  const done = () => {
    openId = undefined;
    drawProviders();
    void load();
  };

  const topSection = h("section", { className: "set-section" });
  const topTitle = h("div", { className: "set-row-title" });
  const topHint = h("div", { className: "set-row-hint" });
  topSection.append(h("div", { className: "set-row" }, h("div", { className: "set-row-text" }, topTitle, topHint), picker.el));

  const provSection = h("section", { className: "set-section" });
  root.append(topSection, provSection);

  const drawTop = () => {
    const m = msg(ctx.locale);
    topTitle.textContent = m.modelInUse;
    topHint.textContent = m.modelInUseHint;
  };

  const drawProviders = () => {
    clearSubs();
    provSection.textContent = "";
    const m = msg(ctx.locale);

    const head = h("div", { className: "set-head" }, h("div", undefined, h("div", { className: "set-title", text: m.providers }), h("div", { className: "set-row-hint", text: m.providersHint })));
    // 服务列表到手之前不给"添加"：打开编辑器后 load() 不再重绘，会一直停在加载中
    if (openId !== "new" && services) {
      const addBtn = h("button", { className: "primary small" }, ctx.icon("new", { size: 14 }), ` ${m.addProvider}`);
      addBtn.addEventListener("click", () => {
        openId = "new";
        drawProviders();
      });
      head.append(addBtn);
    }
    provSection.append(head);

    if (failed) {
      const retry = h("button", { className: "link", text: m.retry });
      retry.addEventListener("click", () => void load());
      provSection.append(h("p", { className: "t-error" }, `${failed} `, retry));
    }

    if (!services) {
      if (!failed) {
        provSection.append(h("div", { className: "t-dim set-loading" }, ctx.icon("busy", { spin: true }), ` ${m.loading}`));
      }
      return;
    }

    if (openId === "new") {
      provSection.append(
        renderServiceEditor(
          ctx,
          undefined,
          usedIds,
          done,
          () => {
            openId = undefined;
            drawProviders();
          },
          subCleanups,
        ),
      );
    }

    if (services.length === 0) {
      if (openId !== "new") {
        provSection.append(h("div", { className: "set-empty" }, ctx.icon("model", { size: 20 }), h("div", { text: m.noProviders }), h("div", { className: "set-row-hint", text: m.noProvidersHint })));
      }
      return;
    }

    const listCard = h("div", { className: "list-card" });
    for (const s of services) {
      if (openId === s.id) {
        listCard.append(
          renderServiceEditor(
            ctx,
            s,
            usedIds,
            done,
            () => {
              openId = undefined;
              drawProviders();
            },
            subCleanups,
          ),
        );
      } else {
        const meta = [kindLabel(s.kind, m), hostOf(s.baseURL), m.modelCount(s.models.length)].filter(Boolean).join(" · ");
        const row = h(
          "button",
          { className: "provider-row" },
          h("span", { className: `key-dot ${s.hasKey ? "ok" : "missing"}`, title: s.hasKey ? m.keySaved : m.noKey }),
          h("span", { className: "provider-text" }, h("span", { className: "provider-name", text: s.label }), h("span", { className: "provider-meta", text: meta })),
          s.current ? h("span", { className: "tag", text: m.inUse }) : undefined,
          ctx.icon("collapsed", { size: 14 }),
        );
        row.lastElementChild?.classList.add("chev");
        row.addEventListener("click", () => {
          openId = s.id;
          drawProviders();
        });
        listCard.append(row);
      }
    }
    provSection.append(listCard);
  };

  let lastLocale = ctx.locale;
  const unsub = ctx.subscribe(() => {
    if (disposed) return;
    if (ctx.locale !== lastLocale) {
      lastLocale = ctx.locale;
      drawTop();
      picker.refresh();
      if (!openId) drawProviders();
      return;
    }
    void load();
  });

  drawTop();
  drawProviders();
  void load();

  return () => {
    disposed = true;
    unsub();
    clearSubs();
    for (const fn of pickerCleanups) fn();
  };
}

export default function (web: WebAPI) {
  web.page({
    id: "models",
    where: "settings",
    order: 10,
    icon: "model",
    title: (loc) => msg(loc).title,
    commands: ["model"],
    render: renderModelsPage,
  });
  // 输入框下面右侧的模型选择器（原来写在界面里，decoupling.md 4.2）
  web.composer({
    id: "model",
    title: (loc) => msg(loc).model,
    align: "right",
    order: 100,
    when: (ctx) => ctx.cwd !== undefined,
    render: renderComposerPicker,
  });
}
