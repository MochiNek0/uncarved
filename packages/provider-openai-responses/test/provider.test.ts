import { describe, expect, test } from "bun:test";
import { MemoryLogStore, ProviderError, Runtime, type Block, type Message, type Tool } from "uncarved";
import { openaiResponsesProvider, PROVIDER_ID } from "../src/index.ts";

// 假的服务端：按顺序返回 SSE 事件，并记录请求体
function fakeServer(responses: object[][]) {
  const bodies: Record<string, any>[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(init.body as string));
    const events = responses.shift() ?? [];
    const sse = events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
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

const created = { type: "response.created", response: { model: "fake-1", status: "in_progress" } };
const completed = (usage?: object) => ({ type: "response.completed", response: { model: "fake-1", status: "completed", usage } });
const itemDone = (output_index: number, item: object) => ({ type: "response.output_item.done", output_index, item });

const reasoning = {
  type: "reasoning",
  id: "rs_1",
  summary: [{ type: "summary_text", text: "think" }],
  encrypted_content: "ENC",
};
const message = (id: string, text: string) => ({
  type: "message",
  id,
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
});
const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "echo", arguments: '{"x": 1}', status: "completed" };

const userSays = (text: string) => ({
  kind: "message" as const,
  content: [{ kind: "text" as const, text, origin: { by: "user" as const }, trust: "trusted" as const }],
});

test("在完整的内核循环里跑通：流式文本、推理、工具调用，输出 item 原样回传", async () => {
  const { fetchFn, bodies } = fakeServer([
    [
      created,
      { type: "response.reasoning_summary_text.delta", delta: "think" },
      itemDone(0, reasoning),
      { type: "response.output_text.delta", delta: "let me " },
      { type: "response.output_text.delta", delta: "check" },
      itemDone(1, message("msg_1", "let me check")),
      { type: "response.output_item.added", output_index: 2, item: { type: "function_call", name: "echo", arguments: "" } },
      { type: "response.function_call_arguments.delta", delta: '{"x"' },
      itemDone(2, call),
      completed({ input_tokens: 12, output_tokens: 3, input_tokens_details: { cached_tokens: 8 } }),
    ],
    [created, { type: "response.output_text.delta", delta: "done" }, itemDone(0, message("msg_2", "done")), completed()],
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
  const prompt = {
    id: "prompt",
    version: "1",
    kernel: "^0.2",
    needs: ["transform:context.build"],
    hooks: [
      {
        kind: "transform" as const,
        point: "context.build" as const,
        fn: (r: any) => ({
          ...r,
          system: [{ text: "be brief", stability: "stable", origin: { by: "plugin", id: "prompt" }, trust: "trusted" }],
        }),
      },
    ],
  };

  const rt = await Runtime.create({
    store: new MemoryLogStore(),
    provider: openaiResponsesProvider({ baseURL: "https://example.test/v1/", model: "fake-1", apiKey: "k", fetch: fetchFn }),
    plugins: [{ id: "p", version: "1", kernel: "^0.2", tools: [echo] }, prompt],
  });
  const deltas: string[] = [];
  rt.subscribe((n) => n.type === "delta" && n.delta.kind !== "reset" && deltas.push(`${n.delta.kind}:${n.delta.text}${n.delta.name ? `:${n.delta.index}:${n.delta.name}` : ""}`));
  await rt.send(userSays("hi"));

  expect(deltas).toEqual(["thinking:think", "text:let me ", "text:check", "tool_input::2:echo", 'tool_input:{"x"', "text:done"]);
  expect(seen).toEqual([{ x: 1 }]);
  const first = rt.state.messages[1]!.content;
  expect(first.map((b) => b.kind)).toEqual(["thinking", "text", "tool_use"]);
  expect(first[0]).toMatchObject({ text: "think", origin: { provider: "openai-responses", model: "fake-1" } });
  expect(first[2]).toMatchObject({ id: "call_1", name: "echo", input: { x: 1 } });

  expect(bodies[0]).toMatchObject({
    model: "fake-1",
    stream: true,
    store: false,
    include: ["reasoning.encrypted_content"],
    instructions: "be brief",
    tools: [{ type: "function", name: "echo", description: "echo", parameters: { type: "object" }, strict: false }],
  });
  // 无状态：去掉 id，其余字段（包括加密推理、原始参数字符串）原样回传；
  // function_call 保留 id，部分兼容服务端要求必填
  const { id: _r, ...reasoningNoId } = reasoning;
  const { id: _m, ...messageNoId } = message("msg_1", "let me check");
  expect(bodies[1]!.input).toEqual([
    { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
    reasoningNoId,
    messageNoId,
    call,
    { type: "function_call_output", call_id: "call_1", output: "echoed" },
  ]);
  expect(rt.state.messages.at(-1)!.content[0]).toMatchObject({ kind: "text", text: "done" });
});

test("用量、截断与拒绝映射到内核的停止原因", async () => {
  const complete = async (events: object[]) => {
    const { fetchFn } = fakeServer([events]);
    const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
    return provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  };

  const ok = await complete([itemDone(0, message("m1", "hi")), completed({ input_tokens: 5, output_tokens: 2, input_tokens_details: { cached_tokens: 4 } })]);
  expect(ok.stopReason).toBe("end");
  expect(ok.usage).toEqual({ inputTokens: 5, outputTokens: 2, cacheReadTokens: 4 });

  const cut = await complete([
    itemDone(0, message("m1", "partial")),
    { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } },
  ]);
  expect(cut.stopReason).toBe("max_tokens");

  const refused = await complete([
    itemDone(0, { type: "message", id: "m1", role: "assistant", content: [{ type: "refusal", refusal: "no" }] }),
    completed(),
  ]);
  expect(refused.stopReason).toBe("refusal");
  expect(refused.content[0]).toMatchObject({ kind: "text", text: "no" });

  // 内核不认识的 item 作为 opaque 块原样保留
  const builtin = await complete([itemDone(0, { type: "web_search_call", id: "ws_1", status: "completed" }), completed()]);
  expect(builtin.content[0]).toMatchObject({ kind: "opaque", ext: { "openai-responses": { item: { type: "web_search_call" } } } });
});

test("失败事件与 HTTP 错误会让调用失败，并带上服务端的信息和能否重试（4.7）", async () => {
  const { fetchFn } = fakeServer([
    [{ type: "response.failed", response: { status: "failed", error: { code: "server_error", message: "overloaded" } } }],
  ]);
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const req = { system: [], tools: [], messages: [] };
  const failed = await provider.complete(req, { signal: new AbortController().signal }).catch((e) => e);
  expect(failed).toBeInstanceOf(ProviderError);
  expect(failed).toMatchObject({ retryable: true, message: expect.stringContaining("overloaded") });

  const http = (async () => new Response('{"error":"bad key"}', { status: 401 })) as unknown as typeof fetch;
  const denied = await openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: http })
    .complete(req, { signal: new AbortController().signal })
    .catch((e) => e);
  expect(denied).toBeInstanceOf(ProviderError);
  expect(denied).toMatchObject({ retryable: false, status: 401, message: expect.stringContaining("HTTP 401") });
});

test("ext 与构造参数：body、headers 按 默认值 < ext 合并，保留字段不能覆盖（4.7）", async () => {
  const seen: RequestInit[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.push(init);
    const { fetchFn } = fakeServer([[itemDone(0, message("m1", "ok")), completed()]]);
    return fetchFn(url, init);
  }) as unknown as typeof fetch;
  const provider = openaiResponsesProvider({
    baseURL: "https://example.test/v1",
    model: "m",
    fetch: fetchFn,
    extraBody: { temperature: 1, top_p: 0.5 },
    headers: { "x-a": "default", "x-b": "default" },
  });
  const signal = new AbortController().signal;
  await provider.complete(
    {
      system: [],
      tools: [],
      messages: [],
      ext: { [PROVIDER_ID]: { body: { temperature: 0, model: "m-mini" }, headers: { "x-b": "ext" } }, other: { body: { x: 1 } } },
    },
    { signal },
  );
  expect(JSON.parse(seen[0]!.body as string)).toMatchObject({ model: "m-mini", temperature: 0, top_p: 0.5 });
  expect(JSON.parse(seen[0]!.body as string)).not.toHaveProperty("x");
  expect(seen[0]!.headers).toMatchObject({ "x-a": "default", "x-b": "ext" });

  await expect(
    provider.complete({ system: [], tools: [], messages: [], ext: { [PROVIDER_ID]: { body: { input: [] } } } }, { signal }),
  ).rejects.toThrow('must not set "input"');
  expect(seen).toHaveLength(1);
});

test("网络错误可以重试，取消照原样抛出；Retry-After 换算成毫秒", async () => {
  const req = { system: [], tools: [], messages: [] };
  const offline = (async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  const err = await openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: offline })
    .complete(req, { signal: new AbortController().signal })
    .catch((e) => e);
  expect(err).toMatchObject({ name: "ProviderError", retryable: true });

  const ac = new AbortController();
  ac.abort(new Error("stop"));
  const aborted = await openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: offline })
    .complete(req, { signal: ac.signal })
    .catch((e) => e);
  expect(aborted).not.toBeInstanceOf(ProviderError);

  const limited = (async () => new Response("slow down", { status: 429, headers: { "retry-after": "3" } })) as unknown as typeof fetch;
  const r = await openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: limited })
    .complete(req, { signal: new AbortController().signal })
    .catch((e) => e);
  expect(r).toMatchObject({ retryable: true, status: 429, retryAfterMs: 3000 });
});

test("来自其他 provider 的历史：文本和工具调用按本格式重建，无法表达的块省略", async () => {
  const { fetchFn, bodies } = fakeServer([[itemDone(0, message("m1", "ok")), completed()]]);
  const other = { by: "model" as const, provider: "anthropic", model: "claude" };
  const history: Block[] = [
    { kind: "thinking", text: "hidden", origin: other, trust: "trusted", ext: { anthropic: { signature: "s" } } },
    { kind: "text", text: "calling", origin: other, trust: "trusted" },
    { kind: "tool_use", id: "toolu_1", name: "echo", input: { x: 1 }, origin: other, trust: "trusted" },
  ];
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn, store: true });
  await provider.complete(
    {
      system: [],
      tools: [],
      messages: [
        { role: "assistant", content: history },
        {
          role: "user",
          content: [{ kind: "tool_result", toolUseId: "toolu_1", content: [], isError: true, origin: { by: "runtime" }, trust: "trusted" }],
        },
      ],
    },
    { signal: new AbortController().signal },
  );
  expect(bodies[0]).not.toHaveProperty("include");
  expect(bodies[0]!.input).toEqual([
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "calling" }] },
    { type: "function_call", call_id: "toolu_1", name: "echo", arguments: '{"x":1}' },
    { type: "function_call_output", call_id: "toolu_1", output: "error" },
  ]);
});

test("错误的工具结果加上 [error] 前缀，这个格式没有 is_error 字段", async () => {
  const { fetchFn, bodies } = fakeServer([[itemDone(0, message("m1", "ok")), completed()]]);
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const origin = { by: "plugin" as const, id: "policy" };
  const result = (toolUseId: string, text: string, isError: boolean): Block => ({
    kind: "tool_result",
    toolUseId,
    content: [{ kind: "text", text, origin, trust: "trusted" }],
    isError,
    origin,
    trust: "trusted",
  });
  await provider.complete(
    { system: [], tools: [], messages: [{ role: "user", content: [result("c1", "denied by policy", true), result("c2", "fine", false)] }] },
    { signal: new AbortController().signal },
  );
  expect(bodies[0]!.input).toEqual([
    { type: "function_call_output", call_id: "c1", output: "[error] denied by policy" },
    { type: "function_call_output", call_id: "c2", output: "fine" },
  ]);
});

test("流读到一半连接出错：抛出可重试的 ProviderError", async () => {
  const fetchFn = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "response.created", response: { model: "m" } })}\n\n`));
          ctrl.error(new TypeError("socket hang up"));
        },
      }),
    )) as unknown as typeof fetch;
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const err = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal }).catch((e) => e);
  expect(err).toBeInstanceOf(ProviderError);
  expect(err).toMatchObject({ retryable: true, message: expect.stringContaining("socket hang up") });
});

test("previous_response_id 不能通过 ext 传入：历史每次都完整发送", async () => {
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fakeServer([]).fetchFn });
  await expect(
    provider.complete(
      { system: [], tools: [], messages: [], ext: { [PROVIDER_ID]: { body: { previous_response_id: "resp_1" } } } },
      { signal: new AbortController().signal },
    ),
  ).rejects.toThrow('must not set "previous_response_id"');
});

test("SSE：一个事件的多行 data 按换行拼接；事件之间不空行、CRLF 换行、末尾没有空行也能解析", async () => {
  const multiLine = `event: response.output_item.done\r\ndata: {"type":"response.output_item.done","output_index":0,\r\ndata: "item":${JSON.stringify(message("m1", "hi"))}}\r\n\r\n`;
  const sse = `: keep-alive\n\n${multiLine}data: ${JSON.stringify(created)}\ndata: ${JSON.stringify(completed())}`;
  const fetchFn = (async () => new Response(sse, { status: 200 })) as unknown as typeof fetch;
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const res = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  expect(res.content).toMatchObject([{ kind: "text", text: "hi" }]);
  expect(res.stopReason).toBe("end");
});

test("用户消息里的图片和文档转成 input_image / input_file；无法表达的块和工具结果里的图片换成占位说明，不静默丢弃", async () => {
  const { fetchFn, bodies } = fakeServer([[itemDone(0, message("m1", "ok")), completed()]]);
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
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
              content: [{ kind: "image", source: { type: "url", url: "https://example.test/a.png" }, origin: tool, trust: "untrusted" }],
              isError: false,
              origin: tool,
              trust: "untrusted",
            },
            { kind: "text", text: "look", origin: user, trust: "trusted" },
            { kind: "image", source: { type: "base64", media_type: "image/png", data: "AAA" }, origin: user, trust: "trusted" },
            { kind: "image", source: { type: "url", url: "https://example.test/a.png" }, origin: user, trust: "trusted" },
            { kind: "document", source: { type: "base64", media_type: "application/pdf", data: "PDF" }, origin: user, trust: "trusted" },
            { kind: "document", source: { type: "url", url: "https://example.test/a.pdf" }, origin: user, trust: "trusted" },
            { kind: "document", source: { type: "text", media_type: "text/plain", data: "notes" }, origin: user, trust: "trusted" },
            { kind: "image", source: { type: "file", file_id: "f1" }, origin: user, trust: "trusted" },
          ],
        },
      ],
    },
    { signal: new AbortController().signal },
  );
  expect(bodies[0]!.input).toEqual([
    { type: "function_call_output", call_id: "c1", output: "[image omitted: not supported by openai-responses]" },
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "look" },
        { type: "input_image", image_url: "data:image/png;base64,AAA" },
        { type: "input_image", image_url: "https://example.test/a.png" },
        { type: "input_file", filename: "document.pdf", file_data: "data:application/pdf;base64,PDF" },
        { type: "input_file", file_url: "https://example.test/a.pdf" },
        { type: "input_text", text: "notes" },
        { type: "input_text", text: "[image omitted: not supported by openai-responses]" },
      ],
    },
  ]);
});

test("流里的 error 事件按错误码判断能否重试", async () => {
  const req = { system: [], tools: [], messages: [] };
  const run = async (code: string) => {
    const { fetchFn } = fakeServer([[created, { type: "error", code, message: "boom" }]]);
    return openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn })
      .complete(req, { signal: new AbortController().signal })
      .catch((e) => e);
  };
  expect(await run("server_error")).toMatchObject({ retryable: true, message: expect.stringContaining("boom") });
  expect(await run("invalid_prompt")).toMatchObject({ retryable: false });
});

test("服务端没有理会 stream: true，返回普通 JSON：不可重试", async () => {
  const fetchFn = (async () => new Response('{"output":[]}', { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  const err = await openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn })
    .complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal })
    .catch((e) => e);
  expect(err).toBeInstanceOf(ProviderError);
  expect(err).toMatchObject({ retryable: false, message: expect.stringContaining("expected an event stream") });
});

test("其他 provider 的工具调用参数没能解析、input 是原始字符串时，包成能解析的对象回传", async () => {
  const { fetchFn, bodies } = fakeServer([[completed()]]);
  const model = { by: "model" as const, provider: "other", model: "x" };
  await openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn }).complete(
    {
      system: [],
      tools: [],
      messages: [{ role: "assistant", content: [{ kind: "tool_use", id: "c1", name: "f", input: '{"a":', origin: model, trust: "trusted" }] }],
    },
    { signal: new AbortController().signal },
  );
  expect(bodies[0]!.input).toEqual([{ type: "function_call", call_id: "c1", name: "f", arguments: JSON.stringify({ unparsed_arguments: '{"a":' }) }]);
});

test("被截断的工具调用：参数是半截 JSON 时回传能解析的对象，日志里的 item 不变；没有 call_id 时生成一个", async () => {
  const truncated = { type: "function_call", id: "fc_9", call_id: "call_9", name: "echo", arguments: '{"x": "ab', status: "incomplete" };
  const noId = { type: "function_call", id: "fc_8", name: "echo", arguments: "", status: "completed" };
  const incomplete = { type: "response.incomplete", response: { model: "fake-1", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } };
  const { fetchFn, bodies } = fakeServer([[created, itemDone(0, noId), itemDone(1, truncated), incomplete], [completed()]]);
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const signal = new AbortController().signal;

  const res = await provider.complete({ system: [], tools: [], messages: [] }, { signal });
  expect(res.stopReason).toBe("max_tokens");
  const [first, second] = res.content;
  expect(first).toMatchObject({ kind: "tool_use", id: expect.stringMatching(/^call_/), input: {} });
  expect(second).toMatchObject({ kind: "tool_use", id: "call_9", input: '{"x": "ab' });
  expect((second!.ext![PROVIDER_ID] as { item: { arguments: string } }).item.arguments).toBe('{"x": "ab');

  const id = (first as Extract<Block, { kind: "tool_use" }>).id;
  await provider.complete({ system: [], tools: [], messages: [{ role: "assistant", content: res.content }] }, { signal });
  expect(bodies[1]!.input).toEqual([
    { ...noId, call_id: id, arguments: "{}" },
    { ...truncated, arguments: JSON.stringify({ unparsed_arguments: '{"x": "ab' }) },
  ]);
});

test("空闲超时：流到一半不再发数据时中断，抛出可重试的 ProviderError", async () => {
  const fetchFn = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(ctrl) {
          // 只发一个注释行，然后既不发数据也不关闭；响应体本身不理会 signal
          ctrl.enqueue(new TextEncoder().encode(": keep-alive\n\n"));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    )) as unknown as typeof fetch;
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", apiKey: "k", model: "m", idleTimeoutMs: 50, fetch: fetchFn });
  const err = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal }).catch((e) => e);
  expect(err).toBeInstanceOf(ProviderError);
  expect(err).toMatchObject({ retryable: true, message: expect.stringContaining("no data from the server") });
});

test("工具结果里的图片：toolResultImages 时放进紧跟 function_call_output 的 user 消息", async () => {
  const origin = { by: "tool" as const, name: "screenshot" };
  const messages = [
    { role: "assistant", content: [{ kind: "tool_use", id: "c1", name: "screenshot", input: {}, origin: { by: "model" }, trust: "trusted" }] },
    {
      role: "user",
      content: [
        {
          kind: "tool_result",
          toolUseId: "c1",
          isError: false,
          content: [{ kind: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" }, origin, trust: "untrusted" }],
          origin,
          trust: "untrusted",
        },
      ],
    },
  ] as unknown as import("uncarved").Message[];
  const { fetchFn, bodies } = fakeServer([[created, itemDone(0, { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }), completed()]]);
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", apiKey: "k", model: "m", fetch: fetchFn, toolResultImages: true });
  await provider.complete({ system: [], tools: [], messages }, { signal: new AbortController().signal });
  const input = bodies[0]!.input as Array<Record<string, any>>;
  expect(input.at(-2)).toMatchObject({ type: "function_call_output", call_id: "c1", output: "[image 1: attached in the next user message]" });
  expect(input.at(-1)).toEqual({
    type: "message",
    role: "user",
    content: [
      { type: "input_text", text: "[image 1, returned by tool call c1]" },
      { type: "input_image", image_url: "data:image/png;base64,AAAA" },
    ],
  });
});

test("有的兼容服务端把思考放在 reasoning 的 content 里（summary 为空）：照样取到思考原文", async () => {
  const mossReasoning = {
    type: "reasoning",
    id: "rs_1",
    summary: [],
    content: [{ type: "reasoning_text", text: "raw thought" }],
    encrypted_content: "ENC",
  };
  const { fetchFn } = fakeServer([
    [
      created,
      { type: "response.reasoning_text.delta", delta: "raw " },
      { type: "response.reasoning_text.delta", delta: "thought" },
      itemDone(0, mossReasoning),
      itemDone(1, message("msg_1", "answer")),
      completed(),
    ],
  ]);
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", apiKey: "k", model: "m", fetch: fetchFn });
  const deltas: string[] = [];
  const onDelta = (d: import("uncarved").Delta) => deltas.push(`${d.kind}:${"text" in d ? d.text : ""}`);
  const res = await provider.complete(
    { system: [], tools: [], messages: [{ role: "user", content: userSays("hi").content }] as unknown as import("uncarved").Message[] },
    { signal: new AbortController().signal, onDelta },
  );
  expect(deltas).toEqual(["thinking:raw ", "thinking:thought"]);
  // 是第几个 item 的：两个 item 的文字在回复里是分开的块，前端据此换行
  const indexes: unknown[] = [];
  const part = (output_index: number, delta: string) => ({ type: "response.output_text.delta", output_index, delta });
  const two = fakeServer([[created, part(0, "one"), part(1, "two"), itemDone(0, message("m1", "one")), itemDone(1, message("m2", "two")), completed()]]);
  await openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "fake-1", apiKey: "k", fetch: two.fetchFn }).complete(
    { system: [], messages: [], tools: [] },
    { signal: new AbortController().signal, onDelta: (d) => indexes.push("index" in d && d.index) },
  );
  expect(indexes).toEqual([0, 1]);
  expect(res.content.map((b) => b.kind)).toEqual(["thinking", "text"]);
  expect(res.content[0]).toMatchObject({ kind: "thinking", text: "raw thought" });
});

describe("replayReasoning", () => {
  const signal = new AbortController().signal;
  const user = (text: string): Message => ({ role: "user", content: userSays(text).content });
  const origin = { by: "model" as const, provider: PROVIDER_ID, model: "m" };
  const thought = (text: string, encrypted: string | null = null): Block => ({
    kind: "thinking", text, origin, trust: "trusted",
    ext: { [PROVIDER_ID]: { item: { type: "reasoning", id: "rs", summary: [{ type: "summary_text", text }], encrypted_content: encrypted } } },
  });
  const step = (id: string, t: Block): Message[] => [
    { role: "assistant", content: [t, { kind: "tool_use", id, name: "echo", input: {}, origin, trust: "trusted" }] },
    { role: "user", content: [{ kind: "tool_result", toolUseId: id, content: [], isError: false, origin: { by: "tool", name: "echo" }, trust: "untrusted" }] },
  ];
  const sent = (body: Record<string, any>) => body.input.filter((i: any) => i.type === "reasoning").map((i: any) => i.summary[0].text);
  const reply = () => [created, itemDone(0, message("msg_1", "ok")), completed()];

  test("没加密的只发这一轮的，中途插的话不算新的一轮，空的不发；加密的总是发；默认不发没加密的", async () => {
    const messages: Message[] = [
      user("a"),
      ...step("c1", thought("old")),
      ...step("c2", thought("old encrypted", "ENC")),
      { role: "assistant", content: [{ kind: "text", text: "done", origin, trust: "trusted" }] },
      user("b"),
      ...step("c3", thought("one")),
      user("by the way"),
      ...step("c4", thought("")),
      ...step("c5", thought("two")),
    ];
    const { fetchFn, bodies } = fakeServer([reply(), reply()]);
    for (const replayReasoning of [true, undefined]) {
      await openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn, replayReasoning }).complete({ system: [], tools: [], messages }, { signal });
    }
    expect(sent(bodies[0]!)).toEqual(["old encrypted", "one", "two"]);
    expect(bodies[0]!.input.find((i: any) => i.summary?.[0].text === "one")).not.toHaveProperty("id");
    expect(sent(bodies[1]!)).toEqual(["old encrypted"]);
  });

  test("服务端因此拒绝：去掉没加密的重发，之后不再发；别的 400 照样报错，不重发", async () => {
    const bodies: Record<string, any>[] = [];
    let complaint = "reasoning item requires encrypted_content";
    const fetchFn = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      bodies.push(body);
      if (sent(body).includes("hmm")) return new Response(complaint, { status: 400 });
      return new Response(reply().map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200 });
    }) as unknown as typeof fetch;
    const make = () => openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn, replayReasoning: true });
    const req = { system: [], tools: [], messages: [user("a"), ...step("c1", thought("kept", "ENC")), ...step("c2", thought("hmm"))] };
    const provider = make();
    expect((await provider.complete(req, { signal })).content).toMatchObject([{ kind: "text", text: "ok" }]);
    await provider.complete(req, { signal });
    expect(bodies.map(sent)).toEqual([["kept", "hmm"], ["kept"], ["kept"]]);

    complaint = "input too long";
    await expect(make().complete(req, { signal })).rejects.toThrow("input too long");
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
      respond(sent(JSON.parse(init.body as string)).includes("hmm")) ??
      new Response(reply().map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200 })) as unknown as typeof fetch;
    const make = () => openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn, replayReasoning: true });
    const req = { system: [], tools: [], messages: [user("a"), ...step("c1", thought("hmm"))] };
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
  const messages = [{ role: "user", content: userSays("hi").content }] as unknown as import("uncarved").Message[];
  const run = async (baseURL: string, promptCacheKey?: string | null) => {
    const reply = (id: string) => [created, itemDone(0, message(id, "a")), completed()];
    const { fetchFn, bodies } = fakeServer([reply("m1"), reply("m2")]);
    const p = openaiResponsesProvider({ baseURL, model: "m", fetch: fetchFn, promptCacheKey });
    for (let i = 0; i < 2; i++) await p.complete({ system: [], tools: [], messages }, { signal: new AbortController().signal });
    return bodies.map((b) => b.prompt_cache_key);
  };
  const [a, b] = await run("https://api.openai.com/v1");
  expect(typeof a).toBe("string");
  expect(b).toBe(a);
  expect(await run("https://proxy.example.com/v1")).toEqual([undefined, undefined]);
  expect(await run("https://proxy.example.com/v1", "k")).toEqual(["k", "k"]);
  expect(await run("https://api.openai.com/v1", null)).toEqual([undefined, undefined]);
});

test("只收到部分 output_item.done 时，缺的 item 从最终响应的 output 里按位置补上", async () => {
  const { fetchFn } = fakeServer([
    [
      itemDone(0, reasoning),
      { type: "response.completed", response: { model: "fake-1", status: "completed", output: [reasoning, message("m1", "answer")] } },
    ],
  ]);
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const res = await provider.complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  expect(res.content.map((b) => b.kind)).toEqual(["thinking", "text"]);
  expect(res.content[1]).toMatchObject({ kind: "text", text: "answer" });
});

test("同一批里重复的 call_id：后出现的换成生成的唯一 id，也写进保存的 item，回传时和结果对得上", async () => {
  const a = { type: "function_call", id: "fc_1", call_id: "call_0", name: "echo", arguments: "{}", status: "completed" };
  const b = { type: "function_call", id: "fc_2", call_id: "call_0", name: "echo", arguments: '{"x":1}', status: "completed" };
  const { fetchFn, bodies } = fakeServer([[created, itemDone(0, a), itemDone(1, b), completed()], [completed()]]);
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const signal = new AbortController().signal;
  const res = await provider.complete({ system: [], tools: [], messages: [] }, { signal });
  const ids = res.content.flatMap((x) => (x.kind === "tool_use" ? [x.id] : []));
  expect(ids[0]).toBe("call_0");
  expect(ids[1]).toMatch(/^call_/);
  expect(new Set(ids).size).toBe(2);
  await provider.complete({ system: [], tools: [], messages: [{ role: "assistant", content: res.content }] }, { signal });
  expect(bodies[1]!.input.map((i: { call_id: string }) => i.call_id)).toEqual(ids);
});

test("SSE：data 为空的事件不分发（SSE 规范），不当成损坏的数据", async () => {
  const sse = `data:\n\ndata: \n\ndata: ${JSON.stringify(created)}\n\ndata: ${JSON.stringify(itemDone(0, message("m1", "hi")))}\n\ndata: ${JSON.stringify(completed())}\n\n`;
  const fetchFn = (async () => new Response(sse, { status: 200 })) as unknown as typeof fetch;
  const res = await openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn }).complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  expect(res.content).toMatchObject([{ kind: "text", text: "hi" }]);
});

test("读错误响应体时用户取消：照原样抛出取消的原因，不报成 HTTP 错误", async () => {
  const ctrl = new AbortController();
  const reason = new Error("user cancelled");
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
  const err = await openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn })
    .complete({ system: [], tools: [], messages: [] }, { signal: ctrl.signal })
    .catch((e) => e);
  expect(err).toBe(reason);
});

test("请求头的名字不分大小写：后面的覆盖前面的，不拼在一起", async () => {
  let sent!: Headers;
  const { fetchFn } = fakeServer([[completed()]]);
  const spy = ((url: string, init: RequestInit) => {
    sent = new Headers(init.headers);
    return fetchFn(url, init);
  }) as unknown as typeof fetch;
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", apiKey: "k1", headers: { Authorization: "Bearer k2", "X-A": "opts" }, fetch: spy });
  await provider.complete({ system: [], tools: [], messages: [], ext: { [PROVIDER_ID]: { headers: { "x-a": "ext" } } } }, { signal: new AbortController().signal });
  expect(sent.get("authorization")).toBe("Bearer k2");
  expect(sent.get("x-a")).toBe("ext");
});

test("历史里的工具参数是合法 JSON 但不是对象时，也包成对象回传", async () => {
  const { fetchFn, bodies } = fakeServer([[completed()]]);
  const origin = { by: "model" as const, provider: "other", model: "x" };
  await openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn }).complete(
    {
      system: [],
      tools: [],
      messages: [{ role: "assistant", content: ["[1]", "3", "null", '{"a":1}'].map((input, i) => ({ kind: "tool_use" as const, id: `c${i}`, name: "f", input, origin, trust: "trusted" as const })) }],
    },
    { signal: new AbortController().signal },
  );
  expect((bodies[0]!.input as Array<{ arguments: string }>).map((i) => i.arguments)).toEqual(['{"unparsed_arguments":"[1]"}', '{"unparsed_arguments":"3"}', "{}", '{"a":1}']);
});

test("空白的系统提示词片段不发送", async () => {
  const { fetchFn, bodies } = fakeServer([[completed()], [completed()]]);
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn });
  const seg = (text: string) => ({ text, stability: "stable" as const, origin: { by: "runtime" as const }, trust: "trusted" as const });
  const signal = new AbortController().signal;
  await provider.complete({ system: [seg("a"), seg(" \n"), seg("b")], tools: [], messages: [] }, { signal });
  await provider.complete({ system: [seg(""), seg("\n")], tools: [], messages: [] }, { signal });
  expect(bodies[0]!.instructions).toBe("a\n\nb");
  expect(bodies[1]).not.toHaveProperty("instructions");
});

test("空闲超时：请求体很大时等响应头的时间按上传多给，去掉思考重发的那次也一样", async () => {
  // 响应头 400 ms 才来，超过 80 ms 的时限；64 KB 的请求体可以多等约 1 秒
  let n = 0;
  const slow = ((_url: string, init: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const first = ++n === 1;
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      setTimeout(() => resolve(first ? new Response("bad reasoning", { status: 400 }) : new Response(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] } })}\n\n`, { headers: { "content-type": "text/event-stream" } })), 400);
    })) as unknown as typeof fetch;
  const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", apiKey: "k", model: "m", idleTimeoutMs: 80, replayReasoning: true, fetch: slow });
  const origin = { by: "model" as const, provider: PROVIDER_ID, model: "m" };
  const res = await provider.complete(
    {
      system: [],
      tools: [],
      messages: [
        { role: "user", content: [{ kind: "text", text: "x".repeat(64_000), origin: { by: "user" }, trust: "trusted" }] },
        { role: "assistant", content: [{ kind: "thinking", text: "hm", origin, trust: "trusted", ext: { [PROVIDER_ID]: { item: { type: "reasoning", id: "rs", summary: [{ type: "summary_text", text: "hm" }], encrypted_content: null } } } }, { kind: "tool_use", id: "c", name: "echo", input: {}, origin, trust: "trusted" }] },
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
      if (answer) return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
      return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    }) as unknown as typeof fetch;
    const provider = openaiResponsesProvider({ baseURL: "https://example.test/v1", apiKey: "k", model: "m", idleTimeoutMs, fetch: slow });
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
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const run = () =>
    openaiResponsesProvider({ baseURL: "https://example.test/v1", apiKey: "secret", model: "m", headers: { "x-team": "secret" }, fetch: fetchFn })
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
  openaiResponsesProvider({ baseURL: "https://example.test/v1", model: "m", fetch: fetchFn }).complete({ system: [], messages: hello, tools: [] }, { signal: new AbortController().signal });

test("SSE 的三种换行，切在任何位置都一样", async () => {
  for (const nl of ["\n", "\r\n", "\r"]) {
    const bytes = new TextEncoder().encode([itemDone(0, message("m", "你好")), completed()].map((e) => `data: ${JSON.stringify(e)}${nl}${nl}`).join(""));
    for (const size of [1, 2, 3, 7, bytes.length]) {
      const parts: Uint8Array[] = [];
      for (let i = 0; i < bytes.length; i += size) parts.push(bytes.slice(i, i + size));
      expect((await ask(rawFetch(parts))).content).toMatchObject([{ kind: "text", text: "你好" }]);
    }
  }
});

test("error 事件的错误码和消息放在 error 里面：照样认得出，限流可以重试", async () => {
  const err = await ask(fakeServer([[{ type: "error", error: { code: "rate_limit_exceeded", message: "slow down" } }]]).fetchFn).catch((e) => e);
  expect(err).toBeInstanceOf(ProviderError);
  expect(err).toMatchObject({ message: expect.stringContaining("slow down"), retryable: true });
});
