# @uncarved/provider-anthropic 的公开接口

由 `node scripts/public-api.mjs --update` 生成，不要手改。入口：`.`。

## index.d.ts

```ts
import Anthropic from "@anthropic-ai/sdk";
import { type Provider } from "uncarved";
export declare const PROVIDER_ID = "anthropic";
/** ModelRequest.ext[PROVIDER_ID] 的格式（4.7） */
export interface AnthropicExt {
    /** 合并进请求参数 */
    body?: Record<string, unknown>;
    /** 合并进请求头 */
    headers?: Record<string, string>;
}
export interface AnthropicProviderOptions {
    client?: Anthropic;
    /** 不给 client 时用来创建客户端；不给时 SDK 读 ANTHROPIC_API_KEY */
    apiKey?: string;
    /** 不给 client 时用来创建客户端；不给时 SDK 读 ANTHROPIC_BASE_URL，再没有就是官方地址 */
    baseURL?: string;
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
    /** 每次请求都合并进请求参数，ext 中的 body 覆盖它 */
    extraBody?: Record<string, unknown>;
    /** 每次请求都合并进请求头，ext 中的 headers 覆盖它 */
    headers?: Record<string, string>;
}
export declare function anthropicProvider(opts?: AnthropicProviderOptions): Provider;
```
