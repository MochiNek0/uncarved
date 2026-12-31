import { describe, expect, test } from "bun:test";
import { MemoryLogStore, ProviderError, Runtime, type Block, type Message, type Tool } from "uncarved";
import { openaiCompatProvider, PROVIDER_ID } from "../src/index.ts";

// 假的服务端：按顺序返回 SSE 响应，并记录请求体
function fakeServer(responses: string[][]) {
  const bodies: Record<string, unknown>[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(init.body as string));
    const chunks = responses.shift() ?? [];
    const sse = chunks.map((c) => `data: ${c}\n\n`).join("") + "data: [DONE]\n\n";
    // 故意切成小段，验证跨段拼接
    const bytes = new TextEncoder().encode(sse);
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        for (let i = 0; i < bytes.length; i += 7) ctrl.enqueue(bytes.slice(i, i + 7));
        ctrl.close();
      },
    });
    return new Response(stream, { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchFn, bodies };
}

const chunk = (delta: object, finish: string | null = null) =>
  JSON.stringify({ model: "fake-1", choices: [{ delta, finish_reason: finish }] });

test("在完整的内核循环里跑通：流式文本、分段的工具参数、工具结果回传", async () => {
  const { fetchFn, bodies } = fakeServer([
    [
      chunk({ content: "let me " }),
      chunk({ content: "check" }),
      chunk({ tool_calls: [{ index: 0, id: "call_1", function: { name: "echo", arguments: '{"x"' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: ": 1}" } }] }, "tool_calls"),
      JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3 } }),
    ],
    [chunk({ content: "done" }, "stop")],
  ]);

  const seen: unknown[] = [];
  const echo: Tool = {
    name: "echo",
    description: "echo",
    inputSchema: { type: "object" },
    effect: "read",
    concurrency: "safe",
    idempotent: true,
    async execute(input) {
      seen.push(input);
      return { content: "echoed" };
    },
  };

  const rt = await Runtime.create({
    store: new MemoryLogStore(),
    provider: openaiCompatProvider({ baseURL: "https://example.test/v1/", model: "fake-1", apiKey: "k", fetch: fetchFn }),
    plugins: [{ id: "p", version: "1", kernel: "^0.2", tools: [echo] }],
  });
  const deltas: string[] = [];
  rt.subscribe((n) => n.type === "delta" && n.delta.kind !== "reset" && deltas.push(`${n.delta.kind}:${n.delta.text}`));

  await rt.send({ kind: "message", content: [{ kind: "text", text: "hi", origin: { by: "user" }, trust: "trusted" }] });

  expect(deltas).toEqual(["text:let me ", "text:check", 'tool_input:{"x"', "tool_input:: 1}", "text:done"]);
  expect(seen).toEqual([{ x: 1 }]);
  expect(rt.state.messages.at(-1)!.content[0]).toMatchObject({ kind: "text", text: "done" });

  expect(bodies[0]).toMatchObject({ model: "fake-1", stream: true, tools: [{ type: "function", function: { name: "echo" } }] });
  expect(bodies[0]).not.toHaveProperty("messages.0.role", "system");
  expect(bodies[1]!.messages).toEqual([
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: "let me check",
      // 原始参数字符串原样回传
      tool_calls: [{ id: "call_1", type: "function", function: { name: "echo", arguments: '{"x": 1}' } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "echoed" },
  ]);
});

test("HTTP 错误会让本轮失败，并带上服务端返回的信息和能否重试（4.7）", async () => {
  const req = { system: [], tools: [], messages: [] };
  const signal = new AbortController().signal;
  const denied = (async () => new Response('{"error":"Token not provided"}', { status: 401 })) as unknown as typeof fetch;
  const err = await openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: denied })
    .complete(req, { signal })
    .catch((e) => e);
  expect(err).toBeInstanceOf(ProviderError);
  expect(err).toMatchObject({ retryable: false, status: 401, message: expect.stringContaining("Token not provided") });

  const busy = (async () => new Response("busy", { status: 503 })) as unknown as typeof fetch;
  const err2 = await openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: busy })
    .complete(req, { signal })
    .catch((e) => e);
  expect(err2).toMatchObject({ retryable: true, status: 503 });
});

test("ext 与构造参数：body、headers 按 默认值 < ext 合并，保留字段不能覆盖（4.7）", async () => {
  const { fetchFn, bodies } = fakeServer([[chunk({ content: "ok" }, "stop")]]);
  const headers: unknown[] = [];
  const spy = ((url: string, init: RequestInit) => {
    headers.push(init.headers);
    return fetchFn(url, init);
  }) as unknown as typeof fetch;
  const provider = openaiCompatProvider({
    baseURL: "https://example.test/v1",
    model: "m",
    apiKey: "k",
    fetch: spy,
    extraBody: { temperature: 1 },
    headers: { authorization: "Token custom" },
  });
  const signal = new AbortController().signal;
  await provider.complete(
    { system: [], tools: [], messages: [], ext: { [PROVIDER_ID]: { body: { temperature: 0, enable_thinking: false } } } },
    { signal },
  );
  expect(bodies[0]).toMatchObject({ model: "m", temperature: 0, enable_thinking: false, stream: true });
  // 构造参数中的 headers 可以替换默认的认证方式
  expect(headers[0]).toMatchObject({ authorization: "Token custom" });

  await expect(
    provider.complete({ system: [], tools: [], messages: [], ext: { [PROVIDER_ID]: { body: { stream: false } } } }, { signal }),
  ).rejects.toThrow('must not set "stream"');
});

test("工具参数优先按原始字符串回传；不是合法 JSON 的（截断、空串）换成能解析的对象；命中缓存的 token 计入 cacheReadTokens", async () => {
  const { fetchFn, bodies } = fakeServer([
    [chunk({ content: "ok" }, "stop"), JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } } })],
  ]);
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const other = { by: "model" as const, provider: "openai-responses", model: "x" };
  const own = { by: "model" as const, provider: "openai-compat", model: "m" };
  const res = await provider.complete(
    {
      system: [],
      tools: [],
      messages: [
        {
          role: "assistant",
          content: [
            // 原始字符串的空白保留，不重新序列化
            { kind: "tool_use", id: "c1", name: "echo", input: { x: 1 }, origin: own, trust: "trusted", ext: { "openai-compat": { arguments: '{ "x":1 }' } } },
            // 其他 provider 解析失败的参数（半截 JSON）
            { kind: "tool_use", id: "c2", name: "echo", input: '{"x": ', origin: other, trust: "trusted" },
            // 被输出上限截断、一个参数都没收到
            { kind: "tool_use", id: "c3", name: "read", input: {}, origin: own, trust: "trusted", ext: { "openai-compat": { arguments: "" } } },
          ],
        },
      ],
    },
    { signal: new AbortController().signal },
  );
  expect(bodies[0]!.messages).toEqual([
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "c1", type: "function", function: { name: "echo", arguments: '{ "x":1 }' } },
        { id: "c2", type: "function", function: { name: "echo", arguments: JSON.stringify({ unparsed_arguments: '{"x": ' }) } },
        { id: "c3", type: "function", function: { name: "read", arguments: "{}" } },
      ],
    },
  ]);
  expect(res.usage).toEqual({ inputTokens: 12, outputTokens: 3, cacheReadTokens: 8 });
});

test("缓存命中数放在 usage 顶层 cached_tokens 的服务（Kimi 旧格式）也能读到", async () => {
  const { fetchFn } = fakeServer([
    [chunk({ content: "ok" }, "stop"), JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, cached_tokens: 5 } })],
  ]);
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const res = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  expect(res.usage).toEqual({ inputTokens: 12, outputTokens: 3, cacheReadTokens: 5 });
});

test("缓存命中数放在 prompt_cache_hit_tokens 的服务（DeepSeek）也能读到", async () => {
  const { fetchFn } = fakeServer([
    [chunk({ content: "ok" }, "stop"), JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, prompt_cache_hit_tokens: 7, prompt_cache_miss_tokens: 5 } })],
  ]);
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const res = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  expect(res.usage).toEqual({ inputTokens: 12, outputTokens: 3, cacheReadTokens: 7 });
});

test("错误的工具结果加上 [error] 前缀，这个格式没有 is_error 字段；空的结果给占位", async () => {
  const { fetchFn, bodies } = fakeServer([[chunk({ content: "ok" }, "stop")]]);
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const origin = { by: "plugin" as const, id: "policy" };
  const result = (toolUseId: string, text: string | undefined, isError: boolean): Block => ({
    kind: "tool_result",
    toolUseId,
    content: text === undefined ? [] : [{ kind: "text", text, origin, trust: "trusted" }],
    isError,
    origin,
    trust: "trusted",
  });
  await provider.complete(
    {
      system: [],
      tools: [],
      messages: [
        {
          role: "user",
          content: [result("c1", "denied by policy", true), result("c2", undefined, true), result("c3", "fine", false), result("c4", undefined, false)],
        },
      ],
    },
    { signal: new AbortController().signal },
  );
  expect(bodies[0]!.messages).toEqual([
    { role: "tool", tool_call_id: "c1", content: "[error] denied by policy" },
    { role: "tool", tool_call_id: "c2", content: "error" },
    { role: "tool", tool_call_id: "c3", content: "fine" },
    { role: "tool", tool_call_id: "c4", content: "(no output)" },
  ]);
});

// 原样返回给定的 SSE 文本，不自动补 [DONE]
const rawSSE = (sse: string) => (async () => new Response(sse, { status: 200 })) as unknown as typeof fetch;

test("流在 finish_reason 和 [DONE] 之前断开：抛出可重试的 ProviderError，不当成正常回复", async () => {
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: rawSSE(`data: ${chunk({ content: "half" })}\n\n`) });
  const err = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal }).catch((e) => e);
  expect(err).toBeInstanceOf(ProviderError);
  expect(err.retryable).toBe(true);
});

test("流里的 error 块：抛出 ProviderError，不返回空回复", async () => {
  const sse = `data: ${JSON.stringify({ error: { message: "overloaded", code: 529 } })}\n\ndata: [DONE]\n\n`;
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: rawSSE(sse) });
  const err = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal }).catch((e) => e);
  expect(err).toBeInstanceOf(ProviderError);
  expect(err).toMatchObject({ retryable: true, message: expect.stringContaining("overloaded") });
});

test("顶层 code 非 0 的块（讯飞星火）：抛出不可重试的 ProviderError；code 为 0 的块照常读", async () => {
  const sse = `data: ${JSON.stringify({ code: 10004, message: "'$.parameter.chat.max_tokens' value must be <= than 32768; ", sid: "x" })}\n\ndata: [DONE]\n\n`;
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: rawSSE(sse) });
  const err = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal }).catch((e) => e);
  expect(err).toBeInstanceOf(ProviderError);
  expect(err).toMatchObject({ retryable: false, status: undefined, message: expect.stringContaining("max_tokens") });

  const ok = `data: ${JSON.stringify({ code: 0, message: "Success", choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
  const res = await openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: rawSSE(ok) }).complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  expect(res.content).toMatchObject([{ kind: "text", text: "hi" }]);
});

test("每块都带 code 200 的网关：照常读", async () => {
  const sse =
    `data: ${JSON.stringify({ code: 200, message: "success", choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] })}

` +
    `data: ${JSON.stringify({ code: 200, message: "success", usage: { prompt_tokens: 1, completion_tokens: 1 } })}

data: [DONE]

`;
  const res = await openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: rawSSE(sse) }).complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  expect(res.content).toMatchObject([{ kind: "text", text: "hi" }]);
});

test("服务端没给 tool call id 时生成唯一的 id", async () => {
  const { fetchFn } = fakeServer([
    [
      chunk({ tool_calls: [{ index: 0, function: { name: "a", arguments: "{}" } }, { index: 1, function: { name: "b", arguments: "{}" } }] }, "tool_calls"),
    ],
  ]);
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const res = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  const ids = res.content.flatMap((b) => (b.kind === "tool_use" ? [b.id] : []));
  expect(ids).toHaveLength(2);
  expect(ids.every((id) => id.length > 0)).toBe(true);
  expect(new Set(ids).size).toBe(2);
});

test("tool call 缺少 index 时按 id 区分调用，不丢弃", async () => {
  const { fetchFn } = fakeServer([
    [
      chunk({ tool_calls: [{ id: "a", function: { name: "x", arguments: '{"n":' } }] }),
      chunk({ tool_calls: [{ function: { arguments: "1}" } }] }),
      chunk({ tool_calls: [{ id: "b", function: { name: "y", arguments: "{}" } }] }, "tool_calls"),
    ],
  ]);
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const res = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  expect(res.content.map((b) => (b.kind === "tool_use" ? [b.id, b.name, b.input] : null))).toEqual([
    ["a", "x", { n: 1 }],
    ["b", "y", {}],
  ]);
  expect(res.stopReason).toBe("tool_use");
});

test("流读到一半连接出错：抛出可重试的 ProviderError", async () => {
  const fetchFn = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(`data: ${chunk({ content: "half" })}\n\n`));
          ctrl.error(new TypeError("socket hang up"));
        },
      }),
    )) as unknown as typeof fetch;
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const err = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal }).catch((e) => e);
  expect(err).toBeInstanceOf(ProviderError);
  expect(err).toMatchObject({ retryable: true, message: expect.stringContaining("socket hang up") });
});

test("tool call 既没有 index 也没有 id 时，按新出现的 name 区分调用，不拼成一个", async () => {
  const { fetchFn } = fakeServer([
    [
      chunk({ tool_calls: [{ function: { name: "read", arguments: '{"a":' } }] }),
      chunk({ tool_calls: [{ function: { arguments: "1}" } }] }),
      chunk({ tool_calls: [{ function: { name: "read", arguments: '{"b":2}' } }] }, "tool_calls"),
    ],
  ]);
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const res = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  expect(res.content.map((b) => (b.kind === "tool_use" ? [b.name, b.input] : null))).toEqual([
    ["read", { a: 1 }],
    ["read", { b: 2 }],
  ]);
});

test("SSE：一个事件的多行 data 按换行拼接；事件之间不空行、CRLF 换行、末尾没有空行也能解析", async () => {
  const multiLine = `data: {"model":"fake-1","choices":[{"delta":\r\ndata: {"content":"a"}}]}\r\n\r\n`;
  const noBlank = `data: ${chunk({ content: "b" })}\ndata: ${chunk({ content: "c" }, "stop")}\n`;
  const sse = `: keep-alive\n\nevent: message\n${multiLine}${noBlank}data: [DONE]`;
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: rawSSE(sse) });
  const res = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  expect(res.content).toMatchObject([{ kind: "text", text: "abc" }]);
  expect(res.stopReason).toBe("end");
});

test("用户消息里的图片转成 image_url；无法表达的图片、文档和工具结果里的图片换成占位说明，不静默丢弃", async () => {
  const { fetchFn, bodies } = fakeServer([[chunk({ content: "ok" }, "stop")]]);
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const user = { by: "user" as const };
  const tool = { by: "tool" as const, name: "shot" };
  await provider.complete(
    {
      system: [],
      tools: [],
      messages: [
        {
          role: "user",
          content: [
            {
              kind: "tool_result",
              toolUseId: "c1",
              content: [
                { kind: "text", text: "captured", origin: tool, trust: "untrusted" },
                { kind: "image", source: { type: "base64", media_type: "image/png", data: "AAA" }, origin: tool, trust: "untrusted" },
              ],
              isError: false,
              origin: tool,
              trust: "untrusted",
            },
            { kind: "text", text: "look", origin: user, trust: "trusted" },
            { kind: "image", source: { type: "base64", media_type: "image/png", data: "AAA" }, origin: user, trust: "trusted" },
            { kind: "image", source: { type: "url", url: "https://example.test/a.png" }, origin: user, trust: "trusted" },
            { kind: "image", source: { type: "file", file_id: "f1" }, origin: user, trust: "trusted" },
            { kind: "document", source: { type: "base64", media_type: "application/pdf", data: "AAA" }, origin: user, trust: "trusted" },
          ],
        },
        { role: "user", content: [{ kind: "text", text: "plain", origin: user, trust: "trusted" }] },
      ],
    },
    { signal: new AbortController().signal },
  );
  expect(bodies[0]!.messages).toEqual([
    { role: "tool", tool_call_id: "c1", content: "captured\n[image omitted: not supported by openai-compat]" },
    {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
        { type: "image_url", image_url: { url: "https://example.test/a.png" } },
        { type: "text", text: "[image omitted: not supported by openai-compat]" },
        { type: "text", text: "[document omitted: not supported by openai-compat]" },
      ],
    },
    // 只有文本时仍是字符串
    { role: "user", content: "plain" },
  ]);
});

test("每一块都重复完整的工具名：不拼成重复的名字", async () => {
  const { fetchFn } = fakeServer([
    [
      chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "read", arguments: '{"n":' } }] }),
      chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "read", arguments: "1}" } }] }, "tool_calls"),
    ],
  ]);
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const res = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  expect(res.content.map((b) => (b.kind === "tool_use" ? [b.name, b.input] : null))).toEqual([["read", { n: 1 }]]);
});

test("几个调用的 index 都是 0：按 id 分开；同一个调用每块换 id 时不拆开", async () => {
  const run = async (chunks: string[]) => {
    const { fetchFn } = fakeServer([chunks]);
    const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
    const res = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
    return res.content.map((b) => (b.kind === "tool_use" ? [b.id, b.name, b.input] : null));
  };
  const call = (id: string | undefined, name: string | undefined, args: string, index = 0) => ({ index, ...(id ? { id } : {}), function: { ...(name ? { name } : {}), arguments: args } });
  expect(await run([chunk({ tool_calls: [call("a", "read", '{"n":1}'), call("b", "read", '{"n":')] }), chunk({ tool_calls: [call(undefined, undefined, "2}")] }), chunk({ tool_calls: [call("c", "list", "")] }, "tool_calls")])).toEqual([
    ["a", "read", { n: 1 }],
    ["b", "read", { n: 2 }],
    ["c", "list", {}],
  ]);
  expect((await run([chunk({ tool_calls: [call("a", "read", '{"n":')] }), chunk({ tool_calls: [call("b", "read", "1}")] }, "tool_calls")])).map((c) => c!.slice(1))).toEqual([["read", { n: 1 }]]);
  // 第一块的参数是空的也一样；名字不同才是另一个（没有参数的）调用
  expect((await run([chunk({ tool_calls: [call("a", "read", "")] }), chunk({ tool_calls: [call("b", "read", '{"n":')] }), chunk({ tool_calls: [call("c", "read", "1}")] }, "tool_calls")])).map((c) => c!.slice(1))).toEqual([["read", { n: 1 }]]);
  expect(await run([chunk({ tool_calls: [call("a", "list", "")] }), chunk({ tool_calls: [call("b", "read", '{"n":1}')] }, "tool_calls")])).toEqual([
    ["a", "list", {}],
    ["b", "read", { n: 1 }],
  ]);
  // 最后一块的参数是空的：还是同一个
  expect(await run([chunk({ tool_calls: [call("a", "read", '{"n":1}')] }), chunk({ tool_calls: [call("b", "read", "")] }, "tool_calls")])).toEqual([["a", "read", { n: 1 }]]);
  // 这样认出来的下一个调用，增量里也要有名字：不然前端不知道在写什么
  const names: unknown[] = [];
  const { fetchFn } = fakeServer([[chunk({ tool_calls: [call("a", "read", '{"n":1}')] }), chunk({ tool_calls: [call("b", "read", "")] }), chunk({ tool_calls: [call(undefined, undefined, '{"n":2}')] }, "tool_calls")]]);
  await openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn }).complete(
    { system: [], tools: [], messages: [] },
    { signal: new AbortController().signal, onDelta: (d) => d.kind === "tool_input" && names.push([d.index, d.name]) },
  );
  expect(names).toEqual([[0, "read"], [1, "read"]]);
  // 空的后面又来了参数：是下一个调用的开头，不能接到前一个的后面
  for (const [id, name] of [[undefined, undefined], ["b", undefined], ["b", "read"]] as const) {
    expect(await run([chunk({ tool_calls: [call("a", "read", '{"n":1}')] }), chunk({ tool_calls: [call("b", "read", "")] }), chunk({ tool_calls: [call(id, name, '{"n":')] }), chunk({ tool_calls: [call(undefined, undefined, "2}")] }, "tool_calls")])).toEqual([
      ["a", "read", { n: 1 }],
      ["b", "read", { n: 2 }],
    ]);
  }
  // 多出来的占了位置之后，别的 index 照样有自己的
  expect(await run([chunk({ tool_calls: [call("a", "x", "{}"), call("b", "y", "{}"), call("c", "z", '{"k":', 1)] }), chunk({ tool_calls: [call(undefined, undefined, "1}", 1)] }, "tool_calls")])).toEqual([
    ["a", "x", {}],
    ["b", "y", {}],
    ["c", "z", { k: 1 }],
  ]);
});

test("服务端没有理会 stream: true，返回普通 JSON 或网页：不可重试", async () => {
  const req = { system: [], tools: [], messages: [] };
  for (const [body, type] of [
    ['{"choices":[]}', "application/json"],
    ["<html>login</html>", "text/html; charset=utf-8"],
  ]) {
    const fetchFn = (async () => new Response(body, { status: 200, headers: { "content-type": type! } })) as unknown as typeof fetch;
    const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
    const err = await provider.complete(req, { signal: new AbortController().signal }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ retryable: false, message: expect.stringContaining("expected an event stream") });
  }
});

test("只有思考块的 assistant 消息整条省略，不发内容为空的消息", async () => {
  const { fetchFn, bodies } = fakeServer([[chunk({ content: "ok" }, "stop")]]);
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const model = { by: "model" as const, provider: "other", model: "x" };
  await provider.complete(
    {
      system: [],
      tools: [],
      messages: [
        { role: "user", content: [{ kind: "text", text: "a", origin: { by: "user" }, trust: "trusted" }] },
        { role: "assistant", content: [{ kind: "thinking", text: "hmm", origin: model, trust: "trusted" }] },
        { role: "user", content: [{ kind: "text", text: "b", origin: { by: "user" }, trust: "trusted" }] },
      ],
    },
    { signal: new AbortController().signal },
  );
  expect(bodies[0]!.messages).toEqual([
    { role: "user", content: "a" },
    { role: "user", content: "b" },
  ]);
});

test("工具调用前只有空白的文本不保留；没有工具调用时照样返回", async () => {
  const { fetchFn } = fakeServer([
    [
      chunk({ content: "\n\n" }),
      chunk({ tool_calls: [{ index: 0, id: "call_1", function: { name: "echo", arguments: "{}" } }] }, "tool_calls"),
    ],
    [chunk({ content: " " }, "stop")],
  ]);
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "fake-1", apiKey: "k", fetch: fetchFn });
  const req = { system: [], messages: [], tools: [] };
  expect((await provider.complete(req, { signal: new AbortController().signal })).content.map((b) => b.kind)).toEqual(["tool_use"]);
  expect((await provider.complete(req, { signal: new AbortController().signal })).content).toMatchObject([{ kind: "text", text: " " }]);
});

// 先发出 parts（每段之间隔 gapMs），然后既不发数据也不关闭；响应体本身不理会 signal，验证超时不依赖 fetch 关掉响应体
function stallingFetch(parts: string[], gapMs = 0) {
  return (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        async start(ctrl) {
          for (const p of parts) {
            if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
            ctrl.enqueue(new TextEncoder().encode(p));
          }
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    )) as unknown as typeof fetch;
}

test("空闲超时：流到一半不再发数据时中断，抛出可重试的 ProviderError", async () => {
  const provider = openaiCompatProvider({
    baseURL: "https://example.test/v1",
    model: "m",
    idleTimeoutMs: 50,
    fetch: stallingFetch([`data: ${chunk({ content: "half" })}\n\n`]),
  });
  const started = Date.now();
  const err = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal }).catch((e) => e);
  expect(err).toBeInstanceOf(ProviderError);
  expect(err).toMatchObject({ retryable: true, message: expect.stringContaining("no data from the server") });
  expect(Date.now() - started).toBeLessThan(10_000);
});

test("空闲超时：一直不给响应头时中断请求，抛出可重试的 ProviderError", async () => {
  // 和真实的 fetch 一样，signal 中断时以它的 reason 失败
  const fetchFn = ((_url: string, init: RequestInit) =>
    new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", idleTimeoutMs: 50, fetch: fetchFn });
  const err = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal }).catch((e) => e);
  expect(err).toBeInstanceOf(ProviderError);
  expect(err).toMatchObject({ retryable: true, message: expect.stringContaining("no data from the server") });
});

test("空闲超时按两段数据之间的间隔算，不按总时长：持续有数据（包括 keep-alive 注释）就不中断", async () => {
  const parts = [": keep-alive\n\n", `data: ${chunk({ content: "a" })}\n\n`, ": keep-alive\n\n", `data: ${chunk({ content: "b" }, "stop")}\n\n`, "data: [DONE]\n\n"];
  const fetchFn = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        async start(ctrl) {
          for (const p of parts) {
            await new Promise((r) => setTimeout(r, 30));
            ctrl.enqueue(new TextEncoder().encode(p));
          }
          ctrl.close();
        },
      }),
    )) as unknown as typeof fetch;
  // 总时长约 150ms，超过 80ms，但每段之间只有 30ms
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", idleTimeoutMs: 80, fetch: fetchFn });
  const res = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  expect(res.content).toMatchObject([{ kind: "text", text: "ab" }]);
});

test("等待数据时用户取消：照原样抛出取消的原因，不当成超时", async () => {
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", idleTimeoutMs: 10_000, fetch: stallingFetch([]) });
  const ctrl = new AbortController();
  const reason = new Error("user cancelled");
  setTimeout(() => ctrl.abort(reason), 20);
  const err = await provider.complete({ system: [], tools: [], messages: [] }, { signal: ctrl.signal }).catch((e) => e);
  expect(err).toBe(reason);
});

test("工具结果里的图片：toolResultImages 时放进紧跟 tool 消息的 user 消息，否则换成占位说明", async () => {
  const png = { type: "base64", media_type: "image/png", data: "AAAA" };
  const origin = { by: "tool" as const, name: "screenshot" };
  const messages = [
    { role: "user" as const, content: [{ kind: "text" as const, text: "draw", origin: { by: "user" as const }, trust: "trusted" as const }] },
    { role: "assistant" as const, content: [{ kind: "tool_use" as const, id: "c1", name: "screenshot", input: { path: "a.html" }, origin: { by: "model" as const }, trust: "trusted" as const }] },
    {
      role: "user" as const,
      content: [
        {
          kind: "tool_result" as const,
          toolUseId: "c1",
          isError: false,
          content: [
            { kind: "text" as const, text: "Screenshot of a.html:", origin, trust: "untrusted" as const },
            { kind: "image" as const, source: png, origin, trust: "untrusted" as const },
          ],
          origin,
          trust: "untrusted" as const,
        },
      ],
    },
  ] as unknown as import("uncarved").Message[];
  const bodyWith = async (toolResultImages: boolean) => {
    const { fetchFn, bodies } = fakeServer([[chunk({ content: "ok" }, "stop")]]);
    const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn, toolResultImages });
    await provider.complete({ system: [], tools: [], messages }, { signal: new AbortController().signal });
    return bodies[0]!.messages as Array<{ role: string; content: unknown }>;
  };

  const on = await bodyWith(true);
  expect(on.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
  expect(on[2]!.content).toBe("Screenshot of a.html:\n[image 1: attached in the next user message]");
  expect(on[3]!.content).toEqual([
    { type: "text", text: "[image 1, returned by tool call c1]" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
  ]);

  const off = await bodyWith(false);
  expect(off.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
  expect(off[2]!.content).toContain("[image omitted");
});

test("思考可以在 reasoning_content、reasoning 或 reasoning_text 里；同一块里有好几个字段时只取第一个非空的，不重复", async () => {
  const { fetchFn } = fakeServer([
    [
      chunk({ reasoning: "a" }),
      chunk({ reasoning_text: "b" }),
      chunk({ reasoning_content: "c", reasoning: "c" }),
      chunk({ reasoning_content: "", reasoning: "d" }),
      chunk({ content: "ok" }, "stop"),
    ],
  ]);
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const deltas: string[] = [];
  const res = await provider.complete(
    { system: [], tools: [], messages: [] },
    { signal: new AbortController().signal, onDelta: (d) => d.kind !== "reset" && deltas.push(`${d.kind}:${d.text}`) },
  );
  expect(deltas).toEqual(["thinking:a", "thinking:b", "thinking:c", "thinking:d", "text:ok"]);
  expect(res.content[0]).toMatchObject({ kind: "thinking", text: "abcd" });
});

describe("replayReasoning", () => {
  const user = (text: string) => ({ role: "user" as const, content: [{ kind: "text" as const, text, origin: { by: "user" as const }, trust: "trusted" as const }] });
  const own = { by: "model" as const, provider: PROVIDER_ID, model: "m" };
  const step = (id: string, thinking: string, field?: string, provider = PROVIDER_ID): Message[] => [
    {
      role: "assistant",
      content: [
        { kind: "thinking", text: thinking, origin: { ...own, provider }, trust: "trusted", ...(field ? { ext: { [PROVIDER_ID]: { field } } } : {}) },
        { kind: "tool_use", id, name: "echo", input: {}, origin: own, trust: "trusted" },
      ],
    },
    { role: "user", content: [{ kind: "tool_result", toolUseId: id, content: [], isError: false, origin: { by: "tool", name: "echo" }, trust: "untrusted" }] },
  ];
  const signal = new AbortController().signal;
  const reasoning = (body: Record<string, unknown>) =>
    (body.messages as Record<string, unknown>[]).filter((m) => m.role === "assistant").map((m) => m.reasoning_content ?? m.reasoning ?? null);

  test("只发这一轮的，中途插的话不算新的一轮；放回原来的字段，别的 provider 的不发；默认都不发", async () => {
    const messages: Message[] = [
      user("a"),
      ...step("c1", "old"),
      { role: "assistant", content: [{ kind: "thinking", text: "final", origin: own, trust: "trusted" }, { kind: "text", text: "done", origin: own, trust: "trusted" }] },
      user("b"),
      ...step("c2", "one", "reasoning"),
      user("by the way"),
      ...step("c3", "two"),
      ...step("c4", "summary", undefined, "openai-responses"),
    ];
    const { fetchFn, bodies } = fakeServer([[chunk({ content: "ok" }, "stop")], [chunk({ content: "ok" }, "stop")]]);
    const make = (replayReasoning?: boolean) => openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn, replayReasoning });
    await make(true).complete({ system: [], tools: [], messages }, { signal });
    await make().complete({ system: [], tools: [], messages }, { signal });
    expect(reasoning(bodies[0]!)).toEqual([null, null, "one", "two", null]);
    const sent = (bodies[0]!.messages as Record<string, unknown>[]).filter((m) => m.role === "assistant");
    expect(sent[2]).toHaveProperty("reasoning", "one");
    expect(sent[3]).toHaveProperty("reasoning_content", "two");
    expect(reasoning(bodies[1]!)).toEqual([null, null, null, null, null]);
  });

  test("完整的内核循环：工具调用之后带着上一步的思考", async () => {
    const { fetchFn, bodies } = fakeServer([
      [chunk({ reasoning: "I looked" }), chunk({ tool_calls: [{ index: 0, id: "c1", function: { name: "echo", arguments: "{}" } }] }, "tool_calls")],
      [chunk({ content: "ok" }, "stop")],
    ]);
    const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn, replayReasoning: true });
    const first = await provider.complete({ system: [], tools: [], messages: [user("a")] }, { signal });
    await provider.complete({ system: [], tools: [], messages: [user("a"), { role: "assistant", content: first.content }, step("c1", "")[1]!] }, { signal });
    expect((bodies[1]!.messages as unknown[])[1]).toMatchObject({ role: "assistant", content: null, reasoning: "I looked", tool_calls: [{ id: "c1" }] });
  });

  test("服务端因为这个字段拒绝：去掉重发，之后不再发；别的 400 照样报错，不重发", async () => {
    const bodies: Record<string, unknown>[] = [];
    let complaint = "unknown field reasoning_content";
    const fetchFn = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      bodies.push(body);
      if (reasoning(body).some(Boolean)) return new Response(complaint, { status: 400 });
      return new Response(`data: ${chunk({ content: "ok" }, "stop")}\n\n`, { status: 200 });
    }) as unknown as typeof fetch;
    const make = () => openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn, replayReasoning: true });
    const req = { system: [], tools: [], messages: [user("a"), ...step("c1", "hmm")] };
    const provider = make();
    expect((await provider.complete(req, { signal })).content).toMatchObject([{ kind: "text", text: "ok" }]);
    await provider.complete(req, { signal });
    expect(bodies.map((b) => reasoning(b)[0])).toEqual(["hmm", null, null]);

    complaint = "messages too long";
    await expect(make().complete(req, { signal })).rejects.toThrow("messages too long");
    expect(bodies).toHaveLength(4);
  });

  test("没说原因的拒绝也去掉重发；500 第二次才停发；去掉也不行时报原来的错，之后照样发", async () => {
    let status = 400;
    let always = false;
    const seen: boolean[] = [];
    const respond = (has: boolean) => {
      seen.push(has);
      return has || always ? new Response(always && !has ? "second" : "Bad Request", { status }) : undefined;
    };
    const fetchFn = (async (_url: string, init: RequestInit) =>
      respond(reasoning(JSON.parse(init.body as string)).some(Boolean)) ?? new Response(`data: ${chunk({ content: "ok" }, "stop")}\n\n`, { status: 200 })) as unknown as typeof fetch;
    const make = () => openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn, replayReasoning: true });
    const req = { system: [], tools: [], messages: [user("a"), ...step("c1", "hmm")] };
    const once = make();
    await once.complete(req, { signal });
    await once.complete(req, { signal });
    expect(seen.splice(0)).toEqual([true, false, false]);

    status = 500;
    const twice = make();
    for (let i = 0; i < 3; i++) await twice.complete(req, { signal });
    expect(seen.splice(0)).toEqual([true, false, true, false, false]);

    status = 400;
    always = true;
    const other = make();
    await expect(other.complete(req, { signal })).rejects.toThrow("Bad Request");
    always = false;
    await other.complete(req, { signal });
    expect(seen).toEqual([true, false, true, false]);
  });
});

test("api.openai.com 上每个 provider 实例用固定的 prompt_cache_key；其他地址不发，除非指定", async () => {
  const run = async (baseURL: string, promptCacheKey?: string | null) => {
    const { fetchFn, bodies } = fakeServer([[chunk({ content: "a" }, "stop")], [chunk({ content: "b" }, "stop")]]);
    const p = openaiCompatProvider({ baseURL, model: "m", fetch: fetchFn, promptCacheKey });
    for (let i = 0; i < 2; i++) await p.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
    return bodies.map((b) => b.prompt_cache_key);
  };
  const [a, b] = await run("https://api.openai.com/v1");
  expect(typeof a).toBe("string");
  expect(b).toBe(a);
  expect(await run("https://proxy.example.com/v1")).toEqual([undefined, undefined]);
  expect(await run("https://proxy.example.com/v1", "k")).toEqual(["k", "k"]);
  expect(await run("https://api.openai.com/v1", null)).toEqual([undefined, undefined]);
});

test("视频转成 video_url：用户消息里的原地发，工具结果里的放进紧跟 tool 消息的 user 消息", async () => {
  const mp4 = { type: "base64", media_type: "video/mp4", data: "AAAA" };
  const origin = { by: "tool" as const, name: "read_file" };
  const messages = [
    { role: "user" as const, content: [{ kind: "text" as const, text: "watch", origin: { by: "user" as const }, trust: "trusted" as const }, { kind: "video" as const, source: mp4, origin: { by: "user" as const }, trust: "trusted" as const }] },
    { role: "assistant" as const, content: [{ kind: "tool_use" as const, id: "c1", name: "read_file", input: { path: "a.mp4" }, origin: { by: "model" as const }, trust: "trusted" as const }] },
    {
      role: "user" as const,
      content: [
        {
          kind: "tool_result" as const,
          toolUseId: "c1",
          isError: false,
          content: [
            { kind: "text" as const, text: "a.mp4: video", origin, trust: "untrusted" as const },
            { kind: "video" as const, source: mp4, origin, trust: "untrusted" as const },
          ],
          origin,
          trust: "untrusted" as const,
        },
      ],
    },
  ] as unknown as import("uncarved").Message[];
  const { fetchFn, bodies } = fakeServer([[chunk({ content: "ok" }, "stop")]]);
  await openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn }).complete({ system: [], tools: [], messages }, { signal: new AbortController().signal });
  const sent = bodies[0]!.messages as Array<{ role: string; content: unknown }>;
  expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
  expect(sent[0]!.content).toEqual([
    { type: "text", text: "watch" },
    { type: "video_url", video_url: { url: "data:video/mp4;base64,AAAA" } },
  ]);
  expect(sent[2]!.content).toBe("a.mp4: video\n[video 1: attached in the next user message]");
  expect(sent[3]!.content).toEqual([
    { type: "text", text: "[video 1, returned by tool call c1]" },
    { type: "video_url", video_url: { url: "data:video/mp4;base64,AAAA" } },
  ]);
});

test("同一批里重复的 tool call id：后出现的换成生成的唯一 id，否则内核无法对应结果、拒绝整个回复", async () => {
  const { fetchFn, bodies } = fakeServer([
    [chunk({ tool_calls: [{ index: 0, id: "call_0", function: { name: "a", arguments: "{}" } }, { index: 1, id: "call_0", function: { name: "b", arguments: "{}" } }] }, "tool_calls")],
    [chunk({ content: "ok" }, "stop")],
  ]);
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const signal = new AbortController().signal;
  const res = await provider.complete({ system: [], tools: [], messages: [] }, { signal });
  const ids = res.content.flatMap((b) => (b.kind === "tool_use" ? [b.id] : []));
  expect(ids[0]).toBe("call_0");
  expect(ids[1]).toMatch(/^call_/);
  expect(new Set(ids).size).toBe(2);
  // 回传时用的是新的 id，和工具结果对得上
  const results: Block[] = ids.map((id) => ({ kind: "tool_result", toolUseId: id, isError: false, content: [], origin: { by: "tool", name: "a" }, trust: "untrusted" }));
  await provider.complete({ system: [], tools: [], messages: [{ role: "assistant", content: res.content }, { role: "user", content: results }] }, { signal });
  const sent = bodies[1]!.messages as Array<{ tool_calls?: Array<{ id: string }>; tool_call_id?: string }>;
  expect(sent[0]!.tool_calls!.map((c) => c.id)).toEqual(ids);
  expect(sent.slice(1).map((m) => m.tool_call_id)).toEqual(ids);
});

test("SSE：data 为空的事件不分发（SSE 规范），不当成损坏的数据", async () => {
  const sse = `data:\n\ndata: \n\ndata: ${chunk({ content: "hi" }, "stop")}\n\ndata: [DONE]\n\n`;
  const res = await openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: rawSSE(sse) }).complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  expect(res.content).toMatchObject([{ kind: "text", text: "hi" }]);
});

test("finish_reason 为 insufficient_system_resource（DeepSeek：资源不足，生成被打断）：抛出可重试的 ProviderError，不当成完整回复", async () => {
  const sse = `data: ${chunk({ content: "half" })}\n\ndata: ${chunk({}, "insufficient_system_resource")}\n\ndata: [DONE]\n\n`;
  const err = await openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: rawSSE(sse) })
    .complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal })
    .catch((e) => e);
  expect(err).toBeInstanceOf(ProviderError);
  expect(err).toMatchObject({ retryable: true, message: expect.stringContaining("insufficient_system_resource") });
});

test("读错误响应体时用户取消：照原样抛出取消的原因，不报成 HTTP 错误", async () => {
  const ctrl = new AbortController();
  const reason = new Error("user cancelled");
  // 和真的 fetch 一样：signal 中断时响应体读取失败
  const fetchFn = (async (_url: string, init: RequestInit) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          init.signal!.addEventListener("abort", () => c.error(init.signal!.reason));
          setTimeout(() => ctrl.abort(reason), 10);
        },
      }),
      { status: 503 },
    )) as unknown as typeof fetch;
  const err = await openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn })
    .complete({ system: [], tools: [], messages: [] }, { signal: ctrl.signal })
    .catch((e) => e);
  expect(err).toBe(reason);
});

test("请求头的名字不分大小写：后面的覆盖前面的，不拼在一起", async () => {
  let sent!: Headers;
  const { fetchFn } = fakeServer([[chunk({ content: "ok" }, "stop")]]);
  const spy = ((url: string, init: RequestInit) => {
    sent = new Headers(init.headers);
    return fetchFn(url, init);
  }) as unknown as typeof fetch;
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", apiKey: "k1", headers: { Authorization: "Bearer k2", "X-A": "opts" }, fetch: spy });
  await provider.complete({ system: [], tools: [], messages: [], ext: { [PROVIDER_ID]: { headers: { "x-a": "ext" } } } }, { signal: new AbortController().signal });
  expect(sent.get("authorization")).toBe("Bearer k2");
  expect(sent.get("x-a")).toBe("ext");
});

test("历史里的工具参数是合法 JSON 但不是对象时，也包成对象回传", async () => {
  const { fetchFn, bodies } = fakeServer([[chunk({ content: "ok" }, "stop")]]);
  const origin = { by: "model" as const, provider: "other", model: "x" };
  await openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn }).complete(
    {
      system: [],
      tools: [],
      messages: [{ role: "assistant", content: ["[1]", "3", "null", '{"a":1}'].map((input, i) => ({ kind: "tool_use" as const, id: `c${i}`, name: "f", input, origin, trust: "trusted" as const })) }],
    },
    { signal: new AbortController().signal },
  );
  expect((bodies[0]!.messages as Array<{ tool_calls: Array<{ function: { arguments: string } }> }>)[0]!.tool_calls.map((c) => c.function.arguments)).toEqual(['{"unparsed_arguments":"[1]"}', '{"unparsed_arguments":"3"}', "{}", '{"a":1}']);
});

test("流里的错误码是文字时：限流、服务端出错可以重试，额度用完、参数不对不可以", async () => {
  const run = (error: object) =>
    openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: rawSSE(`data: ${JSON.stringify({ error })}\n\n`) })
      .complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal })
      .catch((e) => e);
  for (const error of [{ code: "rate_limit_exceeded" }, { code: "server_error" }, { code: "503" }, { code: null, type: "rate_limit_error" }, { type: "overloaded_error" }]) {
    expect(await run({ message: "busy", ...error })).toMatchObject({ retryable: true });
  }
  expect((await run({ message: "busy", code: "503" })).status).toBe(503);
  // 外层按消息认出限流
  expect((await run({ message: "busy", code: "rate_limit_exceeded" })).message).toContain("rate_limit_exceeded");
  for (const error of [{ code: "invalid_request_error" }, { code: "400" }, { code: "insufficient_quota", type: "rate_limit_error" }]) {
    expect(await run({ message: "no", ...error })).toMatchObject({ retryable: false });
  }
});

test("读错误内容时超时了：去掉思考重发的请求不受影响", async () => {
  let n = 0;
  const fetchFn = (async (_url: string, init: RequestInit) => {
    init.signal!.throwIfAborted();
    if (++n > 1) return fakeServer([[chunk({ content: "ok" }, "stop")]]).fetchFn(_url, init);
    // 错误的内容一直读不完，直到超时
    return new Response(new ReadableStream<Uint8Array>({ start: (c) => init.signal!.addEventListener("abort", () => c.error(init.signal!.reason)) }), { status: 400 });
  }) as unknown as typeof fetch;
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn, replayReasoning: true, idleTimeoutMs: 50 });
  const origin = { by: "model" as const, provider: PROVIDER_ID, model: "m" };
  const res = await provider.complete(
    {
      system: [],
      tools: [],
      messages: [
        { role: "assistant", content: [{ kind: "thinking", text: "hm", origin, trust: "trusted" }, { kind: "tool_use", id: "c", name: "echo", input: {}, origin, trust: "trusted" }] },
        { role: "user", content: [{ kind: "tool_result", toolUseId: "c", content: [], isError: false, origin: { by: "tool", name: "echo" }, trust: "untrusted" }] },
      ],
    },
    { signal: new AbortController().signal },
  );
  expect(n).toBe(2);
  expect(res.content).toMatchObject([{ kind: "text", text: "ok" }]);
});

test("空白的系统提示词片段不发送", async () => {
  const { fetchFn, bodies } = fakeServer([[chunk({ content: "ok" }, "stop")], [chunk({ content: "ok" }, "stop")]]);
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const seg = (text: string) => ({ text, stability: "stable" as const, origin: { by: "runtime" as const }, trust: "trusted" as const });
  const signal = new AbortController().signal;
  await provider.complete({ system: [seg("a"), seg(" \n"), seg("b")], tools: [], messages: [] }, { signal });
  await provider.complete({ system: [seg(""), seg("\n")], tools: [], messages: [] }, { signal });
  expect(bodies[0]!.messages).toEqual([{ role: "system", content: "a\n\nb" }]);
  expect(bodies[1]!.messages).toEqual([]);
});

test("SSE 的换行可以是单独的 \\r，落在两块之间的 \\r\\n 只算一个；断在字符中间时不丢字节", async () => {
  const bytes = (...parts: Uint8Array[]) => (async () => new Response(new ReadableStream<Uint8Array>({ start(c) { for (const p of parts) c.enqueue(p); c.close(); } }), { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
  const enc = new TextEncoder();
  const run = async (...parts: Uint8Array[]) =>
    (await openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: bytes(...parts) }).complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal })).content;
  const [a, b] = [`data: ${chunk({ content: "a" })}`, `data: ${chunk({ content: "b" }, "stop")}`];
  expect(await run(enc.encode(`${a}\r\r${b}\r\rdata: [DONE]\r\r`))).toMatchObject([{ text: "ab" }]);
  expect(await run(enc.encode(`${a}\r`), enc.encode(`\n\r`), enc.encode(`\n${b}\r\n\r\n`))).toMatchObject([{ text: "ab" }]);
});

test("空闲超时：请求体很大时等响应头的时间按上传多给，去掉思考重发的那次也一样", async () => {
  // 响应头 400 ms 才来，超过 80 ms 的时限；64 KB 的请求体可以多等约 1 秒
  let n = 0;
  const slow = ((_url: string, init: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const first = ++n === 1;
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      setTimeout(() => resolve(first ? new Response("bad reasoning", { status: 400 }) : new Response(`data: ${chunk({ content: "ok" }, "stop")}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })), 400);
    })) as unknown as typeof fetch;
  const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", apiKey: "k", model: "m", idleTimeoutMs: 80, replayReasoning: true, fetch: slow });
  const origin = { by: "model" as const, provider: PROVIDER_ID, model: "m" };
  const res = await provider.complete(
    {
      system: [],
      tools: [],
      messages: [
        { role: "user", content: [{ kind: "text", text: "x".repeat(64_000), origin: { by: "user" }, trust: "trusted" }] },
        { role: "assistant", content: [{ kind: "thinking", text: "hm", origin, trust: "trusted" }, { kind: "tool_use", id: "c", name: "echo", input: {}, origin, trust: "trusted" }] },
        { role: "user", content: [{ kind: "tool_result", toolUseId: "c", content: [], isError: false, origin: { by: "tool", name: "echo" }, trust: "untrusted" }] },
      ],
    },
    { signal: new AbortController().signal },
  );
  expect(n).toBe(2);
  expect(res.content).toMatchObject([{ kind: "text", text: "ok" }]);
});

test("空闲超时：大的请求体分块上传，还在传就不算超时；传完后服务端不回应照样按时限中断", async () => {
  let uploaded = 0;
  const run = async (answer: boolean, idleTimeoutMs = 250) => {
    let seen: { length: string | null; streamed: boolean; text: string } | undefined;
    // 和网络一样一块一块地取，一共约 600 ms，超过时限
    const slow = (async (_url: unknown, init: RequestInit) => {
      const streamed = init.body instanceof ReadableStream;
      const parts: Uint8Array[] = [];
      if (streamed)
        for await (const part of init.body as unknown as AsyncIterable<Uint8Array>) {
          parts.push(part);
          await new Promise((r) => setTimeout(r, 20));
        }
      uploaded = Date.now();
      seen = { length: new Headers(init.headers).get("content-length"), streamed, text: streamed ? Buffer.concat(parts).toString() : String(init.body) };
      if (answer) return new Response(`data: ${chunk({ content: "ok" }, "stop")}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    }) as unknown as typeof fetch;
    const provider = openaiCompatProvider({ baseURL: "https://example.test/v1", apiKey: "k", model: "m", idleTimeoutMs, fetch: slow });
    const text = "图".repeat(600_000);
    const res = await provider
      .complete({ system: [], tools: [], messages: [{ role: "user", content: [{ kind: "text", text, origin: { by: "user" }, trust: "trusted" }] }] }, { signal: new AbortController().signal })
      .catch((e) => e);
    expect(seen!.text.includes(text)).toBe(true);
    return { res, seen: seen! };
  };
  const done = await run(true);
  expect(done.res).toMatchObject({ provider: PROVIDER_ID, stopReason: "end" });
  expect(done.seen).toMatchObject({ streamed: true, length: String(Buffer.byteLength(done.seen.text)) });

  const stuck = await run(false);
  expect(stuck.res).toMatchObject({ retryable: true, message: expect.stringContaining("no data from the server") });
  expect(Date.now() - uploaded).toBeLessThan(2000);

  // 不限时：原样发
  expect((await run(true, 0)).seen).toMatchObject({ streamed: false, length: null });
});

test("大的请求体遇到 307、308 时重发到新地址；换了网站就不带密钥；别的重定向报出状态码", async () => {
  const seen: { url: string; headers: Headers; bytes: number }[] = [];
  let first = 307;
  const fetchFn = (async (url: unknown, init: RequestInit) => {
    let bytes = 0;
    for await (const part of init.body as unknown as AsyncIterable<Uint8Array>) bytes += part.length;
    seen.push({ url: String(url), headers: new Headers(init.headers), bytes });
    if (seen.length === 1) return new Response(null, { status: first, headers: { location: "/moved" } });
    if (seen.length === 2) return new Response(null, { status: 308, headers: { location: "https://other.test/v1" } });
    return new Response(`data: ${chunk({ content: "ok" }, "stop")}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const run = () =>
    openaiCompatProvider({ baseURL: "https://example.test/v1", apiKey: "secret", model: "m", headers: { "x-team": "secret" }, fetch: fetchFn })
      .complete(
        { system: [], tools: [], messages: [{ role: "user", content: [{ kind: "text", text: "x".repeat(2_000_000), origin: { by: "user" }, trust: "trusted" }] }] },
        { signal: new AbortController().signal },
      )
      .catch((e) => e);
  expect(await run()).toMatchObject({ stopReason: "end" });
  expect(seen.slice(1).map((s) => s.url)).toEqual(["https://example.test/moved", "https://other.test/v1"]);
  expect(new Set(seen.map((s) => s.bytes)).size).toBe(1);
  expect(seen[0]!.bytes).toBeGreaterThan(2_000_000);
  const secrets = seen.map((s) => [...s.headers].filter(([, v]) => v.includes("secret")).length);
  expect(secrets).toEqual([2, 2, 0]);
  expect(seen[2]!.headers.get("content-type")).toBe("application/json");

  seen.length = 0;
  first = 302;
  expect(await run()).toMatchObject({ status: 302, retryable: false });
  expect(seen.length).toBe(1);
});

/** 按给定的分块原样发回字节 */
const rawFetch = (parts: Uint8Array[]) =>
  (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(ctrl) {
          for (const p of parts) ctrl.enqueue(p);
          ctrl.close();
        },
      }),
      { status: 200 },
    )) as unknown as typeof fetch;
const hello: Message[] = [{ role: "user", content: [{ kind: "text", text: "hi", origin: { by: "user" }, trust: "trusted" }] }];

const ask = (fetchFn: typeof fetch) =>
  openaiCompatProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn }).complete({ system: [], messages: hello, tools: [] }, { signal: new AbortController().signal });

test("SSE 的三种换行，切在任何位置都一样", async () => {
  for (const nl of ["\n", "\r\n", "\r"]) {
    const bytes = new TextEncoder().encode([chunk({ content: "你" }), chunk({ content: "好" }, "stop"), "[DONE]"].map((c) => `data: ${c}${nl}${nl}`).join(""));
    for (const size of [1, 2, 3, 7, bytes.length]) {
      const parts: Uint8Array[] = [];
      for (let i = 0; i < bytes.length; i += size) parts.push(bytes.slice(i, i + size));
      expect((await ask(rawFetch(parts))).content).toMatchObject([{ kind: "text", text: "你好" }]);
    }
  }
});

test("很长的一行分成很多小块到达：用时不随长度平方增长", async () => {
  const bytes = new TextEncoder().encode(`data: ${chunk({ content: "x".repeat(8 * 1024 * 1024) }, "stop")}\n\ndata: [DONE]\n\n`);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += 4096) parts.push(bytes.subarray(i, i + 4096));
  const t = performance.now();
  await ask(rawFetch(parts));
  expect(performance.now() - t).toBeLessThan(2000);
});

test("error 是一段文字：照原文报错，按内容判断能不能重试", async () => {
  const fail = async (error: string) => ask(fakeServer([[JSON.stringify({ error })]]).fetchFn).catch((e) => e as ProviderError);
  expect(await fail("invalid_api_key")).toMatchObject({ message: expect.stringContaining("stream error: invalid_api_key"), retryable: false });
  expect(await fail("rate_limit_exceeded")).toMatchObject({ message: expect.stringContaining("rate_limit_exceeded"), retryable: true });
});

test("工具调用的 index 是负数：当作没给，不丢掉调用", async () => {
  const r = await ask(
    fakeServer([
      [
        chunk({ tool_calls: [{ index: -1, id: "a", function: { name: "f", arguments: '{"x"' } }] }),
        chunk({ tool_calls: [{ index: -1, function: { arguments: ":1}" } }] }, "tool_calls"),
      ],
    ]).fetchFn,
  );
  expect(r.content).toMatchObject([{ kind: "tool_use", id: "a", name: "f", input: { x: 1 } }]);
});
