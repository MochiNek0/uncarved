import { expect, test } from "bun:test";
import { deepFreeze } from "../src/freeze.ts";
import { requestHash } from "../src/request-hash.ts";
import type { Block, Message, ModelRequest } from "../src/types.ts";

const origin = { by: "user" } as const;
const text = (t: string): Block => ({ kind: "text", text: t, origin, trust: "trusted" });
const image = (data: string): Block => ({ kind: "image", source: { type: "base64", media_type: "image/png", data }, origin, trust: "trusted" }) as Block;
const result = (...content: Block[]): Block => ({ kind: "tool_result", toolUseId: "t", content, isError: false, origin: { by: "tool", name: "x" }, trust: "untrusted" });
const request = (...messages: Message[]): ModelRequest => ({ system: [], messages, tools: [] });
const user = (...content: Block[]): Message => ({ role: "user", content });

test("equal requests hash the same whether or not their messages were seen before", () => {
  const make = () => deepFreeze(request(user(text("a")), user(result(text("b"), image("AAAA")))));
  const first = make();
  expect(requestHash(first)).toBe(requestHash(first));
  expect(requestHash(make())).toBe(requestHash(first));
  // hook 重新拼过的消息，里面是原来的块
  expect(requestHash(deepFreeze(request(...first.messages.map((m) => ({ ...m, content: [...m.content] })))))).toBe(requestHash(first));
});

test("any change to the request changes the hash", () => {
  const base = request(user(text("a")), user(result(text("b"), image("AAAA"))));
  const others: ModelRequest[] = [
    request(user(text("a")), user(result(text("b"), image("AAAB")))),
    request(user(text("a")), user(result(image("AAAA"), text("b")))),
    request(user(result(text("b"), image("AAAA"))), user(text("a"))),
    request(user(text("a"), result(text("b"), image("AAAA")))),
    request({ role: "assistant", content: [text("a")] }, base.messages[1]!),
    { ...base, tools: [{ name: "t", description: "", inputSchema: {} }] },
    { ...base, ext: { p: 1 } },
  ];
  expect(new Set([base, ...others].map(requestHash)).size).toBe(others.length + 1);
});

test("objects that can still change are not remembered", () => {
  const block = { ...text("a") } as { text: string } & Block;
  const r = request(user(block));
  const before = requestHash(r);
  block.text = "b";
  expect(requestHash(r)).not.toBe(before);
});

test("a frozen image is serialized only once", () => {
  let reads = 0;
  const source = { type: "base64", media_type: "image/png", toJSON: () => (reads++, "x") };
  const img = Object.freeze({ kind: "image", source, origin, trust: "trusted" }) as unknown as Block;
  requestHash(request(user(img)));
  requestHash(request(user(img), user(text("next"))));
  expect(reads).toBe(1);
});
