// jade/models：按 $JADE_HOME/models.json 里当前的模型和环境变量选模型服务（变量和旧 jade 的相同），外面包一层重试和限速。
// provider@1 给核心建会话用；models@1 给其他插件（压缩、子 Agent、提示词）调用模型、查看当前配置。
//
// 每个会话用自己的模型：建会话时取当时的当前模型（子会话取父会话的），记进会话日志（derived），恢复时照旧用它。
// 在会话里换模型（/model、桌面版的选择器）只换这个会话的，同时成为新会话的默认（当前的模型）；别的会话、正在跑的不受影响。
// provider@1 给核心的是一个转发的壳（设计第 10 节）：请求上带着会话用的模型，壳按它找 provider。

import path from "node:path";
import type { Block, ModelRequest, Provider } from "uncarved";
import { definePlugin, type Notice, type UI, type Updater } from "@uncarved/jade-api";
import type { Commands } from "../commands/types.ts";
import type { Models } from "./types.ts";
import { contextWindow } from "./context.ts";
import { envWithFile, hasProvider, parseTokens } from "./config.ts";
import type { Codec } from "./images.ts";
import { wellFormed } from "./well-formed.ts";
import { GENERAL, importEnvFile } from "./import.ts";
import { groupOf, publicId, serviceId, serviceOfRef, type ModelRef } from "./ref.ts";
import { isBuiltinKind, KEY_KEY, listModels, MODEL_KEY, providerFromEnv, providerInfo, providerKind, RateGate, pdfFromEnv, rpmFromEnv, effortIsSet, videoFromEnv, visionFromEnv, withEffort, withRetry, type RetriedResponse, type RetryingProvider, type RetryOptions, withSessionHeader } from "./provider.ts";
import { priceAt } from "./price.ts";
import { currentEnv, MODEL_SETTINGS, SavedStore, type Env, type SavedService } from "./saved.ts";

/** 进程级的配置交给会话里的提示用：有没有配好模型、有没有 /model、.env 在哪；warm 提前建好 provider */
let setup:
  | {
      configured(): boolean;
      command: boolean;
      envFile: string;
      warm(): void;
      /** 会话加入：登记它用的模型（子会话沿用父会话的），返回会话结束时的清理 */
      join(id: string, parent: string | undefined, read: () => ModelRef | null | undefined): () => void;
      /** 这次请求用的模型：这一轮定下的，一轮里第一次请求时是会话现在用的；记进日志之后再用 */
      refFor(id: string): ModelRef | undefined;
      /** 一轮结束：下一轮按会话那时用的模型 */
      endTurn(id: string): void;
      /** 日志里记了这个之后 */
      logged(id: string, ref: ModelRef): void;
      /** 恢复的会话就绪后读一次日志里记的模型，若有记录则通知前端刷新 */
      opened(id: string): void;
    }
  | undefined;
/** 会话打开后过这么久提前建 provider：界面先画出来，用户还在打字时就加载完 */
const WARM_AFTER_MS = 300;
/** 没配模型的提示一个进程只说一次 */
let hinted = false;
/** 重试前、限速排队的等待在状态栏上倒计时：会话 id → 开始倒计时。等待发生在进程级的 provider 里，靠请求上 ext["jade/models"] 的会话 id 找到会话 */
const countdowns = new Map<string, (ms: number, label: string) => void>();
/** 请求上记的会话 id 和它用的模型（见 session() 里的 model.before） */
const tagOf = (request: ModelRequest) => request.ext?.["jade/models"] as { session?: string; model?: ModelRef } | undefined;
const sessionOf = (request: ModelRequest) => tagOf(request)?.session;
/** 会话日志里记会话用的模型的 derived 键 */
const MODEL_REF_KEY = "jade/models/model";
/**
 * 会话用的模型：pick 是在这个进程里给它换的；logged 是日志里记的（恢复的会话），只读一次；initial 是建会话时的默认（子会话是父会话的）；
 * turn 是正在跑的这一轮用的：一轮里第一次请求时定下，这一轮结束前换了模型也不变
 */
interface Binding {
  turn?: ModelRef;
  pick?: ModelRef;
  logged?: ModelRef | null;
  /** 日志里记的；没记过时 null，还读不到时 undefined */
  read(): ModelRef | null | undefined;
  initial?: ModelRef;
}
const sameRef = (a: ModelRef | undefined, b: ModelRef | undefined) => a?.service === b?.service && a?.model === b?.model && a?.group === b?.group;
const isRef = (v: unknown): v is ModelRef => {
  const r = v as Partial<ModelRef> | undefined;
  return typeof r?.service === "string" && typeof r.group === "string" && typeof r.model === "string";
};
/** 只要 GENERAL 里的那几个变量 */
const pickGeneral = (env: Env): Env => Object.fromEntries(Object.keys(GENERAL).flatMap((k) => (env[k] === undefined ? [] : [[k, env[k]]])));
type RetryInfo = Parameters<NonNullable<RetryOptions["onRetry"]>>[0];
/** 重试前在会话里怎么显示：会话 id → 显示这一次重试。找不到会话的（子会话、-p）直接 notify */
const retryShows = new Map<string, (info: RetryInfo) => void>();
/** 重试的提示；next 是接下来做什么（"retrying in 5s"） */
const retryText = ({ attempt, retries, error }: RetryInfo, next: string) => `model request failed (${error.message}); ${next} (retry ${attempt}, at most ${retries})`;

const hasMediaBlocks = (blocks: Block[]): boolean =>
  blocks.some((b) => b.kind === "image" || b.kind === "document" || b.kind === "video" || (b.kind === "tool_result" && hasMediaBlocks(b.content)));
const hasMediaInRequest = (request: ModelRequest): boolean => request.messages.some((m) => hasMediaBlocks(m.content));

/** 请求里有图片、PDF、视频时才加载图片缩放与解码模块（vendor.ts 和 provider 共用，发请求前已加载） */
async function fit(raw: ModelRequest, video: boolean): Promise<ModelRequest> {
  const request = wellFormed(raw);
  if (!hasMediaInRequest(request)) return request;
  const [{ fitRequest }, { jpeg, PNG }] = await Promise.all([import("./images.ts"), import("./vendor.ts")]);
  return fitRequest(request, { jpeg, PNG } as unknown as Codec, { video });
}

/** 写错的 JADE_VIDEO 在创建 provider 时报错，这里当作不能看 */
const seesVideo = (snapshot: Env): boolean => {
  try {
    return videoFromEnv(snapshot);
  } catch {
    return false;
  }
};

export default definePlugin({
  async process(ctx) {
    const envFile = path.join(ctx.home, ".env");
    const modelsFile = path.join(ctx.home, "models.json");
    const store = new SavedStore(modelsFile, ctx.secrets, () => notify());
    let moved: Env = {};
    try {
      moved = await importEnvFile(envFile, path.join(ctx.home, "config.json"), store);
    } catch (e) {
      ctx.report(`could not move the model settings to models.json and .credentials.json, they stay where they are: ${e instanceof Error ? e.message : String(e)}`);
    }
    /** shell 里设的优先 */
    const withShell = (base: Env): Env => ({ ...base, ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) });
    /** 不跟着模型走的设置（config.json 的 "jade/models"），以变量的样子；写成 true、false 的是 on、off */
    const general: Env = withShell({
      ...moved,
      ...Object.fromEntries(
        Object.entries(GENERAL).flatMap(([k, name]) => {
          const v = ctx.config[name];
          return v === undefined || v === null ? [] : [[k, typeof v === "boolean" ? (v ? "on" : "off") : String(v)]];
        }),
      ),
    });
    /** 启动时的模型配置：models.json 里当前的模型；还没有时是 .env 里没能导入的（例如密钥在 shell 里） */
    const initialEnv = async (): Promise<Env> => {
      const services = await store.read();
      const current = currentEnv(services);
      if (!current) return envWithFile(envFile);
      const next = withShell(current);
      // shell 换掉了模型，而且那个模型保存过：用它自己的设置
      const model = providerInfo(next).model;
      if (serviceId(next) === serviceId(current) && model === providerInfo(current).model) return next;
      const id = serviceId(next);
      const m = id === undefined ? undefined : services.find((s) => serviceId(s.env) === id)?.models.find((x) => x.name === model);
      // 没保存过的从默认设置开始：原来那个模型的（思考力度、额外请求参数）新的不一定认
      for (const k of MODEL_SETTINGS) delete current[k];
      return withShell({ ...current, ...m?.settings });
    };
    // 当前的模型配置。改配置时整份换掉
    let env = await initialEnv();
    hinted = false;
    /** 会话 id → 它用的模型 */
    const bindings = new Map<string, Binding>();
    // 用的时候再取：jade/tui 也依赖这个插件（models@1），它在这之后才激活，这里取到的是 undefined，重试的提示就没人显示
    const ui = () => ctx.service<UI>("ui@1");
    /** 模型请求的 User-Agent：jade 和版本号，有的服务（例如基元律动的 clientApp）按它在用量里区分客户端 */
    const userAgent = () => {
      const version = ctx.service<Updater>("update@1")?.version;
      return version ? `jade/${version}` : "jade";
    };
    const watchers = new Set<() => void>();
    const notify = () => {
      for (const fn of watchers) {
        try {
          fn();
        } catch {
          // 订阅者的错不连累模型配置
        }
      }
    };

    const notConfigured = () =>
      new Error(
        `no model is configured. Run /model in a session, or put one of these in ${envFile} or the shell:\n` +
          "  ANTHROPIC_API_KEY=...                                  (Claude)\n" +
          "  OPENAI_API_KEY=...                                     (OpenAI)\n" +
          "  OPENAI_COMPAT_BASE_URL=... and OPENAI_COMPAT_MODEL=... (an OpenAI-compatible service)",
      );

    let made: Promise<RetryingProvider> | undefined;
    // 用创建时的这份配置：之后换了配置，新的一份自己建 provider
    const build = (snapshot: Env): Promise<RetryingProvider> => {
      return (async () => {
        // 学到新的上限不提示：它会一降再降，每次一条；真要等的时候状态栏有倒计时
        const gate = new RateGate({ rpm: rpmFromEnv(snapshot) });
        return withRetry(await providerFromEnv({ ...pickGeneral(general), ...snapshot }, { "user-agent": userAgent() }), {
          gate,
          onWait: ({ delayMs, request }) => countdowns.get(sessionOf(request) ?? "")?.(delayMs, "rate limited, sending in"),
          // 不属于哪个会话的（后台的请求）不提示：最后还是失败时发起它的插件会说
          onRetry: (info) => retryShows.get(sessionOf(info.request) ?? "")?.(info),
        });
      })();
    };

    // 第一次用时才创建：配置写错时错误出现在这一轮里，而不是让插件激活失败、连会话都打不开
    const provider = (): Promise<RetryingProvider> => {
      if (!hasProvider(env)) return Promise.reject(notConfigured());
      if (made) return made;
      const p = build(env);
      made = p;
      // 创建失败时下次重试（例如密钥刚填上）
      p.catch(() => {
        if (made === p) made = undefined;
      });
      return p;
    };

    /** 保存过的模型的 provider，按配置缓存：models.json 里的密钥或设置改了就另建一份 */
    const savedProviders = new Map<string, Promise<RetryingProvider>>();
    const cachedBuild = (snapshot: Env): Promise<RetryingProvider> => {
      const key = JSON.stringify(snapshot);
      const cached = savedProviders.get(key);
      if (cached) return cached;
      const p = build(snapshot);
      savedProviders.set(key, p);
      // 创建失败时下次重试
      p.catch(() => savedProviders.delete(key));
      return p;
    };
    /**
     * 名字是 name 的模型用哪份配置：保存过的优先；"current" 是 当前的模型本身；
     * 都不是时为 undefined（没配模型，或当前服务不是内置的那几种）
     */
    const resolve = (name: string, services: SavedService[]): Env | "current" | undefined => {
      for (const s of services) {
        const m = s.models.find((x) => x.name === name);
        const kind = providerKind(s.env);
        if (!m || !isBuiltinKind(kind)) continue;
        return { ...s.env, ...m.settings, JADE_PROVIDER: kind, [MODEL_KEY[kind]]: m.name };
      }
      if (!hasProvider(env)) return undefined;
      // 没保存过的当前模型（例如只在 shell 里设了）
      if (providerInfo(env).model === name) return "current";
      // 当前服务上的另一个模型（没保存过）：用这个服务的地址和密钥，不带当前模型自己的设置，用服务的默认值
      const kind = providerKind(env);
      if (!isBuiltinKind(kind)) return undefined;
      const snapshot: Env = { ...env, JADE_PROVIDER: kind, [MODEL_KEY[kind]]: name };
      for (const k of MODEL_SETTINGS) delete snapshot[k];
      return snapshot;
    };
    const saved = async (name: string): Promise<RetryingProvider> => {
      const found = resolve(name, await store.read());
      if (found === "current") return provider();
      if (found) return cachedBuild(found);
      if (!hasProvider(env)) throw notConfigured();
      throw new Error(`model ${JSON.stringify(name)} is not one of the models saved by /model (${modelsFile})`);
    };

    // 同步的：jade/cost 每个回复都要查单价
    const savedNow = () => store.now();
    const price: NonNullable<Models["price"]> = (name, at) => {
      const services = savedNow();
      // 当前服务上的同名模型优先（不同服务上同一个模型可以不同价）
      const here = hasProvider(env) ? services.find((s) => isBuiltinKind(providerKind(s.env)) && sameService(s.env, env)) : undefined;
      const m = [...(here ? [here] : []), ...services].flatMap((s) => s.models).find((x) => x.name === name && x.price);
      return m?.price ? priceAt(m.price, at) : undefined;
    };

    /** 当前的模型（新会话用的默认）；没配模型或者不是内置的服务时 undefined */
    const defaultRef = (): ModelRef | undefined => {
      if (!hasProvider(env) || !isBuiltinKind(providerKind(env))) return undefined;
      const service = publicId(env);
      const s = savedNow().find((x) => publicId(x.env) === service);
      return { service, group: groupOf(s ?? { id: "", env: env as Record<string, string>, models: [] }), model: providerInfo(env).model };
    };
    /** 会话用的模型：在这个进程里换过的，日志里记的，建会话时的默认，都没有时是现在的默认 */
    const refOf = (id: string): ModelRef | undefined => {
      const b = bindings.get(id);
      if (!b) return defaultRef();
      if (b.pick) return b.pick;
      // 恢复的会话：日志里记的那个。会话的状态还读不到时下次再读
      if (b.logged === undefined) {
        const r = b.read();
        if (r !== undefined) b.logged = r;
      }
      return b.logged ?? b.initial ?? defaultRef();
    };
    /** 会话开着，并且知道它用哪个模型（恢复中的会话还读不到日志，refOf 给的是默认的） */
    const readable = (id: string): boolean => {
      const b = bindings.get(id);
      if (!b) return false;
      refOf(id);
      return b.pick !== undefined || b.logged !== undefined;
    };
    /** 会话此刻在用的模型：一轮在跑时是这一轮定下的（中途换的从下一轮起用），否则同 refOf */
    const activeOf = (id: string): ModelRef | undefined => bindings.get(id)?.turn ?? refOf(id);
    /** 会话改用 ref，并通知前端 */
    const pickFor = (id: string | undefined, ref: ModelRef | undefined) => {
      const b = id === undefined ? undefined : bindings.get(id);
      if (!b || !ref) return;
      b.pick = ref;
      notify();
    };
    /**
     * ref 这个模型用哪份配置："current" 是 当前的模型；否则是保存过的（按服务 id 找，找不到时按服务的名字，例如换了密钥）。
     * 都找不到时 undefined（服务或模型删掉了）
     */
    const envOfRef = (ref: ModelRef): Env | "current" | undefined => {
      if (hasProvider(env) && isBuiltinKind(providerKind(env)) && publicId(env) === ref.service && providerInfo(env).model === ref.model) return "current";
      const services = savedNow().filter((x) => isBuiltinKind(providerKind(x.env)) && x.models.some((m) => m.name === ref.model));
      const s = serviceOfRef(services, ref);
      const m = s?.models.find((x) => x.name === ref.model);
      const kind = s && providerKind(s.env);
      if (!s || !m || !kind || !isBuiltinKind(kind)) return undefined;
      return { ...s.env, ...m.settings, JADE_PROVIDER: kind, [MODEL_KEY[kind]]: m.name };
    };
    /** 发给 ref 这个模型（没有时是 当前的模型） */
    const send = async (request: ModelRequest, ref: ModelRef | undefined, options: Parameters<RetryingProvider["complete"]>[1]) => {
      await store.ready();
      const found = ref ? envOfRef(ref) : "current";
      if (!found) throw new Error(`this session uses ${ref!.model} (${ref!.group}), which is no longer saved in ${modelsFile}; choose another model for this session with /model`);
      const p = found === "current" ? await provider() : await cachedBuild(found);
      return p.complete(await fit(request, seesVideo(found === "current" ? env : found)), options);
    };
    /** 请求上带的模型（session() 的 model.before 加的）；没有时按会话找 */
    const refOfRequest = (request: ModelRequest) => {
      const tag = tagOf(request);
      return tag?.model ?? (tag?.session ? activeOf(tag.session) : undefined);
    };

    // 发出前缩小图片、限制图片的总量（images.ts）：所有请求都经这两个函数
    const current: RetryingProvider["complete"] = (request, options) => send(request, refOfRequest(request), options);
    const complete: Models["complete"] = (request, { model, session, ...options }) =>
      model
        ? saved(model).then(async (p) => {
            const found = resolve(model, savedNow());
            return p.complete(await fit(request, found === "current" ? seesVideo(env) : found ? seesVideo(found) : false), options);
          })
        : send(request, session ? activeOf(session) : refOfRequest(request), options);

    setup = {
      configured: () => hasProvider(env),
      command: false,
      envFile,
      warm: () => void provider().catch(() => {}),
      join(id, parent, read) {
        // 子会话沿用父会话这一轮用的模型（父会话这一轮里换了模型，新的从它下一轮才用）
        const from = parent === undefined ? defaultRef() : (bindings.get(parent)?.turn ?? refOf(parent));
        bindings.set(id, { read, ...withRef(from) });
        return () => void bindings.delete(id);
      },
      refFor(id) {
        const b = bindings.get(id);
        if (!b) return refOf(id);
        return (b.turn ??= refOf(id));
      },
      endTurn(id) {
        const b = bindings.get(id);
        if (!b) return;
        const was = b.turn;
        b.turn = undefined;
        // 这一轮里换过模型：current(session) 从现在起说的是新的，前端（状态栏、压缩的阈值）重新取
        if (was && !sameRef(was, refOf(id))) notify();
      },
      logged(id, ref) {
        const b = bindings.get(id);
        if (b) b.logged = ref;
      },
      opened(id) {
        const b = bindings.get(id);
        if (!b || b.logged !== undefined) return;
        const ref = refOf(id);
        if (b.logged && !sameRef(ref, b.initial)) notify();
      },
    };

    // 转发的 provider：会话创建时固定的是这个壳，/model 之后下一次请求就用新的配置
    ctx.provide("provider@1", { id: "jade/models", complete: current } satisfies Provider);

    /** 一份配置的模型是什么样的（models@1 的 current、describe） */
    const describe = (snapshot: Env): NonNullable<ReturnType<Models["current"]>> => {
      const info = providerInfo(snapshot);
      let vision = true;
      try {
        vision = visionFromEnv(snapshot);
      } catch {
        // 写错的 JADE_VISION 在创建 provider 时报错，这里当作不能看
        vision = false;
      }
      let pdf = false;
      try {
        pdf = pdfFromEnv(snapshot);
      } catch {
        // 写错的 JADE_PDF 在创建 provider 时报错，这里当作不能读
      }
      let maxTokens: number | undefined;
      try {
        maxTokens = snapshot.JADE_MAX_TOKENS ? parseTokens("JADE_MAX_TOKENS", snapshot.JADE_MAX_TOKENS) : undefined;
      } catch {
        // 写错的在创建 provider 时报错
      }
      return {
        kind: info.kind,
        model: info.model,
        via: via(info.kind, info.baseURL),
        contextWindow: contextWindow(info.model, snapshot),
        vision,
        pdf,
        video: seesVideo(snapshot),
        ...(maxTokens === undefined ? {} : { maxTokens }),
        ...(snapshot.JADE_EFFORT ? { effort: snapshot.JADE_EFFORT } : {}),
      };
    };

    /** ref 这个模型是什么样的；删掉了时说不出（请求时会报错） */
    const modelOfRef = (ref: ModelRef) => {
      const found = envOfRef(ref);
      return found === "current" ? describe(env) : found ? describe(found) : undefined;
    };
    const currentModel: Models["current"] = (session) => {
      if (session === undefined) return hasProvider(env) ? describe(env) : undefined;
      // 一轮在跑时是这一轮发给的模型：压缩的阈值、PDF/图片能不能直接发都要按它，中途换的从下一轮起才算
      const ref = activeOf(session);
      return ref && modelOfRef(ref);
    };
    const savedNames = async () => {
      const names = (await store.read()).flatMap((s) => (isBuiltinKind(providerKind(s.env)) ? s.models.map((m) => m.name) : []));
      return [...new Set(names)];
    };

    ctx.provide("models@1", (caller) => ({
      current: currentModel,
      describe(name) {
        // 同步的：models.json 读按修改时间缓存的那份（同 price）
        const found = resolve(name, savedNow());
        if (found === "current") return describe(env);
        return found ? describe(found) : undefined;
      },
      withEffort(request, effort, { unlessSet, model, session } = {}) {
        if (unlessSet) {
          const ref = model === undefined && session !== undefined ? activeOf(session) : undefined;
          const found = model !== undefined ? resolve(model, savedNow()) : ref ? envOfRef(ref) : "current";
          if (found && effortIsSet(found === "current" ? env : found)) return request;
        }
        return withEffort(request, effort);
      },
      complete,
      price,
      list: () => listModels(env),
      saved: savedNames,
      async options(session) {
        // 正在恢复、还读不到日志里记的模型的也算没打开：给出默认的话前端先显示错的，再变成对的
        if (session !== undefined && !readable(session)) throw new Error(`no open session ${session}`);
        const [savedList, groups] = await Promise.all([
          savedNames().catch(() => []),
          quiet()
            .then((c) => c.catalog(session === undefined ? undefined : refOf(session)))
            .catch(() => undefined),
        ]);
        // 和 groups 里标的是同一个：一轮进行中换了模型时是新选的那个（current(session) 还是这一轮用的）
        const ref = session === undefined ? undefined : refOf(session);
        const cur = ref ? modelOfRef(ref) : currentModel(session);
        // 会话记着的模型删掉了：说出是哪个，前端提示（不拿默认顶替）
        const lost = !cur ? ref?.model : undefined;
        return { ...(cur ? { current: cur.model } : {}), ...(lost ? { missing: lost } : {}), saved: savedList, ...(groups ? { groups } : {}) };
      },
      catalog: async (session) => (await quiet()).catalog(session === undefined ? undefined : refOf(session)),
      async choose(group, name, session) {
        if (session !== undefined && !bindings.has(session)) throw new Error(`no open session ${session}`);
        await (await quiet()).choose(group, name);
        // 换成了 当前的模型（选的本来就是它时什么都没改）：给了会话时这个会话也改用它
        if (session !== undefined) pickFor(session, defaultRef());
      },
      async setEffort(group, name, effort) {
        await (await quiet()).setEffort(group, name, effort ?? undefined);
        // 改的可能是某个会话正在用、但不是 当前的模型：前端要重新取
        notify();
      },
      services: async () => (await quiet()).services(),
      saveService: async (edit) => (await quiet()).saveService(edit),
      deleteService: async (id) => (await quiet()).deleteService(id),
      fetchModelList: async (service) => (await quiet()).fetchModelList(service),
      listService: async (service) => (await quiet()).listService(service),
      subscribe(fn: () => void) {
        if (typeof fn !== "function") throw new Error("subscribe listener must be a function");
        watchers.add(fn);
        const off = () => void watchers.delete(fn);
        caller.onDispose(off);
        return off;
      },
    }) satisfies Models);

    /** /model 改了配置：换掉 provider；配置不完整时抛出，旧的配置和 provider 继续用 */
    const apply = async (config: Env) => {
      const next = withShell(config);
      const before = { env, provider: made };
      env = next;
      made = undefined;
      try {
        await provider();
      } catch (e) {
        env = before.env;
        made = before.provider;
        throw e;
      }
      notify();
    };

    /** 不问人的配置（models@1 的 catalog、choose、setEffort）：按需加载 configure.ts，出错时抛出说过的原因 */
    const quiet = async () => {
      const { configurator } = await import("./configure.ts");
      return configurator({
        store,
        env: () => env,
        apply,
        report: () => {},
        ui: { select: () => Promise.resolve(undefined), input: () => Promise.resolve(undefined) } as unknown as UI,
        signal: new AbortController().signal,
      });
    };

    const commands = ctx.service<Commands>("commands@1");
    setup.command = commands !== undefined;
    commands?.register({
      name: "model",
      args: "[name]",
      description: "switch models, or add one with its provider, API key and limits",
      // 只改配置，不碰会话：模型工作时也立即执行
      instant: true,
      async run(args, c) {
        const { configurator } = await import("./configure.ts");
        const configure = configurator({
          store,
          env: () => env,
          apply,
          report: (text) => c.print(text),
          ui: c.ui,
          signal: c.signal,
          // 选定的模型给打这条命令的会话用（当前的模型已经换成了它，新会话也用它）
          onUse: () => pickFor(c.sessions.current?.id, defaultRef()),
          // 菜单里标的是这个会话用的模型
          current: () => {
            const id = c.sessions.current?.id;
            return id === undefined ? undefined : refOf(id);
          },
        });
        await configure.model(args.trim() || undefined);
      },
    });
  },

  session(ctx) {
    const ui = ctx.service<UI>("ui@1");
    // 还没配模型：告诉用户怎么配。/model 当场就能配好，不用重启；没有这条命令时只能改文件
    if (setup && !setup.configured() && !hinted && ui?.interactive) {
      hinted = true;
      const file = `put ANTHROPIC_API_KEY=... (or OPENAI_API_KEY=...) in ${setup.envFile}, then restart jade`;
      ui.notify(setup.command ? `No model is configured yet. Type /model to set one up, or ${file}.` : `No model is configured yet. To set one up, ${file}.`, "warning");
    }
    // 提前建好 provider：Anthropic 的 SDK 加载要一百多毫秒，期间界面不动，放在第一次发消息时就是"卡一下"。
    // 失败时不说：provider() 不缓存失败，第一次真正请求时照常在那一轮里报错
    if (setup?.configured() && ui?.interactive && ctx.session.parent === undefined) {
      const warm = setTimeout(() => setup?.warm(), WARM_AFTER_MS);
      warm.unref?.();
      ctx.signal.addEventListener("abort", () => clearTimeout(warm));
    }
    // 回复被输出上限截断：上限是这里的配置（JADE_MAX_TOKENS），只有这里知道怎么改
    ctx.kernel.hook({
      kind: "observe",
      point: "event",
      fn: (e) => {
        if (e.type === "turn.ended" && (e.data as { reason?: string }).reason === "max_tokens" && setup?.command) {
          ui?.notify("if replies keep getting cut off, raise the output limit with /model", "info");
        }
      },
    });
    // 限速排队时（还有前端不能改写提示时的重试前）状态栏倒计时，不然几十秒里只看到"在请求"，像卡住了。子会话没有状态栏，不用做
    let timer: ReturnType<typeof setInterval> | undefined;
    const stopCountdown = () => {
      if (timer === undefined) return;
      clearInterval(timer);
      timer = undefined;
      ctx.status?.(undefined);
    };
    const safe = (fn: () => void) => {
      try {
        fn();
      } catch {
        // 前端不在了
      }
    };
    // 一个请求接连重试时只用一条提示（前端能原地改写时）：倒计时、第几次重试都改在这一条上，
    // 请求有了结果就停在结果上。之后的请求再重试是新的一条
    let retry: { notice: Notice; info: RetryInfo; timer?: ReturnType<typeof setInterval> } | undefined;
    const endRetry = (outcome: string, level: "info" | "warning") => {
      const r = retry;
      if (!r) return;
      retry = undefined;
      clearInterval(r.timer);
      safe(() => r.notice.update(`model request failed (${r.info.error.message}); ${outcome}`, level));
    };
    // 每段对话的每次请求都带上这段对话的 id（X-Session-Id）。子会话是另一段对话，带自己的 id
    ctx.kernel.hook({
      kind: "transform",
      point: "model.before",
      fn: (req) => withSessionHeader(req, ctx.session.id),
    });
    // 子会话没有状态栏，但重试的提示一样要原地倒计时：不登记的话它的重试只能走进程级的 notify，一直停在"retrying in 60s"
    {
      const id = ctx.session.id;
      const countdown = (ms: number, label: string) => {
        if (!ctx.status) return;
        stopCountdown();
        const until = Date.now() + ms;
        const tick = () => {
          const left = Math.ceil((until - Date.now()) / 1000);
          if (left <= 0) return stopCountdown();
          ctx.status?.({ text: `${label} ${left}s`, tone: "warn" });
        };
        timer = setInterval(tick, 1000);
        tick();
      };
      if (ctx.status) countdowns.set(id, countdown);
      retryShows.set(id, (info) => {
        const until = Date.now() + info.delayMs;
        const text = () => {
          const left = Math.ceil((until - Date.now()) / 1000);
          return retryText(info, left > 0 ? `retrying in ${left}s` : "retrying now");
        };
        let r = retry;
        if (r) {
          clearInterval(r.timer);
          r.info = info;
          const shown = r;
          safe(() => shown.notice.update(text(), "warning"));
        } else {
          const notice = ui?.notice?.(text(), "warning");
          // 前端不能改写：每次重试一条提示，倒计时放在状态栏上
          if (!notice) {
            ui?.notify(text(), "warning");
            return countdown(info.delayMs, "retrying in");
          }
          r = retry = { notice, info };
        }
        const shown = r;
        shown.timer = setInterval(() => {
          if (Date.now() >= until) clearInterval(shown.timer);
          safe(() => shown.notice.update(text(), "warning"));
        }, 1000);
      });
      ctx.signal.addEventListener("abort", () => {
        stopCountdown();
        clearInterval(retry?.timer);
        countdowns.delete(id);
        retryShows.delete(id);
      });
      // 会话用的模型：建会话时的默认（子会话是父会话的），恢复的会话是日志里记的。
      // 经 ctx.effect 登记（start 同步执行，session() 返回时已经登记好）：作用域关闭或回滚时去掉
      void ctx.effect(() =>
        setup?.join(id, ctx.session.parent?.sessionId, () => {
          try {
            const v = ctx.session.state().derived[MODEL_REF_KEY];
            return isRef(v) ? v : null;
          } catch {
            // session() 里还读不到会话的状态
            return undefined;
          }
        }),
      );
      // 恢复的历史会话在 Runtime.resume 完成后才读得到日志里的模型：就绪后通知前端刷新选择器与用量上下文窗口
      ctx.session.afterTurn(() => setup?.opened(id));
      // ext[provider id] 由那个 provider 解释（4.7），这里的 provider 就是 jade/models，别的 provider 不看。
      // 用的模型先记进日志再发（I-5），恢复会话时接着用它
      ctx.kernel.hook({
        kind: "transform",
        point: "model.before",
        fn: async (req, hook) => {
          const ref = setup?.refFor(id);
          if (ref) {
            const logged = hook.derived[MODEL_REF_KEY];
            if (!isRef(logged) || !sameRef(logged, ref)) await hook.record(MODEL_REF_KEY, ref);
            setup?.logged(id, ref);
          }
          return { ...req, ext: { ...req.ext, "jade/models": { session: id, ...(ref ? { model: ref } : {}) } } };
        },
      });
      // 中断或失败时等待也就不算数了
      ctx.kernel.hook({
        kind: "observe",
        point: "event",
        fn: (e) => {
          if (e.type !== "turn.ended") return;
          setup?.endTurn(id);
          stopCountdown();
          // 没等到成功这一轮就结束了（中断、重试次数用完）：倒计时不再算数
          endRetry("stopped retrying", "warning");
        },
      });
    }
    // 重试过的请求：把每次失败写进会话日志，事后能查到为什么慢、为什么重新输出（插件事件，不进上下文）
    ctx.kernel.hook({
      kind: "observe",
      point: "model.after",
      fn: async (res, hook) => {
        stopCountdown();
        const retries = (res as RetriedResponse).retries;
        if (!retries?.length) return;
        // 重试中的提示只说了"在重试"，成功了也要说一声，不然看起来像重试到一半没了
        const waited = Math.round(retries.reduce((ms, r) => ms + r.delayMs, 0) / 1000);
        const after = `${retries.length} ${retries.length === 1 ? "retry" : "retries"} (${waited}s of waiting)`;
        if (retry) endRetry(`succeeded after ${after}`, "info");
        else ui?.notify(`model request succeeded after ${after}`, "info");
        await hook.emit("retried", { retries });
      },
    });
  },
});

const withRef = (ref: ModelRef | undefined) => (ref ? { initial: ref } : {});

/** 两份配置是不是同一个服务：类型、地址、密钥都相同 */
function sameService(a: Env, b: Env): boolean {
  try {
    const x = providerInfo(a);
    const y = providerInfo(b);
    const kind = providerKind(a);
    return isBuiltinKind(kind) && x.kind === y.kind && (x.baseURL ?? "") === (y.baseURL ?? "") && a[KEY_KEY[kind]] === b[KEY_KEY[kind]];
  } catch {
    return false;
  }
}

function via(kind: string, baseURL: string | undefined): string {
  const host = baseURL ? safeHost(baseURL) : undefined;
  if (kind === "anthropic") return host && host !== "api.anthropic.com" ? `the Anthropic API at ${host}` : "the Anthropic API";
  if (kind === "openai") return host && host !== "api.openai.com" ? `the OpenAI Responses API at ${host}` : "the OpenAI API";
  return host ? `an OpenAI-compatible API at ${host}` : `the ${kind} provider`;
}

function safeHost(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}
