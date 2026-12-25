// /model：选服务、填地址和密钥、选模型、改输出上限、思考力度、上下文窗口、限速、能不能看图和单价。
// 用过的服务和模型、当前的是哪一个都记在 $JADE_HOME/models.json 里（saved.ts），可以直接切回去；密钥在 .credentials.json。
//
// 主菜单按服务分组列出全部模型，回车就切换；设置、单价、服务的名字、删除在 "Manage models…" 里。
// 新加的模型一律从默认设置开始，不沿用当前模型的。
//
// 从旧 jade 的 ui/configure.ts 移植。省掉了旧 jade 的"插件提供的模型服务"（新的 jade 还没有这种服务）。

import { hasProvider, parseTokens } from "./config.ts";
import { contextWindow } from "./context.ts";
import { CURRENCIES, formatRates, formatRulePrices, formatWhen, parseRates, parseRulePrices, parseWhen, priceSummary, readPrice, symbol, type Currency, type ModelPrice, type PriceRule } from "./price.ts";
import { EFFORTS, fallbacksFromEnv, isBuiltinKind, isOfficialAnthropic, fetchModels, jsonObject, KEY_KEY, MODEL_KEY, pdfFromEnv, providerInfo, videoFromEnv, providerKind, rpmFromEnv, thinkingFromEnv, toolImagesFromEnv, URL_KEY, visionFromEnv, type ProviderKind } from "./provider.ts";
import { describeService, groupOf, publicId, serviceId, serviceOfRef, type ModelRef } from "./ref.ts";
import { idProblem, MODEL_SETTINGS, MODEL_VARS, pick, rememberModel, removeModels, serviceKeys, type Env, type SavedModel, type SavedService, type SavedStore, suggestId } from "./saved.ts";
import type { UI } from "@uncarved/jade-api";
import type { FetchedModel, ModelGroup, ModelService, ModelServiceEdit } from "./types.ts";

export { groupOf, publicId, type ModelRef };

export interface ConfigureOptions {
  store: SavedStore;
  /** 当前的模型配置（shell 里设的变量优先）；apply 之后要用新的那个 */
  env(): Env;
  /** 按 next 换上 provider（shell 里设的变量优先）；配置不完整时抛出，旧的继续用。不保存 */
  apply(next: Env): Promise<void>;
  /** 在对话里显示一段文字 */
  report(text: string): void;
  ui: UI;
  /** 用户中断时中止 */
  signal: AbortSignal;
  /** 测试用：列模型时的 fetch */
  fetch?: typeof fetch;
  /** /model 里用户选定了一个模型来用（换成了它，或者选的就是当前的模型）之后调用：会话改用现在的当前模型 */
  onUse?(): void;
  /** 菜单里标成"现在用着"的模型：打 /model 的那个会话用的。不给时是 当前的模型 */
  current?(): ModelRef | undefined;
}

export interface Configure {
  /** 选服务、填地址和密钥、选模型；返回是否配置成功 */
  provider(): Promise<boolean>;
  /** /model [name] */
  model(arg: string | undefined): Promise<void>;
  /** models@1 的 catalog、choose、setEffort：不问人，出错时抛出。catalog 的 current 不给时是 当前的模型 */
  catalog(current?: ModelRef): Promise<ModelGroup[]>;
  choose(group: string, name: string): Promise<void>;
  setEffort(group: string, name: string, effort: string | undefined): Promise<void>;
  /** models@1 的 services、saveService、deleteService、fetchModelList（桌面版设置里的"模型"页）：不问人，出错时抛出 */
  services(): Promise<ModelService[]>;
  saveService(edit: ModelServiceEdit): Promise<string>;
  deleteService(id: string): Promise<void>;
  fetchModelList(service: Pick<ModelServiceEdit, "id" | "kind" | "baseURL" | "apiKey">): Promise<string[]>;
  listService(service: Pick<ModelServiceEdit, "id" | "kind" | "baseURL" | "apiKey">): Promise<FetchedModel[]>;
}

const PROVIDERS: Array<{ kind: ProviderKind; label: string; hint: string }> = [
  { kind: "openai-compat", label: "OpenAI-compatible service", hint: "any /chat/completions endpoint" },
  { kind: "openai", label: "OpenAI", hint: "Responses API" },
  { kind: "anthropic", label: "Anthropic", hint: "Claude" },
];

/** JADE_VISION 设成了什么；没设或写错时 undefined */
/** 设置页给的单价：读得出来、规则一条没丢才算对（readPrice 会悄悄跳过写错的规则），否则抛出原因 */
function checkedPrice(model: string, raw: unknown): ModelPrice {
  const p = readPrice(raw);
  if (!p) throw new Error(`${model}: the price needs an input and an output price, numbers of 0 or more`);
  const o = raw as { currency?: unknown; rules?: unknown[] };
  if (o.currency !== "USD" && o.currency !== "CNY") throw new Error(`${model}: the currency must be USD or CNY`);
  const invalid = new Error(`${model}: a time-based price is not valid (days are 0-6 from Sunday, times HH:MM, dates YYYY-MM-DD, a time zone like Asia/Shanghai or UTC+8)`);
  if (o.rules !== undefined && !Array.isArray(o.rules)) throw invalid;
  if ((o.rules?.length ?? 0) !== (p.rules?.length ?? 0)) throw invalid;
  for (const [i, r] of (p.rules ?? []).entries()) {
    // readPrice 跳过写错的部分（一个写错的时段会让规则整天都算）：每一部分都要读得出来
    const raw = (o.rules![i] ?? {}) as Record<string, unknown>;
    const count = (v: unknown) => (Array.isArray(v) ? v.length : v === undefined ? 0 : -1);
    if (count(raw.days) !== (r.days?.length ?? 0) || count(raw.times) !== (r.times?.length ?? 0)) throw invalid;
    for (const k of ["since", "until", "tz", "scale"] as const) if ((raw[k] !== undefined) !== (r[k] !== undefined)) throw invalid;
    const priced = r.scale !== undefined || r.input !== undefined || r.output !== undefined || r.cacheRead !== undefined || r.cacheWrite !== undefined;
    if (!priced) throw new Error(`${model}: time-based price ${i + 1} needs a share of the base price or a price`);
  }
  return p;
}

function visionSetting(env: Env): boolean | undefined {
  if (!env.JADE_VISION?.trim()) return undefined;
  try {
    return visionFromEnv({ JADE_VISION: env.JADE_VISION });
  } catch {
    return undefined;
  }
}

function visionHint(env: Env, kind: string): string {
  const v = visionSetting(env);
  return v === undefined ? `${isBuiltinKind(kind) && kind !== "openai-compat" ? "yes" : "no"} (default)` : v ? "yes" : "no";
}

/** JADE_VIDEO 设成了什么；没设或写错时 undefined（只对 OpenAI 兼容服务有效，见 videoFromEnv） */
function videoSetting(env: Env): boolean | undefined {
  if (!env.JADE_VIDEO?.trim()) return undefined;
  try {
    return videoFromEnv({ JADE_PROVIDER: "openai-compat", JADE_VIDEO: env.JADE_VIDEO });
  } catch {
    return undefined;
  }
}

/** JADE_PDF 设成了什么；没设或写错时 undefined（只对 Claude 有效，见 pdfFromEnv） */
function pdfSetting(env: Env): boolean | undefined {
  if (!env.JADE_PDF?.trim()) return undefined;
  try {
    return pdfFromEnv({ JADE_PROVIDER: "anthropic", JADE_PDF: env.JADE_PDF });
  } catch {
    return undefined;
  }
}

function pdfHint(env: Env, baseURL: string | undefined): string {
  const v = pdfSetting(env);
  return v === undefined ? (isOfficialAnthropic(baseURL) ? "yes (default, official API)" : "no (default, not the official API)") : v ? "yes" : "no";
}

/** JADE_FALLBACKS 设成了什么；没设或写错时 undefined */
function fallbacksSetting(env: Env): boolean | undefined {
  if (!env.JADE_FALLBACKS?.trim()) return undefined;
  try {
    return fallbacksFromEnv({ JADE_FALLBACKS: env.JADE_FALLBACKS });
  } catch {
    return undefined;
  }
}

function fallbacksHint(env: Env, baseURL: string | undefined): string {
  const v = fallbacksSetting(env);
  return v === undefined ? `${isOfficialAnthropic(baseURL) ? "on" : "off"} (default)` : v ? "on" : "off";
}

/** JADE_THINKING 设成了什么；没设或写错时 undefined */
function thinkingSetting(env: Env): boolean | undefined {
  if (!env.JADE_THINKING?.trim()) return undefined;
  try {
    return thinkingFromEnv({ JADE_THINKING: env.JADE_THINKING });
  } catch {
    return undefined;
  }
}

/** JADE_TOOL_IMAGES 设成了 message；没设或写错时 false */
function imagesInMessage(env: Env): boolean {
  try {
    return toolImagesFromEnv(env) === "message";
  } catch {
    return false;
  }
}

/** keys 里明确清掉（设成默认）的那些：空字符串表示"不设"，写进 models.json 时删掉；env 里没提到的不算 */
const blank = (env: Env, keys: string[]) => {
  const out: Record<string, string> = {};
  for (const k of keys) if (k in env && env[k] === undefined) out[k] = "";
  return out;
};

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

/** 按名字排好的服务 */
const sortedServices = (services: SavedService[]) => [...services].sort((a, b) => byName(groupOf(a), groupOf(b)));

interface Entry {
  service: SavedService;
  model: SavedModel;
  /** 当前的模型：不能删 */
  current: boolean;
}

/**
 * 列表里哪一项标成"现在用着"：给了 ref（某个会话用的模型）时是它（按服务 id 找，找不到按服务的名字），否则是 当前的模型
 */
function markedBy(list: Entry[], ref: ModelRef | undefined): (e: Entry) => boolean {
  if (!ref) return (e) => e.current;
  const service = serviceOfRef(list.flatMap((e) => (e.model.name === ref.model ? [e.service] : [])), ref);
  return (e) => e.model.name === ref.model && e.service === service;
}

/**
 * 保存过的全部模型：服务按名字排，同一个服务的模型按名字排，顺序不随最近用过哪个变。
 * 当前的模型不在 models.json 里时（不是内置的服务）单独放在最前
 */
function allModels(services: SavedService[], currentId: string | undefined, currentModel: string | undefined, current: () => Entry): Entry[] {
  const list = sortedServices(services).flatMap((s) =>
    [...s.models].sort((a, b) => byName(a.name, b.name)).map((m) => ({ service: s, model: m, current: currentId !== undefined && serviceId(s.env) === currentId && m.name === currentModel })),
  );
  return list.some((e) => e.current) ? list : [current(), ...list];
}

/** Claude 不设输出上限时用的值：和 @uncarved/provider-anthropic 里的默认值一致（不从那里导入：加载它的 SDK 要一百多毫秒） */
const ANTHROPIC_DEFAULT_MAX_TOKENS = 64000;

/** 选项说明里放不下的长文本截短 */
const shorten = (text: string, max = 40) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** 模型设置那一项的简要说明，例如 "64K out · 1M ctx · images"；settings 是这个模型自己的设置变量 */
function settingsSummary(settings: Env, kind: string, window: number): string {
  const images = visionSetting({ JADE_VISION: settings.JADE_VISION }) ?? (isBuiltinKind(kind) && kind !== "openai-compat");
  return [
    settings.JADE_MAX_TOKENS && `${settings.JADE_MAX_TOKENS} out`,
    settings.JADE_EFFORT && `${settings.JADE_EFFORT} effort`,
    `${settings.JADE_CONTEXT_WINDOW ?? window} ctx`,
    settings.JADE_RPM && `${settings.JADE_RPM}/min`,
    images ? "images" : "no images",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** 换上了新的配置没有。unsaved：换上了，但没能存下来（原因），重启后就没了；说过了，不问人的几个方法要抛出 */
type Applied = boolean | { unsaved: string };

export function configurator(opts: ConfigureOptions): Configure {
  const { ui, store } = opts;
  const modelsFile = store.file;
  /** 最后说的一句：catalog 之外的几个方法失败时拿它当错误（useSaved、applyConfig 失败时都先说过原因） */
  let lastReport: string | undefined;
  const report = (text: string) => {
    lastReport = text;
    opts.report(text);
  };

  /** 保存过的、有效的服务，最近用过的在前 */
  const savedServices = async () => (await store.read()).filter((s) => serviceId(s.env) !== undefined);

  /** 输入的 token 数：空表示不设；写错时报告并返回 false */
  const tokensInput = (name: string, text: string): boolean => {
    if (!text) return true;
    try {
      parseTokens(name, text);
      return true;
    } catch (err) {
      report(errorText(err));
      return false;
    }
  };

  /** 把正在用的服务和模型记下来（例如只在 shell 里设了的）；不改哪个是当前的模型 */
  async function remember() {
    const env = opts.env();
    if (hasProvider(env)) await store.update((all) => rememberModel(all, env));
  }

  /** 换上新的 provider 并保存配置；配置不完整时报告原因，旧的配置和 provider 继续用。replacing、id 见 rememberModel */
  async function applyConfig(updates: Env, replacing?: string, id?: string): Promise<Applied> {
    // updates 里有模型名：换模型，这时它是完整的一份；否则是改正在用的模型的设置
    const switching = Object.values(MODEL_KEY).some((k) => updates[k] !== undefined);
    const next: Env = { ...opts.env() };
    if (switching) for (const k of MODEL_VARS) delete next[k];
    for (const [k, v] of Object.entries(updates)) {
      if (v === undefined) delete next[k];
      else next[k] = v;
    }
    try {
      await opts.apply(next);
    } catch (err) {
      report(`Not saved: the configuration is incomplete: ${errorText(err)}`);
      return false;
    }
    const info = providerInfo(opts.env());
    const text = `Model: ${info.model} (${info.kind}${info.baseURL ? `, ${info.baseURL}` : ""}).`;
    try {
      await store.update((all) => rememberModel(all, next, { use: switching ? true : "if-none", ...(replacing !== undefined ? { replacing } : {}), ...(id !== undefined ? { id } : {}) }));
      report(`${text} Saved to ${modelsFile}.`);
    } catch (err) {
      const unsaved = `could not save it to ${modelsFile}: ${errorText(err)}`;
      report(`${text} C${unsaved.slice(1)}`);
      return { unsaved };
    }
    return true;
  }

  /** 换成保存过的服务 s 上的模型 m：服务的变量和模型的设置整份换掉 */
  function useSaved(s: SavedService, m: SavedModel, replacing?: string): Promise<Applied> {
    const kind = providerKind(s.env);
    if (!isBuiltinKind(kind)) {
      report(`The saved service ${describeService(s)} is not one of the built-in providers.`);
      return Promise.resolve(false);
    }
    const updates: Env = {};
    for (const k of serviceKeys(kind)) updates[k] = s.env[k];
    for (const k of MODEL_SETTINGS) updates[k] = m.settings[k];
    updates.JADE_PROVIDER = kind;
    updates[MODEL_KEY[kind]] = m.name;
    return applyConfig(updates, replacing);
  }

  /**
   * 换成服务 serviceEnv 上的 model。from 下保存过这个模型时带上它自己的设置；新的模型一律从默认设置开始
   * （思考力度、额外请求参数各服务写法不同，限速、上下文窗口跟着模型走，沿用别的模型的容易错），
   * 只有输出上限先填上 32K：Claude 以外的服务常常默认只给 4096 个输出 token，带思考的模型很容易用完。
   * 能提问时，换上之后直接进这个模型的设置菜单（输出上限、上下文窗口、思考力度……），不用再从 Manage models 进去改。
   * replacing：换了密钥的那个服务原来的 id。id：新的服务的 ID
   */
  async function useModel(serviceEnv: Env, kind: ProviderKind, model: string, from?: SavedService, replacing?: string, id?: string): Promise<Applied> {
    const saved = from?.models.find((m) => m.name === model);
    if (from && saved) return useSaved({ ...from, env: { ...from.env, ...pick(serviceEnv, serviceKeys(kind)) } }, saved, replacing);
    const updates: Env = { ...pick(serviceEnv, serviceKeys(kind)), JADE_PROVIDER: kind, [MODEL_KEY[kind]]: model };
    for (const k of MODEL_SETTINGS) updates[k] = undefined;
    if (kind !== "anthropic" && ui.interactive) updates.JADE_MAX_TOKENS = "32K";
    // 没存下来时原因说过了：不接着问设置，再存一次会丢掉用户给的 ID
    const applied = await applyConfig(updates, replacing, id);
    if (applied !== true) return applied;
    const added = ui.interactive ? (await entries()).find((e) => e.current) : undefined;
    if (added) await configureSettings(settingsTarget(added));
    return true;
  }

  /** 在当前的服务上换成 model（/model <name>，名字不是保存过的模型） */
  async function switchModel(model: string): Promise<Applied> {
    const env = opts.env();
    const kind = providerKind(env);
    if (!isBuiltinKind(kind)) {
      report(`JADE_PROVIDER must be one of ${PROVIDERS.map((p) => p.kind).join(", ")}; choose a service with /model.`);
      return false;
    }
    const id = serviceId(env);
    return useModel(env, kind, model, (await savedServices()).find((s) => serviceId(s.env) === id));
  }

  /** 选模型：服务能列出模型时从列表里选，否则手动输入。选 Back 和取消一样返回 undefined */
  async function chooseModel(env: Env, current: string | undefined, saved: string[] = []): Promise<string | undefined> {
    // 网络不好时要等好几秒：说一声在做什么，取不到时说清楚原因，不然看起来像 /model 直接退出了
    const base = providerInfo(env).baseURL ?? "https://api.anthropic.com";
    let host = base;
    try {
      host = new URL(base).host;
    } catch {}
    const fetching = `Fetching the model list from ${host}…`;
    const notice = ui.notice?.(fetching);
    if (!notice) report(fetching);
    const { models: listed, error } = await fetchModels(env, opts.fetch, opts.signal);
    const models = listed.map((m) => m.name);
    if (opts.signal.aborted) {
      notice?.update(`Stopped fetching the model list from ${host}.`);
      return undefined;
    }
    const outcome = error ? `Could not fetch the model list from ${host} (${error}); enter the model name yourself.` : `Found ${models.length} models at ${host}.`;
    if (notice) notice.update(outcome, error ? "warning" : "info");
    else if (error) report(outcome);
    const BACK = "\0back";
    if (models.length > 0) {
      const OTHER = "\0other";
      const picked = await ui.select(
        {
          title: "Choose a model",
          options: [...models.map((m) => ({ label: m, value: m, ...(m === current ? { current: true } : saved.includes(m) ? { hint: "saved" } : {}) })), { label: "Enter a name…", value: OTHER }, { label: "Back", value: BACK }],
        },
        opts.signal,
      );
      if (picked === BACK) return undefined;
      if (picked !== OTHER) return picked;
    }
    return (await ui.input({ title: "Model name", ...(current ? { initial: current } : {}) }, opts.signal)) || undefined;
  }

  /** 问新加的服务的 ID（之后不能改），写错或重复时说明原因再问；取消时 undefined。others 是别的服务 */
  async function askId(initial: string, others: SavedService[]): Promise<string | undefined> {
    while (true) {
      const text = await ui.input({ title: "Service ID (letters, digits and hyphens; cannot be changed later; the API key is saved as <ID>_API_KEY)", initial, placeholder: "deepseek" }, opts.signal);
      if (text === undefined) return undefined;
      const id = text.trim().toLowerCase();
      const problem = idProblem(id, others.map((s) => s.id));
      if (!problem) return id;
      report(`${problem[0]!.toUpperCase()}${problem.slice(1)}.`);
      initial = text.trim() || initial;
    }
  }

  async function configureProvider(): Promise<Applied> {
    const env = opts.env();
    const current = hasProvider(env) ? providerInfo(env) : undefined;
    const currentId = hasProvider(env) ? serviceId(env) : undefined;
    const kindName = await ui.select(
      {
        title: "Which service should jade use?",
        options: PROVIDERS.map((p) => ({ label: p.label, value: p.kind, hint: p.hint, ...(p.kind === current?.kind ? { current: true } : {}) })),
      },
      opts.signal,
    );
    if (!kindName || !isBuiltinKind(kindName)) return false;
    const kind: ProviderKind = kindName;
    const same = kind === current?.kind;

    let baseURL: string | undefined = env[URL_KEY[kind]];
    // Anthropic 也能改地址（代理、兼容服务）：留空用官方地址。不预填官方地址：预填了回车就会把它写进
    // ANTHROPIC_BASE_URL，和以前没写地址时保存的同一个服务对不上（找不到保存过的密钥，models.json 里多出一份）
    const fallback = kind === "openai" ? "https://api.openai.com/v1" : "";
    const placeholder = kind === "anthropic" ? "empty for https://api.anthropic.com (SDK adds /v1)" : "https://example.com/v1";
    const url = await ui.input({ title: "Base URL", initial: baseURL ?? fallback, placeholder }, opts.signal);
    if (url === undefined) return false;
    if (kind === "openai-compat" && !url) {
      report("A base URL is required.");
      return false;
    }
    baseURL = url || undefined;

    // 已知的密钥：当前服务的，或者保存过的同一个地址的服务的（最近用过的那个）
    const sameAddress = (e: Env) => {
      const i = providerInfo(e);
      return i.kind === kind && (i.baseURL ?? "") === (providerInfo({ JADE_PROVIDER: kind, [URL_KEY[kind]]: baseURL }).baseURL ?? "");
    };
    const services = await savedServices();
    const known = current && sameAddress(env) ? env[KEY_KEY[kind]] : services.find((s) => sameAddress(s.env))?.env[KEY_KEY[kind]];
    const answer = await ui.input(
      {
        title: "API key",
        mask: true,
        placeholder: known ? "leave empty to keep the saved key" : kind === "openai-compat" ? "leave empty if the service needs none" : "",
      },
      opts.signal,
    );
    if (answer === undefined) return false;
    const key = answer || known;

    const serviceEnv: Env = { JADE_PROVIDER: kind, [URL_KEY[kind]]: baseURL, [KEY_KEY[kind]]: key };
    // 同一个地址只换了密钥：原来的服务下的模型（带着各自的设置和单价）归到新的密钥下
    const rekeyed = same && sameAddress(env) && currentId !== undefined && key !== env[KEY_KEY[kind]];
    const target = services.find((s) => serviceId(s.env) === serviceId(serviceEnv)) ?? (rekeyed ? services.find((s) => serviceId(s.env) === currentId) : undefined);
    // 没保存过的服务要有 ID
    const id = target ? undefined : await askId(suggestId(serviceEnv, services.map((s) => s.id)), services);
    if (!target && id === undefined) return false;
    const model = await chooseModel({ ...env, ...serviceEnv }, same ? current?.model : undefined, target?.models.map((m) => m.name));
    if (!model) return false;
    return useModel(serviceEnv, kind, model, target, rekeyed ? currentId : undefined, id);
  }

  /** 加一个模型：选一个保存过的服务（或者新的服务），再选模型。加好了（成了当前的模型）返回 true */
  async function addModel(): Promise<Applied> {
    const currentId = serviceId(opts.env());
    const services = sortedServices(await savedServices());
    const where = await ui.select(
      {
        title: "Add a model from",
        options: [
          ...services.map((s, i) => ({ label: groupOf(s), value: `service:${i}`, hint: `${describeService(s)} · ${s.models.length} saved`, ...(serviceId(s.env) === currentId ? { current: true } : {}) })),
          { label: "Another service…", value: "provider", hint: "a new base URL or API key" },
          { label: "Back", value: "back" },
        ],
      },
      opts.signal,
    );
    if (where === "provider") return configureProvider();
    const s = where?.startsWith("service:") ? services[Number(where.slice(8))] : undefined;
    if (!s) return false;
    const kind = providerKind(s.env);
    if (!isBuiltinKind(kind)) return false;
    const model = await chooseModel(s.env, undefined, s.models.map((m) => m.name));
    return model ? useModel(s.env, kind, model, s) : false;
  }

  /** 要配置设置的模型：title 和 kind 是显示和按服务取值用的，read 读这个模型现在的设置变量，update 写回改动 */
  interface SettingsTarget {
    title: string;
    kind: string;
    model: string;
    /** 服务地址：Claude 的服务端回退默认开不开看它 */
    baseURL: string | undefined;
    read(): Promise<Env>;
    update(settings: Env): Promise<Applied>;
    /** 单价只存在 models.json 里，当前的模型也一样 */
    readPrice(): Promise<ModelPrice | undefined>;
    writePrice(price: ModelPrice | undefined): Promise<boolean>;
  }

  /**
   * 某个模型的设置（输出上限、思考力度、上下文窗口、限速、能不能看图，Claude 还有服务端回退，openai-compat 还有额外请求参数）。
   * 改完一项回到这个菜单接着改（重新读一遍，显示的是改过的值）；Back 或 Esc 才离开
   */
  async function configureSettings(target: SettingsTarget) {
    const { title, kind, model, baseURL } = target;
    const efforts = isBuiltinKind(kind) ? EFFORTS[kind] : undefined;
    while (true) {
      const env = await target.read();
      const action = await ui.select(
        {
          title: `Settings for ${title}`,
          options: [
            { label: "Output limit per reply", value: "max", hint: env.JADE_MAX_TOKENS ? `${env.JADE_MAX_TOKENS} tokens` : kind === "anthropic" ? `${ANTHROPIC_DEFAULT_MAX_TOKENS} tokens (default)` : "service default" },
            ...(efforts ? [{ label: "Reasoning effort", value: "effort", hint: env.JADE_EFFORT ?? (kind === "anthropic" ? "high (default)" : "service default") }] : []),
            { label: "Context window", value: "window", hint: `${contextWindow(model, env)} tokens${env.JADE_CONTEXT_WINDOW ? "" : " (default)"}` },
            { label: "Requests per minute", value: "rpm", hint: env.JADE_RPM ? `${env.JADE_RPM}/min` : "no limit (slows down after being rate limited)" },
            { label: "Can see images", value: "vision", hint: visionHint(env, kind) },
            ...(kind === "anthropic" ? [{ label: "Can read PDF files", value: "pdf", hint: pdfHint(env, baseURL) }] : []),
            ...(kind === "openai-compat" ? [{ label: "Can watch videos", value: "video", hint: videoSetting(env) ? "yes" : `no${videoSetting(env) === undefined ? " (default)" : ""}` }] : []),
            ...(kind === "anthropic" ? [{ label: "Server-side fallback", value: "fallbacks", hint: fallbacksHint(env, baseURL) }] : []),
            ...(kind === "anthropic" ? [{ label: "Send thinking settings", value: "thinking", hint: thinkingSetting(env) === false ? "off" : `on${env.JADE_THINKING ? "" : " (default)"}` }] : []),
            ...(kind === "anthropic" ? [{ label: "Images from tools", value: "tool-images", hint: imagesInMessage(env) ? "in a message of their own" : "in the tool result (default)" }] : []),
            ...(kind === "openai-compat" ? [{ label: "Extra request body", value: "extra", hint: env.OPENAI_COMPAT_EXTRA_BODY ? shorten(env.OPENAI_COMPAT_EXTRA_BODY) : "none" }] : []),
            { label: "Price", value: "price", hint: priceSummary(await target.readPrice()) },
            { label: "Back", value: "back" },
          ],
        },
        opts.signal,
      );
      if (action === undefined || action === "back") return;
      if (action === "price") {
        await configurePrice(target);
        continue;
      }
      // 每一项里按 Esc 或者输入有误：什么都不改，回到这个菜单
      if (action === "max") {
        const max = await ui.input({ title: "Output limit per reply in tokens, e.g. 32000, 64K (empty for the service default)", initial: env.JADE_MAX_TOKENS ?? "32K" }, opts.signal);
        if (max !== undefined && tokensInput("Output limit", max)) await target.update({ JADE_MAX_TOKENS: max || undefined });
      } else if (action === "effort" && efforts) {
        const DEFAULT = "\0default";
        const effort = await ui.select(
          {
            title: "Reasoning effort",
            options: [...efforts.map((e) => ({ label: e, value: e, ...(e === env.JADE_EFFORT ? { current: true } : {}) })), { label: "Default", value: DEFAULT, hint: kind === "anthropic" ? "high" : "service default" }],
          },
          opts.signal,
        );
        if (effort !== undefined) await target.update({ JADE_EFFORT: effort === DEFAULT ? undefined : effort });
      } else if (action === "rpm") {
        const n = await ui.input({ title: "Requests per minute, e.g. 20 for most free models (empty for no limit)", initial: env.JADE_RPM ?? "" }, opts.signal);
        if (n === undefined) continue;
        try {
          rpmFromEnv({ JADE_RPM: n });
        } catch (err) {
          report(errorText(err));
          continue;
        }
        await target.update({ JADE_RPM: n.trim() || undefined });
      } else if (action === "vision") {
        const DEFAULT = "\0default";
        const current = visionSetting(env);
        const choice = await ui.select(
          {
            title: "Can this model see images (screenshots, image files)?",
            options: [
              { label: "Yes", value: "on", hint: current === true ? "current" : "images are sent to the model" },
              { label: "No", value: "off", hint: current === false ? "current" : "images are replaced with a note" },
              { label: "Default", value: DEFAULT, hint: isBuiltinKind(kind) && kind !== "openai-compat" ? "yes" : "no" },
            ],
          },
          opts.signal,
        );
        if (choice === undefined) continue;
        if (await target.update({ JADE_VISION: choice === DEFAULT ? undefined : choice })) {
          const on = choice === DEFAULT ? isBuiltinKind(kind) && kind !== "openai-compat" : choice === "on";
          report(on ? "Images will be sent to the model." : "Images will be replaced with a note.");
        }
      } else if (action === "video" && kind === "openai-compat") {
        const current = videoSetting(env);
        const choice = await ui.select(
          {
            title: "Can this model watch videos directly (sent as video_url)?",
            options: [
              { label: "Yes", value: "on", hint: current === true ? "current" : "video files are sent to the model; services that cannot take them reject the request" },
              { label: "No", value: "off", hint: current !== true ? "current" : "frames are taken on this computer with ffmpeg and sent as images" },
            ],
          },
          opts.signal,
        );
        if (choice === undefined) continue;
        if (await target.update({ JADE_VIDEO: choice === "on" ? "on" : undefined })) {
          report(choice === "on" ? "Videos will be sent to the model." : "Videos will be read as frames taken on this computer.");
        }
      } else if (action === "pdf" && kind === "anthropic") {
        const DEFAULT = "\0default";
        const current = pdfSetting(env);
        const choice = await ui.select(
          {
            title: "Can this model read PDF files directly?",
            options: [
              { label: "Yes", value: "on", hint: current === true ? "current" : "PDF pages are sent as files; many relays reject them" },
              { label: "No", value: "off", hint: current === false ? "current" : "PDF text is extracted on this computer" },
              { label: "Default", value: DEFAULT, hint: isOfficialAnthropic(baseURL) ? "yes (official API)" : "no (not the official API)" },
            ],
          },
          opts.signal,
        );
        if (choice === undefined) continue;
        if (await target.update({ JADE_PDF: choice === DEFAULT ? undefined : choice })) {
          const on = choice === DEFAULT ? isOfficialAnthropic(baseURL) : choice === "on";
          report(on ? "PDF pages will be sent to the model as files." : "PDF files will be turned into text on this computer.");
        }
      } else if (action === "fallbacks" && kind === "anthropic") {
        const DEFAULT = "\0default";
        const current = fallbacksSetting(env);
        const choice = await ui.select(
          {
            title: "Retry with another model on the service side when Claude refuses for safety reasons?",
            options: [
              { label: "On", value: "on", hint: current === true ? "current" : "official API only; most relays reject it" },
              { label: "Off", value: "off", hint: current === false ? "current" : "the field is not sent" },
              { label: "Default", value: DEFAULT, hint: isOfficialAnthropic(baseURL) ? "on (official API)" : "off (not the official API)" },
            ],
          },
          opts.signal,
        );
        if (choice !== undefined) await target.update({ JADE_FALLBACKS: choice === DEFAULT ? undefined : choice });
      } else if (action === "thinking" && kind === "anthropic") {
        const current = thinkingSetting(env);
        const choice = await ui.select(
          {
            title: "Send thinking and effort settings with each request?",
            options: [
              { label: "On", value: "on", hint: current !== false ? "current" : "adaptive thinking, effort high unless set" },
              { label: "Off", value: "off", hint: current === false ? "current" : "for services that reject the thinking field; the model decides itself" },
            ],
          },
          opts.signal,
        );
        if (choice !== undefined) await target.update({ JADE_THINKING: choice === "on" ? undefined : choice });
      } else if (action === "tool-images" && kind === "anthropic") {
        const moved = imagesInMessage(env);
        const choice = await ui.select(
          {
            title: "Where should images returned by tools go?",
            options: [
              { label: "In the tool result", value: "result", hint: moved ? "the standard place" : "current" },
              { label: "In a message of their own", value: "message", hint: moved ? "current" : "for services that lose images in tool results: the model says it cannot see screenshots" },
            ],
          },
          opts.signal,
        );
        if (choice !== undefined) await target.update({ JADE_TOOL_IMAGES: choice === "result" ? undefined : choice });
      } else if (action === "window") {
        const n = await ui.input({ title: "Context window in tokens, e.g. 128000, 512K, 1M (empty to infer it from the model name, or 256K if unknown)", initial: env.JADE_CONTEXT_WINDOW ?? "" }, opts.signal);
        if (n !== undefined && tokensInput("Context window", n)) await target.update({ JADE_CONTEXT_WINDOW: n || undefined });
      } else if (action === "extra" && kind === "openai-compat") {
        const text = await ui.input(
          { title: 'JSON merged into every request for this model, e.g. {"enable_thinking":true} (empty for none)', initial: env.OPENAI_COMPAT_EXTRA_BODY ?? "" },
          opts.signal,
        );
        if (text === undefined) continue;
        if (text.trim()) {
          try {
            jsonObject("Extra request body", text);
          } catch (err) {
            report(errorText(err));
            continue;
          }
        }
        await target.update({ OPENAI_COMPAT_EXTRA_BODY: text.trim() || undefined });
      }
    }
  }

  /**
   * 改 models.json 里服务 service 的那一份（在文件里现在的内容上改：菜单打开之后 models.json 可能被别的会话改过）。
   * 找不到这个服务时报告并返回 false
   */
  async function editSaved(service: SavedService, fn: (s: SavedService) => SavedService): Promise<boolean> {
    const id = serviceId(service.env);
    const found = await store.update((all) => {
      const i = id === undefined ? -1 : all.findIndex((s) => serviceId(s.env) === id);
      if (i !== -1) all[i] = fn(all[i]!);
      return i !== -1;
    });
    if (!found) report(`Not saved: ${describeService(service)} is no longer in ${modelsFile}.`);
    return found;
  }

  /** 改 models.json 里服务 service 下的模型 name；文件里还没有这个模型时以 fallback 为底加上 */
  const editSavedModel = (service: SavedService, fallback: SavedModel, fn: (m: SavedModel) => SavedModel) =>
    editSaved(service, (s) => {
      const i = s.models.findIndex((m) => m.name === fallback.name);
      const next = fn(s.models[i] ?? fallback);
      return { ...s, models: i === -1 ? [next, ...s.models] : [...s.models.slice(0, i), next, ...s.models.slice(i + 1)] };
    });

  /** 把模型的设置写进 models.json 里那一个模型；当前用的还是原来的模型。改回默认值的设置从 settings 里删掉 */
  async function writeSavedModel(service: SavedService, model: SavedModel, settings: Env): Promise<boolean> {
    const ok = await editSavedModel(service, model, (m) => {
      const merged: Env = { ...m.settings, ...pick(settings, MODEL_SETTINGS), ...blank(settings, MODEL_SETTINGS) };
      return { ...m, settings: Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined && v !== "")) as Record<string, string> };
    });
    if (ok) report(`Settings for ${model.name} (${groupOf(service)}) saved to ${modelsFile}.`);
    return ok;
  }

  /** 把模型的单价写进 models.json；undefined 删掉 */
  async function writePrice(service: SavedService, model: SavedModel, price: ModelPrice | undefined): Promise<boolean> {
    const ok = await editSavedModel(service, model, ({ price: _old, ...m }) => (price ? { ...m, price } : m));
    if (ok) report(price ? `Price of ${model.name}: ${priceSummary(price)}.` : `Removed the price of ${model.name}.`);
    return ok;
  }

  /** 保存过的模型在 models.json 里现在的样子；找不到时用 fallback 那份 */
  async function savedModel(service: SavedService, fallback: SavedModel): Promise<SavedModel> {
    const id = serviceId(service.env);
    const mine = id === undefined ? undefined : (await store.read()).find((s) => serviceId(s.env) === id);
    return mine?.models.find((m) => m.name === fallback.name) ?? fallback;
  }

  /** 规则的价格在菜单里的样子："50% of the base price"，或者 "in ¥0.5 · out ¥2" */
  function ruleHint(rule: PriceRule, currency: Currency): string {
    if (rule.scale !== undefined) return `${formatRulePrices(rule)} of the base price`;
    const s = symbol(currency);
    const names = { input: "in", output: "out", cacheRead: "cache read", cacheWrite: "cache write" } as const;
    return (Object.keys(names) as (keyof typeof names)[]).flatMap((k) => (rule[k] === undefined ? [] : [`${names[k]} ${s}${rule[k]}`])).join(" · ");
  }

  const WHEN_TITLE =
    "When it applies: times like 00:30-08:30 (may cross midnight; several like 09:00-12:00,14:00-18:00), days like mon-fri or sat,sun, dates like 2026-12-01..2026-12-31, and a time zone like UTC+8 or Asia/Shanghai (default: this computer's). Any of them, in any order";
  const RULE_PRICE_TITLE = 'Price at those times: a share of the base price like 50%, or input output [cache read] [cache write] per million tokens ("-" keeps the base price)';

  /** 问一条规则的时间和价格（编辑时预填 rule 的）；Esc 或写错时 undefined */
  async function askRule(rule?: PriceRule): Promise<PriceRule | undefined> {
    const whenText = await ui.input({ title: WHEN_TITLE, initial: rule ? formatWhen(rule) : "", placeholder: "00:30-08:30 UTC+8" }, opts.signal);
    if (whenText === undefined) return undefined;
    let when: PriceRule;
    try {
      when = parseWhen(whenText);
    } catch (err) {
      report(errorText(err));
      return undefined;
    }
    if (Object.keys(when).length === 0) {
      report("Write when the price applies, for example 00:30-08:30 or sat,sun.");
      return undefined;
    }
    const pricesText = await ui.input({ title: RULE_PRICE_TITLE, initial: rule ? formatRulePrices(rule) : "", placeholder: "50%" }, opts.signal);
    if (pricesText === undefined) return undefined;
    try {
      return { ...when, ...parseRulePrices(pricesText) };
    } catch (err) {
      report(errorText(err));
      return undefined;
    }
  }

  /**
   * 一个模型的单价：货币、基础价和按时间的规则（从上往下第一条符合的算数）。
   * 改完一项回到这个菜单；Back 或 Esc 离开
   */
  async function configurePrice(target: SettingsTarget) {
    while (true) {
      const p = await target.readPrice();
      const rules = p?.rules ?? [];
      const action = await ui.select(
        {
          title: `Price of ${target.title} per million tokens`,
          options: [
            { label: "Base price", value: "base", hint: p ? `${symbol(p.currency)} ${formatRates(p)} (input output cache-read cache-write)` : "not set" },
            ...(p ? [{ label: "Currency", value: "currency", hint: `${p.currency} (${symbol(p.currency)})` }] : []),
            ...rules.map((r, i) => ({ label: formatWhen(r), value: `rule:${i}`, hint: ruleHint(r, p!.currency), group: "Time-based prices (the first that matches applies)" })),
            ...(p ? [{ label: "Add a time-based price…", value: "add", hint: "off-peak, weekend or promotional prices" }] : []),
            ...(p ? [{ label: "Remove the price", value: "clear" }] : []),
            { label: "Back", value: "back" },
          ],
        },
        opts.signal,
      );
      if (action === undefined || action === "back") return;
      if (action === "base") {
        // 第一次填时先选货币
        const currency = p?.currency ?? (await chooseCurrency());
        if (!currency) continue;
        const text = await ui.input(
          {
            title: `Price per million tokens in ${currency}: input output [cache read] [cache write], e.g. 3 15 0.3 3.75 (cache prices default to the input price${p ? "; empty removes the price" : ""})`,
            initial: p ? formatRates(p) : "",
          },
          opts.signal,
        );
        if (text === undefined) continue;
        if (!text.trim()) {
          if (p) await target.writePrice(undefined);
          continue;
        }
        try {
          const r = parseRates(text, false);
          const { cacheRead: _r, cacheWrite: _w, ...rest } = p ?? { currency, input: 0, output: 0 };
          await target.writePrice({ ...rest, currency, input: r.input!, output: r.output!, ...(r.cacheRead !== undefined ? { cacheRead: r.cacheRead } : {}), ...(r.cacheWrite !== undefined ? { cacheWrite: r.cacheWrite } : {}) });
        } catch (err) {
          report(errorText(err));
        }
      } else if (action === "currency" && p) {
        const currency = await chooseCurrency(p.currency);
        if (currency && currency !== p.currency) await target.writePrice({ ...p, currency });
      } else if (action === "add" && p) {
        const rule = await askRule();
        if (rule) await target.writePrice({ ...p, rules: [...rules, rule] });
      } else if (action === "clear" && p) {
        await target.writePrice(undefined);
      } else if (action.startsWith("rule:") && p) {
        const i = Number(action.slice(5));
        const rule = rules[i];
        if (!rule) continue;
        const what = await ui.select(
          {
            title: `${formatWhen(rule)}: ${ruleHint(rule, p.currency)}`,
            options: [
              { label: "Edit…", value: "edit" },
              ...(i > 0 ? [{ label: "Move up", value: "up", hint: "rules higher up win" }] : []),
              { label: "Remove", value: "remove" },
              { label: "Back", value: "back" },
            ],
          },
          opts.signal,
        );
        const next = [...rules];
        if (what === "edit") {
          const edited = await askRule(rule);
          if (!edited) continue;
          next[i] = edited;
        } else if (what === "up") next.splice(i - 1, 2, rule, rules[i - 1]!);
        else if (what === "remove") next.splice(i, 1);
        else continue;
        const { rules: _old, ...rest } = p;
        await target.writePrice(next.length ? { ...rest, rules: next } : rest);
      }
    }
  }

  async function chooseCurrency(current?: Currency): Promise<Currency | undefined> {
    return ui.select(
      {
        title: "Currency of the prices",
        options: CURRENCIES.map((c) => ({ label: c, value: c, hint: symbol(c), ...(c === current ? { current: true } : {}) })),
      },
      opts.signal,
    );
  }

  /** 把保存过的模型从 models.json 里删掉；服务下没有模型了就连服务（和它的密钥）一起删掉 */
  async function forgetModel(service: SavedService, model: SavedModel): Promise<void> {
    const id = serviceId(service.env);
    if (!id) return;
    await store.update((all) => removeModels(all, (s) => (serviceId(s.env) === id ? s.models.filter((m) => m.name !== model.name) : s.models), opts.env()));
    report(`Removed ${model.name} (${groupOf(service)}).`);
  }

  /** 给服务起显示名（/model 里按它分组）；空的回到 ID */
  async function renameService(service: SavedService): Promise<void> {
    const text = await ui.input({ title: `Display name for this service, e.g. DeepSeek (empty for ${service.id})`, initial: service.name ?? "" }, opts.signal);
    if (text === undefined) return;
    const name = text.trim();
    if (await editSaved(service, ({ name: _old, ...s }) => (name ? { name, ...s } : s))) report(name ? `Renamed ${service.id} to ${name}.` : `${service.id} has no display name now.`);
  }

  /** 主菜单和管理菜单里一个模型的选项：分组是它的服务 */
  function entryOption(e: Entry, value: string, env: Env, marked: boolean) {
    const settings = e.current ? pick(env, MODEL_SETTINGS) : e.model.settings;
    const kind = providerKind(e.service.env);
    const parts = [settingsSummary(settings, kind, contextWindow(e.model.name, settings)), e.model.price ? priceSummary(e.model.price) : ""];
    return { label: e.model.name, value, hint: parts.filter(Boolean).join(" · "), group: groupOf(e.service), ...(marked ? { current: true } : {}) };
  }

  /** 全部模型（当前的那个的设置以正在用的配置为准） */
  async function entries(): Promise<Entry[]> {
    const env = opts.env();
    const kind = providerKind(env);
    const info = providerInfo(env);
    return allModels(await savedServices(), serviceId(env), info.model, () => ({
      service: { id: "", env: isBuiltinKind(kind) ? { ...pick(env, serviceKeys(kind)), JADE_PROVIDER: kind } : { JADE_PROVIDER: kind }, models: [] },
      model: { name: info.model, settings: pick(env, MODEL_SETTINGS) },
      current: true,
    }));
  }

  /** 模型 e 的设置菜单读写哪里 */
  function settingsTarget(e: Entry): SettingsTarget {
    // 当前的模型经 applyConfig 改，provider 也跟着换；
    // 其他保存过的模型只改 models.json 里的那一个。单价都只在 models.json 里
    const saved = serviceId(e.service.env) !== undefined && e.service.models.length > 0;
    return {
      title: e.model.name,
      kind: providerKind(e.service.env),
      model: e.model.name,
      baseURL: providerInfo(e.service.env).baseURL,
      read: e.current ? async () => pick(opts.env(), MODEL_SETTINGS) : async () => (await savedModel(e.service, e.model)).settings,
      update: (updates) => (e.current ? applyConfig(updates) : writeSavedModel(e.service, e.model, updates)),
      readPrice: async () => (saved ? (await savedModel(e.service, e.model)).price : undefined),
      writePrice: (price) => (saved ? writePrice(e.service, e.model, price) : (report(`${e.model.name} is not saved in ${modelsFile}, so it cannot have a price.`), Promise.resolve(false))),
    };
  }

  /**
   * 管理菜单里选中一个模型后：设置（含单价）、服务的显示名、删掉它。当前的模型不能删（删掉了下次进 /model 又会被记回来）。
   * 从设置里出来回到这个菜单；删除、Back 或 Esc 回到管理菜单
   */
  async function pickModelAction(e: Entry): Promise<void> {
    const kind = providerKind(e.service.env);
    const target = settingsTarget(e);
    const read = target.read;
    const saved = serviceId(e.service.env) !== undefined && e.service.models.length > 0;
    while (true) {
      const settings = await read();
      const model = await savedModel(e.service, e.model);
      const service = (await savedServices()).find((s) => serviceId(s.env) === serviceId(e.service.env)) ?? e.service;
      const action = await ui.select(
        {
          title: `${e.model.name} (${groupOf(service)})`,
          options: [
            { label: "Settings…", value: "settings", hint: [settingsSummary(settings, kind, contextWindow(e.model.name, settings)), model.price ? priceSummary(model.price) : ""].filter(Boolean).join(" · ") },
            ...(saved ? [
                  { label: "Service name…", value: "rename", hint: service.name ?? `not set (shown as ${service.id})` },
                ] : []),
            ...(e.current ? [] : [{ label: "Remove", value: "forget" }]),
            { label: "Back", value: "back" },
          ],
        },
        opts.signal,
      );
      if (action === "settings") {
        await configureSettings(target);
        continue;
      }
      if (action === "rename") {
        await renameService(service);
        continue;
      }
      if (action === "forget") await forgetModel(e.service, e.model);
      return;
    }
  }

  /** 管理菜单：和主菜单一样分组列出全部模型，选中一个改它的设置、单价、服务的名字或删掉它。Back 或 Esc 回到主菜单 */
  async function manageModels(): Promise<void> {
    while (true) {
      const env = opts.env();
      const list = await entries();
      const marked = markedBy(list, opts.current?.());
      const action = await ui.select(
        { title: "Manage models", options: [...list.map((e, i) => entryOption(e, `model:${i}`, env, marked(e))), { label: "Back", value: "back" }] },
        opts.signal,
      );
      const e = action?.startsWith("model:") ? list[Number(action.slice(6))] : undefined;
      if (!e) return;
      await pickModelAction(e);
    }
  }

  async function configureModel(arg: string | undefined) {
    const env = opts.env();
    // 还没有配置模型：没有"当前的服务"可以换模型，先选服务
    if (!hasProvider(env)) {
      if (await configureProvider()) opts.onUse?.();
      return;
    }
    // 只在 shell 里设的模型也记下来，之后换了不会丢
    await remember().catch(() => {});
    if (arg) {
      // 保存过的模型按名字切换（当前服务的优先），否则换当前服务的模型
      const list = (await entries()).filter((e) => !e.current && e.model.name === arg);
      const saved = list.find((e) => serviceId(e.service.env) === serviceId(env)) ?? list[0];
      if (await (saved ? useSaved(saved.service, saved.model) : switchModel(arg))) opts.onUse?.();
      return;
    }
    // 主菜单：保存过的模型按服务分组全部列出，回车就切换到它（选当前的什么都不做），然后结束 /model。
    // 加模型、管理模型做完回到这里；每一轮都重读：配置之后模型和它的设置可能都变了
    while (true) {
      const env = opts.env();
      const list = await entries();
      const marked = markedBy(list, opts.current?.());
      const action = await ui.select(
        {
          title: "Switch model",
          options: [
            ...list.map((e, i) => entryOption(e, `model:${i}`, env, marked(e))),
            { label: "Add a model…", value: "add", hint: "from a saved service or a new one" },
            { label: "Manage models…", value: "manage", hint: "settings, prices, service names, remove" },
          ],
        },
        opts.signal,
      );
      if (action === undefined) return; // Esc：整个 /model 结束
      if (action.startsWith("model:")) {
        const e = list[Number(action.slice(6))];
        // 选的就是 当前的模型时不用改配置，但这个会话可能用着别的，也换过来
        if (e && (e.current || (await useSaved(e.service, e.model)))) opts.onUse?.();
        return;
      }
      if (action === "add" && (await addModel())) return void opts.onUse?.();
      if (action === "manage") await manageModels();
    }
  }

  /** 没设思考力度时实际用的：Claude 是 high，其他的是服务的默认值 */
  const defaultEffort = (kind: string) => (kind === "anthropic" ? "high" : undefined);

  async function catalog(current?: ModelRef): Promise<ModelGroup[]> {
    const env = opts.env();
    if (!hasProvider(env)) return [];
    const groups: ModelGroup[] = [];
    const list = await entries();
    const isCurrent = markedBy(list, current);
    for (const e of list) {
      const name = groupOf(e.service);
      let g = groups.find((x) => x.name === name);
      if (!g) groups.push((g = { name, models: [] }));
      const kind = providerKind(e.service.env);
      const efforts = isBuiltinKind(kind) ? EFFORTS[kind] : undefined;
      const settings = e.current ? pick(env, MODEL_SETTINGS) : e.model.settings;
      const def = defaultEffort(kind);
      g.models.push({
        name: e.model.name,
        ...(isCurrent(e) ? { current: true as const } : {}),
        ...(efforts ? { efforts: [...efforts], ...(settings.JADE_EFFORT ? { effort: settings.JADE_EFFORT } : {}), ...(def ? { defaultEffort: def } : {}) } : {}),
      });
    }
    return groups;
  }

  async function entryOf(group: string, name: string): Promise<Entry> {
    const e = (await entries()).find((x) => groupOf(x.service) === group && x.model.name === name);
    if (!e) throw new Error(`no saved model ${name} in ${group}`);
    return e;
  }

  const failing = (what: string) => new Error(lastReport ?? what);

  /** 不问人地换配置：没换上、没存下来都抛出。没存下来时换回原来的，不然看着像成功了，重启后又没了 */
  async function mustApply(run: () => Promise<Applied>, what: string): Promise<void> {
    const before = opts.env();
    lastReport = undefined;
    const done = await run();
    if (done === true) return;
    if (!done) throw failing(what);
    await opts.apply(before).catch(() => {});
    throw new Error(`${what}: ${done.unsaved}`);
  }

  async function choose(group: string, name: string): Promise<void> {
    const e = await entryOf(group, name);
    if (e.current) return;
    // 同 /model：只在 shell 里设的当前模型先记下，不然换掉之后还在用它的会话就找不到它了
    await remember().catch(() => {});
    await mustApply(() => useSaved(e.service, e.model), `could not switch to ${name}`);
  }

  async function setEffort(group: string, name: string, effort: string | undefined): Promise<void> {
    const e = await entryOf(group, name);
    const kind = providerKind(e.service.env);
    const efforts = isBuiltinKind(kind) ? EFFORTS[kind] : undefined;
    if (!efforts) throw new Error(`${name} (${group}) has no reasoning effort setting`);
    if (effort !== undefined && !efforts.includes(effort)) throw new Error(`reasoning effort must be one of ${efforts.join(", ")}, got ${JSON.stringify(effort)}`);
    await mustApply(() => settingsTarget(e).update({ JADE_EFFORT: effort }), `could not set the reasoning effort of ${name}`);
  }

  // ---------- 桌面版设置里的"模型"页（照 deepseek-harness：服务一行一个，点开改地址、密钥、模型） ----------

  async function services(): Promise<ModelService[]> {
    // 正在用的模型还没记下（例如只在 shell 里设了）：先记下，它的服务才在列表里
    await remember().catch(() => {});
    const env = opts.env();
    const currentId = hasProvider(env) ? serviceId(env) : undefined;
    const currentModel = currentId ? providerInfo(env).model : undefined;
    return sortedServices(await savedServices()).map((s) => {
      const kind = providerKind(s.env) as ProviderKind;
      const current = currentId !== undefined && serviceId(s.env) === currentId;
      return {
        id: s.id,
        ...(s.name ? { name: s.name } : {}),
        label: groupOf(s),
        kind,
        ...(s.env[URL_KEY[kind]] ? { baseURL: s.env[URL_KEY[kind]] } : {}),
        hasKey: Boolean(s.env[KEY_KEY[kind]]),
        current,
        models: [...s.models]
          .sort((a, b) => byName(a.name, b.name))
          .map((m) => {
            const on = current && m.name === currentModel;
            const settings = on ? pick(env, MODEL_SETTINGS) : m.settings;
            const vision = visionSetting(settings);
            const video = videoSetting(settings);
            return {
              name: m.name,
              ...(on ? { current: true as const } : {}),
              ...(settings.JADE_CONTEXT_WINDOW ? { contextWindow: settings.JADE_CONTEXT_WINDOW } : {}),
              ...(settings.JADE_MAX_TOKENS ? { maxTokens: settings.JADE_MAX_TOKENS } : {}),
              ...(vision !== undefined ? { vision } : {}),
              ...(video ? { video } : {}),
              ...(m.price ? { price: m.price } : {}),
            };
          }),
      };
    });
  }

  const NOT_SAVED = "this service is no longer saved; open the list again";
  /** id 对应的保存过的服务；没有时抛出（列表打开之后别处改过） */
  const savedById = async (id: string) => {
    const s = (await savedServices()).find((x) => x.id === id);
    if (!s) throw new Error(NOT_SAVED);
    return s;
  };

  /**
   * 编辑的服务换成变量：密钥不给时沿用 old 的，但只在端点没换到别处时（同协议、地址同源）。
   * 否则一个页面或插件不给密钥、只改 baseURL，就能让保存的密钥发往任意地址（listService 立刻发，saveService 存下后下次请求发）
   */
  function editEnv(edit: Pick<ModelServiceEdit, "kind" | "baseURL" | "apiKey">, old: SavedService | undefined): Record<string, string> {
    if (!edit || typeof edit !== "object") throw new Error("service must be an object");
    const kind = edit.kind;
    if (typeof kind !== "string" || !isBuiltinKind(kind)) throw new Error(`the protocol must be one of ${PROVIDERS.map((p) => p.kind).join(", ")}`);
    if (edit.baseURL !== undefined && typeof edit.baseURL !== "string") throw new Error("baseURL must be a string");
    if (edit.apiKey !== undefined && typeof edit.apiKey !== "string") throw new Error("apiKey must be a string");
    const baseURL = edit.baseURL?.trim() || undefined;
    if (kind === "openai-compat" && !baseURL) throw new Error("a base URL is required");
    if (baseURL) {
      let ok = false;
      try {
        ok = ["http:", "https:"].includes(new URL(baseURL).protocol);
      } catch {}
      if (!ok) throw new Error(`the base URL must start with http:// or https://, got ${JSON.stringify(baseURL)}`);
    }
    const oldKind = old ? (providerKind(old.env) as ProviderKind) : undefined;
    const oldKey = old && oldKind ? old.env[KEY_KEY[oldKind]] : undefined;
    if (old && oldKind && edit.apiKey === undefined && oldKey) {
      const oldUrl = old.env[URL_KEY[oldKind]]?.trim() || undefined;
      const originOf = (u: string | undefined) => {
        if (!u) return undefined;
        try {
          return new URL(u).origin;
        } catch {
          return undefined;
        }
      };
      const sameEndpoint = oldUrl === undefined && baseURL === undefined ? oldKind === kind : originOf(oldUrl) !== undefined && originOf(oldUrl) === originOf(baseURL);
      if (!sameEndpoint) throw new Error("the service's address or protocol changed: enter the API key again");
    }
    const key = edit.apiKey === undefined ? oldKey : edit.apiKey.trim() || undefined;
    if (key && !/^[\x21-\x7e]+$/.test(key)) throw new Error("the API key can only have printable ASCII characters, without spaces");
    return { JADE_PROVIDER: kind, ...(baseURL ? { [URL_KEY[kind]]: baseURL } : {}), ...(key ? { [KEY_KEY[kind]]: key } : {}) };
  }

  async function saveService(edit: ModelServiceEdit): Promise<string> {
    if (!edit || typeof edit !== "object") throw new Error("edit must be an object");
    if (edit.id !== undefined && typeof edit.id !== "string") throw new Error("id must be a string");
    if (edit.newId !== undefined && typeof edit.newId !== "string") throw new Error("newId must be a string");
    if (edit.name !== undefined && typeof edit.name !== "string") throw new Error("name must be a string");
    if (!Array.isArray(edit.models)) throw new Error("models must be an array");
    const { old, models, next } = await store.update((all) => {
      const old = edit.id === undefined ? undefined : all.find((s) => serviceId(s.env) !== undefined && s.id === edit.id);
      if (edit.id !== undefined && !old) throw new Error(NOT_SAVED);
      const newId = edit.newId?.trim().toLowerCase();
      if (old && newId !== undefined && newId !== old.id) throw new Error(`the ID of a service cannot be changed (it is ${old.id}); change its display name instead`);
      const id = old?.id ?? newId ?? "";
      const problem = old ? undefined : idProblem(id, all.map((s) => s.id));
      if (problem) throw new Error(problem);
      const env = editEnv(edit, old);
      const names = edit.models.map((m) => {
        if (!m || typeof m !== "object" || typeof m.name !== "string") throw new Error("every model must have a string name");
        if (m.contextWindow !== undefined && typeof m.contextWindow !== "string") throw new Error("contextWindow must be a string");
        if (m.maxTokens !== undefined && typeof m.maxTokens !== "string") throw new Error("maxTokens must be a string");
        return m.name.trim();
      });
      if (names.length === 0 || names.some((n) => !n)) throw new Error("add at least one model, and give every model a name");
      const twice = names.find((n, i) => names.indexOf(n) !== i);
      if (twice) throw new Error(`the model ${twice} is listed twice`);
      const models: SavedModel[] = edit.models.map((m, i) => {
        const name = names[i]!;
        const prev = old?.models.find((x) => x.name === name);
        const settings: Record<string, string> = { ...prev?.settings };
        const set = (k: string, v: string | undefined) => (v ? (settings[k] = v) : delete settings[k]);
        if (m.contextWindow?.trim()) parseTokens(`${name}: context window`, m.contextWindow);
        if (m.maxTokens?.trim()) parseTokens(`${name}: output limit`, m.maxTokens);
        set("JADE_CONTEXT_WINDOW", m.contextWindow?.trim());
        set("JADE_MAX_TOKENS", m.maxTokens?.trim());
        set("JADE_VISION", m.vision === undefined ? undefined : m.vision ? "on" : "off");
        // 旧版设置页不发 video：沿用原来的
        if (m.video !== undefined) set("JADE_VIDEO", m.video ? "on" : undefined);
        // price：不给时沿用，null 删掉，给了的要整个写对（写错的规则不悄悄丢掉）
        const price = m.price === undefined ? prev?.price : m.price === null ? undefined : checkedPrice(name, m.price);
        return { name, settings, ...(price ? { price } : {}) };
      });
      const name = edit.name?.trim();
      const next: SavedService = { id, ...(name ? { name } : {}), ...(old?.current ? { current: names.includes(old.current) ? old.current : names[0]! } : {}), env, models };
      const clash = all.find((s) => s !== old && serviceId(s.env) === serviceId(env));
      if (clash) throw new Error(`the same service (protocol, address and key) is already saved as ${groupOf(clash)}`);
      const i = old ? all.indexOf(old) : -1;
      if (i === -1) all.push(next);
      else all[i] = next;
      return { old, models, next };
    });
    // 改的是正在用的服务：当前的配置跟着改，模型还在就接着用它；还没配置模型时用这个服务
    const current = opts.env();
    const wasCurrent = old !== undefined && hasProvider(current) && serviceId(old.env) === serviceId(current);
    if (wasCurrent || !hasProvider(current)) {
      const model = (wasCurrent ? models.find((m) => m.name === providerInfo(current).model) : undefined) ?? models[0]!;
      lastReport = undefined;
      if ((await useSaved(next, model, wasCurrent ? serviceId(old.env) : undefined)) !== true) throw failing(`saved, but could not use ${model.name}`);
    }
    return next.id;
  }

  async function deleteService(id: string): Promise<void> {
    const env = opts.env();
    // 在锁里按 ID 找：别的 jade 可能刚换了它的密钥
    await store.update((all) => {
      const s = all.find((x) => x.id === id && serviceId(x.env) !== undefined);
      if (!s) throw new Error(NOT_SAVED);
      if (hasProvider(env) && serviceId(s.env) === serviceId(env)) throw new Error(`${groupOf(s)} is in use; switch to a model of another service first`);
      removeModels(all, (x) => (x === s ? [] : x.models), env);
    });
  }

  /** 服务的模型列表，带上服务在列表里写了的上下文窗口和输出上限 */
  async function listService(service: Pick<ModelServiceEdit, "id" | "kind" | "baseURL" | "apiKey">): Promise<FetchedModel[]> {
    if (!service || typeof service !== "object") throw new Error("service must be an object");
    if (service.id !== undefined && typeof service.id !== "string") throw new Error("id must be a string");
    const old = service.id === undefined ? undefined : await savedById(service.id);
    const env = editEnv(service, old);
    const { models, error } = await fetchModels(env, opts.fetch, opts.signal);
    if (error) throw new Error(`could not fetch the model list: ${error}`);
    return models;
  }

  const fetchModelList = async (service: Pick<ModelServiceEdit, "id" | "kind" | "baseURL" | "apiKey">) => (await listService(service)).map((m) => m.name);

  return { provider: async () => Boolean(await configureProvider()), model: configureModel, catalog, choose, setEffort, services, saveService, deleteService, fetchModelList, listService };
}
