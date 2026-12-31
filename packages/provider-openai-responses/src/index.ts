// OpenAI Responses 格式（/responses）的 provider，零依赖，基于 fetch + SSE。
//
// - 无状态：默认 store: false，每次发送完整历史（I-4：投影由日志计算，不依赖服务端保存的历史）
// - 模型输出的每个 item 原样存进块的 ext，回传时原样发回（I-6），
//   推理模型的 encrypted_content 因此能跨轮保留

import { ProviderError, type Block, type Message, type ModelRequest, type Origin, type Provider, type StopReason, type Usage } from "uncarved";

export const PROVIDER_ID = "openai-responses";

/** ModelRequest.ext[PROVIDER_ID] 的格式（4.7） */
export interface OpenAIResponsesExt {
  /** 合并进请求体 */
  body?: Record<string, unknown>;
  /** 合并进请求头 */
  headers?: Record<string, string>;
}

// 由 ModelRequest 生成、或决定如何回传历史和解析响应的字段，不能通过 extraBody / ext 覆盖。
// previous_response_id 会让服务端在完整历史之前再拼一份历史（I-4：投影只由日志计算）
const RESERVED = ["input", "instructions", "tools", "stream", "store", "include", "previous_response_id"];

export interface OpenAIResponsesOptions {
  /** 例如 https://api.openai.com/v1 */
  baseURL: string;
  apiKey?: string;
  model: string;
  maxTokens?: number;
  reasoning?: { effort?: "minimal" | "low" | "medium" | "high"; summary?: "auto" | "concise" | "detailed" };
  /** 默认 false。为 true 时服务端保存响应，回传的 item 保留 id */
  store?: boolean;
  /** 每次请求都合并进请求体，ext 中的 body 覆盖它 */
  extraBody?: Record<string, unknown>;
  /** 每次请求都合并进请求头，ext 中的 headers 覆盖它 */
  headers?: Record<string, string>;
  /** 多久没收到任何数据（等响应头、流中两段数据之间）就中断并重试，毫秒；0 表示不限。默认 DEFAULT_IDLE_TIMEOUT_MS */
  idleTimeoutMs?: number;
  /**
   * 把工具结果里的图片（读取的图片文件、截图）发给模型，放在紧跟工具结果的 user 消息里。
   * 默认 false：不支持图片的模型收到图片会拒绝整个请求，而图片会一直留在历史里，之后每次请求都会失败
   */
  toolResultImages?: boolean;
  /**
   * 请求带上的 prompt_cache_key：同一个 key 的请求优先路由到同一台缓存了前缀的机器，提高缓存命中率。
   * 不给时，baseURL 是 api.openai.com 的每个 provider 实例用一个随机 key；其他地址（代理、兼容服务）不发，
   * 它们不一定认这个参数。传 null 表示不发
   */
  promptCacheKey?: string | null;
  /**
   * 不在服务端保存（store: false）时，没有 encrypted_content 的推理 item 也把原文发回去，只发这一轮的（最近一条不带工具调用的回复之后的）。
   * 有的兼容服务不给加密内容，不发时模型每次工具调用之后都看不到自己想过什么，会把同样的分析从头再做一遍。
   * 服务端拒绝请求（400、422、500，除非说的是请求太长）时去掉它们重发，重发成功就说明是它们的问题，这个实例之后不再发。有加密内容的总是发回，不受这个选项影响。
   * 默认 false：不是每个服务都接受
   */
  replayReasoning?: boolean;
  /** 可替换，便于测试 */
  fetch?: typeof fetch;
}

/** 服务端返回的 output item，字段按原样保留 */
interface Item {
  type: string;
  id?: string;
  [key: string]: unknown;
}

/** 增量是第几个 item 的：不同的 item 在回复里是分开的块 */
const at = (ev: StreamEvent) => (ev.output_index !== undefined ? { index: ev.output_index } : {});

interface StreamEvent {
  type: string;
  delta?: string;
  item?: Item;
  output_index?: number;
  response?: {
    model?: string;
    status?: string;
    output?: Item[];
    incomplete_details?: { reason?: string } | null;
    error?: { code?: string; message?: string } | null;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      input_tokens_details?: { cached_tokens?: number };
    } | null;
  };
  message?: string;
  /** type 为 error 时的错误码 */
  code?: string | null;
  /** 也有服务端把错误码和消息放在这里面 */
  error?: { code?: string | null; message?: string } | null;
}

/** 合并请求头，后面的覆盖前面的。名字不分大小写：只差大小写的两个键，fetch 会把值拼在一起而不是覆盖 */
function mergeHeaders(...sources: Array<Record<string, string> | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of sources) for (const [k, v] of Object.entries(s ?? {})) out[k.toLowerCase()] = v;
  return out;
}

export function openaiResponsesProvider(opts: OpenAIResponsesOptions): Provider {
  const doFetch = opts.fetch ?? fetch;
  const url = `${opts.baseURL.replace(/\/$/, "")}/responses`;
  const store = opts.store ?? false;
  const cacheKey = opts.promptCacheKey === undefined ? (isOpenAI(opts.baseURL) ? crypto.randomUUID() : undefined) : (opts.promptCacheKey ?? undefined);
  let replay = opts.replayReasoning ?? false;
  /** 带着没加密的推理时返回 500、去掉就成功的次数 */
  let faults = 0;

  return {
    id: PROVIDER_ID,
    async complete(req, { signal, onDelta }) {
      const ext = (req.ext?.[PROVIDER_ID] ?? {}) as OpenAIResponsesExt;
      const extra = { ...opts.extraBody, ...ext.body };
      const reserved = RESERVED.find((k) => k in extra);
      if (reserved) throw new Error(`${PROVIDER_ID}: extra body must not set "${reserved}"`);

      const instructions = req.system.map((s) => s.text).filter((t) => t.trim()).join("\n\n");
      const idleMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
      let idle = idleTimer(signal, idleMs);
      try {
        const request = (input: Item[]): RequestInit => {
          const body = JSON.stringify({
            model: opts.model,
            stream: true,
            store,
            // 不在服务端保存时，推理内容只能以加密形式带回来再发回去
            ...(store ? {} : { include: ["reasoning.encrypted_content"] }),
            ...(instructions ? { instructions } : {}),
            ...(opts.maxTokens ? { max_output_tokens: opts.maxTokens } : {}),
            ...(opts.reasoning ? { reasoning: opts.reasoning } : {}),
            ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
            ...extra,
            input,
            ...(req.tools.length > 0
              ? {
                  tools: req.tools.map((t) => ({
                    type: "function",
                    name: t.name,
                    description: t.description,
                    parameters: t.inputSchema,
                    // Responses API 默认 strict，会拒绝大多数普通的 JSON Schema
                    strict: false,
                  })),
                }
              : {}),
          });
          return {
            method: "POST",
            signal: idle.signal,
            headers: mergeHeaders({ "content-type": "application/json", ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}) }, opts.headers, ext.headers),
            body,
          };
        };
        // 用到时再取 idle：重发时换了新的
        const sendUp = ((to: string, init: RequestInit) => upload(doFetch, to, init, idle)) as typeof fetch;
        const toolImages = opts.toolResultImages ?? false;
        const input = toInput(req, store, toolImages, replay);
        const replayed = !store && input.some((i) => i.type === "reasoning" && !i.encrypted_content);
        const res = await send(sendUp, url, signal, request(input)).catch(async (err: unknown) => {
          if (!replayed || !mayRejectReasoning(err)) throw err;
          // 换一个新的：读错误内容时可能已经超时，旧的 signal 中止了，拿它发请求会马上失败
          idle.stop();
          idle = idleTimer(signal, idleMs);
          const again = await send(sendUp, url, signal, request(toInput(req, store, toolImages, false))).catch((e: unknown) => {
            throw resendFailure(err, e);
          });
          // 去掉就好了：之后不再发。500 也可能只是碰巧出错，第二次才算数
          if (err.status !== 500 || ++faults > 1) replay = false;
          return again;
        });
        // 响应头到了：等第一段数据重新计时
        idle.touch();

        let model = (extra.model as string | undefined) ?? opts.model;
        const done: Item[] = [];
        let final: StreamEvent["response"];

        try {
          for await (const ev of readSSE(watched(res.body, idle))) {
            switch (ev.type) {
              case "response.created":
                if (ev.response?.model) model = ev.response.model;
                break;
              case "response.output_text.delta":
                if (ev.delta) onDelta?.({ kind: "text", text: ev.delta, ...at(ev) });
                break;
              case "response.reasoning_summary_text.delta":
              // 规范里的思考原文：OpenAI 自己的模型不给，开源权重模型和不少兼容服务端（例如 Nex）只给这个
              case "response.reasoning_text.delta":
                if (ev.delta) onDelta?.({ kind: "thinking", text: ev.delta, ...at(ev) });
                break;
              case "response.function_call_arguments.delta":
                if (ev.delta) onDelta?.({ kind: "tool_input", text: ev.delta, ...at(ev) });
                break;
              // 工具名在这里就有：参数还没来就知道要调用什么
              case "response.output_item.added":
                if (ev.item?.type === "function_call" && typeof ev.item.name === "string" && ev.item.name) {
                  onDelta?.({ kind: "tool_input", text: "", name: ev.item.name, ...at(ev) });
                }
                break;
              case "response.output_item.done":
                if (ev.item) done[ev.output_index ?? done.length] = ev.item;
                break;
              case "response.completed":
              case "response.incomplete":
                final = ev.response;
                break;
              case "response.failed": {
                const code = ev.response?.error?.code;
                throw new ProviderError(`${PROVIDER_ID} response failed: ${ev.response?.error?.message ?? "unknown error"}`, {
                  retryable: code === "server_error" || code === "rate_limit_exceeded",
                });
              }
              case "error": {
                const code = ev.code ?? ev.error?.code;
                throw new ProviderError(`${PROVIDER_ID} stream error: ${ev.message ?? ev.error?.message ?? "unknown error"}`, {
                  retryable: code === "server_error" || code === "rate_limit_exceeded",
                });
              }
            }
          }
        } catch (err) {
          throw streamError(err, signal);
        }
        // 没有收到最终响应就断开，多半是连接中断
        if (!final) throw new ProviderError(`${PROVIDER_ID} stream ended without a final response`, { retryable: true });
        if (final.model) model = final.model;

        // 以流里的 done item 为准；有的没收到 done（或服务端根本不发），按位置用最终响应里的补上
        const output = final.output ?? [];
        const items = Array.from({ length: Math.max(done.length, output.length) }, (_, i) => done[i] ?? output[i]).filter(Boolean) as Item[];
        const origin: Origin = { by: "model", provider: PROVIDER_ID, model };
        const seen = new Set<string>();
        const content = items.flatMap((item) => toBlocks(item, origin, seen));
        const u = final.usage;
        const usage: Usage | undefined = u
          ? { inputTokens: u.input_tokens, outputTokens: u.output_tokens, cacheReadTokens: u.input_tokens_details?.cached_tokens }
          : undefined;

        return { provider: PROVIDER_ID, model, content, stopReason: toStopReason(final, content), usage };
      } finally {
        idle.stop();
      }
    },
  };
}

/** 默认多久没收到任何数据就当作连接卡住。有的模型思考时几分钟不发任何数据，太短会中断正常的回复 */
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
/** 小的请求体上传按至少这么快算（字节/毫秒，约 0.5 Mbps） */
const UPLOAD_BYTES_PER_MS = 64;
/** 请求体比这大（字节）就分块上传，见 upload */
const STREAM_OVER = 1024 * 1024;
/** 一块多大（字节） */
const UPLOAD_CHUNK = 64 * 1024;
/** 分块上传时最多跟随几次重定向 */
const MAX_REDIRECTS = 5;
/** 重定向到别的网站时还带着的请求头 */
const PUBLIC_HEADERS = new Set(["accept", "anthropic-beta", "anthropic-version", "content-length", "content-type", "user-agent"]);

interface Idle {
  /** 设了时限 */
  enabled: boolean;
  /** 用户取消或超时都会中断它 */
  signal: AbortSignal;
  /** 重新计时（收到数据了）；extra：这一次多等多少毫秒 */
  touch(extra?: number): void;
  stop(): void;
}

/**
 * 空闲计时：服务端有时接受了请求却一直不回（不给响应头，或者流到一半不再发数据），不设时限就会一直等到用户手动取消。
 * 超时后中断请求，抛出可重试的错误，交给重试重新请求
 */
function idleTimer(parent: AbortSignal, ms: number): Idle {
  const ctrl = new AbortController();
  const abort = () => ctrl.abort(parent.reason);
  if (parent.aborted) abort();
  else parent.addEventListener("abort", abort, { once: true });
  // 0、负数或超出 setTimeout 范围（会被当成 1ms）时不计时
  const longest = 2 ** 31 - 1;
  const enabled = ms > 0 && ms <= longest;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // 停了以后，没传完的请求体可能还在被取走：不再计时
  let stopped = false;
  const touch = (extra = 0) => {
    if (!enabled || stopped || ctrl.signal.aborted) return;
    clearTimeout(timer);
    const wait = Math.min(ms + extra, longest);
    timer = setTimeout(() => ctrl.abort(new Error(`no data from the server for ${Math.round(wait / 1000)}s`)), wait);
  };
  touch();
  return {
    enabled,
    signal: ctrl.signal,
    touch,
    stop() {
      stopped = true;
      clearTimeout(timer);
      parent.removeEventListener("abort", abort);
    },
  };
}

/**
 * 上传请求时怎么计时。大的（带很多截图，慢网络上要传几分钟）分块交给 fetch，网络每取走一块就重新计时：还在传的不会被当成卡住，
 * 传完之后服务端不回应照样按时限发现。自己带上 content-length，不变成有的服务不收的 chunked。
 * 分块的 fetch 自己重发不了，307、308 重定向在这里跟随；别的重定向会把 POST 变成 GET，原样返回，报出状态码。
 * 小的原样发，按大小多等一会儿就够了；不限时的也原样发
 */
async function upload(doFetch: typeof fetch, input: string | URL | Request, init: RequestInit | undefined, idle: Idle): Promise<Response> {
  const text = init?.body;
  if (typeof text !== "string" || !idle.enabled || input instanceof Request) return doFetch(input, init);
  // 按字节算：中文一个字 3 个字节
  const size = Buffer.byteLength(text);
  if (size <= STREAM_OVER) {
    idle.touch(size / UPLOAD_BYTES_PER_MS);
    return doFetch(input, init);
  }
  const bytes = new TextEncoder().encode(text);
  let headers = new Headers(init!.headers);
  headers.set("content-length", String(bytes.length));
  let url = new URL(input);
  for (let hops = 0; ; hops++) {
    const res = await doFetch(url.href, { ...init, headers, body: chunks(bytes, idle), redirect: "manual", duplex: "half" } as RequestInit);
    const location = res.headers.get("location");
    if ((res.status !== 307 && res.status !== 308) || !location || hops >= MAX_REDIRECTS || !URL.canParse(location, url)) return res;
    const next = new URL(location, url);
    if (next.protocol !== "https:" && next.protocol !== "http:") return res;
    // 换了网站：只带说明内容的请求头，密钥（authorization、x-api-key、用户自己加的）不交给别人
    if (next.origin !== url.origin) headers = new Headers([...headers].filter(([k]) => PUBLIC_HEADERS.has(k)));
    url = next;
    await res.body?.cancel().catch(() => {});
  }
}

/** 一块一块地给，每被取走一块重新计时 */
function chunks(bytes: Uint8Array<ArrayBuffer>, idle: Idle): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(ctrl) {
        idle.touch();
        if (at >= bytes.length) return ctrl.close();
        ctrl.enqueue(bytes.subarray(at, (at += UPLOAD_CHUNK)));
      },
    },
    { highWaterMark: 0 },
  );
}

/** 逐段读取响应体，每收到一段就重新计时。中断时立即结束读取，不依赖 fetch 的实现会不会随 signal 关掉响应体 */
async function* watched(body: ReadableStream<Uint8Array>, idle: Idle): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => (onAbort = () => reject(idle.signal.reason)));
  aborted.catch(() => {});
  if (idle.signal.aborted) onAbort();
  else idle.signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) return;
      idle.touch();
      yield value;
    }
  } finally {
    idle.signal.removeEventListener("abort", onAbort);
    reader.cancel().catch(() => {});
  }
}

/** 发送请求；网络错误和 HTTP 错误都转成 ProviderError，取消照原样抛出 */
async function send(doFetch: typeof fetch, url: string, signal: AbortSignal, init: RequestInit): Promise<Response & { body: ReadableStream<Uint8Array> }> {
  let res: Response;
  try {
    res = await doFetch(url, init);
  } catch (err) {
    if (signal.aborted) throw err;
    throw new ProviderError(`${PROVIDER_ID} request failed: ${err instanceof Error ? err.message : String(err)}`, {
      retryable: true,
      cause: err,
    });
  }
  const status = res.status;
  // 读错误响应体失败（例如连接被重置）时只报状态码；是因为取消而失败的，照原样抛出取消的原因
  const body = async () => {
    const text = await res.text().catch(() => "");
    if (signal.aborted) throw signal.reason;
    return text.slice(0, 500);
  };
  if (res.ok && res.body) {
    // 代理或服务端没有理会 stream: true，返回了普通 JSON 或网页：再试一次也一样
    const type = res.headers.get("content-type") ?? "";
    if (!/^(application\/json|text\/html)\b/i.test(type)) return res as Response & { body: ReadableStream<Uint8Array> };
    throw new ProviderError(`${PROVIDER_ID} expected an event stream, got ${type}: ${await body()}`, { retryable: false, status });
  }
  throw new ProviderError(`${PROVIDER_ID} HTTP ${status}: ${await body()}`, {
    retryable: status === 408 || status === 429 || status >= 500,
    status,
    retryAfterMs: retryAfter(res.headers.get("retry-after")),
  });
}

/** 读流过程中的错误：连接中断、数据损坏都转成可重试的 ProviderError；取消和已经分好类的错误照原样抛出 */
function streamError(err: unknown, signal: AbortSignal): unknown {
  if (signal.aborted || err instanceof ProviderError) return err;
  return new ProviderError(`${PROVIDER_ID} stream failed: ${err instanceof Error ? err.message : String(err)}`, {
    retryable: true,
    cause: err,
  });
}

/** Retry-After 可以是秒数，也可以是 HTTP 日期 */
function retryAfter(v: string | null): number | undefined {
  if (!v) return undefined;
  const seconds = Number(v);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

// ---------- 输出 item → 内容块 ----------

/** seen：这一批里已经用过的 call_id */
function toBlocks(item: Item, origin: Origin, seen: Set<string>): Block[] {
  const ext = { [PROVIDER_ID]: { item } };
  const base = { origin, trust: "trusted" as const, ext };
  switch (item.type) {
    case "reasoning": {
      // 规范里 reasoning 有两处：summary 是思考摘要（OpenAI 自己的模型只给这个，还要请求时带 reasoning.summary），
      // content 是 reasoning_text 思考原文（开源权重模型和不少兼容服务端，例如 Nex，只给这个）。
      // 两处都读：都有时摘要和原文一起显示
      const parts = [...((item.summary as Array<{ text?: string }> | undefined) ?? []), ...((item.content as Array<{ text?: string }> | undefined) ?? [])];
      return [{ ...base, kind: "thinking", text: parts.map((s) => s.text ?? "").join("\n\n") }];
    }
    case "message": {
      const parts = (item.content as Array<{ type: string; text?: string; refusal?: string }> | undefined) ?? [];
      const text = parts.map((p) => (p.type === "output_text" ? (p.text ?? "") : p.type === "refusal" ? (p.refusal ?? "") : "")).join("");
      return [{ ...base, kind: "text", text }];
    }
    case "function_call": {
      // 部分兼容服务端不给 call_id，或者同一批里给了重复的（无法对应结果，内核会拒绝整个回复）：生成一个。
      // 生成的 id 也写进保存的 item，回传时和结果对得上
      const id = item.call_id && !seen.has(String(item.call_id)) ? String(item.call_id) : `call_${crypto.randomUUID()}`;
      seen.add(id);
      return [
        {
          ...base,
          ext: { [PROVIDER_ID]: { item: { ...item, call_id: id } } },
          kind: "tool_use",
          id,
          name: String(item.name),
          input: parseArgs(String(item.arguments ?? "")),
        },
      ];
    }
    default:
      // 内置工具调用等内核不认识的 item，原样保留，回传时原样发回
      return [{ ...base, kind: "opaque" }];
  }
}

function toStopReason(final: NonNullable<StreamEvent["response"]>, content: Block[]): StopReason {
  if (final.status === "incomplete") {
    const reason = final.incomplete_details?.reason;
    return reason === "max_output_tokens" ? "max_tokens" : reason === "content_filter" ? "refusal" : "other";
  }
  const hasRefusal = content.some((b) => {
    const item = ownItem(b);
    return item?.type === "message" && (item.content as Array<{ type: string }> | undefined)?.some((p) => p.type === "refusal");
  });
  if (hasRefusal) return "refusal";
  return content.some((b) => b.kind === "tool_use") ? "tool_use" : "end";
}

// ---------- 历史 → input ----------

/** 说的是请求太长：不是思考的问题，照原样报出去，由调用方压缩历史 */
const TOO_LONG = /context.?(length|window)|too (long|large)|token/i;

/**
 * 服务端可能是因为请求里带了没加密的推理 item而拒绝。很多服务不说原因（只回 "Bad Request"，或者把参数错误报成 500），
 * 所以没说原因的也算：去掉再发一次就知道了
 */
function mayRejectReasoning(err: unknown): err is ProviderError {
  if (!(err instanceof ProviderError) || ![400, 422, 500].includes(err.status ?? 0)) return false;
  return /reasoning|encrypted_content/i.test(err.message) || !TOO_LONG.test(err.message);
}

/** 去掉思考重发也失败时报哪个错：重发的能重试（限流等）或者是取消，报它；否则报原来的，问题不在思考上 */
function resendFailure(original: ProviderError, again: unknown): unknown {
  return !(again instanceof ProviderError) || again.retryable ? again : original;
}

function toInput(req: ModelRequest, store: boolean, toolImages: boolean, replay: boolean): Item[] {
  const out: Item[] = [];
  // 不带工具调用的回复结束一轮，它之后的才是这一轮。不按 user 消息分：一轮中途插的话也是单独的 user 消息
  const ended = req.messages.findLastIndex((m) => m.role === "assistant" && !m.content.some((b) => b.kind === "tool_use"));
  req.messages.forEach((m, i) => out.push(...(m.role === "assistant" ? fromAssistant(m, store, replay && i > ended) : fromUser(m, toolImages))));
  return out;
}

function fromAssistant(m: Message, store: boolean, replay: boolean): Item[] {
  const out: Item[] = [];
  for (const b of m.content) {
    const item = ownItem(b);
    if (item) {
      // 不在服务端保存时，id 指向的 item 并不存在，只发内容。
      // function_call 例外：它的 id 只是 item 自身的标识（规范中可选），部分兼容服务端要求必填
      if (item.type === "function_call") {
        out.push({ ...item, arguments: validArguments(String(item.arguments ?? "")) });
      } else if (store) {
        out.push(item);
      } else {
        const { id: _id, ...rest } = item;
        // 没有加密内容的推理 item，按规范无法在无状态模式下回传；replayReasoning 时发原文
        // （2026-12-22 实测：teleai 的 xing4.1-preview 只给 summary、encrypted_content 是 null，去掉 id 原样发回照样接受，模型看得到）
        if (rest.type !== "reasoning" || rest.encrypted_content || (replay && b.kind === "thinking" && b.text.trim())) out.push(rest);
      }
      continue;
    }
    // 来自其他 provider 的历史：能表达的部分按本格式重建，其余省略
    if (b.kind === "text") {
      out.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: b.text }] });
    } else if (b.kind === "tool_use") {
      // 参数解析失败时 input 是原始字符串，不再序列化一层
      const args = typeof b.input === "string" ? b.input : JSON.stringify(b.input ?? {});
      out.push({ type: "function_call", call_id: b.id, name: b.name, arguments: validArguments(args) });
    }
  }
  return out;
}

function fromUser(m: Message, toolImages: boolean): Item[] {
  const out: Item[] = [];
  const parts: Array<Record<string, unknown>> = [];
  /** 工具结果里的图片，放进紧跟工具结果的 user 消息 */
  const images: Array<Record<string, unknown>> = [];
  let n = 0;
  for (const b of m.content) {
    if (b.kind === "tool_result") {
      // 工具结果按文本发送：图片能转发时在原处留一句说明指向后面的 user 消息；否则图片、文档都换成占位说明，让模型知道少了内容
      const body = b.content
        .flatMap((c) => {
          if (c.kind === "text") return [c.text];
          const part = c.kind === "image" && toolImages ? toInputPart("image", c.source) : undefined;
          if (part) {
            n++;
            images.push({ type: "input_text", text: `[image ${n}, returned by tool call ${b.toolUseId}]` }, part);
            return [`[image ${n}: attached in the next user message]`];
          }
          return c.kind === "image" || c.kind === "document" || c.kind === "video" ? [omitted(c.kind)] : [];
        })
        .join("\n");
      // 这个格式没有 is_error 字段，错误结果加前缀，否则模型会把拒绝理由当成正常输出；空的错误结果给一个最小占位
      out.push({ type: "function_call_output", call_id: b.toolUseId, output: b.isError ? errorText(body) : body });
    } else if (b.kind === "text") {
      parts.push({ type: "input_text", text: b.text });
    } else if (b.kind === "image" || b.kind === "document") {
      parts.push(toInputPart(b.kind, b.source) ?? { type: "input_text", text: omitted(b.kind) });
    } else if (b.kind === "video") {
      // Responses API 不收视频
      parts.push({ type: "input_text", text: omitted("video") });
    }
  }
  parts.unshift(...images);
  if (parts.length > 0) out.push({ type: "message", role: "user", content: parts });
  return out;
}

/**
 * image、document 块的 source 按 Anthropic Messages API 的格式解释：
 * { type: "base64", media_type, data }、{ type: "url", url }，文档另有 { type: "text", data }
 */
function toInputPart(kind: "image" | "document", source: unknown): Record<string, unknown> | undefined {
  const s = source as { type?: unknown; media_type?: unknown; data?: unknown; url?: unknown } | null | undefined;
  const base64 = s?.type === "base64" && typeof s.media_type === "string" && typeof s.data === "string";
  const url = s?.type === "url" && typeof s.url === "string" ? s.url : undefined;
  if (kind === "image") {
    if (base64) return { type: "input_image", image_url: `data:${s!.media_type};base64,${s!.data}` };
    if (url) return { type: "input_image", image_url: url };
    return undefined;
  }
  if (base64 && s!.media_type === "application/pdf") return { type: "input_file", filename: "document.pdf", file_data: `data:application/pdf;base64,${s!.data}` };
  if (url) return { type: "input_file", file_url: url };
  if (s?.type === "text" && typeof s.data === "string") return { type: "input_text", text: s.data };
  return undefined;
}

function omitted(kind: "image" | "document" | "video"): string {
  return `[${kind} omitted: not supported by ${PROVIDER_ID}]`;
}

function ownItem(b: Block): Item | undefined {
  return (b.ext?.[PROVIDER_ID] as { item?: Item } | undefined)?.item;
}

/**
 * 回传的参数字符串：能解析就原样用。部分兼容服务端（例如把请求转给 vLLM 的网关）会校验历史里每个调用的参数，
 * 不是合法 JSON 就拒绝整个请求；而被输出上限截断的调用（半截 JSON）会一直留在历史里，之后每次请求都失败。
 * 这种调用当时就已经以错误结束，换成能解析的对象，原文放在里面让模型知道自己发过什么；日志里的 item 不变
 */
function validArguments(raw: string): string {
  if (raw.trim() === "") return "{}";
  try {
    const v: unknown = JSON.parse(raw);
    if (v === null) return "{}";
    // 合法的 JSON 但不是对象（数组、字符串、数字）：同样会被拒绝
    if (typeof v === "object" && !Array.isArray(v)) return raw;
  } catch {
    // 半截的 JSON
  }
  return JSON.stringify({ unparsed_arguments: raw });
}

function isOpenAI(baseURL: string): boolean {
  try {
    return new URL(baseURL).hostname === "api.openai.com";
  } catch {
    return false;
  }
}

/** 解析失败时把原始字符串交给工具，由工具自己校验 */
function parseArgs(s: string): unknown {
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

async function* readSSE(body: AsyncIterable<Uint8Array>): AsyncGenerator<StreamEvent> {
  // event: 行与 data 中的 type 重复，只看 data
  for await (const data of sseData(body)) {
    if (data.trim() === "[DONE]") return;
    yield JSON.parse(data) as StreamEvent;
  }
}

/**
 * 按 SSE 规范切分事件，返回每个事件的 data：一个事件的多行 data 以换行拼接，空行结束一个事件。
 * 部分服务端事件之间不空行：已攒下的 data 本身是完整的 JSON 时，新的 data 行视为下一个事件
 */
async function* sseData(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  let data: string[] = [];
  const complete = (text: string) => {
    if (text.trim() === "[DONE]") return true;
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  };
  for await (const line of sseLines(body)) {
    if (line === "") {
      // data 为空的事件不分发（SSE 规范），有的服务端拿它当心跳
      if (data.join("\n").trim()) yield data.join("\n");
      data = [];
    } else if (line.startsWith("data:")) {
      if (data.length > 0 && complete(data.join("\n"))) {
        yield data.join("\n");
        data = [];
      }
      data.push(line.slice(line[5] === " " ? 6 : 5));
    }
    // event:、id:、retry: 和注释行（以 : 开头）都不需要
  }
}

/** 逐行读取（去掉行尾的 \r）。部分服务端最后一个事件后面没有空行：流结束时补一个空行 */
async function* sseLines(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  // 还没结束的一行，分块存着：每段只在新到的内容里找换行，很长的一行不会反复扫描、拼接
  let parts: string[] = [];
  /** 上一段以 \r 结尾：这一行已经结束，再看下一段开头是不是同一个换行的 \n */
  let cr = false;
  const take = () => {
    const line = parts.join("");
    parts = [];
    return line;
  };
  for await (const bytes of body) {
    let text = decoder.decode(bytes, { stream: true });
    if (!text) continue;
    if (cr) {
      cr = false;
      yield take();
      if (text[0] === "\n") text = text.slice(1);
    }
    // SSE 的换行可以是 \r\n、\n 或单独的 \r；\r 在末尾时等下一段
    let start = 0;
    for (const m of text.matchAll(/\r\n|\n|\r(?=[^])/g)) {
      parts.push(text.slice(start, m.index));
      yield take();
      start = m.index + m[0].length;
    }
    cr = text.endsWith("\r");
    if (start < text.length) parts.push(text.slice(start, cr ? -1 : undefined));
  }
  if (cr) yield take();
  // 断在一个多字节字符中间时，剩下的字节也要出来
  parts.push(decoder.decode());
  const last = take();
  if (last) yield last;
  yield "";
}

function errorText(body: string): string {
  return body ? `[error] ${body}` : "error";
}
