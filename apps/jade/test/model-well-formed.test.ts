import { expect, test } from "bun:test";
import type { Block, ModelRequest } from "uncarved";
import { wellFormed } from "../plugins/models/well-formed.ts";

const text = (t: string, by: "user" | "model" = "user") => ({ kind: "text", text: t, origin: { by }, trust: "trusted" }) as Block;
const result = (t: string) => ({ kind: "tool_result", toolUseId: "c", content: [text(t)], isError: false, origin: { by: "runtime" }, trust: "untrusted" }) as Block;
const req = (...content: Block[]): ModelRequest => ({ system: [{ text: "s", stability: "stable", origin: { by: "runtime" }, trust: "trusted" }], tools: [], messages: [{ role: "user", content }] });

test("half an emoji left by a cut is dropped from text, tool results and the system prompt; whole ones stay", () => {
  const r = req(text("a😀\ud83d"), result("\ude00b😀"), text("m\ud83d", "model"));
  r.system[0]!.text = "x\ud83d y";
  const out = wellFormed(r);
  const [a, b, m] = out.messages[0]!.content as [{ text: string }, { content: { text: string }[] }, Block];
  expect(a.text).toBe("a😀");
  expect(b.content[0]!.text).toBe("b😀");
  expect(out.system[0]!.text).toBe("x y");
  // 模型自己的输出不动
  expect(m).toBe(r.messages[0]!.content[2]!);
});

test("a request without any is the same object", () => {
  const r = req(text("好😀"), result("ok"));
  expect(wellFormed(r)).toBe(r);
});
