// jade/voice（听写、朗读）和 jade/speech 的服务。识别程序不在测试里跑：用一个 replaces 了 jade/speech 的假插件。

import { afterEach, describe, expect, jest, test } from "bun:test";
import type { Block, Message } from "uncarved";
import { langOf, pcm16, pickVoice, speakable, toBase64 } from "../plugins/voice/audio.ts";
import type { WebAPI, WebContext } from "@uncarved/jade-api/web";
import voiceWeb from "../plugins/voice/client.ts";
import { lastReply } from "../plugins/voice/index.ts";
import type { Voice, VoiceEvent } from "../plugins/voice/types.ts";
import { filesFor } from "../plugins/speech/files.ts";
import { listen } from "../plugins/speech/recognize.ts";
import { dropLeftovers } from "../plugins/speech/install.ts";
import { mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { joinTexts, plain, punctuate, withPauses } from "../plugins/speech/text.ts";
import { cleanup, MODEL, say, scriptedHost, use } from "./scripted-ui.ts";

const g = globalThis as { __voice?: Voice; __heard?: string; __pcm?: number; __closed?: number };
afterEach(async () => {
  await cleanup();
  delete g.__voice;
  delete g.__heard;
  delete g.__pcm;
  delete g.__closed;
});

const FILES = {
  "plugins/ears/plugin.json": JSON.stringify({ id: "test/ears", version: "1.0.0", api: "^2", entry: "index.mjs", provides: ["speech@1"], replaces: ["jade/speech"] }),
  "plugins/ears/index.mjs": `export default { process(ctx) { ctx.provide("speech@1", {
    state: () => ({ supported: true, installed: true, downloadMB: 7, dir: "x" }),
    install: async (signal, say) => say("half", 50),
    transcribe: async () => ({ speech: [], music: false }),
    listen: (rate, onText) => {
      let n = 0;
      return { write: (pcm) => { n += pcm.byteLength; onText?.("heard " + n); }, finish: async () => { globalThis.__pcm = n; return globalThis.__heard ?? ""; }, close: () => void (globalThis.__closed = (globalThis.__closed ?? 0) + 1) };
    },
  }); } };`,
  // 拿到 voice@1 的句柄（经过膜）
  "plugins/probe/plugin.json": JSON.stringify({ id: "test/probe", version: "1.0.0", api: "^2", entry: "index.mjs", requires: ["voice@1"] }),
  "plugins/probe/index.mjs": `export default { process(ctx) { globalThis.__voice = ctx.require("voice@1"); } };`,
};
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

  test("without jade/speech there is no voice input, and jade works as before", async () => {
    const { "plugins/ears/plugin.json": _, "plugins/ears/index.mjs": __, ...rest } = FILES;
    const { host, shared, send } = await scriptedHost({ files: { ...rest, "plugins.json": JSON.stringify({ disabled: ["jade/speech"] }) } });
    const s = await host.sessions.open();
    expect(g.__voice!.state()).toEqual({ supported: false, installed: false, downloadMB: 0, hold: true });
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
      voiceWeb({
        composer: (slot: { id: string; render(root: unknown, ctx: WebContext): () => void }) => {
          if (slot.id !== "read") offs.push(slot.render((roots[slot.id] = fakeElement()), ctx));
        },
      } as unknown as WebAPI);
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
      let event: ((e: VoiceEvent) => void) | undefined;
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
        on: (_service: string, fn: typeof event) => ((event = fn), () => {}),
        onHoldKey: (_key: string, fn: typeof key) => ((key = fn), () => void released++),
        subscribe: (fn: () => void) => (changed.push(fn), () => {}),
        icon: element, toast() {}, screenNote() {},
      } as unknown as WebContext;
      voiceWeb({ composer: (slot: { render(root: HTMLElement, ctx: WebContext): () => void }) => void offs.push(slot.render(element() as unknown as HTMLElement, ctx)) } as unknown as WebAPI);
      const micAt = clicks.length - 1;
      await Bun.sleep(1);
      const reply = (text: string) => event!({ kind: "reply", session: "s", text });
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

test("listen says so when speech recognition is not installed", () => {
  expect(() => listen("no-such-home", 16_000)).toThrow("not installed");
});

test("a pause between Chinese words becomes a comma; an even pace, English and rewritten numbers do not", () => {
  const even = (n: number, step: number) => Array.from({ length: n }, (_, i) => i * step);
  expect(withPauses({ text: "打开记事本写一句你好", tokens: [..."打开记事本写一句你好"], timestamps: [0.12, 0.36, 0.6, 0.78, 0.96, 1.56, 1.86, 2.04, 2.22, 2.46] })).toBe("打开记事本，写一句你好");
  // 说得慢：每个字都隔 0.6 s，不是停顿
  expect(withPauses({ text: "慢慢说话", tokens: [..."慢慢说话"], timestamps: even(4, 0.6) })).toBe("慢慢说话");
  expect(withPauses({ text: "open it now", tokens: ["open", " it", " now"], timestamps: [0, 0.2, 1.5] })).toBe("open it now");
  expect(withPauses({ text: "等5分钟。好", tokens: [..."等五分钟。好"], timestamps: [0, 0.2, 0.4, 0.6, 0.8, 1.9] })).toBe("等5分钟。好");
  // "一" 写成了 "1"：不能对到后面那个"一"上
  expect(withPauses({ text: "买1个苹果和一个梨", tokens: [..."买一个苹果和一个梨"], timestamps: [0, 0.2, 0.4, 0.6, 0.8, 2, 2.2, 2.4, 2.6] })).toBe("买1个苹果，和一个梨");
  expect(plain({ text: "<|nospeech|>" })).toBe("");
});

test("punctuation: the model's marks, the words as they were, and the pauses it did not mark", () => {
  // 模型改空格、拆数字（实测的输出）
  const model = (out: string) => (given: string) => {
    expect(given).not.toMatch(/[，。？]/);
    return out;
  };
  expect(punctuate("帮我打开 VS Code，然后看看3.5版本过不过", model("帮我打开VS Code，然后看看3 . 5版本过不过？"))).toBe("帮我打开 VS Code，然后看看3.5版本过不过？");
  expect(punctuate("不是这个，点左边那个", model("不是这个点左边那个。"))).toBe("不是这个，点左边那个。");
  expect(punctuate("你好，在吗", model("你好。在吗？"))).toBe("你好。在吗？");
  // 字变了就不用它的
  expect(punctuate("你好，在吗", model("您好。在吗？"))).toBe("你好，在吗");
  const never = () => {
    throw new Error("not for this language");
  };
  expect([punctuate("Open it now.", never), punctuate("今天の天気は", never), punctuate("", never)]).toEqual(["Open it now.", "今天の天気は", ""]);
});

test("every system has its program, and the same models", () => {
  for (const [os, lib] of [["win32", "onnxruntime.dll"], ["darwin", "libonnxruntime.dylib"], ["linux", "libonnxruntime.so"]] as const) {
    for (const arch of ["x64", "arm64"]) {
      const files = filesFor(os, arch)!;
      expect(files).toHaveLength(5);
      expect(files[0]!.url).toContain(`sherpa-onnx-${os === "win32" ? "win" : os}-${arch}`);
      expect(Object.keys(files[0]!.keep)).toContain(`package/${lib}`);
    }
  }
  expect(filesFor("linux", "ia32")).toBeUndefined();
});
