# @uncarved/provider-openai-compat

[uncarved](https://www.npmjs.com/package/uncarved) 的 OpenAI 兼容格式（`/chat/completions`）provider。零依赖，基于 `fetch` 和 SSE。

适用于任何提供兼容 `/chat/completions` 接口的服务，例如 DeepSeek、OpenRouter、Ollama、vLLM 等。

## 安装

```sh
npm install uncarved @uncarved/provider-openai-compat
```

## 用法

```ts
import { openaiCompatProvider } from "@uncarved/provider-openai-compat";

const provider = openaiCompatProvider({
  baseURL: "http://localhost:11434/v1",
  model: "qwen3",
});
```

## 选项

| 选项 | 说明 |
|---|---|
| `baseURL` | 必填，例如 `https://api.deepseek.com/v1` |
| `model` | 必填 |
| `apiKey` | |
| `maxTokens` | 作为 `max_tokens` 发送，不设时不发。OpenAI 的推理模型（o 系列、gpt-5 等）不接受 `max_tokens`，请不设 `maxTokens`，改用 `extraBody: { max_completion_tokens: ... }` |
| `extraBody` / `headers` | 每次请求合并进请求体 / 请求头 |
| `idleTimeoutMs` | 多久没收到任何数据（等响应头、流中两段数据之间；还在上传也不算：超过 1 MB 的请求体分块上传，每传出一块重新计时，更小的按大小多等，每 64 KB 约 1 秒）就中断，抛出可重试的 `ProviderError`；默认 300000，`0` 表示不限。运行时自己的 `fetch` 另有时限（Node 和 Bun 的都是 5 分钟），要设得更长时用 `fetch` 传一个没有时限的 |
| `toolResultImages` | 默认 `false`。为 `true` 时把工具结果里的图片（读取的图片文件、截图）放在紧跟工具结果的 user 消息里发给模型。不支持图片的模型收到图片会拒绝整个请求，而图片会一直留在历史里，所以默认不发 |
| `promptCacheKey` | 请求带的 `prompt_cache_key`，提高缓存命中率。不给时，`baseURL` 是 `api.openai.com` 的每个实例用一个随机 key，其他地址不发；`null` 表示不发 |
| `replayReasoning` | 默认 `false`。为 `true` 时把模型这一轮里的思考发回给它，放在收到时的那个字段；更早轮次的不发。只思考、不写正文的模型不发回时会反复重做同样的分析。服务端拒绝请求（400、422、500，不管说没说原因）时去掉思考重发，重发成功的话这个实例之后不再发 |
| `fetch` | 替换 `fetch` 实现，便于测试或走代理 |

单次请求可以通过 `ModelRequest.ext["openai-compat"]` 覆盖：`{ body?, headers? }`。

## 行为

- 支持流式工具调用，兼容不返回 `index` 的服务端。
- 服务端返回 `reasoning_content`、`reasoning` 或 `reasoning_text` 时作为思考块保留；发不发回给模型见 `replayReasoning`。
- 出错（包括流中途的错误块）时抛出内核的 `ProviderError`，带 `retryable`、`status`、`retryAfterMs`。**不会自动重试**，需要时在外层包装一个 Provider 按 `retryable` 重试。服务端返回普通 JSON 或网页而不是事件流（没有理会 `stream: true`）时报不可重试的错误。
- 除了 `idleTimeoutMs` 的空闲超时，不设总的请求超时；中断靠调用方的 `signal`。
- **图片**：`image` 块的 `source` 按 Anthropic Messages API 的格式解释，`{ type: "base64", media_type, data }` 或 `{ type: "url", url }`，用户消息里的图片转成 `image_url`。`video` 块转成 `video_url`（DashScope、智谱、火山方舟、vLLM 等的写法）。
- **无法表达的内容**：文档、其他格式的图片、工具结果里的文档（`tool` 消息只能是文本；图片和视频见 `toolResultImages`）会换成 `[image omitted: ...]` 这样的占位文字，不会静默丢弃。

## 许可证

MIT
