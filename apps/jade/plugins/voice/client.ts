// jade/voice 的浏览器一半：输入框下面的麦克风按钮（听写）和喇叭按钮（朗读回复，默认关）。
//
// 听写：点一下开始录，再点一下停；整段录音交给服务端识别，字放进录音开始时那个会话的输入框，不自动发送。
// 用 MediaRecorder 而不是 AudioWorklet：界面的 CSP 只许 'self' 的脚本，worklet 要多发一个文件；decodeAudioData 会顺便重采样到 16 kHz。
// 朗读：用系统的声音（speechSynthesis），只用本机的，联网的会把回复发给别人。开始录音、用户又发了话就停。

import type { WebAPI, WebContext } from "@uncarved/jade-api/web";
import { langOf, pcm16, pickVoice, speakable, toBase64 } from "./audio.ts";
import type { VoiceEvent, VoiceState } from "./types.ts";

const EN = {
  dictate: "Voice input",
  dictateHint: "Voice input: what you say is put in the message box",
  stop: "Stop recording and turn it into text",
  thinking: "Turning it into text…",
  noSession: "Voice input: click New session first",
  nothing: "No speech was heard.",
  closed: (text: string) => `That session is closed. You said: ${text}`,
  denied: "jade may not use the microphone. Allow it in the browser or in Windows Settings → Privacy & security → Microphone.",
  noMic: "No microphone was found.",
  failed: (why: string) => `Voice input failed: ${why}`,
  installTitle: "Voice input needs speech recognition",
  installText: (mb: number) => `It runs on this computer: what you say is not sent anywhere. The program and model are downloaded once, about ${mb} MB.`,
  install: "Download",
  installing: "Downloading…",
  installed: "Voice input is ready.",
  readOn: "Replies are read aloud. Click to stop",
  readOff: "Read replies aloud",
  noVoice: "This computer has no voice of its own for this language. Add one in Windows Settings → Time & language → Speech.",
};
const ZH: typeof EN = {
  dictate: "语音输入",
  dictateHint: "语音输入：说的话变成字，放进输入框",
  stop: "停止录音，转成文字",
  thinking: "正在转成文字…",
  noSession: "语音输入：先点“新会话”",
  nothing: "没有听到说话。",
  closed: (text: string) => `那个会话已经关了。你说的是：${text}`,
  denied: "jade 用不了麦克风。请在浏览器里允许，或者到 Windows 设置 → 隐私和安全性 → 麦克风里打开。",
  noMic: "没有找到麦克风。",
  failed: (why: string) => `语音输入失败：${why}`,
  installTitle: "语音输入要先装语音识别",
  installText: (mb: number) => `在这台电脑上识别，说的话不会发出去。程序和模型只下载一次，约 ${mb} MB。`,
  install: "下载",
  installing: "正在下载…",
  installed: "语音输入可以用了。",
  readOn: "正在朗读回复，点一下关掉",
  readOff: "朗读回复",
  noVoice: "这台电脑没有这种语言的本机声音。可以在 Windows 设置 → 时间和语言 → 语音里添加。",
};
const msg = (loc: string) => (loc === "zh" ? ZH : EN);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 录音最多这么久，到了自己停、照常识别 */
const MAX_MS = 120_000;
/** 比这还短的当作点错了 */
const MIN_SECONDS = 0.3;
const RATE = 16_000;
const READ_KEY = "jade.voice.read";

// Lucide 的 mic、volume-2、volume-x（界面的图标表里没有这几个）
const MIC = ["M12 19v3", "M19 10v2a7 7 0 0 1-14 0v-2", "M15 5a3 3 0 0 0-6 0v7a3 3 0 0 0 6 0z"];
const SPEAKER = "M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z";
const VOLUME = [SPEAKER, "M16 9a5 5 0 0 1 0 6", "M19.364 18.364a9 9 0 0 0 0-12.728"];
const MUTED = [SPEAKER, "M22 9l-6 6", "M16 9l6 6"];

function svg(paths: readonly string[]): SVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const el = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries({ width: "15", height: "15", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) el.setAttribute(k, v);
  for (const d of paths) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    el.append(p);
  }
  return el;
}

function button(): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "icon-button";
  return b;
}
function label(b: HTMLButtonElement, text: string): void {
  b.title = text;
  b.setAttribute("aria-label", text);
}

const hush = () => globalThis.speechSynthesis?.cancel();

// ---------- 听写 ----------

/** 录下来的整段（webm、mp4……浏览器给什么是什么）解成 16 kHz 的 PCM */
async function decode(chunks: Blob[]): Promise<Uint8Array> {
  const data = await new Blob(chunks, chunks[0] ? { type: chunks[0].type } : {}).arrayBuffer();
  const audio = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(data);
  return pcm16(Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i)));
}

function renderMic(root: HTMLElement, ctx: WebContext): () => void {
  let state: VoiceState | undefined;
  let phase: "idle" | "asking" | "recording" | "thinking" = "idle";
  let recorder: MediaRecorder | undefined;
  let disposed = false;
  let seq = 0;
  let closeMenu: (() => void) | undefined;
  const b = button();
  const box = document.createElement("span");
  box.style.display = "inline-flex";
  box.append(b);

  const draw = () => {
    const m = msg(ctx.locale);
    root.textContent = "";
    if (!state?.supported || !navigator.mediaDevices?.getUserMedia) return;
    const on = phase === "recording";
    b.replaceChildren(phase === "thinking" ? ctx.icon("busy", { spin: true, size: 15 }) : svg(MIC));
    label(b, phase === "thinking" ? m.thinking : on ? m.stop : ctx.session ? m.dictateHint : m.noSession);
    b.setAttribute("aria-pressed", String(on));
    b.style.color = on ? "var(--error)" : "";
    b.disabled = phase === "thinking" || phase === "asking" || (!on && !ctx.session);
    root.append(box);
  };
  const go = (p: typeof phase) => {
    phase = p;
    if (!disposed) draw();
  };

  const load = () => {
    const mine = ++seq;
    // 不为一个按钮把闲着的 jade 叫起来
    ctx.call<VoiceState>("voice@1", "state", [], { start: false }).then(
      (s) => {
        if (disposed || mine !== seq) return;
        state = s;
        draw();
      },
      () => {},
    );
  };

  const install = () => {
    const m = msg(ctx.locale);
    closeMenu = ctx.menu(
      box,
      (el, close) => {
        el.style.padding = "10px 12px";
        const title = document.createElement("div");
        title.style.fontWeight = "600";
        title.textContent = m.installTitle;
        const text = document.createElement("p");
        text.className = "t-dim";
        text.textContent = m.installText(state?.downloadMB ?? 0);
        const go = document.createElement("button");
        go.className = "primary";
        go.textContent = m.install;
        const off = ctx.on<VoiceEvent>("voice@1", (e) => {
          if (e?.kind !== "install") return;
          go.disabled = true;
          text.textContent = e.line.trim();
        });
        go.addEventListener("click", () => {
          go.disabled = true;
          go.textContent = m.installing;
          // 收起菜单也接着下
          ctx.call("voice@1", "install").then(
            () => {
              ctx.toast(m.installed);
              close();
              load();
            },
            (err: unknown) => {
              ctx.toast(m.failed(errMsg(err)), "error");
              go.disabled = false;
              go.textContent = m.install;
            },
          );
        });
        el.append(title, text, go);
        return off;
      },
      { up: true },
    );
  };

  const finish = async (chunks: Blob[], session: string) => {
    const m = msg(ctx.locale);
    go("thinking");
    try {
      const pcm = chunks.length ? await decode(chunks) : new Uint8Array();
      if (pcm.length < MIN_SECONDS * RATE * 2) return ctx.toast(m.nothing);
      const r = await ctx.call<{ text: string; inserted: boolean }>("voice@1", "dictate", [session, toBase64(pcm)]);
      if (!r.text) ctx.toast(m.nothing);
      else if (!r.inserted) ctx.toast(m.closed(r.text), "warning");
    } catch (e) {
      ctx.toast(m.failed(errMsg(e)), "error");
    } finally {
      go("idle");
    }
  };

  const start = async () => {
    const m = msg(ctx.locale);
    const session = ctx.session;
    if (!session) return;
    hush();
    go("asking");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      const name = (e as { name?: string }).name;
      ctx.toast(name === "NotAllowedError" ? m.denied : name === "NotFoundError" ? m.noMic : m.failed(errMsg(e)), "error");
      return go("idle");
    }
    const release = () => {
      for (const t of stream.getTracks()) t.stop();
    };
    if (disposed) return release();
    try {
      const chunks: Blob[] = [];
      const rec = new MediaRecorder(stream);
      const timer = setTimeout(() => rec.state !== "inactive" && rec.stop(), MAX_MS);
      rec.ondataavailable = (e) => void (e.data.size && chunks.push(e.data));
      rec.onstop = () => {
        clearTimeout(timer);
        release();
        recorder = undefined;
        // 按钮没了（换了会话、关了窗口）：用户没有说"好了"，不要这段录音
        if (!disposed) void finish(chunks, session);
      };
      rec.start();
      recorder = rec;
      go("recording");
    } catch (e) {
      release();
      ctx.toast(m.failed(errMsg(e)), "error");
      go("idle");
    }
  };

  b.addEventListener("click", () => {
    if (phase === "recording") recorder?.stop();
    else if (phase === "idle") {
      if (state?.installed) void start();
      else install();
    }
  });

  let session = ctx.session;
  const off = ctx.subscribe(() => {
    // 换了会话：在录的那段不要了，免得字进了看不见的输入框
    if (ctx.session !== session) {
      session = ctx.session;
      if (recorder) {
        recorder.onstop = null;
        for (const t of recorder.stream.getTracks()) t.stop();
        recorder = undefined;
        phase = "idle";
      }
    }
    draw();
    load();
  });
  load();
  return () => {
    disposed = true;
    off();
    closeMenu?.();
    if (recorder && recorder.state !== "inactive") recorder.stop();
  };
}

// ---------- 朗读 ----------

const reading = () => {
  try {
    return localStorage.getItem(READ_KEY) === "1";
  } catch {
    return false;
  }
};

function renderReader(root: HTMLElement, ctx: WebContext): () => void {
  if (!("speechSynthesis" in globalThis)) return () => {};
  let on = reading();
  const b = button();
  root.append(b);
  const draw = () => {
    const m = msg(ctx.locale);
    b.replaceChildren(svg(on ? VOLUME : MUTED));
    label(b, on ? m.readOn : m.readOff);
    b.setAttribute("aria-pressed", String(on));
    b.style.color = on ? "var(--fg)" : "";
  };
  const say = (text: string) => {
    hush();
    const parts = speakable(text);
    if (!parts.length) return;
    const lang = langOf(parts.join(""));
    const voice = pickVoice(speechSynthesis.getVoices(), lang);
    if (!voice) return ctx.toast(msg(ctx.locale).noVoice, "warning");
    for (const p of parts) {
      const u = new SpeechSynthesisUtterance(p);
      u.voice = voice;
      u.lang = voice.lang;
      speechSynthesis.speak(u);
    }
  };
  b.addEventListener("click", () => {
    on = !on;
    try {
      localStorage.setItem(READ_KEY, on ? "1" : "0");
    } catch {
      // 存不了：这次开着就行
    }
    if (!on) hush();
    draw();
  });
  // 第一次取时常常是空的，先取一次让浏览器去加载
  speechSynthesis.getVoices();
  const offEvents = ctx.on<VoiceEvent>("voice@1", (e) => {
    if (!on || !e || e.kind === "install" || e.session !== ctx.session) return;
    if (e.kind === "input") hush();
    else say(e.text);
  });
  let session = ctx.session;
  const off = ctx.subscribe(() => {
    if (ctx.session !== session) hush();
    session = ctx.session;
    draw();
  });
  draw();
  return () => {
    off();
    offEvents();
    hush();
  };
}

export default function (web: WebAPI) {
  const when = (ctx: WebContext) => ctx.cwd !== undefined;
  web.composer({ id: "read", title: (loc) => msg(loc).readOff, align: "right", order: 90, when, render: renderReader });
  web.composer({ id: "dictate", title: (loc) => msg(loc).dictate, align: "right", order: 100, when, render: renderMic });
}
