// Provider：按环境变量选择，外面包一层重试（4.7：重试是包装 Provider 的事）。

import { ProviderError, type ModelRequest, type ModelResponse, type Provider } from "uncarved";
import type { FetchedModel } from "./types.ts";
import { parseTokens } from "./config.ts";
import { modelFetch } from "./fetch.ts";

/** 默认的重试等待：一次比一次久，最长 3 分钟 */
export const RETRY_DELAYS_MS = [2, 5, 10, 20, 30, 45, 60, 120, 180].map((s) => s * 1000);
const MAX_RETRY_DELAY_MS = 180_000;

export interface RetryOptions {
  /** 最多重试几次，默认 RETRY_DELAYS_MS 的长度（9 次） */
  retries?: number;
  /** 第 n 次重试前等多久；次数超过数组长度时用最后一项。上游给的 retryAfterMs 更长时以它为准 */
  delaysMs?: number[];
  /** 任何一次等待的上限，默认 3 分钟 */
  maxDelayMs?: number;
  /** 退避时间的随机数，默认 Math.random；测试用 */
  random?: () => number;
  /** 所有请求共用的限速：每次请求前排队，遇到 429 时一起暂停 */
  gate?: RateGate;
  /** 每次真正发出请求前（排完队、等完重试之后）通知宿主 */
  onRequest?: (attempt: number) => void;
  /** 这个请求要在限速里排队等一段时间才能发时通知宿主（显示用） */
  onWait?: (info: { delayMs: number; request: ModelRequest }) => void;
  /** 每次重试前通知宿主（显示用） */
  onRetry?: (info: { attempt: number; retries: number; delayMs: number; error: ProviderError; request: ModelRequest }) => void;
}

/** 是不是被限流了（429，或者错误信息里这么说） */
export const isRateLimit = (err: ProviderError) => err.status === 429 || /\b429\b|rate.?limit|too many requests/i.test(err.message);

/**
 * 是不是同时进行的请求太多（"concurrency limit"），而不是每分钟的请求太多。
 * 这种限流也要一起等，但不能拿来推每分钟的上限：等前面的请求结束就好了，推出来的上限只会让之后一直变慢
 */
export const isConcurrencyLimit = (err: ProviderError) => /concurren/i.test(err.message);

/** 重试过的请求里每次失败的记录 */
export interface RetryRecord {
  attempt: number;
  delayMs: number;
  error: string;
  status?: number;
  /** 失败前已经输出了一部分（界面上标了作废） */
  discarded?: true;
}

/**
 * withRetry 的回复：重试过时带上失败的记录。核心写日志时只取回复的 content、stopReason、usage，
 * 这一项进不了上下文；jade/models 在 model.after 里把它写成插件事件
 */
export type RetriedResponse = ModelResponse & { retries?: RetryRecord[] };

/**
 * withRetry 的 complete 比内核的 Provider 多收两个可选的回调，就是 models@1 的 complete 的 onWait、onSend
 * （见 jade-api 的 Models.complete）：请求开始等待（限速排队、重试前的等待）、真正发出时告诉调用方；
 * 还有 retries：这一次最多重试几次，不设时用 RetryOptions 的
 */
export type RetryCallOptions = Parameters<Provider["complete"]>[1] & { onWait?: () => void; onSend?: () => void; retries?: number };

/** withRetry 包出来的 Provider：仍然是内核的 Provider（多出的参数都可选），models@1 经它把 onWait、onSend 传下来 */
export interface RetryingProvider extends Provider {
  complete(request: ModelRequest, options: RetryCallOptions): Promise<RetriedResponse>;
}

export function withRetry(inner: Provider, opts: RetryOptions = {}): RetryingProvider {
  const delays = opts.delaysMs ?? RETRY_DELAYS_MS;
  const defaultRetries = opts.retries ?? delays.length;
  const max = opts.maxDelayMs ?? MAX_RETRY_DELAY_MS;
  const random = opts.random ?? Math.random;
  return {
    id: `retry(${inner.id})`,
    async complete(request: ModelRequest, options: RetryCallOptions): Promise<RetriedResponse> {
      const { onWait, onSend, retries = defaultRetries, ...forwarded } = options;
      const failures: RetryRecord[] = [];
      for (let attempt = 1; ; attempt++) {
        let streamed = false;
        // 排队的时间不算请求的耗时：调用方（例如审查的超时）据此暂停、重新计时
        if (opts.gate) onWait?.();
        const done = await opts.gate?.acquire(options.signal, opts.onWait && ((delayMs) => opts.onWait!({ delayMs, request })));
        onSend?.();
        opts.onRequest?.(attempt);
        try {
          const res = await inner
            .complete(request, {
              ...forwarded,
              onDelta: (d) => {
                streamed = true;
                options.onDelta?.(d);
              },
            })
            // 限速从请求结束算起（见 RateGate）；失败的也要在下面推上限之前算结束
            .finally(() => done?.());
          // 实际回复的是被包装者（4.7 第 3 款）
          return { ...res, provider: res.provider ?? inner.id, ...(failures.length > 0 ? { retries: failures } : {}) };
        } catch (err) {
          if (!(err instanceof ProviderError) || options.signal.aborted) throw err;
          if (!err.retryable || attempt > retries) {
            if (failures.length === 0) throw err;
            // 失败时没有回复可以带上重试记录：写进错误信息里，会话日志（turn.ended）和界面上都看得到重试过、等了多久
            const waited = Math.round(failures.reduce((ms, f) => ms + f.delayMs, 0) / 1000);
            throw new ProviderError(`${err.message} (after ${failures.length} ${failures.length === 1 ? "retry" : "retries"}, ${waited}s of waiting)`, {
              retryable: err.retryable,
              status: err.status,
              retryAfterMs: err.retryAfterMs,
              cause: err,
            });
          }
          // 在计划的时间上随机缩短最多 20%，并行的子 Agent 同时遇到 429 时不会同时重试。
          // 上游给的 retryAfterMs 只当下限：有的服务（尤其是并发数限流）每次都回 Retry-After: 1，
          // 拿它代替退避计划会每秒撞一次，十几秒就把重试次数用完
          const planned = delays[Math.min(attempt, delays.length) - 1] ?? 1000;
          const delayMs = Math.round(Math.min(Math.max(err.retryAfterMs ?? 0, planned * (0.8 + 0.2 * random())), max));
          // 限流时所有共用这个 gate 的请求（子 Agent、压缩）一起等，不再各自去撞
          if (isRateLimit(err)) opts.gate?.limited(delayMs, { learn: !isConcurrencyLimit(err) });
          // 失败的这次已经推送过增量的，先让订阅者作废它们（4.7）
          if (streamed) options.onDelta?.({ kind: "reset" });
          failures.push({ attempt, delayMs, error: err.message, ...(err.status !== undefined ? { status: err.status } : {}), ...(streamed ? { discarded: true as const } : {}) });
          opts.onRetry?.({ attempt, retries, delayMs, error: err, request });
          onWait?.();
          await sleep(delayMs, options.signal);
        }
      }
    },
  };
}

export interface RateGateOptions {
  /** 每分钟最多发几个请求（JADE_RPM）；被限流后会先降下来，回升时不超过它。不设时不主动限速，被限流后按当时的请求数推一个 */
  rpm?: number;
  now?: () => number;
  /** 要等一段时间才能发下一个请求时通知宿主（显示用） */
  onWait?: (ms: number) => void;
  /** 被限流后推出了每分钟的请求数上限时通知宿主 */
  onLearn?: (rpm: number) => void;
}

/** 限速窗口：一分钟，再留一点余量，免得正好卡在服务端窗口的边上 */
const WINDOW_MS = 60_000;
const WINDOW_MARGIN_MS = 1_000;

/** 经过限速发出的一个请求：at 是结束的时间，还没结束时是发出的时间 */
interface Sent {
  at: number;
  inFlight: boolean;
  finished: Promise<void>;
}

/**
 * 同一个服务的所有请求共用的限速。免费模型常常按每分钟请求数限流，主 Agent、并行的子 Agent、压缩各自重试会一起撞上去。
 * - 有上限（JADE_RPM，或者被限流后推出来的）时按滑动窗口：最近一分钟里结束的请求（加上还没结束的）不到上限才发。
 *   从请求结束算起：服务端常常在请求结束时才记一次，从发出时算、按 60s / 上限平均间隔的话，
 *   每隔上限个请求就正好卡在窗口边上被拒，每次再白等一个 Retry-After
 * - 收到 429 后，所有请求都等到重试时间之后再发
 * - 被限流降下来的上限会回升，免得一次限流之后一直慢下去：把窗口发满的请求（发出时窗口里正好到上限）
 *   每攒够上限那么多个都没被限流，上限加一，最高到 JADE_RPM。只数发满窗口的，上限就不会比实际用量高出去
 */
export class RateGate {
  #rpm: number | undefined;
  /** 回升的最高值（JADE_RPM）；undefined 表示不封顶 */
  readonly #ceiling: number | undefined;
  #sent: Sent[] = [];
  #until = 0;
  /** 上次限流以后发满窗口的请求数，攒够上限那么多个就把上限加一 */
  #full = 0;
  #queue: Promise<void> = Promise.resolve();
  readonly #now: () => number;
  readonly #opts: RateGateOptions;

  constructor(opts: RateGateOptions = {}) {
    this.#opts = opts;
    this.#rpm = opts.rpm;
    this.#ceiling = opts.rpm;
    this.#now = opts.now ?? Date.now;
  }

  /** 当前的每分钟请求数上限；undefined 表示不限 */
  get rpm(): number | undefined {
    return this.#rpm;
  }

  /**
   * 等到可以发下一个请求，并记下这个请求；返回的函数在请求结束（成功或失败）时调用。
   * 排队的请求按先来后到；轮到它但还要等时调用 onWait（只告诉这个请求的调用方）
   */
  acquire(signal: AbortSignal, onWait?: (ms: number) => void): Promise<() => void> {
    const turn = this.#queue.then(async () => {
      signal.throwIfAborted();
      for (let wait = this.#delay(); wait !== 0; wait = this.#delay()) {
        // 挡路的请求还没结束：等它结束再算还要等多久
        if (typeof wait !== "number") {
          await untilSettled(wait, signal);
          continue;
        }
        this.#opts.onWait?.(wait);
        onWait?.(wait);
        await sleep(wait, signal);
      }
      this.#recover();
      let finish!: () => void;
      const sent: Sent = { at: this.#now(), inFlight: true, finished: new Promise((r) => (finish = r)) };
      this.#sent.push(sent);
      return () => {
        if (!sent.inFlight) return;
        sent.inFlight = false;
        sent.at = this.#now();
        finish();
      };
    });
    this.#queue = turn.then(
      () => {},
      () => {},
    );
    // 排队时被取消的也要立即返回（I-9）；轮到它时看到已取消，不会记成发出了请求
    return new Promise((resolve, reject) => {
      let stopped = false;
      const stop = () => {
        stopped = true;
        reject(signal.reason);
      };
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      // 刚记下就被取消了：请求不会发，马上算它结束，不然它一直占着窗口
      turn.then((done) => (stopped ? done() : resolve(done)), reject).finally(() => signal.removeEventListener("abort", stop));
    });
  }

  /**
   * 被限流了：ms 内不再发请求。按最近一分钟发出的请求数推一个上限（比它少一个），比当前上限低才换；
   * 一分钟里只发了一两个请求就被限流，多半是服务端繁忙，不是请求太多，不推；learn 为 false（并发数限流）时也不推
   */
  limited(ms: number, { learn = true }: { learn?: boolean } = {}) {
    const now = this.#now();
    this.#until = Math.max(this.#until, now + ms);
    this.#full = 0;
    if (!learn) return;
    const recent = this.#recent(now);
    if (recent < 3) return;
    const next = recent - 1;
    if (this.#rpm === undefined || next < this.#rpm) {
      this.#rpm = next;
      this.#opts.onLearn?.(next);
    }
  }

  /** 要发一个请求了：它把窗口发满时记一个，攒够上限那么多个就把上限加一（不超过 JADE_RPM） */
  #recover() {
    if (this.#rpm === undefined || this.#rpm === this.#ceiling) return;
    if (this.#recent(this.#now()) + 1 < this.#rpm) return;
    if (++this.#full < this.#rpm) return;
    this.#full = 0;
    this.#rpm += 1;
  }

  /** 还算在窗口里的请求数：没结束的，和最近一分钟里结束的 */
  #recent(now: number): number {
    this.#sent = this.#sent.filter((s) => s.inFlight || now - s.at < WINDOW_MS + WINDOW_MARGIN_MS);
    return this.#sent.length;
  }

  /** 还要等多少毫秒；要等一个还没结束的请求时返回它结束的 Promise */
  #delay(): number | Promise<void> {
    const now = this.#now();
    const wait = Math.max(0, this.#until - now);
    if (this.#rpm === undefined || this.#recent(now) < this.#rpm) return Math.ceil(wait);
    // 要等窗口里最早的几个出去，剩下的不到上限；没结束的最晚出去
    const order = [...this.#sent].sort((a, b) => (a.inFlight ? Infinity : a.at) - (b.inFlight ? Infinity : b.at));
    const blocker = order[order.length - this.#rpm]!;
    if (blocker.inFlight) return blocker.finished;
    return Math.ceil(Math.max(wait, blocker.at + WINDOW_MS + WINDOW_MARGIN_MS - now));
  }
}

/** 等 p 完成；signal 中止时立即以它的原因失败 */
function untilSettled(p: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    p.then(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    });
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    // 已经中止的不会再触发 abort 事件（例如 onRetry 里中止的）
    if (signal.aborted) return reject(signal.reason);
    const done = () => {
      signal.removeEventListener("abort", stop);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop, { once: true });
  });
}

export type ProviderKind = "openai-compat" | "openai" | "anthropic";
export const PROVIDER_KINDS: readonly ProviderKind[] = ["openai-compat", "openai", "anthropic"];

type Env = Record<string, string | undefined>;

export const isBuiltinKind = (kind: string): kind is ProviderKind => (PROVIDER_KINDS as readonly string[]).includes(kind);

/** 每种内置服务的模型名、密钥、地址各放在哪个环境变量里 */
export const MODEL_KEY: Record<ProviderKind, string> = { "openai-compat": "OPENAI_COMPAT_MODEL", openai: "OPENAI_MODEL", anthropic: "ANTHROPIC_MODEL" };
export const KEY_KEY: Record<ProviderKind, string> = { "openai-compat": "OPENAI_COMPAT_API_KEY", openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY" };
export const URL_KEY: Record<ProviderKind, string> = { "openai-compat": "OPENAI_COMPAT_BASE_URL", openai: "OPENAI_BASE_URL", anthropic: "ANTHROPIC_BASE_URL" };

/** JADE_EFFORT 可取的值；openai-compat 没有统一的字段，用 OPENAI_COMPAT_EXTRA_BODY 自己设 */
export const EFFORTS: Record<ProviderKind, readonly string[] | undefined> = {
  anthropic: ["low", "medium", "high", "xhigh", "max"],
  openai: ["minimal", "low", "medium", "high"],
  "openai-compat": undefined,
};

/** JADE_RPM：每分钟最多发几个模型请求（免费模型常按这个限流）；不设时不主动限速 */
export function rpmFromEnv(env: Env = process.env): number | undefined {
  const text = env.JADE_RPM?.trim();
  if (!text) return undefined;
  const n = Number(text);
  // RateGate 按个数算，小数没有意义
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`JADE_RPM must be a positive whole number of requests per minute, got ${JSON.stringify(text)}`);
  return n;
}

/**
 * JADE_IDLE_TIMEOUT：多少秒没收到模型服务的任何数据（等响应头、流中两段数据之间）就中断并重试；0 表示不限。
 * 不设时用 provider 的默认值（5 分钟）
 */
export function idleTimeoutFromEnv(env: Env = process.env): number | undefined {
  const text = env.JADE_IDLE_TIMEOUT?.trim();
  if (!text) return undefined;
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0) throw new Error(`JADE_IDLE_TIMEOUT must be a number of seconds (0 for no limit), got ${JSON.stringify(text)}`);
  return Math.round(n * 1000);
}

/**
 * JADE_VISION：模型能不能看图片（工具读到的图片、截图）。不设时 Claude 和 OpenAI 算能看；
 * OpenAI 兼容服务的模型五花八门，算不能看：不支持图片的模型收到图片会拒绝整个请求，而图片会一直留在历史里
 */
export function visionFromEnv(env: Env = process.env): boolean {
  const text = env.JADE_VISION?.trim().toLowerCase();
  if (!text) return providerKind(env) === "openai" || providerKind(env) === "anthropic";
  if (["1", "true", "on", "yes"].includes(text)) return true;
  if (["0", "false", "off", "no"].includes(text)) return false;
  throw new Error(`JADE_VISION must be on or off, got ${JSON.stringify(env.JADE_VISION)}`);
}

/**
 * JADE_REPLAY_REASONING：把模型这一轮里的思考原文发回给它，默认发。Responses 有加密内容的、Anthropic 有签名的总是发回，不归它管；
 * Anthropic 官方地址总是不发没签名的（会被拒绝）。不发时，只思考、不写正文的模型每次工具调用之后都从头再分析一遍
 * （2026-12-22，sensenova-6.9-flash 评审一个 PR 这样转了 68 分钟）。服务端因此拒绝请求时 provider 自己会去掉重发、之后停发；
 * 设成 off 给收到后表现变差的服务用
 */
export function replayReasoningFromEnv(env: Env = process.env): boolean {
  const text = env.JADE_REPLAY_REASONING?.trim().toLowerCase();
  if (!text || ["1", "true", "on", "yes"].includes(text)) return true;
  if (["0", "false", "off", "no"].includes(text)) return false;
  throw new Error(`JADE_REPLAY_REASONING must be on or off, got ${JSON.stringify(env.JADE_REPLAY_REASONING)}`);
}

/**
 * JADE_VIDEO：模型能不能直接看视频（read_file 读到的视频按 video_url 原样发给它）。只对 OpenAI 兼容服务有效：
 * Claude 和 OpenAI Responses 不收视频，总是算不能看。不设时算不能看：不支持的服务收到视频会拒绝整个请求。
 * 不能看时 read_file 在本地用 ffmpeg 抽帧，发的是带时间的图片
 */
export function videoFromEnv(env: Env = process.env): boolean {
  const text = env.JADE_VIDEO?.trim().toLowerCase();
  if (text && !["1", "true", "on", "yes", "0", "false", "off", "no"].includes(text)) throw new Error(`JADE_VIDEO must be on or off, got ${JSON.stringify(env.JADE_VIDEO)}`);
  return providerKind(env) === "openai-compat" && ["1", "true", "on", "yes"].includes(text ?? "");
}

/**
 * JADE_PDF：模型能不能直接读 PDF（工具和 @ 引用读到的 PDF 作为文件发给模型）。只对 Claude 有效：
 * OpenAI 的两个 provider 不在工具结果里发 PDF，总是算不能读。不设时只有 Anthropic 官方地址算能读：
 * 中转站多半不认 document 块，整个请求返回 400，而它一直留在历史里。不能读时工具在本地把 PDF 转成文字
 */
export function pdfFromEnv(env: Env = process.env): boolean {
  const text = env.JADE_PDF?.trim().toLowerCase();
  if (providerKind(env) !== "anthropic") {
    if (text && !["1", "true", "on", "yes", "0", "false", "off", "no"].includes(text)) throw new Error(`JADE_PDF must be on or off, got ${JSON.stringify(env.JADE_PDF)}`);
    return false;
  }
  if (!text) return isOfficialAnthropic(env.ANTHROPIC_BASE_URL);
  if (["1", "true", "on", "yes"].includes(text)) return true;
  if (["0", "false", "off", "no"].includes(text)) return false;
  throw new Error(`JADE_PDF must be on or off, got ${JSON.stringify(env.JADE_PDF)}`);
}

/** 地址是不是 Anthropic 官方的（没设地址时用的也是官方的） */
export function isOfficialAnthropic(baseURL: string | undefined): boolean {
  if (!baseURL?.trim()) return true;
  try {
    return new URL(baseURL).host === "api.anthropic.com";
  } catch {
    return false;
  }
}

/**
 * JADE_FALLBACKS：Claude 因安全策略拒绝时，由服务端换模型重试。不设时只对官方地址开启：
 * 中转站多半不认这个字段，整个请求返回 400
 */
export function fallbacksFromEnv(env: Env = process.env): boolean {
  const text = env.JADE_FALLBACKS?.trim().toLowerCase();
  if (!text) return isOfficialAnthropic(env.ANTHROPIC_BASE_URL);
  if (["1", "true", "on", "yes"].includes(text)) return true;
  if (["0", "false", "off", "no"].includes(text)) return false;
  throw new Error(`JADE_FALLBACKS must be on or off, got ${JSON.stringify(env.JADE_FALLBACKS)}`);
}

/**
 * JADE_THINKING：Anthropic 格式的请求里带不带 thinking（adaptive）。不设时带；
 * off 给见到 thinking 字段就拒绝请求的服务用（例如基元律动的 egg-alpha-004，不带时它照样思考）
 */
export function thinkingFromEnv(env: Env = process.env): boolean {
  const text = env.JADE_THINKING?.trim().toLowerCase();
  if (!text) return true;
  if (["1", "true", "on", "yes"].includes(text)) return true;
  if (["0", "false", "off", "no"].includes(text)) return false;
  throw new Error(`JADE_THINKING must be on or off, got ${JSON.stringify(env.JADE_THINKING)}`);
}

/**
 * JADE_TOOL_IMAGES：Anthropic 格式的请求里，工具结果里的图片（截图、read_file 读到的图）放在哪。
 * 不设或 result 时在工具结果里（标准做法）；message 时另起一条 user 消息，给会丢掉和工具结果在同一条消息里的图片的服务用：
 * 基元律动的 deepseek 时有时无，而且不报错，模型只会说看不到截图
 */
export function toolImagesFromEnv(env: Env = process.env): "result" | "message" {
  const text = env.JADE_TOOL_IMAGES?.trim().toLowerCase();
  if (!text || text === "result") return "result";
  if (text === "message") return "message";
  throw new Error(`JADE_TOOL_IMAGES must be result or message, got ${JSON.stringify(env.JADE_TOOL_IMAGES)}`);
}

/** JADE_EFFORT；不设时 Claude 用 high，OpenAI 用服务端默认值 */
export function effortFromEnv(env: Env = process.env): string | undefined {
  const effort = env.JADE_EFFORT;
  if (!effort) return undefined;
  const kind = providerKind(env);
  if (!isBuiltinKind(kind)) return effort;
  const allowed = EFFORTS[kind];
  if (!allowed) throw new Error(`JADE_EFFORT is not supported for the ${kind} provider; set it in OPENAI_COMPAT_EXTRA_BODY instead`);
  if (!allowed.includes(effort)) throw new Error(`JADE_EFFORT must be one of ${allowed.join(", ")} for the ${kind} provider, got ${JSON.stringify(effort)}`);
  return effort;
}

/** JADE_PROVIDER 指定时用它；否则按 OPENAI_API_KEY、OPENAI_COMPAT_BASE_URL、ANTHROPIC_API_KEY 的顺序。不认识的名字原样返回，创建时报错 */
export function providerKind(env: Env = process.env): string {
  const named = env.JADE_PROVIDER;
  if (named) return named;
  if (env.OPENAI_API_KEY) return "openai";
  if (env.OPENAI_COMPAT_BASE_URL) return "openai-compat";
  return "anthropic";
}

export interface ProviderInfo {
  kind: string;
  model: string;
  baseURL?: string;
}

/** 当前配置会用哪个服务、哪个模型（状态栏和 /model 显示用） */
export function providerInfo(env: Env = process.env): ProviderInfo {
  const kind = providerKind(env);
  if (kind === "openai") return { kind, model: env.OPENAI_MODEL ?? "gpt-5", baseURL: env.OPENAI_BASE_URL ?? "https://api.openai.com/v1" };
  if (kind === "openai-compat") return { kind, model: env.OPENAI_COMPAT_MODEL ?? "", baseURL: env.OPENAI_COMPAT_BASE_URL };
  return { kind, model: env.ANTHROPIC_MODEL ?? "claude-opus-5-5", baseURL: env.ANTHROPIC_BASE_URL };
}

/**
 * 按环境变量创建，服务由 providerKind 决定：
 * - openai：OpenAI Responses API，OPENAI_API_KEY，可选 OPENAI_BASE_URL、OPENAI_MODEL
 * - openai-compat：兼容 /chat/completions 的服务，OPENAI_COMPAT_BASE_URL + OPENAI_COMPAT_MODEL（+ OPENAI_COMPAT_API_KEY），
 *   可选 OPENAI_COMPAT_EXTRA_BODY（JSON 对象，合并进每次请求体，例如开启思考的 {"enable_thinking":true}）
 * - anthropic：Claude，ANTHROPIC_API_KEY，可选 ANTHROPIC_MODEL
 * JADE_MAX_TOKENS 是每次回复的输出上限。不设时 Claude 用 64000，其他服务用服务端默认值（有的只有 4096，思考很容易用完）
 * JADE_EFFORT 是思考的力度，见 effortFromEnv
 * JADE_RPM 是每分钟最多发几个请求，见 rpmFromEnv（限速在 withRetry 的 gate 里做）
 * JADE_IDLE_TIMEOUT 是等模型服务回数据的时限，见 idleTimeoutFromEnv
 * JADE_VISION 是模型能不能看图片，见 visionFromEnv
 * JADE_PDF 是模型能不能直接读 PDF，见 pdfFromEnv；Claude 不能读时 document 块换成一行说明
 * JADE_VIDEO 是模型能不能直接看视频，见 videoFromEnv（不能看的在 images.ts 里发出前换成说明）
 * JADE_FALLBACKS 是 Claude 被安全策略拒绝时要不要服务端换模型重试，见 fallbacksFromEnv
 * JADE_THINKING 是 Anthropic 格式的请求里带不带 thinking，见 thinkingFromEnv
 * JADE_TOOL_IMAGES 是 Anthropic 格式的请求里工具结果的图片放在哪，见 toolImagesFromEnv
 * JADE_REPLAY_REASONING 是发不发回没有加密、没有签名的思考，见 replayReasoningFromEnv
 * 用到时才导入 provider（经 ./vendor.ts，构建后连同 SDK 是一个文件）：不在启动时加载。
 * headers 合并进每次请求（User-Agent 标明是 jade：有的服务按它在用量里区分客户端）
 */
export async function providerFromEnv(env: Env = process.env, headers?: Record<string, string>): Promise<Provider> {
  const kind = providerKind(env);
  if (!isBuiltinKind(kind)) throw new Error(`JADE_PROVIDER must be one of ${PROVIDER_KINDS.join(", ")}, got ${JSON.stringify(kind)}`);
  const maxTokens = env.JADE_MAX_TOKENS ? parseTokens("JADE_MAX_TOKENS", env.JADE_MAX_TOKENS) : undefined;
  const effort = effortFromEnv(env);
  // 写错时在这里就报错，不等到第一次请求
  rpmFromEnv(env);
  const idleTimeoutMs = idleTimeoutFromEnv(env);
  const toolResultImages = visionFromEnv(env);
  const documents = pdfFromEnv(env);
  // 写错时在这里就报错
  videoFromEnv(env);
  if (kind === "openai") {
    if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is required for the openai provider");
    const { openaiResponsesProvider } = await import("./vendor.ts");
    return openaiResponsesProvider({
      fetch: modelFetch,
      baseURL: env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
      apiKey: env.OPENAI_API_KEY,
      model: env.OPENAI_MODEL ?? "gpt-5",
      maxTokens,
      // 设了思考力度说明是会思考的模型，顺带要思考摘要，否则服务端只思考不返回内容。
      // 没设时不发 reasoning：不知道模型会不会思考，发给不支持的模型会被拒绝
      reasoning: effort ? { effort: effort as "minimal" | "low" | "medium" | "high", summary: "auto" } : undefined,
      idleTimeoutMs,
      toolResultImages,
      replayReasoning: replayReasoningFromEnv(env),
      headers,
    });
  }
  if (kind === "openai-compat") {
    if (!env.OPENAI_COMPAT_BASE_URL) throw new Error("OPENAI_COMPAT_BASE_URL is required for the openai-compat provider");
    if (!env.OPENAI_COMPAT_MODEL) throw new Error("OPENAI_COMPAT_MODEL is required when OPENAI_COMPAT_BASE_URL is set");
    const { openaiCompatProvider } = await import("./vendor.ts");
    return openaiCompatProvider({
      fetch: modelFetch,
      baseURL: env.OPENAI_COMPAT_BASE_URL,
      apiKey: env.OPENAI_COMPAT_API_KEY,
      model: env.OPENAI_COMPAT_MODEL,
      maxTokens,
      extraBody: env.OPENAI_COMPAT_EXTRA_BODY ? jsonObject("OPENAI_COMPAT_EXTRA_BODY", env.OPENAI_COMPAT_EXTRA_BODY) : undefined,
      idleTimeoutMs,
      toolResultImages,
      replayReasoning: replayReasoningFromEnv(env),
      headers,
    });
  }
  const { anthropicProvider } = await import("./vendor.ts");
  // 地址和密钥从 env 取，不让 SDK 自己读 process.env：ctx.complete 指定的保存过的模型，env 不是 process.env
  return anthropicProvider({
    fetch: modelFetch,
    apiKey: env.ANTHROPIC_API_KEY,
    baseURL: env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com",
    model: env.ANTHROPIC_MODEL,
    // 不设时 provider 用 high；JADE_THINKING=off 且没设时不发 effort
    effort: effort as "low" | "medium" | "high" | "xhigh" | "max" | undefined,
    maxTokens,
    idleTimeoutMs,
    fallbacks: fallbacksFromEnv(env),
    thinking: thinkingFromEnv(env),
    documents,
    toolImagesInMessage: toolImagesFromEnv(env) === "message",
    replayReasoning: !isOfficialAnthropic(env.ANTHROPIC_BASE_URL) && replayReasoningFromEnv(env),
    headers,
  });
}

/** 内置服务的 provider id（各包的 PROVIDER_ID；不从包里导入：Anthropic 的 SDK 加载要一百多毫秒） */
const BUILTIN_PROVIDER_IDS = ["anthropic", "openai-compat", "openai-responses"];

/**
 * 请求带上会话 id 的请求头 X-Session-Id：有的服务（例如基元律动的会话亲和）按它把同一段对话交给同一个供应商，缓存一直命中。
 * 写进每个内置 provider 自己的 ext 分组（4.7），用哪个服务都带上；包装的 provider 原样转发 ext，重试也带着
 */
export function withSessionHeader(request: ModelRequest, sessionId: string): ModelRequest {
  const ext: Record<string, unknown> = { ...request.ext };
  for (const id of BUILTIN_PROVIDER_IDS) {
    const group = (ext[id] ?? {}) as { headers?: Record<string, string> };
    ext[id] = { ...group, headers: { ...group.headers, "x-session-id": sessionId } };
  }
  return { ...request, ext };
}

/** 请求自己的思考力度（models@1.withEffort）：合进 Anthropic 的 ext 分组，别的 provider 不看它；off 是不思考，不认识的值不加 */
export function withEffort(request: ModelRequest, effort: string): ModelRequest {
  if (effort !== "off" && !EFFORTS.anthropic!.includes(effort)) return request;
  const group = (request.ext?.anthropic ?? {}) as { body?: Record<string, unknown> };
  const body = effort === "off" ? { thinking: { type: "disabled" }, output_config: undefined } : { output_config: { effort } };
  return { ...request, ext: { ...request.ext, anthropic: { ...group, body: { ...group.body, ...body } } } };
}

/** 用户给这份配置的模型定过思考：设了力度，或者关了 thinking（带了 effort 有的服务就不思考了，例如 egg-alpha-004） */
export function effortIsSet(env: Env): boolean {
  if (env.JADE_EFFORT) return true;
  try {
    return !thinkingFromEnv(env);
  } catch {
    // 写错的 JADE_THINKING 在创建 provider 时报错
    return false;
  }
}

/** 服务提供的模型列表；不支持或出错时返回空数组 */
export async function listModels(env: Env = process.env, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  return (await fetchModels(env, fetchImpl)).models.map((m) => m.name);
}

/** 取模型列表最多等这么久 */
const LIST_TIMEOUT_MS = 10_000;

/** 正整数的 token 数；数字的字符串也算。取第一个像样的 */
function tokenCount(...values: unknown[]): number | undefined {
  for (const v of values) {
    const n = typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : v;
    if (typeof n === "number" && Number.isSafeInteger(n) && n > 0) return n;
  }
  return undefined;
}

/**
 * 读模型列表的回复。标准的是 data 数组（OpenAI、Anthropic 的格式），有的网关给的是 models 对象（键是模型名）。
 * 标准格式只有 id；上下文窗口、输出上限是一些服务自己加的字段，名字各家不一样，认得的就读出来（不内置模型表，全看服务怎么说）：
 * 例如 OpenRouter 的 context_length 和 top_provider.max_completion_tokens、vLLM 的 max_model_len、max_input_tokens 和 max_tokens，
 * models.dev 式的 limit.context 和 limit.output，还有 context_window、max_output_tokens 这些写法
 */
export function readModelList(body: unknown): FetchedModel[] {
  const b = (body ?? {}) as { data?: unknown; models?: unknown };
  const entries: [string | undefined, unknown][] = Array.isArray(b.data)
    ? b.data.map((x) => [undefined, x])
    : b.models && typeof b.models === "object" && !Array.isArray(b.models)
      ? Object.entries(b.models)
      : [];
  return entries.flatMap(([key, raw]) => {
    if (!raw || typeof raw !== "object") return [];
    const m = raw as Record<string, any>;
    const name = typeof m.id === "string" && m.id ? m.id : key;
    if (!name) return [];
    const contextWindow = tokenCount(m.context_length, m.context_window, m.contextWindow, m.max_input_tokens, m.limit?.context, m.max_context_length, m.max_model_len);
    const maxTokens = tokenCount(m.max_output_tokens, m.maxOutputTokens, m.top_provider?.max_completion_tokens, m.max_completion_tokens, m.limit?.output, m.max_tokens, m.maxTokens);
    return [{ name, ...(contextWindow ? { contextWindow } : {}), ...(maxTokens ? { maxTokens } : {}) }];
  });
}

/** 服务提供的模型列表；取不到时 models 为空，error 说明原因（/model 要告诉用户）。signal 中止时也返回空列表 */
export async function fetchModels(env: Env, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<{ models: FetchedModel[]; error?: string }> {
  const kind = providerKind(env);
  if (!isBuiltinKind(kind)) return { models: [] };
  const info = providerInfo(env);
  const base = (info.baseURL ?? "https://api.anthropic.com").replace(/\/$/, "");
  const headers: Record<string, string> =
    kind === "anthropic"
      ? { "x-api-key": env.ANTHROPIC_API_KEY ?? "", "anthropic-version": "2023-06-01" }
      : (kind === "openai" ? env.OPENAI_API_KEY : env.OPENAI_COMPAT_API_KEY)
        ? { authorization: `Bearer ${kind === "openai" ? env.OPENAI_API_KEY : env.OPENAI_COMPAT_API_KEY}` }
        : {};
  const timeout = AbortSignal.timeout(LIST_TIMEOUT_MS);
  try {
    const res = await fetchImpl(kind === "anthropic" ? `${base}/v1/models?limit=100` : `${base}/models`, {
      headers,
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!res.ok) return { models: [], error: `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}` };
    const models = readModelList(await res.json());
    return models.length > 0 ? { models } : { models, error: "the service returned no models" };
  } catch (err) {
    if (signal?.aborted) return { models: [] };
    if (timeout.aborted) return { models: [], error: `no answer within ${LIST_TIMEOUT_MS / 1000}s` };
    // fetch 的网络错误是 "fetch failed"，具体原因（DNS、连接被拒、证书）在 cause 里
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined;
    return { models: [], error: cause ?? (err instanceof Error ? err.message : String(err)) };
  }
}

export function jsonObject(name: string, text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${name} must be a JSON object, got ${JSON.stringify(text)}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${name} must be a JSON object, got ${text}`);
  return value as Record<string, unknown>;
}
