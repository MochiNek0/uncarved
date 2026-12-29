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
export declare function anthropicProvider(opts?: AnthropicProviderOptions): Provider;
/** 默认多久没收到任何数据就当作连接卡住。有的模型思考时几分钟不发任何数据，太短会中断正常的回复 */
export declare const DEFAULT_IDLE_TIMEOUT_MS = 300000;
```
