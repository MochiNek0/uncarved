// Anthropic provider：把内核的 ModelRequest 翻译成 Claude Messages API 请求。

import Anthropic from "@anthropic-ai/sdk";
import { ProviderError, type Block, type Message, type Origin, type Provider, type StopReason, type SystemSegment } from "uncarved";

type ContentBlock = Anthropic.Beta.BetaContentBlock;
type ContentBlockParam = Anthropic.Beta.BetaContentBlockParam;
type MessageParam = Anthropic.Beta.BetaMessageParam;
type TextBlockParam = Anthropic.Beta.BetaTextBlockParam;
type ToolResultBlockParam = Anthropic.Beta.BetaToolResultBlockParam;

export const PROVIDER_ID = "anthropic";

/** ModelRequest.ext[PROVIDER_ID] 的格式（4.7） */
export interface AnthropicExt {
  /** 合并进请求参数 */
  body?: Record<string, unknown>;
  /** 合并进请求头 */
  headers?: Record<string, string>;
}

// 由 ModelRequest 生成的字段，不能通过 extraBody / ext 覆盖
const RESERVED = ["messages", "system", "tools", "stream"];

export interface AnthropicProviderOptions {
  client?: Anthropic;
  /** 不给 client 时用来创建客户端；不给时 SDK 读 ANTHROPIC_API_KEY */
  apiKey?: string;
  /** 不给 client 时用来创建客户端；不给时 SDK 读 ANTHROPIC_BASE_URL，再没有就是官方地址 */
  baseURL?: string;
  /** 不给 client 时用来创建客户端；默认全局的 fetch */
  fetch?: typeof fetch;
  /**
   * 多久没收到任何数据（等响应头、流中两段数据之间，服务端的 ping 也算数据）就中断并重试，毫秒；0 表示不限。默认 DEFAULT_IDLE_TIMEOUT_MS。
   * 给了 client 时不起作用：要在它的 fetch 上计时
   */
  idleTimeoutMs?: number;
  /** 默认 claude-opus-5-5 */
  model?: string;
  /** 默认 64000 */
  maxTokens?: number;
  /** 默认 high（claude-opus-5-5 的服务端默认值是 medium） */
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** 默认 summarized，这样流式输出时能看到思考摘要 */
  thinkingDisplay?: "summarized" | "omitted";
  /**
   * 请求里带不带 thinking（adaptive）。默认带；false 时不带，没给 effort 时 output_config 也不带，由模型自己决定。
   * 有的 Anthropic 格式的服务（例如基元律动的 egg-alpha-004）见到 thinking 字段就拒绝整个请求，不带时照样会思考
   */
  thinking?: boolean;
  /** 模型因安全策略拒绝时，由服务端自动换模型重试。默认开启 */
  fallbacks?: boolean;
  /**
   * 发不发 document 块（PDF）。默认发；false 时换成一行说明。
   * 有的 Anthropic 格式的服务（例如基元律动的 egg-alpha-004）见到 document 块就拒绝整个请求，而它一直留在历史里，之后每次请求都失败
   */
  documents?: boolean;
  /**
   * 工具结果里的图片另起一条 user 消息发，紧跟在工具结果那条后面，原处留一句说明。默认 false：放在工具结果里。
   * 有的 Anthropic 格式的服务会丢掉和工具结果在同一条消息里的图片（基元律动的 deepseek 时有时无），模型说看不到截图；单独一条的收得到
   */
  toolImagesInMessage?: boolean;
  /**
   * 没有签名的 thinking 块也发回去（签名为空），只发这一轮的（最近一条不带工具调用的回复之后的）。
   * 有的 Anthropic 格式的服务不给签名，不发时模型每次工具调用之后都看不到自己想过什么，会把同样的分析从头再做一遍。
   * 服务端拒绝请求（400、422、500，除非说的是请求太长）时去掉它们重发，重发成功就说明是它们的问题，这个实例之后不再发。有签名的总是发回，不受这个选项影响。
   * 默认 false：官方 API 拒绝没有签名的 thinking 块
   */
  replayReasoning?: boolean;
  /** 每次请求都合并进请求参数，ext 中的 body 覆盖它 */
  extraBody?: Record<string, unknown>;
  /** 每次请求都合并进请求头，ext 中的 headers 覆盖它 */
  headers?: Record<string, string>;
}

export function anthropicProvider(opts: AnthropicProviderOptions = {}): Provider {
  // SDK 自己的重试关掉：重试和限流归包装 Provider（宪法第九章、4.7），两层叠加会把等待时间乘上几倍，
  // SDK 遇到 429 自己重试也绕开了包装者的限流
  // SDK 等响应头最多 10 分钟，上传也算在里面：放到最长，只由下面的空闲计时管
  const client = opts.client ?? new Anthropic({ apiKey: opts.apiKey, baseURL: opts.baseURL, maxRetries: 0, timeout: 2 ** 31 - 1, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
  const idleMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const model = opts.model ?? "claude-opus-5-5";
  let replay = opts.replayReasoning ?? false;
  /** 带着没签名的 thinking 块时返回 500、去掉就成功的次数 */
  let faults = 0;

  return {
    id: PROVIDER_ID,
    async complete(req, { signal, onDelta }) {
      const ext = (req.ext?.[PROVIDER_ID] ?? {}) as AnthropicExt;
      const extra = { ...opts.extraBody, ...ext.body };
      const reserved = RESERVED.find((k) => k in extra);
      if (reserved) throw new Error(`${PROVIDER_ID}: extra body must not set "${reserved}"`);

      const system = toSystem(req.system);
      const open = (messages: MessageParam[], via: Anthropic, abort: AbortSignal) => via.beta.messages.stream(
        {
          model,
          max_tokens: opts.maxTokens ?? 64000,
          ...(opts.thinking === false ? {} : { thinking: { type: "adaptive" as const, display: opts.thinkingDisplay ?? "summarized" } }),
          // 不带 thinking 时也不带默认的 effort（例如 egg-alpha-004 带了 effort 就不思考），明确给了才带
          ...(opts.thinking === false && opts.effort === undefined ? {} : { output_config: { effort: opts.effort ?? "high" } }),
          ...(opts.fallbacks === false
            ? {}
            : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }),
          // 自动在最后一个可缓存的块上打缓存标记，覆盖整段历史
          cache_control: { type: "ephemeral" },
          ...extra,
          ...(system.length > 0 ? { system } : {}),
          ...(req.tools.length > 0
            ? {
                tools: req.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
                })),
              }
            : {}),
          messages,
        },
        { signal: abort, headers: mergeHeaders(opts.headers, ext.headers) },
      );

      const receive = async (messages: MessageParam[]): Promise<Anthropic.Beta.BetaMessage> => {
        // 计时放在 fetch 上而不是看流里的事件：SDK 不把 ping 交出来，模型想得久时会误以为断了
        const idle = opts.client ? undefined : idleTimer(signal, idleMs);
        try {
          const stream = idle ? open(messages, client.withOptions({ fetch: watchedFetch(opts.fetch ?? fetch, idle) }), idle.signal) : open(messages, client, signal);
          for await (const ev of stream) {
            // 工具名在块开始时就有：参数还没来就知道要调用什么
            if (ev.type === "content_block_start" && ev.content_block.type === "tool_use") onDelta?.({ kind: "tool_input", text: "", index: ev.index, name: ev.content_block.name });
            if (ev.type !== "content_block_delta") continue;
            if (ev.delta.type === "text_delta") onDelta?.({ kind: "text", text: ev.delta.text, index: ev.index });
            else if (ev.delta.type === "thinking_delta") onDelta?.({ kind: "thinking", text: ev.delta.thinking, index: ev.index });
            else if (ev.delta.type === "input_json_delta") onDelta?.({ kind: "tool_input", text: ev.delta.partial_json, index: ev.index });
          }
          return await stream.finalMessage();
        } catch (err) {
          // 超时也是中断，SDK 报成用户取消：换成超时的错误，才会重试
          if (idle?.signal.aborted && !signal.aborted) throw idle.signal.reason;
          throw err;
        } finally {
          idle?.stop();
        }
      };
      const fail = (err: unknown) => toProviderError(err, signal, (client as { baseURL?: string }).baseURL);
      const toParams = (withReplay: boolean) => {
        const params = toMessages(req.messages, opts.documents !== false, withReplay);
        return opts.toolImagesInMessage ? params.flatMap(splitImages) : params;
      };
      const messages = toParams(replay);
      const replayed = messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "thinking" && !b.signature));
      let msg: Anthropic.Beta.BetaMessage;
      try {
        msg = await receive(messages);
      } catch (err) {
        const failure = fail(err);
        if (!replayed || !mayRejectThinking(failure)) throw failure;
        try {
          msg = await receive(toParams(false));
        } catch (again) {
          throw resendFailure(failure, fail(again));
        }
        // 去掉就好了：之后不再发。500 也可能只是碰巧出错，第二次才算数
        if (failure.status !== 500 || ++faults > 1) replay = false;
      }

      // 响应必须标明实际的模型（4.7）。有的兼容服务的 message_start 里没有 model，退回请求的模型
      const actual = msg.model || (typeof extra.model === "string" && extra.model ? extra.model : model);
      const origin: Origin = { by: "model", provider: PROVIDER_ID, model: actual };
      // 有的兼容服务不给 tool_use 的 id，或者几个用同一个：换成唯一的，内核靠它对应结果。回传时用的原始块一起换
      const seen = new Set<string>();
      const content = msg.content.map((b) => {
        if (b.type !== "tool_use") return fromBlock(b, origin);
        const id = b.id && !seen.has(b.id) ? b.id : `toolu_${crypto.randomUUID()}`;
        seen.add(id);
        return fromBlock(id === b.id ? b : { ...b, id }, origin);
      });
      // 有的兼容服务的流里没有 usage：没有就不报，不能因为计量拿不到而丢掉整个回复
      const u = msg.usage as Partial<Anthropic.Beta.BetaUsage> | null | undefined;
      const inputs = [u?.input_tokens, u?.cache_read_input_tokens, u?.cache_creation_input_tokens].filter((n) => typeof n === "number");
      return {
        provider: PROVIDER_ID,
        model: actual,
        content,
        stopReason: toStopReason(msg.stop_reason, content.some((b) => b.kind === "tool_use")),
        usage: u
          ? {
              // 这个 API 的 input_tokens 不含缓存部分，内核的 inputTokens 是输入总量
              inputTokens: inputs.length ? inputs.reduce((a, b) => a + b, 0) : undefined,
              outputTokens: u.output_tokens ?? undefined,
              cacheReadTokens: u.cache_read_input_tokens ?? undefined,
              cacheWriteTokens: u.cache_creation_input_tokens ?? undefined,
            }
          : undefined,
      };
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
 * 超时后中断请求，抛出可重试的错误，交给重试重新请求（同另外两个 provider）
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

/** 上传、响应头到了、响应体每来一段都重新计时的 fetch */
function watchedFetch(doFetch: typeof fetch, idle: Idle): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const res = await upload(doFetch, input, init, idle);
    idle.touch();
    if (!res.body) return res;
    const body = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, out) {
          idle.touch();
          out.enqueue(chunk);
        },
      }),
      // 中断后马上结束，不等 fetch（用户给的可能不管 signal）自己断开响应体
      { signal: idle.signal },
    );
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}

/** 流里 error 事件的这些类型是请求本身的问题，再试一次也一样 */
const FATAL_STREAM_ERRORS = new Set([
  "invalid_request_error",
  "authentication_error",
  "permission_error",
  "not_found_error",
  "request_too_large",
  "billing_error",
]);

/** SDK 的错误转成 ProviderError；读流中途的其他错误（连接中断等）可以重试；取消照原样抛出 */
function toProviderError(err: unknown, signal: AbortSignal, baseURL?: string): unknown {
  if (signal.aborted || err instanceof Anthropic.APIUserAbortError) return err;
  // 流里的 event: error（例如中途 overloaded_error）：SDK 抛出没有状态码的 APIError，但不是连接错误，按错误类型判断
  if (err instanceof Anthropic.APIError && err.status === undefined && !(err instanceof Anthropic.APIConnectionError)) {
    const type = err.type ?? undefined;
    return new ProviderError(`${PROVIDER_ID} stream error: ${err.message}`, {
      retryable: type === undefined || !FATAL_STREAM_ERRORS.has(type),
      cause: err,
    });
  }
  if (!(err instanceof Anthropic.APIError)) {
    return new ProviderError(`${PROVIDER_ID} stream failed: ${err instanceof Error ? err.message : String(err)}`, {
      retryable: true,
      cause: err,
    });
  }
  const status = err.status;
  // 连不上时说出连的是哪里：地址或代理配错时用户才知道该查什么
  const what = status !== undefined ? `HTTP ${status}` : baseURL ? `could not reach ${baseURL}` : "request failed";
  return new ProviderError(`${PROVIDER_ID} ${what}: ${err.message}`, {
    // 没有状态码的是连接错误
    retryable: status === undefined || status === 408 || status === 429 || status >= 500,
    status,
    retryAfterMs: retryAfter(err.headers?.get("retry-after") ?? null),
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

/** 缓存标记打在最后一个 stable 段上。空的、只有空白的段不发：API 拒绝空的 text 块，而它每次请求都在 */
function toSystem(all: SystemSegment[]): TextBlockParam[] {
  const segments = all.filter((s) => s.text.trim());
  const lastStable = segments.findLastIndex((s) => s.stability === "stable");
  return segments.map((s, i) => ({
    type: "text",
    text: s.text,
    ...(i === lastStable ? { cache_control: { type: "ephemeral" as const } } : {}),
  }));
}

/** 原始块整块放进 ext，回传时原样还原（I-6） */
function fromBlock(b: ContentBlock, origin: Origin): Block {
  const base = { origin, trust: "trusted" as const, ext: { [PROVIDER_ID]: b } };
  switch (b.type) {
    case "text":
      return { ...base, kind: "text", text: b.text };
    case "thinking":
      return { ...base, kind: "thinking", text: b.thinking };
    case "tool_use":
      return { ...base, kind: "tool_use", id: b.id, name: b.name, input: b.input };
    default:
      return { ...base, kind: "opaque" };
  }
}

/** 说的是请求太长：不是思考的问题，照原样报出去，由调用方压缩历史 */
const TOO_LONG = /context.?(length|window)|too (long|large)|token/i;

/**
 * 服务端可能是因为没有签名的 thinking 块而拒绝。很多服务不说原因（只回 "Bad Request"，或者把参数错误报成 500），
 * 所以没说原因的也算：去掉再发一次就知道了
 */
function mayRejectThinking(err: unknown): err is ProviderError {
  if (!(err instanceof ProviderError) || ![400, 422, 500].includes(err.status ?? 0)) return false;
  return /thinking|signature/i.test(err.message) || !TOO_LONG.test(err.message);
}

/** 去掉思考重发也失败时报哪个错：重发的能重试（限流等）或者是取消，报它；否则报原来的，问题不在思考上 */
function resendFailure(original: ProviderError, again: unknown): unknown {
  return !(again instanceof ProviderError) || again.retryable ? again : original;
}

function toMessages(messages: Message[], documents: boolean, replay: boolean): MessageParam[] {
  // 不带工具调用的回复结束一轮，它之后的才是这一轮。被输出上限截断在思考阶段的回复也不带工具调用，它的半截思考不会发回去
  const ended = messages.findLastIndex((m) => m.role === "assistant" && !m.content.some((b) => b.kind === "tool_use"));
  return messages.flatMap((m, i) => toParam(m, documents, replay && i > ended));
}

/** 有图片的工具结果消息拆成两条 user 消息：先是只有文字的工具结果，再是图片和其余的块，见 toolImagesInMessage */
function splitImages(m: MessageParam): MessageParam[] {
  if (m.role !== "user" || !Array.isArray(m.content)) return [m];
  const results: ContentBlockParam[] = [];
  const images: ContentBlockParam[] = [];
  const rest: ContentBlockParam[] = [];
  let n = 0;
  for (const b of m.content) {
    if (b.type !== "tool_result") {
      rest.push(b);
      continue;
    }
    if (!Array.isArray(b.content)) {
      results.push(b);
      continue;
    }
    const inner = b.content.map((c) => {
      if (c.type !== "image") return c;
      n++;
      images.push({ type: "text", text: `[image ${n}, returned by tool call ${b.tool_use_id}]` }, c);
      return { type: "text" as const, text: `[image ${n}: attached in the next user message]` };
    });
    results.push({ ...b, content: inner });
  }
  // 用户自己附的图片和工具结果在同一条消息里时也会丢
  if (!results.length || (!n && !rest.some((b) => b.type === "image"))) return [m];
  return [{ ...m, content: results }, { role: "user", content: [...images, ...rest] }];
}

/** 合并请求头，后面的覆盖前面的。名字不分大小写：只差大小写的两个键，fetch 会把值拼在一起而不是覆盖 */
function mergeHeaders(...sources: Array<Record<string, string> | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of sources) for (const [k, v] of Object.entries(s ?? {})) out[k.toLowerCase()] = v;
  return out;
}

/** 工具参数只能是对象：没有的当成空的，别的包一层 */
function objectInput(input: unknown): Record<string, unknown> {
  if (input === null || input === undefined) return {};
  return typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : { raw_arguments: input };
}

/** 没有可发送内容的消息整条省略：API 拒绝空的 content，相邻的同角色消息会被合并成一轮 */
function toParam(m: Message, documents: boolean, replay: boolean): MessageParam[] {
  const content = m.content.flatMap((b) => toBlockParam(b, documents, replay));
  return content.length > 0 ? [{ role: m.role, content }] : [];
}

function toBlockParam(b: Block, documents: boolean, replay = false): ContentBlockParam[] {
  const raw = b.ext?.[PROVIDER_ID] as ContentBlockParam | undefined;
  if (raw) {
    // 被输出上限截断的回复里可能有空的 text 块、还没收到签名的 thinking 块。原样回传会被拒绝，
    // 而它们一直留在历史里，之后每次请求都失败。截断在思考阶段时同一条回复里不会有 tool_use，省略 thinking 不影响工具调用
    if (raw.type === "text" && !raw.text.trim()) return [];
    // 有的兼容服务从来不给签名（没有这个字段，或者是空串）：replayReasoning 时照样发回
    // （2026-12-22 实测：基元律动的 hy4 接受，下一步从 41 s、1869 token 降到 5 s、217 token）
    if (raw.type === "thinking" && !raw.signature) return replay && raw.thinking?.trim() ? [{ ...raw, signature: "" }] : [];
    // 兼容服务的模型可能给出不是对象的参数（数组、字符串），API 不接受
    if (raw.type === "tool_use") return [{ ...raw, input: objectInput(raw.input) }];
    return [raw];
  }

  switch (b.kind) {
    case "text":
      // API 拒绝空的、或只有空白的 text 块（例如工具没有输出、或只输出了换行时）
      return b.text.trim() ? [{ type: "text", text: b.text }] : [];
    case "image":
      return [{ type: "image", source: b.source } as ContentBlockParam];
    case "document":
      return documents ? [{ type: "document", source: b.source } as ContentBlockParam] : [{ type: "text", text: "[document omitted: this model is set not to read PDF files]" }];
    case "video":
      // Messages API 不收视频
      return [{ type: "text", text: `[video omitted: not supported by ${PROVIDER_ID}]` }];
    case "tool_use": {
      // 其他 provider 解析参数失败时 input 是原始字符串，这个 API 只接受对象：包一层，否则整个请求被拒绝
      return [{ type: "tool_use", id: b.id, name: b.name, input: objectInput(b.input) }];
    }
    case "tool_result": {
      const inner = b.content.flatMap((c) => toBlockParam(c, documents)) as ToolResultBlockParam["content"] & unknown[];
      return [
        {
          type: "tool_result",
          tool_use_id: b.toolUseId,
          is_error: b.isError,
          ...(inner.length > 0 ? { content: inner } : {}),
        },
      ];
    }
    case "thinking":
    case "opaque":
      // 没有原始数据（签名等）就无法回传，只能省略
      return [];
  }
}

function toStopReason(r: string | null | undefined, hasToolUse: boolean): StopReason {
  // 部分兼容服务端的流里没有 message_delta，拿不到 stop_reason（SDK 拼出的消息里没有这个字段）
  if (r == null && hasToolUse) return "tool_use";
  switch (r) {
    case "end_turn":
    case "stop_sequence":
      return "end";
    case "tool_use":
      return "tool_use";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "max_tokens";
    case "refusal":
      return "refusal";
    case "pause_turn":
      return "pause";
    default:
      return "other";
  }
}
