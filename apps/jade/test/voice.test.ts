// jade/voice（听写、朗读）和 jade/speech 的服务。识别程序不在测试里跑：用一个 replaces 了 jade/speech 的假插件。

import { afterEach, describe, expect, test } from "bun:test";
import type { Block, Message } from "uncarved";
import { langOf, pcm16, pickVoice, speakable, toBase64 } from "../plugins/voice/audio.ts";
import { lastReply } from "../plugins/voice/index.ts";
import type { Voice, VoiceEvent } from "../plugins/voice/types.ts";
import { dictate, joinTexts } from "../plugins/speech/recognize.ts";
import { cleanup, MODEL, say, scriptedHost, use } from "./scripted-ui.ts";

const g = globalThis as { __voice?: Voice; __heard?: string; __pcm?: number };
afterEach(async () => {
  await cleanup();
  delete g.__voice;
  delete g.__heard;
  delete g.__pcm;
});

const FILES = {
  "plugins/ears/plugin.json": JSON.stringify({ id: "test/ears", version: "1.0.0", api: "^2", entry: "index.mjs", provides: ["speech@1"], replaces: ["jade/speech"] }),
  "plugins/ears/index.mjs": `export default { process(ctx) { ctx.provide("speech@1", {
    state: () => ({ supported: true, installed: true, downloadMB: 7, dir: "x" }),
    install: async (signal, say) => say("half"),
    transcribe: async () => ({ speech: [], music: false }),
    dictate: async (pcm) => { globalThis.__pcm = pcm.byteLength; return globalThis.__heard ?? ""; },
  }); } };`,
  // 拿到 voice@1 的句柄（经过膜）
  "plugins/probe/plugin.json": JSON.stringify({ id: "test/probe", version: "1.0.0", api: "^2", entry: "index.mjs", requires: ["voice@1"] }),
  "plugins/probe/index.mjs": `export default { process(ctx) { globalThis.__voice = ctx.require("voice@1"); } };`,
};
const PCM = Buffer.alloc(3200).toString("base64");

describe("jade/voice", () => {
  test("what was said goes into the message box of the session it was recorded in, and is not sent", async () => {
    const { host, shared } = await scriptedHost({ files: FILES });
    const s = await host.sessions.open();
    g.__heard = " 打开记事本。 ";
    expect(await g.__voice!.dictate(s.id, PCM)).toEqual({ text: "打开记事本。", inserted: true });
    expect(g.__pcm).toBe(3200);
    expect(shared.inserts).toEqual(["打开记事本。"]);
    expect(shared.requests).toHaveLength(0);
    // 英文接在字后面隔一个空格，中文不用
    shared.typed = "open";
    g.__heard = "the page";
    await g.__voice!.dictate(s.id, PCM);
    g.__heard = "设置";
    await g.__voice!.dictate(s.id, PCM);
    expect(shared.inserts.slice(1)).toEqual([" the page", "设置"]);
  });

  test("nothing heard, or a session that is not open: nothing is put anywhere", async () => {
    const { host, shared } = await scriptedHost({ files: FILES });
    const s = await host.sessions.open();
    expect(await g.__voice!.dictate(s.id, PCM)).toEqual({ text: "", inserted: false });
    g.__heard = "hello";
    expect(await g.__voice!.dictate("another", PCM)).toEqual({ text: "hello", inserted: false });
    expect(shared.inserts).toEqual([]);
    await expect(g.__voice!.dictate(s.id, "A".repeat(7_000_000))).rejects.toThrow("longer than");
  });

  test("the last words of a finished turn are given out to be read; a new message and the install progress too", async () => {
    const { host, shared, send } = await scriptedHost({ files: FILES });
    const s = await host.sessions.open();
    const events: VoiceEvent[] = [];
    const off = g.__voice!.subscribe((e) => void events.push(e));
    shared.script.push(use("u1", "nothing", {}), say("All **done**."));
    await send(s, "go");
    await g.__voice!.install();
    expect(events).toEqual([{ kind: "input", session: s.id }, { kind: "reply", session: s.id, text: "All **done**." }, { kind: "install", line: "half" }]);
    off();
    await g.__voice!.install();
    expect(events).toHaveLength(3);
  });

  test("without jade/speech there is no voice input, and jade works as before", async () => {
    const { "plugins/ears/plugin.json": _, "plugins/ears/index.mjs": __, ...rest } = FILES;
    const { host, shared, send } = await scriptedHost({ files: { ...rest, "plugins.json": JSON.stringify({ disabled: ["jade/speech"] }) } });
    const s = await host.sessions.open();
    expect(g.__voice!.state()).toEqual({ supported: false, installed: false, downloadMB: 0 });
    await expect(g.__voice!.dictate(s.id, PCM)).rejects.toThrow("jade/speech");
    shared.script.push(say("ok"));
    await send(s, "hi");
    expect(shared.requests).toHaveLength(1);
  });

  test("lastReply: only the closing words", () => {
    const m = (role: "user" | "assistant", ...content: object[]) => ({ role, content: content as Block[] }) as Message;
    const text = (t: string) => ({ kind: "text", text: t, origin: MODEL, trust: "trusted" });
    expect(lastReply([m("user", text("hi")), m("assistant", text("a"), text("b"))])).toBe("a\nb");
    expect(lastReply([m("assistant", text("a"), { kind: "tool_use", id: "1", name: "x", input: {} })])).toBe("");
    expect(lastReply([m("assistant", text("a")), m("user", text("hi"))])).toBe("");
    expect(lastReply([])).toBe("");
  });
});

describe("the browser half", () => {
  test("pcm16 mixes the channels and does not overflow; base64 of a long recording", () => {
    const at = (b: Uint8Array) => [...new Int16Array(b.buffer)];
    expect(at(pcm16([new Float32Array([0, 1, -1, 2])]))).toEqual([0, 32767, -32767, 32767]);
    expect(at(pcm16([new Float32Array([1, 0.5]), new Float32Array([0, -0.5])]))).toEqual([16384, 0]);
    expect(pcm16([]).length).toBe(0);
    const long = Uint8Array.from({ length: 100_001 }, (_, i) => i % 251);
    expect(toBase64(long)).toBe(Buffer.from(long).toString("base64"));
  });

  test("speakable leaves out what cannot be read aloud", () => {
    const md = "# 结果\n\n改好了 **两处**，见 [说明](https://a.b/c)。\n```ts\nconst a = 1;\n```\n- [x] 用 `foo` 代替\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n---\nhttps://a.b/c\n> Done";
    expect(speakable(md)).toEqual(["结果", "改好了 两处，见 说明。", "用 foo 代替", "Done"]);
    // 没写完的代码块
    expect(speakable("看这段：\n```\nrm -rf x")).toEqual(["看这段："]);
  });

  test("only voices of this computer are used", () => {
    const v = (lang: string, localService: boolean, isDefault = false) => ({ lang, localService, default: isDefault });
    const remote = v("zh-CN", false, true);
    expect(pickVoice([remote], "zh")).toBeUndefined();
    expect(pickVoice([remote, v("en-US", true), v("zh-TW", true), v("zh-CN", true)], "zh")).toEqual(v("zh-CN", true));
    expect([langOf("你好 world"), langOf("こんにちは"), langOf("안녕"), langOf("hi")]).toEqual(["zh", "ja", "ko", "en"]);
  });
});

test("dictated sentences are joined without spaces between Chinese or Japanese", () => {
  expect(joinTexts(["你好。", "打开设置", "", "ok"])).toBe("你好。打开设置，ok");
  expect(joinTexts(["打开记事本", "写一句你好"])).toBe("打开记事本，写一句你好");
  expect(joinTexts(["Hello there.", "Open it."])).toBe("Hello there. Open it.");
  expect(joinTexts([])).toBe("");
});

test("dictate says so when speech recognition is not installed", async () => {
  await expect(dictate("no-such-home", new Uint8Array(100), new AbortController().signal)).rejects.toThrow("not installed");
});
