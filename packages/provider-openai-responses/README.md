# @uncarved/provider-openai-responses

[uncarved](https://www.npmjs.com/package/uncarved) 的 OpenAI Responses API（`/responses`）provider。零依赖，基于 `fetch` 和 SSE。

## 安装

```sh
npm install uncarved @uncarved/provider-openai-responses
```

## 用法

```ts
import { openaiResponsesProvider } from "@uncarved/provider-openai-responses";

const provider = openaiResponsesProvider({
  baseURL: "https://api.openai.com/v1",
  apiKey: process.env.OPENAI_API_KEY,
  model: "gpt-5",
  reasoning: { effort: "medium", summary: "auto" },
});
```

## 选项

| 选项 | 说明 |
|---|---|
| `baseURL` | 必填，例如 `https://api.openai.com/v1` |
| `model` | 必填 |
| `apiKey` | |
| `maxTokens` | |
| `reasoning` | `{ effort?, summary? }` |
| `store` | 默认 `false`。为 `true` 时服务端保存响应 |
| `extraBody` / `headers` | 每次请求合并进请求体 / 请求头 |
| `idleTimeoutMs` | 多久没收到任何数据（等响应头、流中两段数据之间；还在上传也不算：超过 1 MB 的请求体分块上传，每传出一块重新计时，更小的按大小多等，每 64 KB 约 1 秒）就中断，抛出可重试的 `ProviderError`；默认 300000，`0` 表示不限。运行时自己的 `fetch` 另有时限（Node 和 Bun 的都是 5 分钟），要设得更长时用 `fetch` 传一个没有时限的 |
| `toolResultImages` | 默认 `false`。为 `true` 时把工具结果里的图片（读取的图片文件、截图）放在紧跟工具结果的 user 消息里发给模型。不支持图片的模型收到图片会拒绝整个请求，而图片会一直留在历史里，所以默认不发 |
| `promptCacheKey` | 请求带的 `prompt_cache_key`，提高缓存命中率。不给时，`baseURL` 是 `api.openai.com` 的每个实例用一个随机 key，其他地址不发；`null` 表示不发 |
| `replayReasoning` | 默认 `false`。为 `true` 时，没有 `encrypted_content` 的推理 item 也把原文发回给模型，只发这一轮的。有的兼容服务不给加密内容，不发回时模型会反复重做同样的分析。服务端拒绝请求（400、422、500，不管说没说原因）时去掉思考重发，重发成功的话这个实例之后不再发 |
| `fetch` | 替换 `fetch` 实现，便于测试或走代理 |

单次请求可以通过 `ModelRequest.ext["openai-responses"]` 覆盖：`{ body?, headers? }`。

## 行为

- **无状态**：默认 `store: false`，每次发送完整历史，不依赖服务端保存的会话。
- **原样回传**：模型输出的每个 item 原样存进内容块的 `ext`，下一轮原样发回，所以推理模型的 `encrypted_content` 能跨轮保留。
- 出错时抛出内核的 `ProviderError`，带 `retryable`、`status`、`retryAfterMs`。**不会自动重试**，需要时在外层包装一个 Provider 按 `retryable` 重试。服务端返回普通 JSON 或网页而不是事件流时报不可重试的错误。
- 除了 `idleTimeoutMs` 的空闲超时，不设总的请求超时；中断靠调用方的 `signal`。
- **图片和文档**：`source` 按 Anthropic Messages API 的格式解释。用户消息里的图片（`base64`、`url`）转成 `input_image`；文档中 base64 的 PDF 和 `url` 转成 `input_file`，`text` 转成 `input_text`。
- **无法表达的内容**：其他格式的图片和文档、视频、工具结果里的文档（图片见 `toolResultImages`）会换成 `[image omitted: ...]` 这样的占位文字，不会静默丢弃。

## 许可证

MIT
