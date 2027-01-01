// jade/voice（听写、朗读）和 jade/speech 的服务。识别程序不在测试里跑：用一个 replaces 了 jade/speech 的假插件。

import { afterEach, describe, expect, jest, test } from "bun:test";
import type { Block, Message } from "uncarved";
import { ALIKE, alike, type Clip, echoes, fromPcm16, Heard, langOf, Leak, LEAKS, nods, pcm16, pickVoice, pieces, speakable, toBase64 } from "../plugins/voice/audio.ts";
import type { WebAPI, WebContext } from "@uncarved/jade-api/web";
import voiceWeb from "../plugins/voice/client.ts";
import { lastReply } from "../plugins/voice/index.ts";
import { Sentences } from "../plugins/voice/sentences.ts";
import { installNatural, naturalInstalled, NaturalVoice, VOICE_FILES } from "../plugins/voice/natural.ts";
import type { Voice, VoiceEvent } from "../plugins/voice/types.ts";
import { filesFor } from "../plugins/speech/files.ts";
import speechPlugin from "../plugins/speech/index.ts";
import { listen } from "../plugins/speech/recognize.ts";
import type { SpeechService } from "../plugins/speech/types.ts";
import { dropLeftovers } from "../plugins/speech/install.ts";
import { copyFile, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { joinTexts, plain, sentences } from "../plugins/speech/text.ts";
import { bpeVocab, WORDS } from "../plugins/speech/words.ts";
import { cleanup, MODEL, say, scriptedHost, use, userText } from "./scripted-ui.ts";

const g = globalThis as { __voice?: Voice; __heard?: string; __pcm?: number; __closed?: number; __call?: { pause?: number; said(text: string, start?: number, end?: number): void; text(text: string, start?: number): void } };
afterEach(async () => {
  await cleanup();
  delete g.__voice;
  delete g.__heard;
  delete g.__pcm;
  delete g.__closed;
  delete g.__call;
});

const FILES = {
  "plugins/ears/plugin.json": JSON.stringify({ id: "test/ears", version: "1.0.0", api: "^2", entry: "index.mjs", provides: ["speech@1"], replaces: ["jade/speech"] }),
  "plugins/ears/index.mjs": `export default { process(ctx) { ctx.provide("speech@1", {
    state: () => ({ supported: true, installed: true, downloadMB: 7, dir: "x" }),
    install: async (signal, say) => say("half", 50),
    transcribe: async () => ({ speech: [] }),
    listen: (rate, onText, pause, onSaid) => {
      let n = 0;
      if (onSaid) globalThis.__call = { pause, said: onSaid, text: onText };
      return { write: (pcm) => { n += pcm.byteLength; onText?.("heard " + n); }, finish: async () => { globalThis.__pcm = n; return globalThis.__heard ?? ""; }, close: () => void (globalThis.__closed = (globalThis.__closed ?? 0) + 1) };
    },
  }); } };`,
  // 拿到 voice@1 的句柄（经过膜）
  "plugins/probe/plugin.json": JSON.stringify({ id: "test/probe", version: "1.0.0", api: "^2", entry: "index.mjs", requires: ["voice@1"] }),
  "plugins/probe/index.mjs": `export default { process(ctx) { globalThis.__voice = ctx.require("voice@1"); } };`,
};
/** 像说话的声音：每 0.1 秒换一组音高和响度。seed 不同就是不同的话 */
function babble(seconds: number, seed: number, rate: number): Float32Array {
  const rnd = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;
  const parts = Array.from({ length: Math.ceil(seconds * 10) }, () => ({ loud: rnd() < 0.2 ? 0 : 0.03 + rnd() * 0.1, tones: [250 + rnd() * 500, 800 + rnd() * 1000, 2000 + rnd() * 1300] }));
  return Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => {
    const p = parts[Math.floor((i / rate) * 10)]!;
    return p.loud * p.tones.reduce((sum, f) => sum + Math.sin((2 * Math.PI * f * i) / rate), 0);
  });
}
const PCM = Buffer.alloc(3200).toString("base64");
/** 录两段，说完 */
async function dictate(session: string | null) {
  const id = await g.__voice!.listen(48_000);
  await g.__voice!.hear(id, PCM);
  await g.__voice!.hear(id, PCM);
  return g.__voice!.finish(id, session);
}

describe("jade/voice", () => {
  test("what was said goes into the message box of the session it was recorded in, and is not sent", async () => {
    const { host, shared } = await scriptedHost({ files: FILES });
    const s = await host.sessions.open();
    g.__heard = " 打开记事本。 ";
    expect(await dictate(s.id)).toEqual({ text: "打开记事本。", inserted: true });
    expect(g.__pcm).toBe(6400);
    expect(shared.inserts).toEqual(["打开记事本。"]);
    expect(shared.requests).toHaveLength(0);
    // 英文接在字后面隔一个空格，中文不用
    shared.typed = "open";
    g.__heard = "the page";
    await dictate(s.id);
    g.__heard = "设置";
    await dictate(s.id);
    expect(shared.inserts.slice(1)).toEqual([" the page", "设置"]);
  });

  test("while recording, each piece of sound gives back the words heard so far", async () => {
    await scriptedHost({ files: FILES });
    const v = g.__voice!;
    const [a, b] = [await v.listen(16_000), await v.listen(16_000)];
    expect([await v.hear(a, PCM), await v.hear(a, PCM), await v.hear(b, PCM)]).toEqual(["heard 3200", "heard 6400", "heard 3200"]);
  });

  test("before a session is open the words are only given back, for the page to put in its box", async () => {
    const { shared } = await scriptedHost({ files: FILES });
    g.__heard = "hello";
    expect(await dictate(null)).toEqual({ text: "hello", inserted: false });
    expect(shared.inserts).toEqual([]);
  });

  test("nothing heard, or a session that is not open: nothing is put anywhere", async () => {
    const { host, shared } = await scriptedHost({ files: FILES });
    const s = await host.sessions.open();
    expect(await dictate(s.id)).toEqual({ text: "", inserted: false });
    g.__heard = "hello";
    expect(await dictate("another")).toEqual({ text: "hello", inserted: false });
    expect(shared.inserts).toEqual([]);
  });

  test("a recording that is dropped, or goes on too long, is closed and cannot be finished", async () => {
    await scriptedHost({ files: FILES });
    const v = g.__voice!;
    const a = await v.listen(16_000);
    await v.cancel(a);
    expect(g.__closed).toBe(1);
    await expect((async () => v.finish(a, null))()).rejects.toThrow("over");
    const b = await v.listen(8_000);
    await expect((async () => v.hear(b, "A".repeat(16_000_000)))()).rejects.toThrow("longer than");
    expect(g.__closed).toBe(2);
    await expect((async () => v.hear(b, PCM))()).rejects.toThrow("over");
  });

  test("a recording waits minutes for its first sound (the microphone prompt), then only 30 s for the next one", async () => {
    await scriptedHost({ files: FILES });
    const v = g.__voice!;
    g.__heard = "hello";
    jest.useFakeTimers();
    try {
      const a = v.listen(16_000) as unknown as string;
      jest.advanceTimersByTime(120_000);
      v.hear(a, PCM);
      jest.advanceTimersByTime(29_000);
      v.hear(a, PCM);
      jest.advanceTimersByTime(29_000);
      expect(g.__closed).toBeUndefined();
      jest.advanceTimersByTime(2_000);
      expect(g.__closed).toBe(1);
      // 一直没有声音的也不会永远留着
      v.listen(16_000);
      jest.advanceTimersByTime(301_000);
      expect(g.__closed).toBe(2);
    } finally {
      jest.useRealTimers();
    }
  });

  test("only a few recordings go on at once", async () => {
    await scriptedHost({ files: FILES });
    const v = g.__voice!;
    const ids = await Promise.all([1, 2, 3, 4].map(() => v.listen(16_000)));
    await expect((async () => v.listen(16_000))()).rejects.toThrow("too many recordings");
    await v.cancel(ids[0]!);
    await v.listen(16_000);
  });

  test("the last words of a finished turn are given out to be read; a new message and the install progress too", async () => {
    const { host, shared, send } = await scriptedHost({ files: FILES });
    const s = await host.sessions.open();
    const events: VoiceEvent[] = [];
    const off = g.__voice!.subscribe((e) => void events.push(e));
    shared.script.push(use("u1", "nothing", {}), say("All **done**."));
    await send(s, "go");
    await g.__voice!.install();
    expect(events).toEqual([{ kind: "input", session: s.id }, { kind: "reply", session: s.id, text: "All **done**." }, { kind: "install", percent: 50 }]);
    off();
    await g.__voice!.install();
    expect(events).toHaveLength(3);
  });

  test("in a call each sentence said is given out, the reply comes sentence by sentence, and the model knows only while it lasts", async () => {
    const { host, shared, send } = await scriptedHost({ files: FILES });
    const s = await host.sessions.open();
    const v = g.__voice!;
    const events: VoiceEvent[] = [];
    v.subscribe((e) => void events.push(e));
    await expect((async () => v.call(16_000, "another"))()).rejects.toThrow("not open");
    const id = await v.call(16_000, s.id);
    expect(g.__call!.pause).toBe(1);
    g.__call!.text("改一下");
    expect(await v.hear(id, PCM)).toBe("heard 3200");
    g.__call!.said(" 改一下登录。 ");
    // 想词的声音、什么都没有的不算一句
    g.__call!.said("呃。");
    g.__call!.said("");
    expect(events.splice(0)).toEqual([{ kind: "hearing", id }, { kind: "said", id, text: "改一下登录。" }]);
    // 从第几秒开始说的，识别程序知道就带上
    g.__call!.text("再", 2.5);
    g.__call!.text("再看", 2.5);
    g.__call!.said("再看看。", 2.5, 3.5);
    expect(events.splice(0)).toEqual([{ kind: "hearing", id, start: 2.5 }, { kind: "said", id, text: "再看看。", start: 2.5, end: 3.5 }]);

    const system = (n: number) => JSON.stringify(shared.requests[n]!.system);
    shared.script.push(say("好，我看一下。改了 auth.ts。\n```ts\nconst a = 1;\n```\n要提交吗？"));
    await send(s, "改一下登录。");
    expect(system(0)).toContain("voice call");
    expect(events.splice(0).filter((e) => e.kind === "say").map((e) => e.text)).toEqual(["好，我看一下。", "改了 auth.ts。", "要提交吗？"]);

    // 另一个窗口接过去：先前的那次挂断
    const other = await v.call(16_000, s.id);
    await expect((async () => v.hear(id, PCM))()).rejects.toThrow("over");
    await v.cancel(other);
    shared.script.push(say("Done. Bye."));
    await send(s, "go");
    expect(system(1)).not.toContain("voice call");
    expect(events.some((e) => e.kind === "say")).toBe(false);
  });

  test("closing the session ends the call in it", async () => {
    const { host } = await scriptedHost({ files: FILES });
    const s = await host.sessions.open();
    const v = g.__voice!;
    const id = await v.call(16_000, s.id);
    await v.hear(id, PCM);
    await host.sessions.open();
    await expect((async () => v.hear(id, PCM))()).rejects.toThrow("over");
    // 挂断的识别进程是说完，不是杀掉
    expect([g.__pcm, g.__closed]).toEqual([3200, undefined]);
  });

  test("what is left of a reply is not read once the user has said something else; the next reply is", async () => {
    const { host, shared, send } = await scriptedHost({ files: FILES });
    const s = await host.sessions.open();
    const events: VoiceEvent[] = [];
    g.__voice!.subscribe((e) => void events.push(e));
    await g.__voice!.call(16_000, s.id);
    let cut: Promise<unknown> | undefined;
    const received = () => events.filter((e) => e.kind === "input").length;
    // 第一条回复写到一半时插话
    const stream = async (give: (text: string) => void) => {
      give("One. Two");
      cut = s.send({ kind: "message", content: userText("wait") }, { join: true });
      while (received() < 2) await Bun.sleep(5);
      give(". Three. ");
    };
    shared.script.push({ ...say("One. Two. Three. "), stream }, say("Four."));
    await send(s, "go");
    await cut;
    await s.idle();
    expect(events.flatMap((e) => (e.kind === "say" ? [e.text] : []))).toEqual(["One.", "Four."]);
  });

  test("in a call, what the user says ends the reply being written; a note from a plugin, or typing without a call, does not", async () => {
    const { host, shared, send } = await scriptedHost({ files: FILES });
    const s = await host.sessions.open();
    /** 写到一半来一条消息，然后写完 */
    const during = (content: Block[]) => async (give: (text: string) => void) => {
      give("One. Two");
      await s.send({ kind: "message", content }, { join: true });
      await Bun.sleep(20);
      give(" and three.");
    };
    const texts = () => s.state.messages.flatMap((m) => m.content.flatMap((b) => (m.role === "assistant" && b.kind === "text" ? [b.text] : [])));
    shared.script.push({ ...say("One. Two and three."), stream: during(userText("typed")) }, say("A."));
    await send(s, "go");
    expect(texts()).toEqual(["One. Two and three.", "A."]);

    await g.__voice!.call(16_000, s.id);
    const note: Block[] = [{ kind: "text", text: "a command ended", origin: { by: "plugin", id: "jade/shell" }, trust: "trusted" }];
    shared.script.push({ ...say("One. Two and three."), stream: during(note) }, say("B."));
    await send(s, "go");
    expect(texts().slice(2)).toEqual(["One. Two and three.", "B."]);
    shared.script.push({ ...say("One. Two and three."), stream: during(userText("said")) }, say("C."));
    await send(s, "go");
    expect(texts().slice(4)).toEqual(["One. Two", "C."]);
  });

  test("Sentences: cut as they are written, code and tables handled whole", () => {
    const run = (text: string, size: number) => {
      const it = new Sentences();
      const out: string[] = [];
      for (let i = 0; i < text.length; i += size) out.push(...it.push(text.slice(i, i + size)));
      return [...out, ...it.end()];
    };
    const text = "Version 3.5 is out. See auth.ts!  Fine?\n\n1. 第一步。然后呢……\n- **好**的，“走吧。”再说\n```js\nfoo. bar\n```\n| a. b | c |\n---\n`x` 可以。最后一句";
    const want = ["Version 3.5 is out.", "See auth.ts!", "Fine?", "1. 第一步。", "然后呢…", "- **好**的，“走吧。", "再说", "| a. b | c |", "`x` 可以。", "最后一句"];
    for (const size of [1, 3, 1000]) expect(run(text, size)).toEqual(want);
    // 第一句写完马上给，不等这一行写完
    const it = new Sentences();
    expect([it.push("好，我看"), it.push("一下。先"), it.end()]).toEqual([[], ["好，我看一下。"], ["先"]]);
  });

  test("without jade/speech there is no voice input, and jade works as before", async () => {
    const { "plugins/ears/plugin.json": _, "plugins/ears/index.mjs": __, ...rest } = FILES;
    const { host, shared, send } = await scriptedHost({ files: { ...rest, "plugins.json": JSON.stringify({ disabled: ["jade/speech"] }) } });
    const s = await host.sessions.open();
    expect(g.__voice!.state()).toEqual({ supported: false, installed: false, downloadMB: 0, hold: true, interrupt: true, natural: { installed: false, downloadMB: 11 } });
    await expect(dictate(s.id)).rejects.toThrow("jade/speech");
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

/** 只有 jade/voice 用的两个插槽：输入框和标题栏，画法一样 */
const slots = (mount: (slot: never) => void) => ({ composer: mount, toolbar: mount }) as unknown as WebAPI;

/** 够录音那一行用的假页面：元素记着孩子、事件和属性 */
interface Fake {
  tag: string;
  style: Record<string, string>;
  kids: Fake[];
  attrs: Record<string, string>;
  on: Record<string, (e: unknown) => void>;
  textContent: string;
  [k: string]: unknown;
}
function fakeElement(tag = "div"): Fake {
  const el: Fake = {
    tag, style: {}, kids: [], attrs: {}, on: {}, textContent: "",
    append: (...k: Fake[]) => void el.kids.push(...k),
    replaceChildren: (...k: Fake[]) => void (el.kids = k),
    setAttribute: (k: string, v: string) => void (el.attrs[k] = v),
    addEventListener: (k: string, fn: (e: unknown) => void) => void (el.on[k] = fn),
  };
  return el;
}

describe("the browser half", () => {
  test("while recording a row shows the level, the words so far and when nothing is heard; Esc cancels only the recording", async () => {
    const keys = new Set<(e: unknown) => void>();
    let port: { onmessage?: (e: { data: Float32Array | null }) => void; postMessage(): void } | undefined;
    let level = 0;
    const node = { connect() {} };
    const fakes: Record<string, unknown> = {
      document: { createElement: fakeElement, createElementNS: (_: string, tag: string) => fakeElement(tag), addEventListener: (_: string, fn: (e: unknown) => void) => void keys.add(fn), removeEventListener: (_: string, fn: (e: unknown) => void) => void keys.delete(fn) },
      navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {}, addEventListener() {} }], getAudioTracks: () => [{ label: "USB Mic" }] }) } },
      AudioWorkletNode: class {
        port = (port = { postMessage: () => port!.onmessage!({ data: null }) });
      },
      AudioContext: class {
        sampleRate = 48_000;
        state = "running";
        audioWorklet = { addModule: async () => {} };
        resume = async () => {};
        close = async () => {};
        createMediaStreamSource = () => node;
        createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (x: Float32Array) => void x.fill(level) });
      },
    };
    const before = Object.keys(fakes).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    for (const [k, value] of Object.entries(fakes)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    const offs: (() => void)[] = [];
    jest.useFakeTimers();
    const settle = async () => {
      for (let i = 0; i < 30; i++) await Promise.resolve();
    };
    try {
      let key: ((e: "down" | "up" | "cancel") => void) | undefined;
      const calls: string[] = [];
      const notes: (string | undefined)[] = [];
      let words = "";
      const ctx = {
        locale: "en", session: "s", cwd: "/w",
        call: async (_service: string, method: string) => {
          if (method === "state") return { supported: true, installed: true, downloadMB: 0, hold: true };
          calls.push(method);
          return method === "hear" ? words : method === "finish" ? { text: words, inserted: true } : "1";
        },
        on: () => () => {}, onHoldKey: (_: string, fn: typeof key) => ((key = fn), () => {}),
        subscribe: () => () => {}, send: async () => {}, icon: (name: string) => fakeElement(name), toast() {}, screenNote: (t: string | undefined) => void notes.push(t),
      } as unknown as WebContext;
      const roots: Record<string, Fake> = {};
      voiceWeb(slots((slot: { id: string; render(root: unknown, ctx: WebContext): () => void }) => {
        if (slot.id !== "read") offs.push(slot.render((roots[slot.id] = fakeElement()), ctx));
      }));
      await settle();
      const row = () => roots.capture!.kids[0]!;
      const text = () => row().kids[1]!.textContent;
      const mic = roots.dictate!.kids.at(-1)!.kids[0]!;
      const sound = async (v: number) => {
        port!.onmessage!({ data: new Float32Array(100).fill(v) });
        await settle();
      };
      expect(roots.capture!.kids).toEqual([]);
      mic.on.click!({});
      expect(text()).toBe("Turning on the microphone…");
      await settle();
      expect(text()).toContain("speak now");
      // 静音的麦克风：说出来是哪个；有了声音就不说了
      await sound(0);
      jest.advanceTimersByTime(2_600);
      expect(text()).toContain("No sound yet from “USB Mic”");
      level = 0.1;
      await sound(0.3);
      expect(text()).toContain("speak now");
      jest.advanceTimersByTime(100);
      const heights = row().kids[0]!.kids.map((b) => b.style.height);
      expect([heights[0], heights.at(-1)]).toEqual(["2px", "13px"]);
      expect(row().kids[2]!.textContent).toBe("0:02");
      words = "open the";
      await sound(0.3);
      expect(text()).toBe("open the");

      // Esc：只取消录音，不传到输入框（那里的 Esc 会停下 jade）
      const swallowed: string[] = [];
      for (const fn of [...keys]) fn({ key: "Escape", preventDefault: () => swallowed.push("default"), stopPropagation: () => swallowed.push("propagation") });
      await settle();
      expect(swallowed).toEqual(["default", "propagation"]);
      expect([calls.at(-1), roots.capture!.kids.length, keys.size]).toEqual(["cancel", 0, 0]);

      // 完成按钮：和再点一次麦克风一样
      mic.on.click!({});
      await settle();
      await sound(0.3);
      jest.advanceTimersByTime(1_000);
      for (let i = 0; i < 200; i++) await sound(0.3);
      row().kids[4]!.on.click!({});
      expect(text()).toBe("open the");
      await settle();
      expect([calls.at(-1), roots.capture!.kids.length]).toEqual(["finish", 0]);

      // 按住说话：屏幕底部也写着听到的字，没有按钮
      key!("down");
      await settle();
      words = "stop it";
      await sound(0.3);
      expect(notes.at(-1)).toBe("stop it  · let go to send");
      expect([row().kids[3]!.style.display, row().kids[4]!.style.display]).toEqual(["none", "none"]);
      key!("cancel");
      expect([notes.at(-1), roots.capture!.kids.length]).toEqual([undefined, 0]);
    } finally {
      jest.useRealTimers();
      for (const off of offs) off();
      for (const [k, d] of before) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    }
  });

  test("a call sends what is said, reads the reply as it comes, does not hear itself, and can be cut in on", async () => {
    let port: { onmessage?: (e: { data: Float32Array | null }) => void; postMessage(): void } | undefined;
    const keys = new Set<(e: unknown) => void>();
    const node = { connect() {} };
    const spoken: string[] = [];
    let hushed = 0;
    const synth = { speaking: false, pending: false, cancel: () => ((synth.speaking = false), void hushed++), getVoices: () => [{ lang: "en-US", localService: true, default: true }], speak: (u: { text: string }) => ((synth.speaking = true), void spoken.push(u.text)) };
    const fakes: Record<string, unknown> = {
      document: { createElement: fakeElement, createElementNS: (_: string, tag: string) => fakeElement(tag), addEventListener: (_: string, fn: (e: unknown) => void) => void keys.add(fn), removeEventListener: (_: string, fn: (e: unknown) => void) => void keys.delete(fn) },
      navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {}, addEventListener() {} }], getAudioTracks: () => [{ label: "Mic" }] }) } },
      AudioWorkletNode: class {
        port = (port = { postMessage() {} });
      },
      AudioContext: class {
        sampleRate = 16_000;
        state = "running";
        audioWorklet = { addModule: async () => {} };
        resume = async () => {};
        close = async () => {};
        createMediaStreamSource = () => node;
        createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData() {} });
      },
      speechSynthesis: synth,
      SpeechSynthesisUtterance: class {
        text: string;
        constructor(text: string) {
          this.text = text;
        }
      },
    };
    const before = Object.keys(fakes).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    for (const [k, value] of Object.entries(fakes)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    const offs: (() => void)[] = [];
    jest.useFakeTimers();
    const settle = async () => {
      for (let i = 0; i < 30; i++) await Promise.resolve();
    };
    try {
      const calls: string[] = [];
      const sent: string[] = [];
      const toasts: string[] = [];
      const changed: (() => void)[] = [];
      let event: ((e: VoiceEvent) => void) | undefined;
      let words = "";
      let heard = "";
      const ctx = {
        locale: "en", session: "s", cwd: "/call",
        call: async (_service: string, method: string, args: string[]) => {
          if (method === "state") return { supported: true, installed: true, downloadMB: 0, hold: false };
          calls.push(method);
          if (method === "hear") heard = args[1]!;
          return method === "hear" ? words : "7";
        },
        on: (_: string, fn: typeof event) => ((event = fn), () => {}),
        subscribe: (fn: () => void) => (changed.push(fn), () => {}), send: async (t: string) => void sent.push(t), icon: (name: string) => fakeElement(name), toast: (t: string) => void toasts.push(t),
      } as unknown as WebContext;
      const roots: Record<string, Fake> = {};
      voiceWeb(slots((slot: { id: string; render(root: unknown, ctx: WebContext): () => void }) => {
        if (slot.id === "read") return;
        const keep = event;
        offs.push(slot.render((roots[slot.id] = fakeElement()), ctx));
        if (slot.id !== "call") event = keep;
      }));
      await settle();
      const phone = roots.call!.kids.at(-1)!.kids[0]!;
      const row = () => roots.capture!.kids[0]!;
      const text = () => row().kids[1]!.textContent;
      const sound = async () => {
        port!.onmessage!({ data: new Float32Array(4).fill(0.5) });
        await settle();
      };
      const quiet = toBase64(new Uint8Array(8));
      phone.on.click!({});
      await settle();
      expect(text()).toContain("In a call");
      await sound();
      expect(heard).not.toBe(quiet);

      // 正在说的时候来的回复先不念；说完了就不作数了
      words = "fix the";
      await sound();
      expect(text()).toBe("fix the");
      event!({ kind: "say", session: "s", text: "Old news." });
      event!({ kind: "said", id: "8", text: "someone else" });
      event!({ kind: "said", id: "7", text: "Fix the login." });
      words = "";
      await sound();
      expect([sent, spoken]).toEqual([["Fix the login."], []]);
      // 听到的不是话：接着念
      words = "uh";
      await sound();
      event!({ kind: "say", session: "s", text: "Sure, **looking**." });
      words = "";
      await sound();
      event!({ kind: "say", session: "other", text: "No." });
      expect(spoken).toEqual(["Sure, looking."]);

      // jade 在说：给的是静音，那一行说可以插话
      await sound();
      expect(heard).toBe(quiet);
      jest.advanceTimersByTime(60);
      expect([text(), row().kids[4]!.style.display]).toEqual([expect.stringContaining("jade is talking"), ""]);
      // 自己停了，回声过去以后才听
      synth.speaking = false;
      await sound();
      expect(heard).toBe(quiet);
      jest.advanceTimersByTime(500);
      await sound();
      expect(heard).not.toBe(quiet);

      // Esc：在说就让它停下、马上听；没在说就留给输入框
      const esc = () => {
        let stopped = false;
        for (const fn of [...keys]) fn({ key: "Escape", preventDefault() {}, stopPropagation: () => void (stopped = true) });
        return stopped;
      };
      expect(esc()).toBe(false);
      event!({ kind: "waiting", session: "s" });
      expect(spoken.at(-1)).toContain("approval");
      await sound();
      hushed = 0;
      expect([esc(), hushed]).toEqual([true, 1]);
      await sound();
      expect(heard).not.toBe(quiet);

      // 通话时麦克风按钮不另录一段；换了会话就挂断
      roots.dictate!.kids.at(-1)!.kids[0]!.on.click!({});
      await settle();
      expect(calls).not.toContain("listen");
      (ctx as unknown as { session: string }).session = "t";
      changed.forEach((fn) => fn());
      await settle();
      expect([calls.at(-1), roots.capture!.kids.length, toasts.length]).toEqual(["cancel", 0, 1]);
    } finally {
      jest.useRealTimers();
      for (const off of offs) off();
      for (const [k, d] of before) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    }
  });

  test("in a call with the natural voice, speaking up stops jade; its echo and a nod do not, and after a noise it goes on", async () => {
    let port: { onmessage?: (e: { data: Float32Array | null }) => void; postMessage(): void } | undefined;
    const node = { connect() {} };
    const playing = new Set<{ onended: (() => void) | null }>();
    // 播放用的那个留在模块里：用完标成关了，下一个测试会另开
    const audios: { state: string }[] = [];
    const track = { stop() {}, addEventListener() {}, label: "Mic", getSettings: () => ({ echoCancellation: true }) };
    /** 没做回声消除的那一路 */
    const bare = { stop() {}, addEventListener() {}, label: "Mic", getSettings: () => ({ echoCancellation: false }) };
    const ports: NonNullable<typeof port>[] = [];
    const fakes: Record<string, unknown> = {
      document: { createElement: fakeElement, createElementNS: (_: string, tag: string) => fakeElement(tag), addEventListener() {}, removeEventListener() {} },
      navigator: {
        userAgentData: {},
        mediaDevices: {
          getUserMedia: async (o: { audio: { echoCancellation: boolean } }) => {
            const t = o.audio.echoCancellation ? track : bare;
            return { getTracks: () => [t], getAudioTracks: () => [t] };
          },
        },
      },
      AudioWorkletNode: class {
        port = { postMessage() {} };
        constructor() {
          ports.push(this.port);
          port ??= this.port;
        }
      },
      AudioContext: class {
        sampleRate = 16_000;
        state = "running";
        currentTime = 0;
        constructor() {
          audios.push(this);
        }
        audioWorklet = { addModule: async () => {} };
        resume = async () => {};
        close = async () => {};
        createMediaStreamSource = () => node;
        createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData() {} });
        createBuffer = (_: number, n: number, rate: number) => ({ duration: n / rate, copyToChannel() {} });
        createBufferSource = () => {
          const it = { connect() {}, start: () => void playing.add(it), stop: () => void playing.delete(it), onended: null as (() => void) | null };
          return it;
        };
      },
    };
    const before = Object.keys(fakes).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    for (const [k, value] of Object.entries(fakes)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    const offs: (() => void)[] = [];
    jest.useFakeTimers();
    const settle = async () => {
      for (let i = 0; i < 60; i++) await Promise.resolve();
    };
    try {
      const made: string[] = [];
      const sent: string[] = [];
      let event: ((e: VoiceEvent) => void) | undefined;
      let words = "";
      let given = 0;
      let heard = "";
      const ctx = {
        locale: "en", session: "s", cwd: "/cut",
        call: async (_service: string, method: string, args: string[]) => {
          if (method === "state") return { supported: true, installed: true, downloadMB: 0, hold: false, interrupt: true, natural: { installed: true, downloadMB: 11 } };
          if (method === "speak") return made.push(args[0]!), toBase64(pcm16([babble(1, 5, 24_000)]));
          if (method === "hear") given += atob((heard = args[1]!)).length / 2;
          return method === "hear" ? words : "7";
        },
        on: (_: string, fn: typeof event) => ((event = fn), () => {}),
        subscribe: () => () => {}, send: async (t: string) => void sent.push(t), icon: (name: string) => fakeElement(name), toast() {},
      } as unknown as WebContext;
      const roots: Record<string, Fake> = {};
      let mount: ((ctx: WebContext) => () => void) | undefined;
      voiceWeb(slots((slot: { id: string; render(root: unknown, ctx: WebContext): () => void }) => {
        if (slot.id === "read") return;
        if (slot.id === "call") return void (mount = (c) => slot.render((roots.call = fakeElement()), c));
        const keep = event;
        offs.push(slot.render((roots[slot.id] = fakeElement()), ctx));
        event = keep;
      }));
      let unmount = mount!(ctx);
      await settle();
      (roots.call!.kids.at(-1)!.kids[0]!).on.click!({});
      await settle();
      const text = () => roots.capture!.kids[0]!.kids[1]!.textContent;
      const hear = async (t: string, data = new Float32Array(4).fill(0.5)) => {
        words = t;
        port!.onmessage!({ data });
        await settle();
      };
      const reply = async (t: string) => {
        event!({ kind: "say", session: "s", text: t });
        await settle();
      };
      await hear("");
      await reply("问题在登录的代码里面。");
      await reply("我来改一下。");
      expect([made.splice(0).length, playing.size]).toEqual([2, 2]);
      jest.advanceTimersByTime(60);
      expect(text()).toContain("Just speak");

      // 边说边听；它自己的回声（有错字）不算，附和也不算
      await hear("问题在登陆的代码里面");
      expect(heard).not.toBe(toBase64(new Uint8Array(8)));
      event!({ kind: "said", id: "7", text: "问题在登陆的代码里面。" });
      await hear("");
      await hear("嗯");
      event!({ kind: "said", id: "7", text: "嗯。" });
      await hear("");
      expect([playing.size, sent]).toEqual([2, []]);

      // 开口就停；没说成一句话（杂音）时从断的那句接着念
      await hear("听");
      expect([playing.size, text()]).toEqual([0, "听"]);
      await hear("");
      expect([made.splice(0), playing.size]).toEqual([["问题在登录的代码里面。", "我来改一下。"], 2]);

      // 真的插话：发出去，断的不再念
      await hear("先别改");
      expect(playing.size).toBe(0);
      event!({ kind: "said", id: "7", text: "先别改登录。" });
      await hear("");
      expect([sent.splice(0), made, playing.size]).toEqual([["先别改登录。"], [], 0]);

      // jade 说完以后，照着它的话回答不是回声
      await reply("要提交吗？");
      for (const it of [...playing]) (playing.delete(it), it.onended?.());
      await hear("");
      jest.advanceTimersByTime(1_000);
      await hear("要提交");
      expect(text()).toBe("要提交");
      event!({ kind: "said", id: "7", text: "要提交。" });
      expect(sent).toEqual(["要提交。"]);

      // 戴着耳机：jade 出声时没做回声消除的那一路也安静，改听它；听出了 jade 自己的话（耳机摘了）就换回来
      const both = async (cleaned: number, plain: number, t = "") => {
        words = t;
        ports[1]!.onmessage!({ data: new Float32Array(4).fill(plain) } as never);
        port!.onmessage!({ data: new Float32Array(4).fill(cleaned) });
        await settle();
      };
      const is = (v: number) => heard === toBase64(pcm16([new Float32Array(4).fill(v)]));
      await both(0.25, 0);
      expect(is(0.25)).toBe(true);
      await reply("我去看一下支付的文件。");
      for (let i = 0; i < 7; i++) await both(0.25, 0);
      await both(0.25, 0.5);
      expect(is(0.5)).toBe(true);
      await both(0.25, 0.5, "看一下支付的文件");
      await both(0.25, 0.5);
      expect([is(0.25), playing.size]).toEqual([true, 1]);
      event!({ kind: "input", session: "s" });

      // 识别程序说了从第几秒开始：字全听错了，声音一样也认得出是回声；说完得再快、没出过字也一样
      sent.length = 0;
      for (const [seed, start, own] of [[5, 0, true], [99, 0, false], [5, 0.3, true]] as const) {
        await reply("我去看一下支付的文件。");
        // 前面给过的声音有多少秒
        const before = given / 16_000;
        const sound = babble(1, seed, 16_000).map((v) => v * 0.1);
        for (let i = 0; i < sound.length; i += 1600) {
          jest.advanceTimersByTime(100);
          await hear("", sound.slice(i, i + 1600));
        }
        event!({ kind: "hearing", id: "7", start: before + start });
        if (!start) await hear("干嘛");
        expect(playing.size).toBe(own ? 1 : 0);
        event!({ kind: "said", id: "7", text: "干嘛。", start: before + start, end: before + 1 });
        expect(sent.splice(0)).toEqual(own ? [] : ["干嘛。"]);
        await hear("");
        event!({ kind: "input", session: "s" });
      }

      // 界面把按钮拆了重建（新会话发出第一句话）：通话接着，事件给新的
      unmount();
      unmount = mount!({ ...ctx } as WebContext);
      jest.advanceTimersByTime(1_000);
      await hear("");
      event!({ kind: "said", id: "7", text: "还在。" });
      expect([sent.at(-1), roots.capture!.kids.length]).toEqual(["还在。", 1]);

      // 浏览器没有去掉回声：说着时不听，要点一下
      const phone = roots.call!.kids.at(-1)!.kids[0]!;
      phone.on.click!({});
      track.getSettings = () => ({ echoCancellation: false });
      port = undefined;
      phone.on.click!({});
      await settle();
      await hear("");
      await reply("好了。");
      await hear("");
      jest.advanceTimersByTime(60);
      expect([heard, text()]).toEqual([toBase64(new Uint8Array(8)), expect.stringContaining("press Esc")]);
      // 拆了没有人接：挂断
      unmount();
      jest.advanceTimersByTime(1_000);
      expect(roots.capture!.kids).toEqual([]);
    } finally {
      jest.useRealTimers();
      for (const off of offs) off();
      for (const a of audios) a.state = "closed";
      for (const [k, d] of before) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    }
  });

  test("while the microphone is on no reply is read aloud; a recording stays with the folder it was started in and ends when that changes", async () => {
    const clicks: (() => void)[] = [];
    const element = () => ({ style: {}, classList: { add() {} }, append() {}, replaceChildren() {}, setAttribute() {}, addEventListener: (_: string, fn: () => void) => void clicks.push(fn) });
    const spoken: string[] = [];
    const fakes: Record<string, unknown> = {
      document: { createElement: element, createElementNS: element, addEventListener() {}, removeEventListener() {} },
      // 一直等着用户回答能不能用麦克风
      navigator: { mediaDevices: { getUserMedia: () => new Promise(() => {}) } },
      AudioWorkletNode: class {},
      AudioContext: class {
        sampleRate = 48_000;
        state = "running";
        close = async () => {};
      },
      localStorage: { getItem: () => "1", setItem() {} },
      speechSynthesis: { cancel() {}, getVoices: () => [{ lang: "en-US", localService: true, default: true }], speak: (u: { text: string }) => void spoken.push(u.text) },
      SpeechSynthesisUtterance: class {
        text: string;
        constructor(text: string) {
          this.text = text;
        }
      },
    };
    const before = Object.keys(fakes).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    for (const [k, value] of Object.entries(fakes)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    const offs: (() => void)[] = [];
    try {
      let key: ((e: "down" | "up" | "cancel") => void) | undefined;
      const events: ((e: VoiceEvent) => void)[] = [];
      let hold = true;
      const changed: (() => void)[] = [];
      let released = 0;
      const calls: string[] = [];
      const ctx = {
        locale: "en", session: "s" as string | undefined, cwd: "/w", insertDraft() {},
        call: async (_service: string, method: string, _args: unknown, opts?: { cwd?: string }) => {
          if (method === "state") return { supported: true, installed: true, downloadMB: 0, hold };
          calls.push(`${method} ${opts?.cwd}`);
          return "1";
        },
        on: (_service: string, fn: (e: VoiceEvent) => void) => (events.push(fn), () => {}),
        onHoldKey: (_key: string, fn: typeof key) => ((key = fn), () => void released++),
        subscribe: (fn: () => void) => (changed.push(fn), () => {}),
        icon: element, toast() {}, screenNote() {},
      } as unknown as WebContext;
      voiceWeb(slots((slot: { render(root: HTMLElement, ctx: WebContext): () => void }) => void offs.push(slot.render(element() as unknown as HTMLElement, ctx))));
      const micAt = clicks.length - 1;
      await Bun.sleep(1);
      const reply = (text: string) => events.forEach((fn) => fn({ kind: "reply", session: "s", text }));
      reply("one");
      key!("down");
      reply("two");
      key!("up");
      reply("three");
      expect(spoken).toEqual(["one", "three"]);
      await Bun.sleep(1);
      expect(calls.splice(0)).toEqual(["listen /w", "cancel /w"]);

      // 还没开会话时换文件夹：不录了，告诉的是原来那个文件夹的 jade
      const page = ctx as unknown as { session?: string; cwd: string };
      const update = () => changed.forEach((fn) => fn());
      page.session = undefined;
      update();
      const mic = clicks[micAt]!;
      mic();
      // 又点一下、同时按住右 Ctrl：还是只录一段
      mic();
      key!("down");
      page.cwd = "/other";
      update();
      await Bun.sleep(1);
      expect(calls).toEqual(["listen /w", "cancel /w"]);
      // 这个文件夹没开按住说话
      expect(released).toBe(0);
      hold = false;
      update();
      await Bun.sleep(1);
      expect(released).toBe(1);
    } finally {
      for (const off of offs) off();
      for (const [k, d] of before) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    }
  });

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
    // 四个反引号里面的三个不算结束
    expect(speakable("看\n````\n```\nrm\n```\n````\n完")).toEqual(["看", "完"]);
  });

  test("pieces: sentence by sentence, and what is still too long at commas, spaces, or anywhere", () => {
    expect(pieces("找到了。改 auth.ts 的 3.5 版吗？“好。”他说")).toEqual(["找到了。", "改 auth.ts 的 3.5 版吗？", "“好。”他说"]);
    expect(pieces("Done. All 32 tests pass!  Next?")).toEqual(["Done.", "All 32 tests pass!", "Next?"]);
    expect(pieces("一二三，四五六，七八九", 8)).toEqual(["一二三，四五六，", "七八九"]);
    expect(pieces("x".repeat(20), 8).map((t) => t.length)).toEqual([8, 8, 4]);
    expect(pieces("…… 。")).toEqual([]);
  });

  test("Leak: headphones are told from speakers by the sound that had no echo removed", () => {
    const block = (v: number) => new Float32Array(10).fill(v);
    const run = (still: number[], talk: number[]) => {
      const it = new Leak();
      for (const v of still) it.add(block(v), false);
      for (const v of talk) it.add(block(v), true);
      return it.none();
    };
    // 用户先说过话：不影响平时有多安静
    const still = [0.0008, 0.0007, 0.1, 0.12, 0.0009, 0.0008, 0.1, 0.0008];
    expect(run(still, Array(6).fill(0.0008))).toBe(true);
    // 音箱；用户也在说；听得还不够久；还不知道平时有多安静
    expect(run(still, Array(6).fill(0.1))).toBe(false);
    expect(run(still, [0.0008, 0.0008, 0.0008, 0.1, 0.0008, 0.0008])).toBe(false);
    expect(run(still, Array(5).fill(0.0008))).toBe(false);
    expect(run([], Array(6).fill(0.0008))).toBe(false);
    // 麦克风的绝对静音
    expect(run([0, 0], Array(6).fill(0))).toBe(true);
  });

  test("alike: jade's own sound is told from someone else's by the sound itself", () => {
    const clip = (samples: Float32Array, at: number, rate: number): Clip => ({ samples, at, rate });
    const played = [clip(babble(3, 5, 24_000), 10_000, 24_000)];
    /** 0.2 秒以后录到，轻得多 */
    const echo = babble(3, 5, 48_000).map((v) => v * 0.05);
    const user = babble(3, 99, 48_000);
    const score = (x: Float32Array, from = 10_200, to = 13_200) => alike([clip(x, 10_200, 48_000)], played, from, to)!;
    expect(score(echo)).toBeGreaterThan(ALIKE);
    // 只漏了一小段
    expect(score(echo, 12_400, 13_200)).toBeGreaterThan(ALIKE);
    expect(score(user)).toBeLessThan(LEAKS);
    // 前面是回声，后面用户开口了
    const cut = echo.slice();
    cut.set(user.subarray(96_000), 96_000);
    expect(score(cut)).toBeLessThan(ALIKE);
    // 没录到声音；那时没有放声音
    expect(score(new Float32Array(144_000))).toBe(0);
    expect(alike([clip(echo, 60_000, 48_000)], played, 60_000, 63_000)).toBeUndefined();
  });

  test("Heard: seconds of the recording become times, and a block that comes late does not move them", () => {
    const it = new Heard(1000);
    it.add(new Float32Array(1000), 5_000);
    it.add(new Float32Array(1000), 6_300);
    it.add(new Float32Array(1000), 7_000);
    expect([it.when(0), it.when(1.5), it.end()]).toEqual([4_000, 5_500, 7_000]);
    expect(it.clips().map((c) => c.at)).toEqual([4_000, 5_000, 6_000]);
    // 只留最近的，时刻不变
    for (let i = 8; i < 40; i++) it.add(new Float32Array(1000), i * 1000);
    expect([it.clips().length < 20, it.when(0), it.end()]).toEqual([true, 4_000, 39_000]);
  });

  test("echoes and nods: what jade just said is told apart from what the user says", () => {
    const spoken = ["我先看一下登录的代码。", "问题在 auth.ts 里面，token 过期以后没有刷新。"];
    // 真的识别从回声里听出来的字
    expect(echoes("我先看一下登录的代", spoken)).toBe(true);
    expect(echoes("问题在 auth t s 里面，token 过期以后没有刷新。", spoken)).toBe(true);
    for (const t of ["停一下，先别改登录，去看支付那个文件。", "登录不用改", "廷姨", "停", "不是这个问题", ""]) expect(echoes(t, spoken)).toBe(false);
    expect([echoes("题", spoken), echoes("停", ["停下来了。"]), echoes("stop", ["I will stop."])]).toEqual([true, false, false]);
    for (const t of ["嗯。", "嗯嗯", "好的，", "对对对", "OK.", "uh-huh", "Yeah, right."]) expect(nods(t)).toBe(true);
    for (const t of ["不对", "好了停", "ok stop", "no", "停", ""]) expect(nods(t)).toBe(false);
  });

  test("sound from the natural voice survives the way to the page", () => {
    expect([...fromPcm16(toBase64(pcm16([new Float32Array([0, 0.5, -1])])))].map((v) => Math.round(v * 100) / 100)).toEqual([0, 0.5, -1]);
  });

  test("only voices of this computer are used", () => {
    const v = (lang: string, localService: boolean, isDefault = false) => ({ lang, localService, default: isDefault });
    const remote = v("zh-CN", false, true);
    expect(pickVoice([remote], "zh")).toBeUndefined();
    expect(pickVoice([remote, v("en-US", true), v("zh-TW", true), v("zh-CN", true)], "zh")).toEqual(v("zh-CN", true));
    // Linux 的 Firefox：本机的 speech-dispatcher 也报 localService: false，普通话是 cmn，变体排在前面
    const d = (name: string, lang: string) => ({ lang, localService: false, default: false, name, voiceURI: `urn:moz-tts:speechd:${encodeURIComponent(name)}?${lang}` });
    const linux = [d("Chinese (Mandarin, latin as English)+Andy", "cmn"), d("Chinese (Mandarin, latin as Pinyin)", "cmn-LATN-PINYIN"), d("Chinese (Mandarin, latin as English)", "cmn"), d("English (Scotland)", "en-GB-SCOTLAND"), d("English (America)+Andy", "en-US"), d("English (America)", "en-US"), d("Japanese+Andy", "ja")];
    expect(["zh", "en", "ja", "ko"].map((l) => pickVoice(linux, l)?.name)).toEqual(["Chinese (Mandarin, latin as English)", "English (America)", "Japanese+Andy", undefined]);
    // 别的联网的声音照样不用
    expect(pickVoice([{ lang: "zh-CN", localService: false, default: true, name: "Online", voiceURI: "Online (Natural)" }], "zh")).toBeUndefined();
    expect([langOf("你好 world"), langOf("こんにちは"), langOf("안녕"), langOf("hi")]).toEqual(["zh", "ja", "ko", "en"]);
  });
});

test("dictated sentences are joined without spaces between Chinese or Japanese", () => {
  expect(joinTexts(["你好。", "打开设置", "", "ok"])).toBe("你好。打开设置，ok");
  expect(joinTexts(["打开记事本", "写一句你好"])).toBe("打开记事本，写一句你好");
  expect(joinTexts(["Hello there.", "Open it."])).toBe("Hello there. Open it.");
  expect(joinTexts(["𠮷", "𠮷野"])).toBe("𠮷，𠮷野");
  expect(joinTexts([])).toBe("");
});

test("half a download left by a jade that died is removed, one that may still be going on is not", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jade-speech-"));
  try {
    for (const d of ["download-old", "download-new", "models"]) await mkdir(path.join(dir, d));
    const old = new Date(Date.now() - 2 * 86_400_000);
    for (const d of ["download-old", "models"]) await utimes(path.join(dir, d), old, old);
    await dropLeftovers(dir);
    expect((await readdir(dir)).sort()).toEqual(["download-new", "models"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** 不经过宿主直接起 jade/speech */
async function speechAt(home: string, signal: AbortSignal): Promise<SpeechService> {
  let service: SpeechService | undefined;
  await speechPlugin.process!({ home, signal, effect: async (f: () => unknown) => void (await f()), provide: (_: string, impl: SpeechService) => void (service = impl) } as never);
  return service!;
}

test.skipIf(!filesFor(process.platform, process.arch))("two waiting for the same download: one giving up leaves it to the other; it stops when nobody waits", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "jade-speech-"));
  const real = globalThis.fetch;
  const signals: AbortSignal[] = [];
  globalThis.fetch = ((_: string, o: { signal: AbortSignal }) => {
    signals.push(o.signal);
    return new Promise((_, reject) => o.signal.addEventListener("abort", () => reject(o.signal.reason), { once: true }));
  }) as unknown as typeof fetch;
  const all = new AbortController();
  try {
    const speech = await speechAt(home, all.signal);
    const [a, b] = [new AbortController(), new AbortController()];
    const outcome = (p: Promise<void>) => p.then(() => "done", (e: unknown) => String(e));
    const first = outcome(speech.install(a.signal, () => {}));
    const second = outcome(speech.install(b.signal, () => {}));
    while (!signals.length) await Bun.sleep(5);
    const n = signals.length;
    a.abort(new Error("first gave up"));
    expect(await first).toContain("first gave up");
    expect(signals.some((s) => s.aborted)).toBe(false);
    expect(speech.state().installing).toBe(0);
    // 后来的也能不等
    b.abort(new Error("second gave up"));
    expect(await second).toContain("second gave up");
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(speech.state().installing).toBeUndefined();
    // 停下来的那次不挡着下一次
    const again = outcome(speech.install(new AbortController().signal, () => {}));
    while (signals.length === n) await Bun.sleep(5);
    all.abort(new Error("bye"));
    expect(await again).toContain("bye");
  } finally {
    all.abort();
    globalThis.fetch = real;
    await Bun.sleep(100);
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

test.skipIf(!filesFor(process.platform, process.arch))("a recognizer kept for the next dictation gathers no listeners", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jade-speech-"));
  const from = path.resolve(import.meta.dir, "../plugins/speech");
  // 识别的子进程换成假的：听写完回一句话，用一个标记文件夹充当装好的程序
  for (const f of ["recognize.ts", "install.ts", "files.ts"]) await copyFile(path.join(from, f), path.join(dir, f));
  await writeFile(path.join(dir, "worker.ts"), `process.on("message", (m) => m.kind === "finish" && process.send({ ok: true, text: String(process.pid) })); process.on("disconnect", () => process.exit(0));`);
  for (const f of filesFor(process.platform, process.arch)!) {
    for (const to of Object.values(f.keep)) {
      await mkdir(path.dirname(path.join(dir, "speech", to)), { recursive: true });
      await writeFile(path.join(dir, "speech", to), "x");
    }
  }
  const warnings: string[] = [];
  const onWarning = (w: Error) => void warnings.push(w.name);
  process.on("warning", onWarning);
  const mod = (await import(path.join(dir, "recognize.ts"))) as typeof import("../plugins/speech/recognize.ts");
  try {
    const pids = new Set<string>();
    for (let i = 0; i < 15; i++) pids.add(await mod.listen(dir, 16_000).finish(new AbortController().signal));
    expect(pids.size).toBe(1);
    await Bun.sleep(20);
    expect(warnings).toEqual([]);
  } finally {
    mod.stopIdle();
    process.off("warning", onWarning);
    await Bun.sleep(200);
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30_000);

test("listen says so when speech recognition is not installed", () => {
  expect(() => listen("no-such-home", 16_000)).toThrow("not installed");
});

test("what is recognized is tidied: spaces around marks, spelled-out abbreviations, tags", () => {
  // X-ASR 的输出就是这样隔开的（实测）
  expect(plain({ text: " 这个 pull request 先别 merge ， 等 C I 跑完再说 。" })).toBe("这个 pull request 先别 merge，等 CI 跑完再说。");
  expect(plain({ text: "这个 A P I 返回的 J S O N 里少了一个 field。" })).toBe("这个 API 返回的 JSON 里少了一个 field。");
  expect(plain({ text: "看到有那种 group, 就是学校组织的" })).toBe("看到有那种 group，就是学校组织的");
  expect(plain({ text: "Yes, I do . It's 3.5" })).toBe("Yes, I do. It's 3.5");
  expect(plain({ text: "<|nospeech|>" })).toBe("");
});

test("a stretch of speech is cut into sentences, each with its own time", () => {
  // 每个汉字的 token 前面都有空格，文字里没有（实测）
  const tokens = [" 你", " 好", " 。", " use", " Node", ".", "js", " 3", ".", "5", " .", " 走", " 吗", " ？"];
  const timestamps = [1, 1.2, 1.3, 3, 3.2, 3.3, 3.4, 3.6, 3.7, 3.8, 3.9, 5, 5.2, 5.3];
  const got = sentences({ text: "你好。 use Node.js 3.5. 走吗？", tokens, timestamps }, 10, 15.5);
  expect(got.map((s) => s.text)).toEqual(["你好。", "use Node.js 3.5.", "走吗？"]);
  expect(got.map((s) => [s.start, s.end].map((n) => Math.round(n * 10) / 10))).toEqual([[10.8, 11.6], [12.8, 14.2], [14.8, 15.5]]);
  // 没有字的时间、对不上文字：整段算一句；没有字：什么都没有
  expect(sentences({ text: "你好", tokens: ["您"], timestamps: [0] }, 1, 2)).toEqual([{ start: 1, end: 2, text: "你好" }]);
  expect(sentences({ text: "你好" }, 1, 2)).toEqual([{ start: 1, end: 2, text: "你好" }]);
  expect(sentences({ text: "。", tokens: ["。"], timestamps: [0] }, 1, 2)).toEqual([]);
});

test("the word list the recognizer leans towards, and its vocabulary read from bpe.model", () => {
  expect(WORDS).toContain("pull request");
  expect(WORDS).toContain("Docker");
  expect(new Set(WORDS).size).toBe(WORDS.length);
  const piece = (text: string, score: number) => {
    const t = Buffer.from(text);
    const f = Buffer.alloc(4);
    f.writeFloatLE(score);
    // 后面的 type（3，varint）用不到
    const body = Buffer.concat([Buffer.from([0x0a, t.length]), t, Buffer.from([0x15]), f, Buffer.from([0x18, 1])]);
    return Buffer.concat([Buffer.from([0x0a, body.length]), body]);
  };
  // 后面跟着别的字段（trainer_spec）
  const model = Buffer.concat([piece("<blk>", 0), piece("\u2581use", -1.5), piece("好", -2), Buffer.from([0x12, 2, 0x08, 1])]);
  expect(bpeVocab(model)).toBe("<blk>\t0\n\u2581use\t-1.5\n好\t-2\n");
  expect(() => bpeVocab(model.subarray(0, 12))).toThrow("bpe.model");
});

test("every system has its program, and the same models", () => {
  for (const [os, lib] of [["win32", "onnxruntime.dll"], ["darwin", "libonnxruntime.dylib"], ["linux", "libonnxruntime.so"]] as const) {
    for (const arch of ["x64", "arm64"]) {
      const files = filesFor(os, arch)!;
      expect(files).toHaveLength(3);
      expect(files[0]!.url).toContain(`sherpa-onnx-${os === "win32" ? "win" : os}-${arch}`);
      expect(Object.keys(files[0]!.keep)).toContain(`package/${lib}`);
    }
  }
  expect(filesFor("linux", "ia32")).toBeUndefined();
});

describe("the natural voice", () => {
  const temp = async () => mkdtemp(path.join(os.tmpdir(), "jade-natural-"));

  test("a download that is not what was expected leaves nothing behind", async () => {
    const home = await temp();
    try {
      const get = (async () => new Response("something else")) as unknown as typeof fetch;
      await expect(installNatural(home, new AbortController().signal, () => {}, get)).rejects.toThrow("checksum");
      expect([naturalInstalled(home), await readdir(path.join(home, "voice"))]).toEqual([false, []]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("sentences are spoken by the engine's own script in another process, which has no keys; an error is only that sentence's", async () => {
    const home = await temp();
    const voice = new NaturalVoice(home);
    process.env.JADE_TEST_KEY = "secret";
    try {
      await expect(voice.speak("hi")).rejects.toThrow("not installed");
      const dir = path.join(home, "voice", "spx-tts-mini-4e242046");
      await mkdir(dir, { recursive: true });
      for (const f of VOICE_FILES) await writeFile(path.join(dir, f.to), "x");
      const script = `self.onmessage=async({data:d})=>{if(d.text==="bad")return postMessage({error:"failed"});for(const v of [d.text.length,process.env.JADE_TEST_KEY?1:0,await d.engine.size])postMessage({pcm:Int16Array.of(v)});postMessage({samples:3})}`;
      await writeFile(path.join(dir, "page.html"), `<script>let Se='${script.replaceAll('"', '\\"')}';</script>`);
      const samples = (b: Uint8Array) => [...new Int16Array(Uint8Array.from(b).buffer)];
      const [a, bad, c] = await Promise.allSettled([voice.speak("hello"), voice.speak("bad"), voice.speak("hi")]);
      expect(a.status === "fulfilled" && samples(a.value)).toEqual([5, 0, 1]);
      expect(bad.status === "rejected" && String(bad.reason)).toContain("failed");
      expect(c.status === "fulfilled" && samples(c.value)).toEqual([2, 0, 1]);
      const cut = voice.speak("hello");
      voice.close();
      await expect(cut).rejects.toThrow("stopped");
      // 停了以后还能再起
      expect(samples(await voice.speak("hey"))).toEqual([3, 0, 1]);
      await expect(voice.speak("x".repeat(241))).rejects.toThrow("longer");
    } finally {
      delete process.env.JADE_TEST_KEY;
      voice.close();
      await Bun.sleep(100);
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  test("a sentence waiting behind others is not taken for a stuck engine; one that never comes is", async () => {
    const home = await temp();
    const voice = new NaturalVoice(home);
    try {
      const dir = path.join(home, "voice", "spx-tts-mini-4e242046");
      await mkdir(dir, { recursive: true });
      for (const f of VOICE_FILES) await writeFile(path.join(dir, f.to), "x");
      const script = `self.onmessage=async({data:d})=>{await new Promise(r=>d.text==="stuck"||setTimeout(r,300));postMessage({pcm:Int16Array.of(d.text.length)})}`;
      await writeFile(path.join(dir, "page.html"), `<script>let Se='${script.replaceAll('"', '\\"')}';</script>`);
      jest.useFakeTimers();
      const jobs = ["one", "two", "three", "four"].map((t) => voice.speak(t));
      const all = Promise.allSettled(jobs);
      for (const j of jobs.slice(0, 3)) {
        await j;
        jest.advanceTimersByTime(20_000);
      }
      expect((await all).map((r) => r.status)).toEqual(Array(4).fill("fulfilled"));
      const stuck = voice.speak("stuck");
      jest.advanceTimersByTime(31_000);
      await expect(stuck).rejects.toThrow("too long");
    } finally {
      jest.useRealTimers();
      voice.close();
      await Bun.sleep(100);
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  test("on the page: sentences are played one after another, another language or a failure goes to the system voice, a new message stops it", async () => {
    const spoken: string[] = [];
    const nodes: { at?: number; stopped?: boolean; onended?: (() => void) | null }[] = [];
    const element = () => ({ style: {}, classList: { add() {} }, append() {}, replaceChildren() {}, setAttribute() {}, addEventListener() {} });
    const fakes: Record<string, unknown> = {
      document: { createElement: element, createElementNS: element, addEventListener() {}, removeEventListener() {} },
      navigator: {},
      localStorage: { getItem: () => "1", setItem() {} },
      AudioContext: class {
        currentTime = 0;
        resume = async () => {};
        createBuffer = (_: number, n: number, rate: number) => ({ duration: n / rate, copyToChannel() {} });
        createBufferSource = () => {
          const node: (typeof nodes)[number] & Record<string, unknown> = { connect() {}, start: (at: number) => void Object.assign(node, { at }), stop: () => void Object.assign(node, { stopped: true }) };
          nodes.push(node);
          return node;
        };
      },
      speechSynthesis: { speaking: false, pending: false, cancel() {}, getVoices: () => ["en-US", "ja-JP"].map((lang) => ({ lang, localService: true, default: true })), speak: (u: { text: string }) => void spoken.push(u.text) },
      SpeechSynthesisUtterance: class {
        text: string;
        constructor(text: string) {
          this.text = text;
        }
      },
    };
    const before = Object.keys(fakes).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    for (const [k, value] of Object.entries(fakes)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    const offs: (() => void)[] = [];
    try {
      const made: string[] = [];
      const toasts: string[] = [];
      const events: ((e: VoiceEvent) => void)[] = [];
      const second = toBase64(new Uint8Array(48_000));
      const ctx = {
        locale: "en", session: "s", cwd: "/natural",
        call: async (_: string, method: string, [text]: string[]) => {
          if (method === "state") return { supported: true, installed: true, downloadMB: 0, hold: false, natural: { installed: true, downloadMB: 11 } };
          made.push(text!);
          if (text === "Broken.") throw new Error("no sound");
          return second;
        },
        on: (_: string, fn: (e: VoiceEvent) => void) => (events.push(fn), () => {}),
        subscribe: () => () => {}, icon: element, toast: (t: string) => void toasts.push(t),
      } as unknown as WebContext;
      voiceWeb(slots((slot: { render(root: HTMLElement, ctx: WebContext): () => void }) => void offs.push(slot.render(element() as unknown as HTMLElement, ctx))));
      await Bun.sleep(1);
      const send = (e: VoiceEvent) => events.forEach((fn) => fn(e));
      send({ kind: "reply", session: "s", text: "**One.** Two." });
      await Bun.sleep(5);
      expect([made.splice(0), nodes.map((n) => n.at), spoken]).toEqual([["One.", "Two."], [0, 1], []]);
      // 用户又发了话：放着的停下
      send({ kind: "input", session: "s" });
      expect(nodes.every((n) => n.stopped)).toBe(true);
      nodes.length = 0;
      send({ kind: "reply", session: "s", text: "One. こんにちは。" });
      await Bun.sleep(80);
      // 前一句放完才轮到系统的声音
      expect([made.splice(0), spoken]).toEqual([["One."], []]);
      nodes[0]!.onended!();
      await Bun.sleep(80);
      expect(spoken.splice(0)).toEqual(["こんにちは。"]);
      send({ kind: "reply", session: "s", text: "Broken. Next." });
      await Bun.sleep(5);
      expect([made, spoken, toasts.length]).toEqual([["Broken."], ["Broken.", "Next."], 1]);
    } finally {
      for (const off of offs) off();
      for (const [k, d] of before) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    }
  });
});
