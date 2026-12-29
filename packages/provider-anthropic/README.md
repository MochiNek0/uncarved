# @uncarved/provider-anthropic

[uncarved](https://www.npmjs.com/package/uncarved) 的 Claude provider，基于 `@anthropic-ai/sdk` 调用 Messages API。

## 安装

```sh
npm install uncarved @uncarved/provider-anthropic
```

## 用法

```ts
import { MemoryLogStore, Runtime } from "uncarved";
import { anthropicProvider } from "@uncarved/provider-anthropic";

const rt = await Runtime.create({
  store: new MemoryLogStore(),
  provider: anthropicProvider({ effort: "medium" }), // 默认读取 ANTHROPIC_API_KEY
});
```

## 选项

| 选项 | 默认值 | 说明 |
|---|---|---|
| `client` | `new Anthropic({ maxRetries: 0 })` | 自定义 SDK 客户端（API key、base URL、代理等） |
| `apiKey` | 环境变量 `ANTHROPIC_API_KEY` | 不给 `client` 时用它创建客户端 |
| `baseURL` | 环境变量 `ANTHROPIC_BASE_URL`，再没有是官方地址 | 不给 `client` 时用它创建客户端 |
| `fetch` | 全局的 `fetch` | 不给 `client` 时用它创建客户端 |
| `idleTimeoutMs` | `300000` | 多久没收到任何数据（等响应头、流中两段数据之间，服务端的 ping 也算数据；还在上传也不算：超过 1 MB 的请求体分块上传，每传出一块重新计时，更小的按大小多等，每 64 KB 约 1 秒）就中断，抛出可重试的 `ProviderError`；`0` 表示不限。运行时自己的 `fetch` 另有时限（Node 和 Bun 的都是 5 分钟），要设得更长时用 `fetch` 传一个没有时限的。给了 `client` 时不起作用 |
| `model` | `claude-opus-5-5` | |
| `maxTokens` | `64000` | |
| `effort` | `high` | `low` / `medium` / `high` / `xhigh` / `max` |
| `thinkingDisplay` | `summarized` | 流式输出时是否显示思考摘要，`omitted` 关闭 |
| `thinking` | `true` | 请求里带不带自适应思考。`false` 时不带，没给 `effort` 时 `output_config` 也不带；有的 Anthropic 格式的服务见到 `thinking` 字段就拒绝整个请求 |
| `documents` | `true` | 发不发 `document` 块（PDF）。`false` 时换成一行说明，给不认 `document` 块的服务用 |
| `toolImagesInMessage` | 默认 `false`。为 `true` 时，工具结果里的图片另起一条 user 消息发，紧跟在工具结果后面。给会丢掉和工具结果在同一条消息里的图片的 Anthropic 格式服务用 |
| `replayReasoning` | 默认 `false`。为 `true` 时，没有签名的 thinking 块也发回给模型（签名为空），只发这一轮的。有的 Anthropic 格式的服务不给签名，不发回时模型会反复重做同样的分析；官方 API 会拒绝，不要开。服务端拒绝请求（400、422、500，不管说没说原因）时去掉思考重发，重发成功的话这个实例之后不再发 |
| `fallbacks` | `true` | 模型因安全策略拒绝时由服务端换模型重试 |
| `extraBody` | | 每次请求合并进请求参数 |
| `headers` | | 每次请求合并进请求头 |

单次请求可以通过 `ModelRequest.ext["anthropic"]` 覆盖：`{ body?, headers? }`，通常由 `model.before` 插件写入。

默认每次请求都带上自适应思考（`thinking: { type: "adaptive" }`）、`output_config.effort` 和服务端回退的 beta 请求头。旧模型或不支持这些参数的网关请用 `thinking: false`、`fallbacks: false` 关掉，或通过 `extraBody` 覆盖其余参数。

出错时抛出内核的 `ProviderError`，带 `retryable`、`status`、`retryAfterMs`，便于外层包装 Provider 做重试。

**重试**：不给 `client` 时创建的客户端关掉了 SDK 自己的重试（`maxRetries: 0`），重试和限流交给外层包装的 Provider，避免两层重试的等待时间相乘。自己传 `client` 时也请设 `maxRetries: 0`，否则 SDK 会在开始接收流之前对 429、5xx 和连接错误自动重试 2 次。除了 `idleTimeoutMs` 的空闲超时，不设总的请求超时；中断靠调用方的 `signal`。

## 许可证

MIT
