# @uncarved/provider-openai-responses 的公开接口

由 `node scripts/public-api.mjs --update` 生成，不要手改。入口：`.`。

## index.d.ts

```ts
import { type Provider } from "uncarved";
export declare const PROVIDER_ID = "openai-responses";
/** ModelRequest.ext[PROVIDER_ID] 的格式（4.7） */
export interface OpenAIResponsesExt {
    /** 合并进请求体 */
    body?: Record<string, unknown>;
    /** 合并进请求头 */
    headers?: Record<string, string>;
}
export interface OpenAIResponsesOptions {
    /** 例如 https://api.openai.com/v1 */
    baseURL: string;
    apiKey?: string;
    model: string;
    maxTokens?: number;
    reasoning?: {
        effort?: "minimal" | "low" | "medium" | "high";
        summary?: "auto" | "concise" | "detailed";
    };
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
export declare function openaiResponsesProvider(opts: OpenAIResponsesOptions): Provider;
/** 默认多久没收到任何数据就当作连接卡住。有的模型思考时几分钟不发任何数据，太短会中断正常的回复 */
export declare const DEFAULT_IDLE_TIMEOUT_MS = 300000;
```
