// OpenAI 兼容格式（/chat/completions）的 provider，零依赖，基于 fetch + SSE。

import { ProviderError, type Block, type Message, type ModelRequest, type Origin, type Provider, type StopReason } from "uncarved";

export const PROVIDER_ID = "openai-compat";

/** ModelRequest.ext[PROVIDER_ID] 的格式（4.7） */
export interface OpenAICompatExt {
  /** 合并进请求体 */
  body?: Record<string, unknown>;
  /** 合并进请求头 */
  headers?: Record<string, string>;
}

// 由 ModelRequest 生成、或决定如何解析响应的字段，不能通过 extraBody / ext 覆盖
const RESERVED = ["messages", "tools", "stream", "stream_options"];

export interface OpenAICompatOptions {
  /** 例如 https://api.openai.com/v1 */
  baseURL: string;
  apiKey?: string;
  model: string;
  maxTokens?: number;
  /** 每次请求都合并进请求体，ext 中的 body 覆盖它 */
  extraBody?: Record<string, unknown>;
  /** 每次请求都合并进请求头，ext 中的 headers 覆盖它 */
  headers?: Record<string, string>;
  /** 多久没收到任何数据（等响应头、流中两段数据之间）就中断并重试，毫秒；0 表示不限。默认 DEFAULT_IDLE_TIMEOUT_MS */
  idleTimeoutMs?: number;
  /**
   * 把工具结果里的图片（读取的图片文件、截图）发给模型。tool 消息只能是文本，图片放在紧跟其后的 user 消息里。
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
   * 把模型这一轮里的思考发回给它，放在收到时的那个字段（reasoning_content、reasoning 或 reasoning_text）。
   * 不发时，只思考、不写正文的模型每次工具调用之后都看不到自己想过什么，会把同样的分析从头再做一遍。
   * 只发最近一条不带工具调用的回复之后的：更早的轮次已经有结论了。服务端拒绝请求（400、422、500，除非说的是请求太长）时去掉它重发，重发成功就说明是它的问题，这个实例之后不再发。
   * 默认 false：不是每个服务都接受
   */
  replayReasoning?: boolean;
  /** 可替换，便于测试 */
  fetch?: typeof fetch;
}

type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } } | { type: "video_url"; video_url: { url: string } };

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[] | null;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  reasoning_content?: string;
  reasoning?: string;
  reasoning_text?: string;
}

/** 各家放思考的字段，按读取时的优先顺序 */
const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text"] as const;
type ReasoningField = (typeof REASONING_FIELDS)[number];

interface StreamChunk {
  model?: string;
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      reasoning_text?: string | null;
      /** 部分服务端不给 index */
      tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number } | null;
    /** Kimi 的旧字段，和 prompt_tokens_details.cached_tokens 一样 */
    cached_tokens?: number;
    /** DeepSeek 的字段：命中缓存的部分（prompt_tokens 已经包含它） */
    prompt_cache_hit_tokens?: number;
  } | null;
  /** 部分服务端在流中途出错时发送的块 */
  error?: { message?: string; code?: number | string | null; type?: string | null } | string;
  /** 讯飞星火：每块都有，0 表示成功 */
  code?: number;
  message?: string;
}

/** 合并请求头，后面的覆盖前面的。名字不分大小写：只差大小写的两个键，fetch 会把值拼在一起而不是覆盖 */
function mergeHeaders(...sources: Array<Record<string, string> | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of sources) for (const [k, v] of Object.entries(s ?? {})) out[k.toLowerCase()] = v;
  return out;
}

/** 流里的错误码、类型是文字时，哪些过一会儿再试就好（额度用完的不算） */
const TRANSIENT = /rate_?limit|too_many_requests|server_error|overloaded|unavailable|timeout/i;
const NO_QUOTA = /insufficient_quota|billing/i;

export function openaiCompatProvider(opts: OpenAICompatOptions): Provider {
  const doFetch = opts.fetch ?? fetch;
  const url = `${opts.baseURL.replace(/\/$/, "")}/chat/completions`;
  const cacheKey = opts.promptCacheKey === undefined ? (isOpenAI(opts.baseURL) ? crypto.randomUUID() : undefined) : (opts.promptCacheKey ?? undefined);
  let replay = opts.replayReasoning ?? false;
  /** 带着思考时返回 500、去掉就成功的次数 */
  let faults = 0;

  return {
    id: PROVIDER_ID,
    async complete(req, { signal, onDelta }) {
      const ext = (req.ext?.[PROVIDER_ID] ?? {}) as OpenAICompatExt;
      const extra = { ...opts.extraBody, ...ext.body };
      const reserved = RESERVED.find((k) => k in extra);
      if (reserved) throw new Error(`${PROVIDER_ID}: extra body must not set "${reserved}"`);

      const idleMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
      let idle = idleTimer(signal, idleMs);
      try {
        const request = (messages: ChatMessage[]): RequestInit => {
          const body = JSON.stringify({
            model: opts.model,
            stream: true,
            stream_options: { include_usage: true },
            ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
            ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
            ...extra,
            messages,
            ...(req.tools.length > 0
              ? {
                  tools: req.tools.map((t) => ({
                    type: "function",
                    function: { name: t.name, description: t.description, parameters: t.inputSchema },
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
        const messages = toMessages(req, toolImages, replay);
        const replayed = messages.some((m) => REASONING_FIELDS.some((f) => m[f] !== undefined));
        const res = await send(sendUp, url, signal, request(messages)).catch(async (err: unknown) => {
          if (!replayed || !mayRejectReasoning(err)) throw err;
          // 换一个新的：读错误内容时可能已经超时，旧的 signal 中止了，拿它发请求会马上失败
          idle.stop();
          idle = idleTimer(signal, idleMs);
          const again = await send(sendUp, url, signal, request(toMessages(req, toolImages, false))).catch((e: unknown) => {
            throw resendFailure(err, e);
          });
          // 去掉就好了：之后不再发。500 也可能只是碰巧出错，第二次才算数
          if (err.status !== 500 || ++faults > 1) replay = false;
          return again;
        });
        // 响应头到了：等第一段数据重新计时
        idle.touch();

        let model = (extra.model as string | undefined) ?? opts.model;
        let text = "";
        let reasoning = "";
        let reasoningField: ReasoningField | undefined;
        let finish: string | null = null;
        let usage: StreamChunk["usage"] = null;
        const calls: Array<{ id: string; name: string; arguments: string; /** 名字一样、还没有参数的下一块的 id */ next?: string }> = [];
        /** 服务端的 index → calls 里的位置；一般相同，见下面 */
        const places = new Map<number, number>();
        let done = false;

        try {
          for await (const chunk of readSSE(watched(res.body, idle), () => (done = true))) {
            // 讯飞星火这类服务端 HTTP 200 照回，错误放在块的顶层 code（非 0）、message 里，接着发 [DONE]：不当成空回复。
            // 有的网关每块都带 code（例如 200 "success"），所以带 choices 的块、code 为 200 的块不算错误
            const topLevel = typeof chunk.code === "number" && chunk.code !== 0 && chunk.code !== 200 && !chunk.choices?.length;
            // 也有网关把 error 直接写成一段文字
            const given = typeof chunk.error === "string" ? (chunk.error ? { message: chunk.error, code: chunk.error } : undefined) : chunk.error;
            const error = given ?? (topLevel ? { message: chunk.message, code: chunk.code } : undefined);
            if (error) {
              // 部分服务端把 HTTP 状态码放在 code 里；其他数字是服务端自己的错误码
              // 也有写成字符串的（"503"）
              const code = typeof error.code === "string" && /^\d{3}$/.test(error.code) ? Number(error.code) : error.code;
              const status = typeof code === "number" && code >= 100 && code < 600 ? code : undefined;
              const kind = [error.code, "type" in error ? error.type : undefined].filter((x) => typeof x === "string").join(" ");
              const transient = TRANSIENT.test(kind) && !NO_QUOTA.test(kind);
              // 文字的错误码写进消息：外层靠它认出限流
              throw new ProviderError(`${PROVIDER_ID} stream error: ${error.message ? `${error.message}${transient && kind !== error.message ? ` (${kind})` : ""}` : JSON.stringify(error)}`, {
                retryable: status !== undefined ? status === 408 || status === 429 || status >= 500 : transient,
                status,
              });
            }
            if (chunk.model) model = chunk.model;
            if (chunk.usage) usage = chunk.usage;
            const choice = chunk.choices?.[0];
            if (!choice) continue;
            const d = choice.delta ?? {};
            if (d.content) {
              text += d.content;
              onDelta?.({ kind: "text", text: d.content });
            }
            // 思考放在哪个字段各家不一样：DeepSeek、Qwen、llama.cpp 用 reasoning_content，OpenRouter、Ollama、
            // 新版 vLLM 用 reasoning，也有用 reasoning_text 的。有的服务把同一段同时放进两个字段，只取第一个非空的
            const field = REASONING_FIELDS.find((f) => d[f]);
            const thought = field && d[field];
            if (thought) {
              reasoningField ??= field;
              reasoning += thought;
              onDelta?.({ kind: "thinking", text: thought });
            }
            for (const tc of d.tool_calls ?? []) {
              // 没有 index 时：带着新的 id 就是新的调用；也没有 id 时，最后一个调用已经开始接收参数后又来了 name，
              // 也是新的调用；否则接在最后一个调用后面
              const last = calls.length - 1;
              const prev = calls[last];
              const fresh = !prev || (tc.id ? tc.id !== prev.id : !!tc.function?.name && prev.arguments !== "");
              let index = fresh ? last + 1 : last;
              // 名字是从前一块记下的：这一块里没有，增量里要补上
              let named = false;
              // 负数的 index 不是位置，当作没给
              if (tc.index !== undefined && tc.index !== null && !(tc.index < 0)) {
                index = places.get(tc.index) ?? (calls[tc.index] ? calls.length : tc.index);
                // 有的服务端（例如 Gemini 的兼容接口）几个调用的 index 都是 0：换了 id、又给了名字，而且前一个的参数已经完整，是新的调用。
                // 只看 id 不够：有的服务端同一个调用每一块的 id 都不一样，第一块、最后一块的参数还可能是空的。
                // 所以名字一样时，前一个还没有参数就当作同一个；这一块没有参数就先记下它的 id，后面真来了参数才是新的调用
                const c = calls[index];
                const name = tc.function?.name;
                const args = tc.function?.arguments?.trim();
                const other = !!c && !!tc.id && !!c.id && tc.id !== c.id && !!name;
                // complete() 要解析整段参数：不能每一块都做
                if (c && (other || (c.next && args)) && complete(c.arguments)) {
                  if (other && name === c.name && c.arguments.trim() && !args) {
                    c.next = tc.id!;
                    continue;
                  }
                  if (!other || name !== c.name || c.arguments.trim()) {
                    index = calls.length;
                    if (c.next && (!name || name === c.name)) {
                      calls[index] = { id: c.next, name: c.name, arguments: "" };
                      named = true;
                    }
                  }
                }
                places.set(tc.index, index);
              }
              const c = (calls[index] ??= { id: "", name: "", arguments: "" });
              if (tc.id) c.id = tc.id;
              // 名字一般只在第一块里给出；部分服务端每一块都重复完整的名字，不能再拼上去
              if (tc.function?.name && tc.function.name !== c.name) c.name += tc.function.name;
              if (tc.function?.arguments) c.arguments += tc.function.arguments;
              if (tc.function?.name || tc.function?.arguments) onDelta?.({ kind: "tool_input", text: tc.function?.arguments ?? "", index, ...(tc.function?.name || named ? { name: c.name } : {}) });
            }
            if (choice.finish_reason) finish = choice.finish_reason;
          }
        } catch (err) {
          throw streamError(err, signal);
        }
        // 既没有 finish_reason 也没有 [DONE]：连接中途断开，内容不完整
        if (finish === null && !done) {
          throw new ProviderError(`${PROVIDER_ID} stream ended before the response finished`, { retryable: true });
        }

        // DeepSeek：推理资源不足，生成被打断。内容不完整，和连接中途断开一样可以重试
        if (finish === "insufficient_system_resource") {
          throw new ProviderError(`${PROVIDER_ID} generation interrupted by the server: ${finish}`, { retryable: true });
        }

        const origin: Origin = { by: "model", provider: PROVIDER_ID, model };
        const content: Block[] = [];
        if (reasoning) content.push({ kind: "thinking", text: reasoning, origin, trust: "trusted", ext: { [PROVIDER_ID]: { field: reasoningField } } });
        // 有的模型在工具调用前只输出几个换行，这种文本没有内容，存下来只会在之后每次请求里重复发送
        if (text.trim() || (text && !calls.some(Boolean))) content.push({ kind: "text", text, origin, trust: "trusted" });
        const seen = new Set<string>();
        for (const c of calls.filter(Boolean)) {
          // 部分服务端不给 id，或者同一批里给了重复的 id（无法对应结果，内核会拒绝整个回复）：生成一个。
          // 生成的 id 随响应写入日志，重建时不受影响；回传时用的也是它，和工具结果对得上
          const id = c.id && !seen.has(c.id) ? c.id : `call_${crypto.randomUUID()}`;
          seen.add(id);
          content.push({
            kind: "tool_use",
            id,
            name: c.name,
            input: parseArgs(c.arguments),
            origin,
            trust: "trusted",
            // 保留原始参数字符串，回传时不重新序列化（I-6）
            ext: { [PROVIDER_ID]: { arguments: c.arguments } },
          });
        }

        return {
          provider: PROVIDER_ID,
          model,
          content,
          stopReason: toStopReason(finish, calls.length > 0),
          // prompt_tokens 已经包含命中缓存的部分
          usage: usage
            ? {
                inputTokens: usage.prompt_tokens,
                outputTokens: usage.completion_tokens,
                cacheReadTokens: usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? usage.prompt_cache_hit_tokens ?? undefined,
              }
            : undefined,
        };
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

/** 说的是请求太长：不是思考的问题，照原样报出去，由调用方压缩历史 */
const TOO_LONG = /context.?(length|window)|too (long|large)|token/i;

/**
 * 服务端可能是因为请求里带了思考而拒绝。很多服务不说原因（只回 "Bad Request"，或者把参数错误报成 500），
 * 所以没说原因的也算：去掉再发一次就知道了
 */
function mayRejectReasoning(err: unknown): err is ProviderError {
  if (!(err instanceof ProviderError) || ![400, 422, 500].includes(err.status ?? 0)) return false;
  return /reasoning/i.test(err.message) || !TOO_LONG.test(err.message);
}

/** 去掉思考重发也失败时报哪个错：重发的能重试（限流等）或者是取消，报它；否则报原来的，问题不在思考上 */
function resendFailure(original: ProviderError, again: unknown): unknown {
  return !(again instanceof ProviderError) || again.retryable ? again : original;
}

function toMessages(req: ModelRequest, toolImages: boolean, replay: boolean): ChatMessage[] {
  const out: ChatMessage[] = [];
  // 有的服务端拒绝空白的系统提示词
  const system = req.system.map((s) => s.text).filter((t) => t.trim());
  if (system.length > 0) out.push({ role: "system", content: system.join("\n\n") });
  // 不带工具调用的回复结束一轮，它之后的才是这一轮。不按 user 消息分：一轮中途插的话也是单独的 user 消息。
  // 更早轮次的去掉会让上一轮那段历史的缓存失效一次，但一直留着并不更省（2026-12-22 按 48 个真实会话估算，和完全不发比：缓存价是原价 1/20 时输入多 27% 对 24%，
  // 1/4 时 12% 对 24%，没有缓存时 9% 对 24%），而且错的思考会一直影响后面的轮次
  const ended = req.messages.findLastIndex((m) => m.role === "assistant" && !m.content.some((b) => b.kind === "tool_use"));
  req.messages.forEach((m, i) => out.push(...(m.role === "assistant" ? fromAssistant(m, replay && i > ended) : fromUser(m, toolImages))));
  return out;
}

function fromAssistant(m: Message, replay: boolean): ChatMessage[] {
  const text = m.content.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("");
  const toolCalls = m.content.flatMap((b) =>
    b.kind === "tool_use"
      ? [
          {
            id: b.id,
            type: "function" as const,
            function: { name: b.name, arguments: argumentsOf(b) },
          },
        ]
      : [],
  );
  // opaque 块在这个格式里无法回传，省略；思考块只在 replayReasoning 时发回这一轮的。省略后什么都不剩时整条省略，内容为空的 assistant 消息会被拒绝
  // （2026-12-16 实测：直连 DeepSeek 的 deepseek-v4.1-flash-1214 开着思考、工具调用之后不发回 reasoning_content 照样接受，发回也接受；
  // 据 DeepSeek 文档，旧的 deepseek-reasoner 见到它会拒绝（没实测）。所以默认不发回。
  // 2026-12-22 实测：sensenova-6.9-flash 接受 reasoning_content 和 reasoning，两个都算进 prompt_tokens，模型看得到。同一个服务的 Anthropic 格式则必须带回带签名的 thinking 块，那边原样回传）
  if (!text && toolCalls.length === 0) return [];
  return [{ role: "assistant", content: text || null, ...(replay ? reasoningOf(m) : {}), ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) }];
}

/** 这条回复的思考，放回收到时的字段。只发这个 provider 自己收到的：别的 provider 的思考可能只是摘要 */
function reasoningOf(m: Message): Partial<Record<ReasoningField, string>> {
  const own = m.content.filter((b) => b.kind === "thinking" && b.origin.by === "model" && b.origin.provider === PROVIDER_ID);
  const text = own.map((b) => (b.kind === "thinking" ? b.text : "")).join("");
  if (!text) return {};
  // 旧日志里没记字段
  const saved = (own[0]!.ext?.[PROVIDER_ID] as { field?: unknown } | undefined)?.field;
  return { [REASONING_FIELDS.find((f) => f === saved) ?? "reasoning_content"]: text };
}

function fromUser(m: Message, toolImages: boolean): ChatMessage[] {
  const out: ChatMessage[] = [];
  const parts: ContentPart[] = [];
  /** 工具结果里的图片：tool 消息只能是文本，图片放进紧跟其后的 user 消息 */
  const images: ContentPart[] = [];
  let n = 0;
  for (const b of m.content) {
    if (b.kind === "tool_result") {
      // 图片能转发时在原处留一句说明指向后面的 user 消息；否则图片、文档都换成占位说明，让模型知道少了内容
      const body = b.content
        .flatMap((c) => {
          if (c.kind === "text") return [c.text];
          const url = c.kind === "image" && toolImages ? sourceURL(c.source) : undefined;
          if (url) {
            n++;
            images.push({ type: "text", text: `[image ${n}, returned by tool call ${b.toolUseId}]` }, { type: "image_url", image_url: { url } });
            return [`[image ${n}: attached in the next user message]`];
          }
          // 视频同样放进后面的 user 消息（video_url，DashScope、智谱、火山方舟、vLLM 等的写法）；jade/models 只在模型能看视频（JADE_VIDEO）时留着它
          const video = c.kind === "video" ? sourceURL(c.source) : undefined;
          if (video) {
            n++;
            images.push({ type: "text", text: `[video ${n}, returned by tool call ${b.toolUseId}]` }, { type: "video_url", video_url: { url: video } });
            return [`[video ${n}: attached in the next user message]`];
          }
          return c.kind === "image" || c.kind === "document" || c.kind === "video" ? [omitted(c.kind)] : [];
        })
        .join("\n");
      // 这个格式没有 is_error 字段，错误结果加前缀，否则模型会把拒绝理由当成正常输出；
      // 空的结果给一个最小占位，否则部分服务端会拒绝空内容
      out.push({ role: "tool", tool_call_id: b.toolUseId, content: b.isError ? errorText(body) : body || "(no output)" });
    } else if (b.kind === "text") {
      parts.push({ type: "text", text: b.text });
    } else if (b.kind === "image") {
      const url = sourceURL(b.source);
      parts.push(url ? { type: "image_url", image_url: { url } } : { type: "text", text: omitted("image") });
    } else if (b.kind === "document") {
      // 兼容服务端普遍不支持文件输入
      parts.push({ type: "text", text: omitted("document") });
    } else if (b.kind === "video") {
      const url = sourceURL(b.source);
      parts.push(url ? { type: "video_url", video_url: { url } } : { type: "text", text: omitted("video") });
    }
  }
  parts.unshift(...images);
  if (parts.length > 0) {
    // 只有文本时仍发字符串：不支持多段内容的服务端也能用
    const texts = parts.flatMap((p) => (p.type === "text" ? [p.text] : []));
    out.push({ role: "user", content: texts.length === parts.length ? texts.join("\n") : parts });
  }
  return out;
}

/** image、video 块的 source 按 Anthropic Messages API 的格式解释：{ type: "base64", media_type, data } 或 { type: "url", url } */
function sourceURL(source: unknown): string | undefined {
  const s = source as { type?: unknown; media_type?: unknown; data?: unknown; url?: unknown } | null | undefined;
  if (s?.type === "base64" && typeof s.media_type === "string" && typeof s.data === "string") return `data:${s.media_type};base64,${s.data}`;
  if (s?.type === "url" && typeof s.url === "string") return s.url;
  return undefined;
}

function omitted(kind: "image" | "document" | "video"): string {
  return `[${kind} omitted: not supported by ${PROVIDER_ID}]`;
}

function rawArgs(b: Block): string | undefined {
  const ext = b.ext?.[PROVIDER_ID] as { arguments?: string } | undefined;
  return ext?.arguments;
}

/**
 * 回传的参数字符串：优先用原始字符串，不重新序列化。
 * 但部分服务端（例如基于 vLLM 的）会校验历史里每个工具调用的参数，不是合法 JSON 就拒绝整个请求，
 * 而被输出上限截断或格式错误的调用（参数为空串或半截 JSON）会一直留在历史里，之后每次请求都失败。
 * 这种调用当时就已经以错误结束，回传时换成能解析的对象，原文放在里面让模型知道自己发过什么；日志里的块不变
 */
function argumentsOf(b: Extract<Block, { kind: "tool_use" }>): string {
  const raw = rawArgs(b) ?? (typeof b.input === "string" ? b.input : JSON.stringify(b.input ?? {}));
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

/** 工具参数收完了：空的（没有参数），或者已经是合法的 JSON */
function complete(args: string): boolean {
  if (!args.trim()) return true;
  try {
    JSON.parse(args);
    return true;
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

function toStopReason(finish: string | null, hasToolCalls: boolean): StopReason {
  // 部分兼容服务端在有工具调用时仍返回 stop
  if (hasToolCalls && (finish === "tool_calls" || finish === "stop" || finish === null)) return "tool_use";
  switch (finish) {
    case "stop":
      return "end";
    case "length":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    default:
      return "other";
  }
}

/** onDone：收到 [DONE] 时调用，用来区分正常结束和连接断开 */
async function* readSSE(body: AsyncIterable<Uint8Array>, onDone: () => void): AsyncGenerator<StreamChunk> {
  for await (const data of sseData(body)) {
    if (data.trim() === "[DONE]") {
      onDone();
      return;
    }
    yield JSON.parse(data) as StreamChunk;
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
