import { describe, expect, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { ProviderError, type Block, type Message, type ModelRequest } from "uncarved";
import { anthropicProvider, PROVIDER_ID } from "../src/index.ts";

// 假的 SDK client：记录请求参数，按脚本回放流式事件和最终消息；final 是函数时可以抛错
function fakeClient(final: Record<string, unknown> | (() => never), events: unknown[] = []) {
  const calls: Record<string, unknown>[] = [];
  const options: Record<string, unknown>[] = [];
  const client = {
    beta: {
      messages: {
        stream(params: Record<string, unknown>, opts: Record<string, unknown>) {
          calls.push(params);
          options.push(opts);
          return {
            async *[Symbol.asyncIterator]() {
              yield* events;
            },
            finalMessage: async () => (typeof final === "function" ? final() : final),
          };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, calls, options };
}

const user = { by: "user" as const };
const plugin = { by: "plugin" as const, id: "p" };

test("请求翻译：缓存标记打在最后一个 stable 段，空的 system 和 tools 不发送", async () => {
  const { client, calls } = fakeClient({
    model: "claude-opus-5-5",
    content: [],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  const provider = anthropicProvider({ client });
  const base: ModelRequest = {
    system: [],
    tools: [],
    messages: [{ role: "user", content: [{ kind: "text", text: "hi", origin: user, trust: "trusted" }] }],
  };

  await provider.complete(base, { signal: new AbortController().signal });
  expect(calls[0]).not.toHaveProperty("system");
  expect(calls[0]).not.toHaveProperty("tools");
  expect(calls[0]).toMatchObject({ model: "claude-opus-5-5", fallbacks: "default" });

  await provider.complete(
    {
      ...base,
      system: [
        { text: "a", stability: "stable", origin: plugin, trust: "trusted" },
        { text: "b", stability: "stable", origin: plugin, trust: "trusted" },
        { text: "c", stability: "volatile", origin: plugin, trust: "trusted" },
      ],
    },
    { signal: new AbortController().signal },
  );
  expect(calls[1]!.system).toEqual([
    { type: "text", text: "a" },
    { type: "text", text: "b", cache_control: { type: "ephemeral" } },
    { type: "text", text: "c" },
  ]);
});

test("模型输出的块原样回传，包括思考块的签名（I-6）", async () => {
  const thinking = { type: "thinking", thinking: "", signature: "sig-123" };
  const toolUse = { type: "tool_use", id: "tu1", name: "echo", input: { x: 1 } };
  const fallback = { type: "fallback", from: { model: "a" }, to: { model: "b" } };
  const { client, calls } = fakeClient(
    {
      model: "claude-opus-5-5",
      content: [thinking, fallback, toolUse],
      stop_reason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 },
    },
    [
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "he" } },
      { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tu1", name: "echo", input: {} } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"x":' } },
    ],
  );
  const provider = anthropicProvider({ client });
  const deltas: string[] = [];

  const res = await provider.complete(
    { system: [], tools: [], messages: [{ role: "user", content: [{ kind: "text", text: "hi", origin: user, trust: "trusted" }] }] },
    { signal: new AbortController().signal, onDelta: (d) => d.kind !== "reset" && deltas.push(`${d.kind}:${d.text}:${d.index}:${d.name ?? ""}`) },
  );

  // 工具名在参数之前就有；index 是第几块
  expect(deltas).toEqual(["text:he:0:", "tool_input::2:echo", 'tool_input:{"x"::2:']);
  expect(res.stopReason).toBe("tool_use");
  // inputTokens 是输入总量：API 的 input_tokens 加上缓存部分
  expect(res.usage).toMatchObject({ inputTokens: 13, outputTokens: 5, cacheReadTokens: 3 });
  expect(res.content.map((b) => b.kind)).toEqual(["thinking", "opaque", "tool_use"]);

  // 第二轮：把回复和工具结果发回去
  const result: Block = {
    kind: "tool_result",
    toolUseId: "tu1",
    isError: false,
    origin: { by: "tool", name: "echo" },
    trust: "untrusted",
    content: [{ kind: "text", text: "ok", origin: { by: "tool", name: "echo" }, trust: "untrusted" }],
  };
  await provider.complete(
    {
      system: [],
      tools: [],
      messages: [
        { role: "user", content: [{ kind: "text", text: "hi", origin: user, trust: "trusted" }] },
        { role: "assistant", content: res.content },
        { role: "user", content: [result] },
      ],
    },
    { signal: new AbortController().signal },
  );

  const sent = calls[1]!.messages as Array<{ content: unknown[] }>;
  expect(sent[1]!.content).toEqual([thinking, fallback, toolUse]);
  expect(sent[2]!.content).toEqual([
    { type: "tool_result", tool_use_id: "tu1", is_error: false, content: [{ type: "text", text: "ok" }] },
  ]);
});

test("没有原始数据的思考块和空的错误结果", async () => {
  const { client, calls } = fakeClient({ model: "m", content: [], stop_reason: "pause_turn", usage: { input_tokens: 0, output_tokens: 0 } });
  const res = await anthropicProvider({ client }).complete(
    {
      system: [],
      tools: [],
      messages: [
        {
          role: "assistant",
          content: [{ kind: "thinking", text: "no signature", origin: { by: "model", provider: "other", model: "x" }, trust: "trusted" }],
        },
        {
          role: "user",
          content: [{ kind: "tool_result", toolUseId: "t", isError: true, content: [], origin: { by: "runtime" }, trust: "trusted" }],
        },
      ],
    },
    { signal: new AbortController().signal },
  );

  expect(res.stopReason).toBe("pause");
  // 思考块没有原始数据无法回传，整条 assistant 消息因此没有内容，被省略
  const sent = calls[0]!.messages as Array<{ content: unknown[] }>;
  expect(sent).toHaveLength(1);
  expect(sent[0]!.content).toEqual([{ type: "tool_result", tool_use_id: "t", is_error: true }]);
});

test("documents: false 时 PDF 换成一行说明，工具结果里的也是", async () => {
  const pdf: Block = { kind: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" }, origin: { by: "tool", name: "web_fetch" }, trust: "untrusted" };
  const request: ModelRequest = {
    system: [],
    tools: [],
    messages: [
      { role: "assistant", content: [{ kind: "tool_use", id: "t", name: "web_fetch", input: {}, origin: { by: "model", provider: "other", model: "x" }, trust: "trusted" }] },
      { role: "user", content: [{ kind: "tool_result", toolUseId: "t", isError: false, content: [pdf], origin: { by: "runtime" }, trust: "trusted" }, { ...pdf, origin: user }] },
    ],
  };
  const final = { model: "m", content: [], stop_reason: "end_turn", usage: { input_tokens: 0, output_tokens: 0 } };
  const on = fakeClient(final);
  await anthropicProvider({ client: on.client }).complete(request, { signal: new AbortController().signal });
  const sentOn = (on.calls[0]!.messages as Array<{ content: Array<Record<string, unknown>> }>)[1]!.content;
  expect(sentOn[1]).toEqual({ type: "document", source: pdf.source });
  expect((sentOn[0]!.content as unknown[])[0]).toEqual({ type: "document", source: pdf.source });

  const off = fakeClient(final);
  await anthropicProvider({ client: off.client, documents: false }).complete(request, { signal: new AbortController().signal });
  const sentOff = (off.calls[0]!.messages as Array<{ content: Array<Record<string, unknown>> }>)[1]!.content;
  const note = { type: "text", text: "[document omitted: this model is set not to read PDF files]" };
  expect(sentOff[1]).toEqual(note);
  expect(sentOff[0]!.content).toEqual([note]);
});

test("toolImagesInMessage: 有图片的工具结果消息拆成两条，图片在后一条；默认不动，没有图片的不拆", async () => {
  const image = (data: string): Block => ({ kind: "image", source: { type: "base64", media_type: "image/png", data }, origin: { by: "tool", name: "computer" }, trust: "untrusted" });
  const text = (t: string): Block => ({ kind: "text", text: t, origin: user, trust: "trusted" });
  const call = (id: string): Block => ({ kind: "tool_use", id, name: "computer", input: {}, origin: { by: "model", provider: "other", model: "x" }, trust: "trusted" });
  const result = (id: string, content: Block[]): Block => ({ kind: "tool_result", toolUseId: id, isError: false, content, origin: { by: "runtime" }, trust: "trusted" });
  const request: ModelRequest = {
    system: [],
    tools: [],
    messages: [
      { role: "assistant", content: [call("a"), call("b")] },
      { role: "user", content: [result("a", [text("one"), image("AAAA")]), result("b", [image("BBBB")]), text("go on"), image("CCCC")] },
    ],
  };
  const final = { model: "m", content: [], stop_reason: "end_turn", usage: { input_tokens: 0, output_tokens: 0 } };
  const sent = async (toolImagesInMessage?: boolean) => {
    const f = fakeClient(final);
    await anthropicProvider({ client: f.client, toolImagesInMessage }).complete(request, { signal: new AbortController().signal });
    return (f.calls[0]!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>).slice(1);
  };
  const img = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
  const t = (s: string) => ({ type: "text", text: s });
  const plain = await sent();
  expect(plain).toHaveLength(1);
  expect(plain[0]!.content[0]!.content).toEqual([t("one"), img("AAAA")]);
  const split = await sent(true);
  expect(split.map((m) => m.role)).toEqual(["user", "user"]);
  expect(split[0]!.content).toEqual([
    { type: "tool_result", tool_use_id: "a", is_error: false, content: [t("one"), t("[image 1: attached in the next user message]")] },
    { type: "tool_result", tool_use_id: "b", is_error: false, content: [t("[image 2: attached in the next user message]")] },
  ]);
  expect(split[1]!.content).toEqual([
    t("[image 1, returned by tool call a]"),
    img("AAAA"),
    t("[image 2, returned by tool call b]"),
    img("BBBB"),
    t("go on"),
    img("CCCC"),
  ]);
  request.messages[1] = { role: "user", content: [result("a", [text("one")]), result("b", []), text("go on")] };
  expect(await sent(true)).toEqual(await sent());
});

const hi: ModelRequest = {
  system: [],
  tools: [],
  messages: [{ role: "user", content: [{ kind: "text", text: "hi", origin: user, trust: "trusted" }] }],
};

test("流里拿不到 stop_reason 但有 tool_use 时，按 tool_use 处理", async () => {
  const toolOnly = { model: "m", content: [{ type: "tool_use", id: "tu1", name: "echo", input: {} }], usage: { input_tokens: 1, output_tokens: 1 } };
  // SDK 拼出的消息里没有 stop_reason 字段，或者为 null
  for (const final of [toolOnly, { ...toolOnly, stop_reason: null }]) {
    const res = await anthropicProvider({ client: fakeClient(final).client }).complete(hi, { signal: new AbortController().signal });
    expect(res.stopReason).toBe("tool_use");
    expect(res.provider).toBe(PROVIDER_ID);
  }
});

test("ext 与构造参数：body、headers 按 默认值 < ext 合并，保留字段不能覆盖（4.7）", async () => {
  const { client, calls, options } = fakeClient({ model: "m", content: [], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
  const provider = anthropicProvider({ client, extraBody: { temperature: 1 }, headers: { "x-a": "default" } });
  const signal = new AbortController().signal;
  await provider.complete({ ...hi, ext: { [PROVIDER_ID]: { body: { temperature: 0, model: "claude-haiku-5-5" }, headers: { "x-b": "ext" } } } }, { signal });
  expect(calls[0]).toMatchObject({ model: "claude-haiku-5-5", temperature: 0 });
  expect(options[0]).toMatchObject({ signal, headers: { "x-a": "default", "x-b": "ext" } });

  await expect(provider.complete({ ...hi, ext: { [PROVIDER_ID]: { body: { messages: [] } } } }, { signal })).rejects.toThrow(
    'must not set "messages"',
  );
  expect(calls).toHaveLength(1);
});

test("SDK 的错误转成 ProviderError；取消照原样抛出", async () => {
  const signal = new AbortController().signal;
  const fail = (err: unknown) => anthropicProvider({ client: fakeClient(() => { throw err; }).client }).complete(hi, { signal }).catch((e) => e);

  const limited = await fail(new Anthropic.APIError(429, {}, "rate limited", new Headers({ "retry-after": "2" })));
  expect(limited).toBeInstanceOf(ProviderError);
  expect(limited).toMatchObject({ retryable: true, status: 429, retryAfterMs: 2000 });
  // Retry-After 也可以是 HTTP 日期
  const at = new Date(Date.now() + 60_000).toUTCString();
  const dated = await fail(new Anthropic.APIError(503, {}, "busy", new Headers({ "retry-after": at })));
  expect(dated.retryAfterMs).toBeGreaterThan(50_000);
  expect(dated.retryAfterMs).toBeLessThanOrEqual(60_000);

  expect(await fail(new Anthropic.APIError(400, {}, "bad", new Headers()))).toMatchObject({ retryable: false, status: 400 });
  expect(await fail(new Anthropic.APIConnectionError({ message: "reset" }))).toMatchObject({ retryable: true, status: undefined });
  // 连不上时说出连的是哪里
  const where = Object.assign(fakeClient(() => { throw new Anthropic.APIConnectionError({ message: "Connection error." }); }).client, { baseURL: "http://127.0.0.1:9" });
  const unreachable = await anthropicProvider({ client: where }).complete(hi, { signal }).catch((e) => e);
  expect(unreachable.message).toBe("anthropic could not reach http://127.0.0.1:9: Connection error.");
  expect(await fail(new Anthropic.APIUserAbortError())).not.toBeInstanceOf(ProviderError);
});

test("其他 provider 的工具调用参数不是对象（解析失败的原始字符串）：包成对象发送，API 只接受对象", async () => {
  const { client, calls } = fakeClient({ model: "m", content: [], stop_reason: "end_turn", usage: { input_tokens: 0, output_tokens: 0 } });
  const other = { by: "model" as const, provider: "openai-compat", model: "x" };
  await anthropicProvider({ client }).complete(
    {
      system: [],
      tools: [],
      messages: [
        {
          role: "assistant",
          content: [
            { kind: "tool_use", id: "a", name: "echo", input: '{"x": ', origin: other, trust: "trusted" },
            { kind: "tool_use", id: "b", name: "echo", input: { x: 1 }, origin: other, trust: "trusted" },
          ],
        },
      ],
    },
    { signal: new AbortController().signal },
  );
  expect((calls[0]!.messages as Array<{ content: unknown }>)[0]!.content).toEqual([
    { type: "tool_use", id: "a", name: "echo", input: { raw_arguments: '{"x": ' } },
    { type: "tool_use", id: "b", name: "echo", input: { x: 1 } },
  ]);
});

test("空的 text 块不发送；没有内容的消息整条省略", async () => {
  const { client, calls } = fakeClient({ model: "m", content: [], stop_reason: "end_turn", usage: { input_tokens: 0, output_tokens: 0 } });
  const toolOrigin = { by: "tool" as const, name: "sh" };
  await anthropicProvider({ client }).complete(
    {
      system: [],
      tools: [],
      messages: [
        { role: "user", content: [{ kind: "text", text: "", origin: user, trust: "trusted" }] },
        {
          role: "assistant",
          content: [{ kind: "thinking", text: "no signature", origin: { by: "model", provider: "other", model: "x" }, trust: "trusted" }],
        },
        {
          role: "user",
          content: [
            {
              kind: "tool_result",
              toolUseId: "t",
              isError: false,
              content: [{ kind: "text", text: "", origin: toolOrigin, trust: "untrusted" }],
              origin: toolOrigin,
              trust: "untrusted",
            },
            { kind: "text", text: "go on", origin: user, trust: "trusted" },
          ],
        },
      ],
    },
    { signal: new AbortController().signal },
  );
  expect(calls[0]!.messages).toEqual([
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "t", is_error: false },
        { type: "text", text: "go on" },
      ],
    },
  ]);
});

test("流读取中出现的非 SDK 错误：转成可重试的 ProviderError", async () => {
  const signal = new AbortController().signal;
  const err = await anthropicProvider({ client: fakeClient(() => { throw new TypeError("terminated"); }).client })
    .complete(hi, { signal })
    .catch((e) => e);
  expect(err).toBeInstanceOf(ProviderError);
  expect(err).toMatchObject({ retryable: true, message: expect.stringContaining("terminated") });
});

describe("replayReasoning", () => {
  const signal = new AbortController().signal;
  const model = { by: "model" as const, provider: PROVIDER_ID, model: "m" };
  const says = (text: string): Message => ({ role: "user", content: [{ kind: "text", text, origin: user, trust: "trusted" }] });
  const step = (id: string, thinking: string, signature?: string): Message[] => [
    {
      role: "assistant",
      content: [
        { kind: "thinking", text: thinking, origin: model, trust: "trusted", ext: { [PROVIDER_ID]: { type: "thinking", thinking, ...(signature === undefined ? {} : { signature }) } } },
        { kind: "tool_use", id, name: "echo", input: {}, origin: model, trust: "trusted" },
      ],
    },
    { role: "user", content: [{ kind: "tool_result", toolUseId: id, content: [], isError: false, origin: { by: "tool", name: "echo" }, trust: "untrusted" }] },
  ];
  const reply = { model: "m", content: [], stop_reason: "end_turn", usage: { input_tokens: 0, output_tokens: 0 } };
  const sent = (call: any) => call.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((b: any) => b.type === "thinking").map((b: any) => [b.thinking, b.signature]);

  const ok = () => {
    const events = [
      { type: "message_start", message: { ...reply, id: "msg", type: "message", role: "assistant", stop_reason: null } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  };

  test("没签名的只发这一轮的，签名为空，中途插的话不算新的一轮；有签名的总是发；默认不发没签名的", async () => {
    const messages: Message[] = [
      says("a"),
      ...step("c1", "old"),
      ...step("c2", "old signed", "sig"),
      { role: "assistant", content: [{ kind: "text", text: "done", origin: model, trust: "trusted" }] },
      says("b"),
      ...step("c3", "one"),
      says("by the way"),
      ...step("c4", "two", ""),
    ];
    const { client, calls } = fakeClient(reply);
    await anthropicProvider({ client, replayReasoning: true }).complete({ system: [], tools: [], messages }, { signal });
    await anthropicProvider({ client }).complete({ system: [], tools: [], messages }, { signal });
    expect(sent(calls[0])).toEqual([["old signed", "sig"], ["one", ""], ["two", ""]]);
    expect(sent(calls[1])).toEqual([["old signed", "sig"]]);
  });

  test("服务端因此拒绝：去掉没签名的重发，之后不再发；别的 400 照样报错，不重发", async () => {
    const seen: unknown[] = [];
    let complaint = "messages.1.content.0: Invalid `signature` in `thinking` block";
    const fetchFn = (async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      seen.push(sent(body).map((t: string[]) => t[0]));
      if (sent(body).some((t: string[]) => !t[1])) return Response.json({ type: "error", error: { type: "invalid_request_error", message: complaint } }, { status: 400 });
      return ok();
    }) as unknown as typeof fetch;
    const make = () => anthropicProvider({ client: new Anthropic({ apiKey: "k", baseURL: "https://example.test", maxRetries: 0, fetch: fetchFn }), replayReasoning: true });
    const req = { system: [], tools: [], messages: [says("a"), ...step("c1", "kept", "sig"), ...step("c2", "hmm")] };
    const provider = make();
    expect((await provider.complete(req, { signal })).content).toMatchObject([{ kind: "text", text: "ok" }]);
    await provider.complete(req, { signal });
    expect(seen).toEqual([["kept", "hmm"], ["kept"], ["kept"]]);

    complaint = "prompt is too long";
    await expect(make().complete(req, { signal })).rejects.toThrow("prompt is too long");
    expect(seen).toHaveLength(4);
  });

  test("没说原因的拒绝也去掉重发；500 第二次才停发；去掉也不行时报原来的错，之后照样发", async () => {
    let status = 400;
    let always = false;
    const seen: boolean[] = [];
    const respond = (has: boolean) => {
      seen.push(has);
      return has || always ? new Response(always && !has ? "second" : "Bad Request", { status }) : undefined;
    };
    const fetchFn = (async (_url: unknown, init: RequestInit) => respond(sent(JSON.parse(init.body as string)).length > 0) ?? ok()) as unknown as typeof fetch;
    const make = () => anthropicProvider({ client: new Anthropic({ apiKey: "k", baseURL: "https://example.test", maxRetries: 0, fetch: fetchFn }), replayReasoning: true });
    const req = { system: [], tools: [], messages: [says("a"), ...step("c1", "hmm")] };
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

test("被截断的回复里空的 text 块、没有签名的 thinking 块不回传；完整的照原样", async () => {
  const { client, calls } = fakeClient({ model: "m", content: [], stop_reason: "end_turn", usage: { input_tokens: 0, output_tokens: 0 } });
  const model = { by: "model" as const, provider: PROVIDER_ID, model: "m" };
  const raw = (b: Record<string, unknown>, kind: "text" | "thinking", text: string): Block => ({ kind, text, origin: model, trust: "trusted", ext: { [PROVIDER_ID]: b } });
  const signed = { type: "thinking", thinking: "done", signature: "sig" };
  await anthropicProvider({ client }).complete(
    {
      system: [],
      tools: [],
      messages: [
        { role: "user", content: [{ kind: "text", text: "hi", origin: user, trust: "trusted" }] },
        { role: "assistant", content: [raw(signed, "thinking", "done"), raw({ type: "text", text: "ok" }, "text", "ok")] },
        { role: "user", content: [{ kind: "text", text: "again", origin: user, trust: "trusted" }] },
        { role: "assistant", content: [raw({ type: "thinking", thinking: "half", signature: "" }, "thinking", "half"), raw({ type: "text", text: "" }, "text", "")] },
        { role: "user", content: [{ kind: "text", text: "continue", origin: user, trust: "trusted" }] },
      ],
    },
    { signal: new AbortController().signal },
  );
  // 第二条 assistant 消息什么都不剩，整条省略
  expect(calls[0]!.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "assistant", content: [signed, { type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "again" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
  ]);
});

test("只有空白的 text 块也不发送：API 同样拒绝（例如工具只输出了换行）", async () => {
  const { client, calls } = fakeClient({ model: "m", content: [], stop_reason: "end_turn", usage: { input_tokens: 0, output_tokens: 0 } });
  const toolOrigin = { by: "tool" as const, name: "sh" };
  await anthropicProvider({ client }).complete(
    {
      system: [],
      tools: [],
      messages: [
        {
          role: "user",
          content: [
            {
              kind: "tool_result",
              toolUseId: "t",
              isError: false,
              content: [{ kind: "text", text: "\n", origin: toolOrigin, trust: "untrusted" }],
              origin: toolOrigin,
              trust: "untrusted",
            },
            { kind: "text", text: "  ", origin: user, trust: "trusted" },
          ],
        },
      ],
    },
    { signal: new AbortController().signal },
  );
  expect(calls[0]!.messages).toEqual([{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", is_error: false }] }]);
});

test("thinking: false 时请求里不带 thinking 和默认的 effort（有的服务见到 thinking 就拒绝请求），默认带 adaptive", async () => {
  const final = { model: "m", content: [], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
  const req: ModelRequest = { system: [], tools: [], messages: [{ role: "user", content: [{ kind: "text", text: "hi", origin: user, trust: "trusted" }] }] };
  const on = fakeClient(final);
  await anthropicProvider({ client: on.client }).complete(req, { signal: new AbortController().signal });
  expect(on.calls[0]).toMatchObject({ thinking: { type: "adaptive", display: "summarized" } });
  const off = fakeClient(final);
  await anthropicProvider({ client: off.client, thinking: false }).complete(req, { signal: new AbortController().signal });
  expect(off.calls[0]).not.toHaveProperty("thinking");
  // 没给 effort 时 output_config 也不带；明确给了才带
  expect(off.calls[0]).not.toHaveProperty("output_config");
  const effort = fakeClient(final);
  await anthropicProvider({ client: effort.client, thinking: false, effort: "low" }).complete(req, { signal: new AbortController().signal });
  expect(effort.calls[0]).toMatchObject({ output_config: { effort: "low" } });
  expect(on.calls[0]).toMatchObject({ output_config: { effort: "high" } });
});

test("视频换成一行说明：Messages API 不收视频", async () => {
  const video: Block = { kind: "video", source: { type: "base64", media_type: "video/mp4", data: "AAAA" }, origin: { by: "tool", name: "read_file" }, trust: "untrusted" };
  const request: ModelRequest = {
    system: [],
    tools: [],
    messages: [
      { role: "assistant", content: [{ kind: "tool_use", id: "t", name: "read_file", input: {}, origin: { by: "model", provider: "other", model: "x" }, trust: "trusted" }] },
      { role: "user", content: [{ kind: "tool_result", toolUseId: "t", isError: false, content: [video], origin: { by: "runtime" }, trust: "trusted" }, { ...video, origin: user }] },
    ],
  };
  const c = fakeClient({ model: "m", content: [], stop_reason: "end_turn", usage: { input_tokens: 0, output_tokens: 0 } });
  await anthropicProvider({ client: c.client }).complete(request, { signal: new AbortController().signal });
  const sent = (c.calls[0]!.messages as Array<{ content: Array<Record<string, unknown>> }>)[1]!.content;
  const note = { type: "text", text: "[video omitted: not supported by anthropic]" };
  expect(sent[1]).toEqual(note);
  expect(sent[0]!.content).toEqual([note]);
});

test("流里的 error 事件（SDK 抛出没有状态码的 APIError）：按错误类型判断能否重试，不说成连不上", async () => {
  const signal = new AbortController().signal;
  // SDK 收到 SSE 的 event: error 时抛出 new APIError(undefined, body, undefined, headers, type)
  const sseError = (type: string) =>
    new Anthropic.APIError(undefined, { type: "error", error: { type, message: `${type} happened` } }, undefined, new Headers(), type as Anthropic.ErrorType);
  const fail = (err: unknown) => {
    const client = Object.assign(fakeClient(() => { throw err; }).client, { baseURL: "http://127.0.0.1:9" });
    return anthropicProvider({ client }).complete(hi, { signal }).catch((e) => e);
  };
  const overloaded = await fail(sseError("overloaded_error"));
  expect(overloaded).toBeInstanceOf(ProviderError);
  expect(overloaded.retryable).toBe(true);
  expect(overloaded.message).not.toContain("could not reach");
  expect(overloaded.message).toContain("overloaded_error");
  // 请求本身有问题，再试一次也一样
  const invalid = await fail(sseError("invalid_request_error"));
  expect(invalid).toMatchObject({ retryable: false, status: undefined });
  expect(invalid.message).not.toContain("could not reach");
  // 真正的连接错误照旧说出连的是哪里
  const conn = await fail(new Anthropic.APIConnectionError({ message: "Connection error." }));
  expect(conn).toMatchObject({ retryable: true, message: "anthropic could not reach http://127.0.0.1:9: Connection error." });
});

test("空的、只有空白的系统段不发送：API 拒绝空的 text 块，缓存标记打在最后一个有内容的 stable 段上", async () => {
  const { client, calls } = fakeClient({ model: "m", content: [], stop_reason: "end_turn", usage: { input_tokens: 0, output_tokens: 0 } });
  const provider = anthropicProvider({ client });
  await provider.complete(
    {
      ...hi,
      system: [
        { text: "a", stability: "stable", origin: plugin, trust: "trusted" },
        { text: "", stability: "stable", origin: plugin, trust: "trusted" },
        { text: " \n", stability: "volatile", origin: plugin, trust: "trusted" },
      ],
    },
    { signal: new AbortController().signal },
  );
  expect(calls[0]!.system).toEqual([{ type: "text", text: "a", cache_control: { type: "ephemeral" } }]);
  // 全部为空时不带 system
  await provider.complete({ ...hi, system: [{ text: "", stability: "stable", origin: plugin, trust: "trusted" }] }, { signal: new AbortController().signal });
  expect(calls[1]).not.toHaveProperty("system");
});

test("流里没有 usage、没有 model 的兼容服务：不崩溃，模型记为请求的模型（4.7 响应必须标明模型）", async () => {
  const { client } = fakeClient({ content: [{ type: "text", text: "hi" }], stop_reason: "end_turn" });
  const res = await anthropicProvider({ client, model: "claude-x" }).complete(hi, { signal: new AbortController().signal });
  expect(res.usage).toBeUndefined();
  expect(res.model).toBe("claude-x");
  expect(res.content[0]!.origin).toEqual({ by: "model", provider: PROVIDER_ID, model: "claude-x" });
  // ext 换了模型时记为换后的模型
  const other = await anthropicProvider({ client: fakeClient({ model: "", content: [], stop_reason: "end_turn" }).client }).complete(
    { ...hi, ext: { [PROVIDER_ID]: { body: { model: "claude-y" } } } },
    { signal: new AbortController().signal },
  );
  expect(other.model).toBe("claude-y");
});

test("自己的 tool_use 块参数不是对象时也包成对象", async () => {
  const { client, calls } = fakeClient({ model: "m", content: [], stop_reason: "end_turn", usage: { input_tokens: 0, output_tokens: 0 } });
  const origin = { by: "model" as const, provider: PROVIDER_ID, model: "m" };
  const block = (id: string, input: unknown) => ({ kind: "tool_use" as const, id, name: "f", input, origin, trust: "trusted" as const, ext: { [PROVIDER_ID]: { type: "tool_use", id, name: "f", input } } });
  await anthropicProvider({ client }).complete(
    { system: [], tools: [], messages: [{ role: "assistant", content: [block("a", [1]), block("b", null), block("c", { x: 1 })] }] },
    { signal: new AbortController().signal },
  );
  expect((calls[0]!.messages as Array<{ content: Array<{ input: unknown }> }>)[0]!.content.map((b) => b.input)).toEqual([{ raw_arguments: [1] }, {}, { x: 1 }]);
});

test("tool_use 的 id 缺失或重复时换成唯一的，回传的原始块也一起换；usage 里没有输入时不报成 0", async () => {
  const use = (id?: string) => ({ type: "tool_use", id, name: "f", input: {} });
  const { client } = fakeClient({ model: "m", content: [use("a"), use("a"), use(undefined), use("")], stop_reason: "tool_use", usage: { output_tokens: 5 } });
  const res = await anthropicProvider({ client }).complete({ system: [], tools: [], messages: [] }, { signal: new AbortController().signal });
  const ids = res.content.map((b) => (b.kind === "tool_use" ? b.id : ""));
  expect(ids[0]).toBe("a");
  expect(ids.every(Boolean)).toBe(true);
  expect(new Set(ids).size).toBe(4);
  expect(res.content.map((b) => (b.ext![PROVIDER_ID] as { id: string }).id)).toEqual(ids);
  expect(res.usage).toMatchObject({ outputTokens: 5 });
  expect(res.usage!.inputTokens).toBeUndefined();
});

/** 真的 SDK 客户端，假的 fetch：先发 chunks（每段隔 gapMs），再一直开着不发 */
function stallingFetch(chunks: string[], gapMs = 0) {
  let calls = 0;
  const fetchFn = (async (_url: unknown, init?: RequestInit) => {
    calls++;
    const body = new ReadableStream<Uint8Array>({
      async start(c) {
        init?.signal?.addEventListener("abort", () => {
          try {
            c.error(init.signal!.reason);
          } catch {}
        });
        for (const chunk of chunks) {
          c.enqueue(new TextEncoder().encode(chunk));
          await new Promise((r) => setTimeout(r, gapMs));
        }
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  return { fetchFn, calls: () => calls };
}
const event = (type: string, data: Record<string, unknown> = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const started = event("message_start", {
  message: { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } },
});
const nothing: ModelRequest = { system: [], tools: [], messages: [{ role: "user", content: [{ kind: "text", text: "hi", origin: user, trust: "trusted" }] }] };

test("流到一半不再有数据：空闲超时后中断，错误可以重试，不当成用户取消", async () => {
  const { fetchFn } = stallingFetch([started]);
  const provider = anthropicProvider({ apiKey: "k", baseURL: "https://example.test", fetch: fetchFn, idleTimeoutMs: 80 });
  const err = await provider.complete(nothing, { signal: new AbortController().signal }).catch((e) => e);
  expect(err).toBeInstanceOf(ProviderError);
  expect(err).toMatchObject({ retryable: true, message: expect.stringContaining("no data from the server") });
});

test("fetch 不管 signal、响应体一直不断开：超时和取消照样马上结束", async () => {
  const deaf = (async () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(started)) }), { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
  const opts = { apiKey: "k", baseURL: "https://example.test", fetch: deaf };
  const err = await anthropicProvider({ ...opts, idleTimeoutMs: 80 }).complete(nothing, { signal: new AbortController().signal }).catch((e) => e);
  expect(err).toMatchObject({ retryable: true, message: expect.stringContaining("no data from the server") });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  expect(await anthropicProvider(opts).complete(nothing, { signal: ac.signal }).catch((e) => e)).not.toBeInstanceOf(ProviderError);
}, 5000);

test("一直不给响应头也会超时；用户取消时照原样抛出，不变成可以重试的错误", async () => {
  const hang = ((_url: unknown, init?: RequestInit) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))) as unknown as typeof fetch;
  const opts = { apiKey: "k", baseURL: "https://example.test", fetch: hang };
  const err = await anthropicProvider({ ...opts, idleTimeoutMs: 80 }).complete(nothing, { signal: new AbortController().signal }).catch((e) => e);
  expect(err).toMatchObject({ retryable: true, message: expect.stringContaining("no data from the server") });

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  const cancelled = await anthropicProvider(opts).complete(nothing, { signal: ac.signal }).catch((e) => e);
  expect(cancelled).not.toBeInstanceOf(ProviderError);
});

test("只有 ping 在来（模型想了很久）也算有数据，不超时", async () => {
  const pings = Array.from({ length: 8 }, () => event("ping"));
  const end = event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) + event("message_stop");
  const { fetchFn, calls } = stallingFetch([started, ...pings, end], 100);
  // 全程约 900 ms，超过时限；两段之间只隔约 100 ms
  const provider = anthropicProvider({ apiKey: "k", baseURL: "https://example.test", fetch: fetchFn, idleTimeoutMs: 600 });
  const done = provider.complete(nothing, { signal: new AbortController().signal }).catch((e) => e);
  // 假的 fetch 发完不关流：能拿到结果或在最后一段之后才超时，都说明 ping 期间没有断
  const t0 = Date.now();
  await done;
  expect(Date.now() - t0).toBeGreaterThan(800);
  expect(calls()).toBe(1);
});

test("请求体很大时等响应头的时间按上传多给：慢慢传完的不算超时", async () => {
  const end = event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) + event("message_stop");
  // 响应头 400 ms 才来，超过 80 ms 的时限；64 KB/s 传 64 KB 的请求体可以多等 1 秒
  const slow = (async () => {
    await new Promise((r) => setTimeout(r, 400));
    return new Response(started + end, { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const provider = anthropicProvider({ apiKey: "k", baseURL: "https://example.test", fetch: slow, idleTimeoutMs: 80 });
  const big: ModelRequest = { system: [], tools: [], messages: [{ role: "user", content: [{ kind: "text", text: "x".repeat(64_000), origin: user, trust: "trusted" }] }] };
  expect((await provider.complete(big, { signal: new AbortController().signal })).stopReason).toBe("end");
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
      if (answer) return new Response(started + event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) + event("message_stop"), { headers: { "content-type": "text/event-stream" } });
      return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    }) as unknown as typeof fetch;
    const provider = anthropicProvider({ baseURL: "https://example.test/v1", apiKey: "k", model: "m", idleTimeoutMs, fetch: slow });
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

test("SDK 自己的 10 分钟时限不起作用：时限设得更长时按设的来", async () => {
  const delays: number[] = [];
  const real = globalThis.setTimeout;
  const { fetchFn } = stallingFetch([]);
  const ac = new AbortController();
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    return real(fn, ms);
  }) as typeof setTimeout;
  try {
    const done = anthropicProvider({ apiKey: "k", baseURL: "https://example.test", fetch: fetchFn, idleTimeoutMs: 900_000 })
      .complete(nothing, { signal: ac.signal })
      .catch(() => {});
    await new Promise((r) => real(r, 50));
    ac.abort();
    await done;
  } finally {
    globalThis.setTimeout = real;
  }
  // 小的是假 fetch 自己的
  const limits = delays.filter((ms) => ms > 1000);
  expect(limits.length).toBeGreaterThan(0);
  expect(Math.min(...limits)).toBeGreaterThanOrEqual(900_000);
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
    return new Response(started + event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) + event("message_stop"), { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const run = () =>
    anthropicProvider({ baseURL: "https://example.test/v1", apiKey: "secret", model: "m", headers: { "x-team": "secret" }, fetch: fetchFn })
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
