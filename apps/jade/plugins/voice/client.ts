// jade/voice 的浏览器一半：输入框下面的麦克风按钮（听写），会话标题栏上的喇叭按钮（朗读回复，默认关）和电话按钮（通话）。
//
// 听写：点一下开始录，再点一下停；一边录一边把声音交给服务端识别，停下后字放进录音开始时那个会话的输入框，不自动发送。
// 录着时输入框里多一行：跟着麦克风音量走的波形、到现在听到的字、录了多久、取消和完成。没有它就不知道录进去没有、听对了没有。
// 界面的 CSP 只许 'self' 的脚本，所以录音用的 AudioWorklet 就是这个文件自己：在 worklet 里加载时只登记下面的 Capture。
// 通话：麦克风一直开着，说完一句停一下就发出去，回复一边写一边一句句念。jade 说话时开口就打断它：它的声音由浏览器的回声消除去掉，
// 漏进来的再认出来：和放出去的声音一样（audio.ts 的 alike），或者字一样（echoes）；戴着耳机时没有回声，改听没做回声消除的那一路（Leak）。去不掉的（系统的声音、没有回声消除）说话时不听，要插嘴点一下或按 Esc。
// 念出来：下载过自然的声音（natural.ts，中英文）就用它，由服务端合成、这里播放；没有的、别的语言用系统的声音（speechSynthesis），
// 只用本机的，联网的会把回复发给别人。开始录音、用户又发了话就停。

import type { WebAPI, WebContext } from "@uncarved/jade-api/web";
import { ALIKE, alike, type Clip, echoes, fromPcm16, Heard, langOf, Leak, LEAKS, nods, pcm16, pickVoice, pieces, speakable, toBase64 } from "./audio.ts";
import type { VoiceEvent, VoiceState } from "./types.ts";

const EN = {
  dictate: "Voice input",
  dictateHint: "Voice input: what you say is put in the message box",
  holdHint: "In any window, hold the right Ctrl key and speak: it is sent when you let go",
  opening: "Turning on the microphone…",
  speak: "Listening, speak now…",
  silent: (mic: string) => `No sound yet${mic ? ` from “${mic}”` : ""}. If you are speaking, check that the microphone is not muted and is the right one.`,
  cancel: "Cancel (Esc)",
  level: "Microphone level",
  listening: "Listening… let go to send",
  hearing: (text: string) => `${text}  · let go to send`,
  holdSilent: "No sound from the microphone yet",
  sent: (text: string) => `Sent to jade: ${text}`,
  notSent: (text: string) => `Not sent, another session is open now. You said: ${text}`,
  holdInstall: "Voice input is not installed yet: click the microphone under jade's message box",
  stop: "Stop recording and turn it into text",
  thinking: "Turning it into text…",
  noSession: "Voice input: click New session first",
  nothing: "No speech was heard.",
  closed: (text: string) => `That session is closed. You said: ${text}`,
  denied: "jade may not use the microphone. Allow it in the browser, or in the system settings (privacy → microphone).",
  noMic: "No microphone was found.",
  failed: (why: string) => `Voice input failed: ${why}`,
  installTitle: "Voice input needs speech recognition",
  installText: (mb: number) => `It runs on this computer: what you say is not sent anywhere. The program and model are downloaded once, about ${mb} MB.`,
  install: "Download",
  installing: (n: number) => (n >= 99 ? "Unpacking…" : `Downloading… ${n}%`),
  installed: "Voice input is ready.",
  readOn: "Replies are read aloud. Click to stop",
  readOff: "Read replies aloud",
  noVoice: "This computer has no voice of its own for this language. Add one in the system settings, under speech.",
  call: "Talk with jade: what you say is sent when you pause, and replies are read aloud",
  callNoSession: "Talk with jade: open a session first",
  hangUp: "Hang up",
  calling: "In a call. Speak, and pause when you are done…",
  talking: "jade is talking. Click the button on the right or press Esc to cut in",
  talkingOpen: "jade is talking. Just speak to cut in",
  cutIn: "Cut in: jade stops talking and listens (Esc)",
  hungUp: "The call has ended.",
  allow: "I need your approval on the screen.",
  naturalTitle: "Use a more natural voice?",
  naturalText: (mb: number) => `SPX TTS Mini speaks Chinese and English on this computer; nothing is sent anywhere. The download is about ${mb} MB. It comes from SurdAI, not from jade.`,
  naturalLicence: "Free for noncommercial use only (PolyForm Noncommercial 1.0.0)",
  naturalNo: "Use the system voice",
  naturalReady: "The natural voice is ready.",
  naturalFailed: (why: string) => `The natural voice did not work, the system voice is used instead: ${why}`,
  naturalHint: "Right-click for a more natural voice",
  downloadFailed: (why: string) => `The download failed: ${why}`,
};
const ZH: typeof EN = {
  dictate: "语音输入",
  dictateHint: "语音输入：说的话变成字，放进输入框",
  holdHint: "在任何窗口里按住右 Ctrl 说话，松开就发出去",
  opening: "正在打开麦克风…",
  speak: "正在听，请说话…",
  silent: (mic: string) => `还没有听到声音${mic ? `（正在用“${mic}”）` : ""}。如果你在说话，看看麦克风是不是静音了、选对了没有。`,
  cancel: "取消（Esc）",
  level: "麦克风的音量",
  listening: "正在听… 松开发送",
  hearing: (text: string) => `${text}  · 松开发送`,
  holdSilent: "麦克风还没有声音",
  sent: (text: string) => `已发给 jade：${text}`,
  notSent: (text: string) => `没有发：现在打开的是另一个会话。你说的是：${text}`,
  holdInstall: "语音输入还没装：点一下 jade 输入框下面的麦克风",
  stop: "停止录音，转成文字",
  thinking: "正在转成文字…",
  noSession: "语音输入：先点“新会话”",
  nothing: "没有听到说话。",
  closed: (text: string) => `那个会话已经关了。你说的是：${text}`,
  denied: "jade 用不了麦克风。请在浏览器里允许，或者到系统设置的“隐私 → 麦克风”里打开。",
  noMic: "没有找到麦克风。",
  failed: (why: string) => `语音输入失败：${why}`,
  installTitle: "语音输入要先装语音识别",
  installText: (mb: number) => `在这台电脑上识别，说的话不会发出去。程序和模型只下载一次，约 ${mb} MB。`,
  install: "下载",
  installing: (n: number) => (n >= 99 ? "下完了，正在解压…" : `正在下载… ${n}%`),
  installed: "语音输入可以用了。",
  readOn: "正在朗读回复，点一下关掉",
  readOff: "朗读回复",
  noVoice: "这台电脑没有这种语言的本机声音。可以在系统设置的“语音”里添加。",
  call: "和 jade 通话：说完停一下就发出去，回复会念出来",
  callNoSession: "和 jade 通话：先打开一个会话",
  hangUp: "挂断",
  calling: "通话中，请说话，说完停一下…",
  talking: "jade 正在说。点右边的按钮或按 Esc 插话",
  talkingOpen: "jade 正在说，直接开口就能插话",
  cutIn: "插话：jade 停下来听你说（Esc）",
  hungUp: "通话结束了。",
  allow: "有一步要你在屏幕上确认。",
  naturalTitle: "换成更自然的声音？",
  naturalText: (mb: number) => `SPX TTS Mini，会说中文和英文，在这台电脑上合成，内容不会发出去。要下载约 ${mb} MB，由 SurdAI 提供，不是 jade 的一部分。`,
  naturalLicence: "只能免费用于非商业用途（PolyForm Noncommercial 1.0.0）",
  naturalNo: "用系统的声音",
  naturalReady: "自然的声音可以用了。",
  naturalFailed: (why: string) => `自然的声音没念出来，先用系统的声音：${why}`,
  naturalHint: "点右键换成更自然的声音",
  downloadFailed: (why: string) => `下载失败：${why}`,
};
const msg = (loc: string) => (loc === "zh" ? ZH : EN);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 录音最多这么久，到了自己停、照常识别 */
const MAX_MS = 600_000;
/** 录了这么久一点声音都没有：说出来 */
const SILENT_MS = 2500;
/** 通话时不一定马上开口 */
const CALL_SILENT_MS = 8000;
/** 声音的峰值不到这么大算没有声音（静音的麦克风全是 0，安静的房间约 0.002） */
const SOUND = 0.01;
/** 比这还短的当作点错了 */
const MIN_SECONDS = 0.3;
const READ_KEY = "jade.voice.read";

// Lucide 的 mic、phone、volume-2、volume-x（界面的图标表里没有这几个）
const MIC = ["M12 19v3", "M19 10v2a7 7 0 0 1-14 0v-2", "M15 5a3 3 0 0 0-6 0v7a3 3 0 0 0 6 0z"];
const PHONE = "M13.832 16.568a1 1 0 0 0 1.213-.303l.355-.465A2 2 0 0 1 17 15h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2A18 18 0 0 1 2 4a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-.8 1.6l-.468.351a1 1 0 0 0-.292 1.233 14 14 0 0 0 6.392 6.384";
const SPEAKER = "M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z";
const VOLUME = [SPEAKER, "M16 9a5 5 0 0 1 0 6", "M19.364 18.364a9 9 0 0 0 0-12.728"];
const MUTED = [SPEAKER, "M22 9l-6 6", "M16 9l6 6"];

function svg(paths: readonly string[]): SVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const el = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries({ width: "15", height: "15", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.75", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) el.setAttribute(k, v);
  for (const d of paths) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    el.append(p);
  }
  return el;
}

/** 菜单弹在按钮外面这一层里：弹在按钮里的话，按钮重画就没了，点菜单也算点按钮 */
function boxOf(b: HTMLElement): HTMLElement {
  const box = document.createElement("span");
  box.style.display = "inline-flex";
  box.append(b);
  return box;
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

/** 开着麦克风的（听写按钮）：这时不朗读，不然念的话也录进去了 */
const listening = new Set<object>();

// ---------- 录着的时候给用户看的那一行 ----------

/** 正在录的一段。按钮和那一行是两个插槽，从这里通气；同时只录一段 */
interface Capture {
  phase: "asking" | "recording" | "thinking";
  /** 到现在听到的字 */
  text: string;
  /** 开始录的时刻；还没开始时没有 */
  since?: number;
  /** 录了一会儿一点声音都没有 */
  silent: boolean;
  /** 麦克风的名字 */
  mic: string;
  /** 按住说话：松开就停，不用按钮 */
  hold: boolean;
  /** 通话：jade 是不是正在说（open：开口就能打断），让它停下 */
  call?: { talking(): false | "open" | "deaf"; cutIn(): void };
  /** 这会儿的音量，0 到 1 */
  level(): number;
  stop(): void;
  cancel(): void;
}
let capture: Capture | undefined;
const watchers = new Set<() => void>();
const show = (c: Capture | undefined) => {
  capture = c;
  for (const fn of [...watchers]) fn();
};

const BARS = 28;
const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

function renderCapture(root: HTMLElement, ctx: WebContext): () => void {
  /** 画着的那一段；换了一段才重画，字和波形原地改 */
  let drawn: { of: Capture; update(): void; close(): void } | undefined;
  const open = (c: Capture) => {
    const m = msg(ctx.locale);
    const row = document.createElement("div");
    Object.assign(row.style, { display: "flex", alignItems: "center", gap: "10px", padding: "6px 0", fontSize: "var(--text-sm)" });
    const wave = document.createElement("span");
    wave.setAttribute("role", "img");
    wave.setAttribute("aria-label", m.level);
    Object.assign(wave.style, { display: "inline-flex", alignItems: "center", gap: "2px", height: "24px", flex: "none", color: "var(--error)" });
    const bars = Array.from({ length: BARS }, () => {
      const bar = document.createElement("span");
      Object.assign(bar.style, { width: "2px", height: "2px", borderRadius: "1px", background: "currentColor" });
      return bar;
    });
    wave.append(...bars);
    const text = document.createElement("div");
    text.setAttribute("aria-live", "polite");
    // 字多了只留最后三行：刚说的在下面
    Object.assign(text.style, { flex: "1", minWidth: "0", lineHeight: "20px", maxHeight: "60px", overflow: "hidden", overflowWrap: "anywhere" });
    const time = document.createElement("span");
    time.className = "t-dim";
    Object.assign(time.style, { flex: "none", fontVariantNumeric: "tabular-nums" });
    const act = (icon: string | readonly string[], title: string, run: () => void) => {
      const b = button();
      b.append(typeof icon === "string" ? ctx.icon(icon, { size: 15 }) : svg(icon));
      label(b, title);
      // 光标留在输入框里
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", run);
      return b;
    };
    const cancel = act("close", c.call ? m.hangUp : m.cancel, () => c.cancel());
    const done = c.call ? act(MIC, m.cutIn, () => c.call?.cutIn()) : act("done", m.stop, () => c.stop());
    row.append(wave, text, time, cancel, done);
    root.replaceChildren(row);

    const levels = bars.map(() => 0);
    let talking: false | "open" | "deaf" = false;
    const tick = () => {
      if (c.phase !== "recording") return;
      if (c.call && c.call.talking() !== talking) {
        talking = c.call.talking();
        update();
      }
      levels.shift();
      levels.push(Math.min(1, c.level() * 5));
      bars.forEach((bar, i) => (bar.style.height = `${2 + Math.round(levels[i]! * 22)}px`));
      time.textContent = clock(Date.now() - (c.since ?? Date.now()));
    };
    const timer = setInterval(tick, 50);
    // 输入框里的 Esc 是停下 jade 正在做的事：录着时先只取消录音
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || c.hold || c.phase === "thinking") return;
      // 通话时 jade 没在说：照常停下它正在做的事
      if (c.call && !c.call.talking()) return;
      e.preventDefault();
      e.stopPropagation();
      if (c.call) c.call.cutIn();
      else c.cancel();
    };
    document.addEventListener("keydown", esc, true);
    const update = () => {
      const waiting = c.phase === "asking" ? m.opening : c.phase === "thinking" ? m.thinking : talking ? (talking === "open" ? m.talkingOpen : m.talking) : c.silent ? m.silent(c.mic) : c.call ? m.calling : m.speak;
      text.textContent = c.text || waiting;
      text.className = c.text ? "" : c.silent && c.phase === "recording" ? "t-warn" : "t-dim";
      text.scrollTop = text.scrollHeight;
      wave.style.opacity = c.phase === "recording" ? "1" : "0.4";
      cancel.style.display = c.hold || c.phase === "thinking" ? "none" : "";
      done.style.display = c.hold || c.phase !== "recording" || (c.call && !talking) ? "none" : "";
    };
    drawn = {
      of: c,
      update,
      close() {
        clearInterval(timer);
        document.removeEventListener("keydown", esc, true);
        root.replaceChildren();
      },
    };
  };
  const draw = () => {
    if (drawn && drawn.of !== capture) {
      drawn.close();
      drawn = undefined;
    }
    if (capture && !drawn) open(capture);
    drawn?.update();
  };
  watchers.add(draw);
  draw();
  return () => {
    watchers.delete(draw);
    drawn?.close();
  };
}

// ---------- 听写 ----------

const CAPTURE = "jade-voice-capture";
/** 攒这么多个采样交出来一次（48 kHz 时约 0.17 秒） */
const BLOCK = 8192;

interface WorkletScope {
  AudioWorkletProcessor: new () => { port: MessagePort };
  registerProcessor(name: string, it: unknown): void;
}
const worklet = globalThis as unknown as Partial<WorkletScope>;
if (worklet.registerProcessor && worklet.AudioWorkletProcessor) {
  worklet.registerProcessor(
    CAPTURE,
    class extends worklet.AudioWorkletProcessor {
      #block = new Float32Array(BLOCK);
      #n = 0;
      #on = true;
      constructor() {
        super();
        // 停了：没攒满的也交出来，再回一个 null
        this.port.onmessage = () => {
          this.#on = false;
          this.port.postMessage(this.#block.slice(0, this.#n));
          this.port.postMessage(null);
        };
      }
      process(inputs: Float32Array[][]): boolean {
        const x = inputs[0]?.[0];
        if (x && this.#on) {
          if (this.#n + x.length > BLOCK) {
            this.port.postMessage(this.#block.slice(0, this.#n));
            this.#n = 0;
          }
          this.#block.set(x, this.#n);
          this.#n += x.length;
        }
        return this.#on;
      }
    },
  );
}

/** 一次录音 */
interface Recording {
  /** 停，把最后一点也交出来；录了多少秒 */
  stop(): Promise<number>;
  /** 不要了 */
  drop(): void;
  /** 这会儿的音量，0 到 1 */
  level(): number;
}

function release(audio: AudioContext, stream?: MediaStream): void {
  for (const t of stream?.getTracks() ?? []) t.stop();
  if (audio.state !== "closed") audio.close().catch(() => {});
}

async function record(audio: AudioContext, stream: MediaStream, give: (samples: Float32Array) => void, ended: () => void): Promise<Recording> {
  await audio.audioWorklet.addModule(import.meta.url);
  await audio.resume();
  const node = new AudioWorkletNode(audio, CAPTURE, { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" });
  let n = 0;
  let last: (() => void) | undefined;
  node.port.onmessage = (e: MessageEvent<Float32Array | null>) => {
    if (!e.data) return last?.();
    n += e.data.length;
    if (e.data.length) give(e.data);
  };
  const source = audio.createMediaStreamSource(stream);
  source.connect(node);
  const meter = audio.createAnalyser();
  meter.fftSize = 1024;
  source.connect(meter);
  const wave = new Float32Array(meter.fftSize);
  // 麦克风拔了
  for (const t of stream.getTracks()) t.addEventListener("ended", ended);
  const drop = () => {
    node.port.onmessage = null;
    release(audio, stream);
  };
  return {
    async stop() {
      await new Promise<void>((ok) => {
        last = ok;
        setTimeout(ok, 500);
        node.port.postMessage(null);
      });
      drop();
      return n / audio.sampleRate;
    },
    drop,
    level() {
      meter.getFloatTimeDomainData(wave);
      return Math.sqrt(wave.reduce((sum, v) => sum + v * v, 0) / wave.length);
    },
  };
}

/** 每个工作区上回取到的：重新画按钮时（换页、新会话）先用上，不先没有再冒出来 */
const known = new Map<string, VoiceState>();
/** 上回取到的，存在浏览器里：工作区的 jade 还在起时先用它，麦克风、电话不过一会儿才冒出来。识别程序和声音是整台电脑一份，换了工作区也对 */
const LAST_KEY = "jade.voice.last";
const lastState = ((): VoiceState | undefined => {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_KEY) ?? "null") as VoiceState | null;
    return typeof v?.supported === "boolean" && typeof v.installed === "boolean" && typeof v.natural?.installed === "boolean" ? v : undefined;
  } catch {
    return undefined;
  }
})();
/** 按钮照它画；还没取到时是上回的 */
const shown = (cwd: string | undefined) => known.get(cwd ?? "") ?? lastState;
function remember(cwd: string, s: VoiceState): void {
  known.set(cwd, s);
  try {
    // 正在下载的不记：下回打开时早就不是这个进度了
    const { installing: _, natural, ...rest } = s;
    localStorage.setItem(LAST_KEY, JSON.stringify({ ...rest, natural: natural && { installed: natural.installed, downloadMB: natural.downloadMB } }));
  } catch {
    // 存不了：下回等 jade 起好再显示
  }
}
/** known 变了：电话按钮装好识别程序才出来 */
const stateWatchers = new Set<() => void>();

function renderMic(root: HTMLElement, ctx: WebContext): () => void {
  let state = shown(ctx.cwd);
  let phase: "idle" | "asking" | "recording" | "thinking" = "idle";
  /** 取消"按住说话" */
  let holdOff: (() => void) | undefined;
  let noteTimer: ReturnType<typeof setTimeout> | undefined;
  /** 用户多半在别的窗口里：字显示在屏幕底部，ms 之后收起 */
  const note = (text: string | undefined, ms?: number) => {
    clearTimeout(noteTimer);
    ctx.screenNote?.(text);
    if (ms) noteTimer = setTimeout(() => ctx.screenNote?.(undefined), ms);
  };
  /** 这个按钮在录的，显示在那一行里 */
  let mine: Capture | undefined;
  /** 正在录的 */
  let stop: (() => void) | undefined;
  let drop: (() => void) | undefined;
  let disposed = false;
  let seq = 0;
  let closeMenu: (() => void) | undefined;
  const b = button();
  const box = boxOf(b);

  // 还没开会话时字由界面放进输入框；旧版的界面没有这个方法
  const usable = () => ctx.session !== undefined || ctx.insertDraft !== undefined;
  const draw = () => {
    const m = msg(ctx.locale);
    root.textContent = "";
    if (!state?.supported || !navigator.mediaDevices?.getUserMedia || !("AudioWorkletNode" in globalThis)) return;
    const on = phase === "recording";
    b.replaceChildren(phase === "thinking" ? ctx.icon("busy", { spin: true, size: 15 }) : svg(MIC));
    label(b, phase === "thinking" ? m.thinking : on ? m.stop : usable() ? (holdOff ? `${m.dictateHint}\n${m.holdHint}` : m.dictateHint) : m.noSession);
    b.setAttribute("aria-pressed", String(on));
    b.style.color = on ? "var(--error)" : "";
    b.disabled = phase === "thinking" || phase === "asking" || (!on && !usable());
    root.append(box);
  };
  const clear = () => {
    // 换了会话，新的按钮可能已经在录了：它的不动
    if (mine && capture === mine) show(undefined);
    mine = undefined;
  };
  const go = (p: typeof phase) => {
    phase = p;
    if (p === "asking" || p === "recording") listening.add(b);
    else listening.delete(b);
    if (p === "idle") clear();
    if (!disposed) draw();
  };

  const refresh = async () => {
    const mine = ++seq;
    const cwd = ctx.cwd ?? "";
    try {
      // 不为一个按钮把闲着的 jade 叫起来
      const s = await ctx.call<VoiceState>("voice@1", "state", [], { start: false });
      if (disposed || mine !== seq) return;
      state = s;
      remember(cwd, s);
      for (const fn of [...stateWatchers]) fn();
      watchHold();
      draw();
    } catch {
      // jade 没在运行：按钮先不出来
    }
  };
  const load = () => void refresh();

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
        const busy = (percent: number) => {
          go.disabled = true;
          go.textContent = m.installing(percent);
        };
        // 收起过菜单、别的窗口点的：接着显示下到哪了，不像要重来
        if (state?.installing !== undefined) busy(state.installing);
        const off = ctx.on<VoiceEvent>("voice@1", (e) => e?.kind === "install" && busy(e.percent));
        go.addEventListener("click", () => {
          busy(0);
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

  /**
   * hold：按住说话。用户在别的窗口里、多半是 jade 正在操作电脑，看不到也点不了输入框，所以松开就发出去；
   * 听错了可以再按住改口、说"停"（jade/halt）。正在做的任务怎么收到这句话是会话的事，这里不管
   */
  const start = async (hold = false) => {
    const m = msg(ctx.locale);
    const { session, cwd } = ctx;
    // 按钮和按住说话可能一起来，等装没装好的时候也可能又点了一下
    if (disposed || phase !== "idle" || !usable() || capture?.call) return;
    // 录的时候换了文件夹也还是交给原来那个 jade
    const at = cwd === undefined ? {} : { cwd };
    hush();
    const fail = (text: string) => {
      ctx.toast(text, "error");
      if (hold) note(text, 5000);
    };
    if (hold) note(m.listening);
    const it: Capture = (mine = { phase: "asking", text: "", silent: false, mic: "", hold, level: () => 0, stop: () => stop?.(), cancel: () => dismiss() });
    /** 有变化：那一行和屏幕底部的字都换 */
    const tell = () => {
      if (capture !== it) return;
      show(it);
      // 屏幕底部只有一行：留最后说的
      if (hold && it.phase === "recording") note(it.text ? m.hearing(it.text.length > 30 ? `…${it.text.slice(-30)}` : it.text) : it.silent ? m.holdSilent : m.listening);
    };
    go("asking");
    show(it);
    let sound = false;
    let audio: AudioContext;
    try {
      audio = new AudioContext();
    } catch (e) {
      fail(m.failed(errMsg(e)));
      return go("idle");
    }
    // 模型趁问权限、说话的时候加载。声音一段接一段地给：前一段到了再给下一段，顺序不会乱
    const id = ctx.call<string>("voice@1", "listen", [audio.sampleRate], at);
    let sending: Promise<unknown> = id;
    const give = (samples: Float32Array) => {
      if (!sound && samples.some((v) => Math.abs(v) >= SOUND)) {
        sound = true;
        if (it.silent) {
          it.silent = false;
          tell();
        }
      }
      const pcm = toBase64(pcm16([samples]));
      sending = sending.then(async () => {
        const text = await ctx.call<string | null>("voice@1", "hear", [await id, pcm], at);
        if (typeof text !== "string" || !text || text === it.text) return;
        it.text = text;
        tell();
      });
      // 出了错在停下时说
      sending.catch(() => {});
    };
    sending.catch(() => {});
    const cancel = () => void id.then((x) => ctx.call("voice@1", "cancel", [x], at)).catch(() => {});

    let stream: MediaStream | undefined;
    let rec: Recording;
    let over = false;
    drop = () => {
      over = true;
      release(audio, stream);
      cancel();
    };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      if (over) return release(audio, stream);
      rec = await record(audio, stream, give, () => stop?.());
      if (over) return rec.drop();
    } catch (e) {
      if (over) return;
      release(audio, stream);
      cancel();
      const name = (e as { name?: string }).name;
      fail(name === "NotAllowedError" ? m.denied : name === "NotFoundError" ? m.noMic : m.failed(errMsg(e)));
      drop = undefined;
      return go("idle");
    }
    const timer = setTimeout(() => stop?.(), MAX_MS);
    const quiet = setTimeout(() => {
      if (sound) return;
      it.silent = true;
      tell();
    }, SILENT_MS);
    drop = () => {
      clearTimeout(timer);
      clearTimeout(quiet);
      rec.drop();
      cancel();
    };
    stop = () => {
      clearTimeout(timer);
      clearTimeout(quiet);
      stop = drop = undefined;
      void finish();
    };
    Object.assign(it, { phase: "recording", since: Date.now(), mic: stream.getAudioTracks()[0]?.label ?? "", level: rec.level });
    go("recording");
    tell();

    const finish = async () => {
      go("thinking");
      it.phase = "thinking";
      tell();
      if (hold) note(m.thinking);
      try {
        const seconds = await rec.stop();
        await sending;
        if (seconds < MIN_SECONDS) {
          cancel();
          return hold ? note(undefined) : ctx.toast(m.nothing);
        }
        if (hold) {
          const { text } = await ctx.call<{ text: string }>("voice@1", "finish", [await id, null], at);
          if (!text) return note(m.nothing, 2000);
          // ctx.send 发给打开着的会话：识别的时候换了就不发，免得交错了人
          if (disposed || ctx.session !== session || ctx.cwd !== cwd) {
            ctx.toast(m.notSent(text), "warning");
            return note(m.notSent(text), 6000);
          }
          await ctx.send(text);
          return note(m.sent(text), 4000);
        }
        const r = await ctx.call<{ text: string; inserted: boolean }>("voice@1", "finish", [await id, session ?? null], at);
        if (!r.text) ctx.toast(m.nothing);
        // 识别的时候开了会话、换了文件夹：不是原来那个输入框了
        else if (session === undefined && ctx.session === undefined && ctx.cwd === cwd && ctx.insertDraft) ctx.insertDraft(r.text);
        else if (!r.inserted) ctx.toast(m.closed(r.text), "warning");
      } catch (e) {
        cancel();
        fail(m.failed(errMsg(e)));
      } finally {
        go("idle");
      }
    };
  };
  /** 用户没有说"好了"（换了会话、关了窗口）：这段录音不要 */
  const abandon = () => {
    drop?.();
    stop = drop = undefined;
    listening.delete(b);
    clear();
  };
  /** 用户点了取消、按了 Esc */
  const dismiss = () => {
    if (phase !== "asking" && phase !== "recording") return;
    abandon();
    go("idle");
  };

  let held = false;
  const watchHold = () => {
    if (!state?.supported || !state.hold) {
      // 换到了没开按住说话的工作区
      holdOff?.();
      holdOff = undefined;
      return;
    }
    if (holdOff || !ctx.onHoldKey) return;
    holdOff = ctx.onHoldKey("ControlRight", (e) => {
      if (e === "down") {
        // 已经在用按钮录，或者上一句还没识别完
        if (phase !== "idle" || !usable() || capture?.call) return;
        if (!state?.installed) return note(msg(ctx.locale).holdInstall, 5000);
        held = true;
        void start(true);
      } else if (held) {
        held = false;
        if (e === "up" && phase === "recording") return stop?.();
        // 录到了上限，已经在识别
        if (phase === "thinking") return;
        // 松得太快麦克风还没开，或者那是快捷键：不要了
        abandon();
        go("idle");
        note(undefined);
      }
    });
  };

  b.addEventListener("click", () => {
    if (phase === "recording") stop?.();
    else if (phase === "idle") {
      if (state?.installed) void start();
      // 先问一次：可能正在下，或者刚装好
      else void refresh().then(() => (state?.installed ? void start() : install()));
    }
  });

  let { session, cwd } = ctx;
  const off = ctx.subscribe(() => {
    // 换了会话、文件夹（还没开会话时）：在录的那段不要了，免得字进了看不见的输入框
    if (ctx.session !== session || ctx.cwd !== cwd) {
      const was = ctx.cwd !== cwd && known.get(ctx.cwd ?? "");
      if (was) state = was;
      ({ session, cwd } = ctx);
      if (drop) {
        abandon();
        phase = "idle";
        if (held) note(undefined);
        held = false;
      }
      watchHold();
    }
    draw();
    load();
  });
  // jade 没在运行时 load 取不到：上回取到过的，按住说话照样能用
  watchHold();
  draw();
  load();
  return () => {
    disposed = true;
    off();
    closeMenu?.();
    if (held) note(undefined);
    holdOff?.();
    abandon();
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

/** 用系统的声音念，接在正在念的后面。false：没有这种语言的声音 */
function systemSpeak(parts: readonly string[]): boolean {
  const synth = globalThis.speechSynthesis;
  const voice = synth && pickVoice(synth.getVoices(), langOf(parts.join("")));
  if (!voice) return false;
  for (const p of parts) {
    const u = new SpeechSynthesisUtterance(p);
    u.voice = voice;
    u.lang = voice.lang;
    synth.speak(u);
  }
  return true;
}
const systemTalking = () => !!globalThis.speechSynthesis && (speechSynthesis.speaking || speechSynthesis.pending);

const NATURAL_RATE = 24_000;
/** 提前合成好这么多秒：句子之间不断，用户喊停时也不白做太多 */
const AHEAD_S = 3;
/** 念过的话记这么久：一直不停地念时，回声也会一直连成一句 */
const SPOKEN_MS = 30_000;
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** 自然的声音：排着队一句句合成、接着放。别的语言的、合成不了的由系统的声音念 */
const player = {
  queue: [] as { text: string; make(text: string): Promise<string>; fail(e?: unknown): void }[],
  /** 喊停一次加一：正在合成的那句回来了也不放 */
  turn: 0,
  busy: false,
  out: undefined as AudioContext | undefined,
  /** 放着的、排好的，和它念的字 */
  playing: new Map<AudioBufferSourceNode, string>(),
  /** 正在合成的那句 */
  now: undefined as string | undefined,
  /** 最近念过的和念完的时刻：听到的字拿来比，认出自己的回声 */
  spoken: [] as { text: string; end: number }[],
  /** 最近放过的和排好的声音，时刻是真的放出来的时候：和录到的比，认出自己的回声 */
  sounds: [] as Clip[],
  /** 排好的声音放到什么时候（out 的时间） */
  end: 0,
  async run() {
    if (this.busy) return;
    this.busy = true;
    const { turn } = this;
    const stopped = () => this.turn !== turn;
    let broken = false;
    for (let it = this.queue.shift(); it; it = this.queue.shift()) {
      this.now = it.text;
      let pcm: string | undefined;
      const lang = langOf(it.text);
      if (!broken && (lang === "zh" || lang === "en")) {
        try {
          pcm = await it.make(it.text);
        } catch (e) {
          if (stopped()) return;
          // 这一批余下的都换系统的声音，不一句换一个人
          broken = true;
          it.fail(e);
        }
        if (stopped()) return;
      }
      if (pcm) {
        this.play(fromPcm16(pcm), it.text);
        this.now = undefined;
        while (this.end - this.out!.currentTime > AHEAD_S) {
          await sleep(100);
          if (stopped()) return;
        }
        continue;
      }
      while (this.playing.size) {
        await sleep(50);
        if (stopped()) return;
      }
      if (!systemSpeak([it.text])) it.fail();
      while (systemTalking()) {
        await sleep(50);
        if (stopped()) return;
      }
      this.now = undefined;
    }
    this.busy = false;
  },
  play(samples: Float32Array<ArrayBuffer>, text: string) {
    if (!samples.length) return;
    if (this.out?.state === "closed") this.out = undefined;
    const out = (this.out ??= new AudioContext());
    void out.resume().catch(() => {});
    const buffer = out.createBuffer(1, samples.length, NATURAL_RATE);
    buffer.copyToChannel(samples, 0);
    const node = out.createBufferSource();
    node.buffer = buffer;
    node.connect(out.destination);
    node.onended = () => void this.playing.delete(node);
    this.playing.set(node, text);
    const at = Math.max(this.end, out.currentTime);
    node.start(at);
    this.end = at + buffer.duration;
    const now = Date.now();
    this.spoken = [...this.spoken.filter((s) => now - s.end < SPOKEN_MS), { text, end: now + (this.end - out.currentTime) * 1000 }];
    this.sounds = [...this.sounds.filter((s) => now - s.at - (s.samples.length / s.rate) * 1000 < SPOKEN_MS), { at: now + (at - out.currentTime) * 1000, rate: NATURAL_RATE, samples }];
  },
  /** 这会儿正在出声（不是还在合成） */
  sounding(): boolean {
    return this.playing.size > 0;
  },
  /** 还没念完的，从正在念的那句起 */
  rest(): string[] {
    return [...this.playing.values(), ...(this.now === undefined ? [] : [this.now]), ...this.queue.map((q) => q.text)];
  },
  /** 那个时刻在放声音，或者刚放完不到 after 毫秒 */
  sounded(at: number, after: number): boolean {
    return this.sounds.some((s) => s.at <= at && at < s.at + (s.samples.length / s.rate) * 1000 + after);
  },
  stop() {
    // 没放出来的不算放过
    const now = Date.now();
    this.sounds = this.sounds.flatMap((s) => (s.at >= now ? [] : [{ ...s, samples: s.samples.subarray(0, Math.ceil(((now - s.at) / 1000) * s.rate)) }]));
    this.turn++;
    this.queue = [];
    this.now = undefined;
    this.busy = false;
    this.end = 0;
    for (const node of this.playing.keys()) {
      node.onended = null;
      node.stop();
    }
    this.playing.clear();
  },
};

/** 停下正在念的，没念的也不念了 */
const hush = () => {
  player.stop();
  globalThis.speechSynthesis?.cancel();
};
/** 正在念，或者马上要念 */
const speaking = () => player.busy || player.playing.size > 0 || systemTalking();

/** 念，接在正在念的后面；没有这种语言的声音时叫 voiceless */
function speak(ctx: WebContext, markdown: string, voiceless: () => void): void {
  const parts = speakable(markdown);
  if (!parts.length) return;
  const { cwd } = ctx;
  if (!known.get(cwd ?? "")?.natural?.installed) {
    if (!systemSpeak(parts)) voiceless();
    return;
  }
  const make = (text: string) => ctx.call<string>("voice@1", "speak", [text], cwd === undefined ? {} : { cwd });
  const fail = (e?: unknown) => (e === undefined ? voiceless() : ctx.toast(msg(ctx.locale).naturalFailed(errMsg(e)), "warning"));
  player.queue.push(...parts.flatMap((p) => pieces(p)).map((text) => ({ text, make, fail })));
  void player.run();
}

const SYSTEM_KEY = "jade.voice.system";
/** 用户说了用系统的声音：不再问，点右键还能换 */
const keepsSystem = () => {
  try {
    return localStorage.getItem(SYSTEM_KEY) === "1";
  } catch {
    return false;
  }
};
/** 还没有自然的声音。旧的状态里没有这一项 */
const lacksNatural = (ctx: WebContext) => shown(ctx.cwd)?.natural?.installed === false;

/** 问要不要下载自然的声音；done：选了用系统的 */
function offerNatural(ctx: WebContext, anchor: HTMLElement, done?: () => void): () => void {
  const m = msg(ctx.locale);
  const at = ctx.cwd === undefined ? {} : { cwd: ctx.cwd };
  const key = ctx.cwd ?? "";
  const state = shown(ctx.cwd)?.natural;
  return ctx.menu(
    anchor,
    (el, close) => {
      Object.assign(el.style, { padding: "10px 12px", maxWidth: "320px" });
      const make = (tag: string, text: string, className = "") => {
        const it = document.createElement(tag);
        it.textContent = text;
        it.className = className;
        return it;
      };
      const title = make("div", m.naturalTitle);
      title.style.fontWeight = "600";
      const licence = make("a", m.naturalLicence) as HTMLAnchorElement;
      Object.assign(licence, { href: "https://polyformproject.org/licenses/noncommercial/1.0.0", target: "_blank", rel: "noreferrer" });
      const row = document.createElement("div");
      Object.assign(row.style, { display: "flex", gap: "8px", marginTop: "10px" });
      const go = make("button", m.install, "primary") as HTMLButtonElement;
      const no = make("button", m.naturalNo);
      const busy = (percent: number) => {
        go.disabled = true;
        go.textContent = `${percent}%`;
      };
      if (state?.installing !== undefined) busy(state.installing);
      const off = ctx.on<VoiceEvent>("voice@1", (e) => e?.kind === "install-natural" && busy(e.percent));
      go.addEventListener("click", () => {
        busy(0);
        // 收起菜单也接着下
        ctx.call("voice@1", "installNatural", [], at).then(
          () => {
            const now = known.get(key);
            if (now) remember(key, { ...now, natural: { installed: true, downloadMB: now.natural.downloadMB } });
            for (const fn of [...stateWatchers]) fn();
            ctx.toast(m.naturalReady);
            close();
          },
          (e: unknown) => {
            ctx.toast(m.downloadFailed(errMsg(e)), "error");
            go.disabled = false;
            go.textContent = m.install;
          },
        );
      });
      no.addEventListener("click", () => {
        try {
          localStorage.setItem(SYSTEM_KEY, "1");
        } catch {
          // 存不了：下回再问
        }
        close();
        done?.();
      });
      row.append(go, no);
      el.append(title, make("p", m.naturalText(state?.downloadMB ?? 0), "t-dim"), licence, row);
      return off;
    },
    { align: "right" },
  );
}

/** 按钮上点右键：换自然的声音 */
function offerOnRightClick(ctx: WebContext, b: HTMLElement, box: HTMLElement, open: (close: () => void) => void): void {
  b.addEventListener("contextmenu", (e) => {
    if (!lacksNatural(ctx)) return;
    e.preventDefault();
    open(offerNatural(ctx, box));
  });
}

function renderReader(root: HTMLElement, ctx: WebContext): () => void {
  let on = reading();
  let closeMenu: (() => void) | undefined;
  const b = button();
  const box = boxOf(b);
  root.append(box);
  const draw = () => {
    const m = msg(ctx.locale);
    b.replaceChildren(svg(on ? VOLUME : MUTED));
    label(b, `${on ? m.readOn : m.readOff}${lacksNatural(ctx) ? `\n${m.naturalHint}` : ""}`);
    b.setAttribute("aria-pressed", String(on));
    b.style.color = on ? "var(--fg)" : "";
  };
  const say = (text: string) => {
    hush();
    let told = false;
    speak(ctx, text, () => {
      if (!told) ctx.toast(msg(ctx.locale).noVoice, "warning");
      told = true;
    });
  };
  b.addEventListener("click", () => {
    on = !on;
    try {
      localStorage.setItem(READ_KEY, on ? "1" : "0");
    } catch {
      // 存不了：这次开着就行
    }
    if (!on) hush();
    else if (lacksNatural(ctx) && !keepsSystem()) closeMenu = offerNatural(ctx, box);
    draw();
  });
  offerOnRightClick(ctx, b, box, (close) => (closeMenu = close));
  // 第一次取时常常是空的，先取一次让浏览器去加载
  globalThis.speechSynthesis?.getVoices();
  const offEvents = ctx.on<VoiceEvent>("voice@1", (e) => {
    if (!on || (e?.kind !== "input" && e?.kind !== "reply") || e.session !== ctx.session) return;
    if (e.kind === "input") hush();
    else if (!listening.size) say(e.text);
  });
  let session = ctx.session;
  const off = ctx.subscribe(() => {
    if (ctx.session !== session) hush();
    session = ctx.session;
    draw();
  });
  stateWatchers.add(draw);
  draw();
  return () => {
    stateWatchers.delete(draw);
    closeMenu?.();
    off();
    offEvents();
    hush();
  };
}

// ---------- 通话 ----------

/** jade 说完以后再过这么久才开始听：声音还在屋里 */
const ECHO_MS = 400;
/** 不知道什么时候开口的（识别程序没说）：开口到出字要半秒到一秒，jade 说完后这么久以内出来的字，可能还是它最后那句的回声 */
const LATE_MS = 800;
/** 出字之前这么久以内念完的才可能是它的回声。再往前的不比：jade 说过"好的"，用户也会说 */
const BEFORE_MS = 2500;
/** 没出过字就说完了的一句（很短）：说完到知道说完，还要多等停顿的这一会儿 */
const PAUSE_MS = 1000;
/** 声音从放出来到录进来、再加上开口时刻的误差，最多这么久 */
const DELAY_MS = 600;
/** 看戴没戴耳机时比最近这么久的声音 */
const WORN_MS = 1500;

/** 按钮拆掉后这么久没有人接，才算离开了：界面重画时按钮可能会重建 */
const HANDOVER_MS = 300;

interface Call {
  session: string;
  cwd: string | undefined;
  /** 现在画着按钮的那个；按钮重建时换成新的 */
  ctx: WebContext;
  /** 画按钮 */
  draw(): void;
  hangUp(): void;
  onEvent(e: VoiceEvent): void;
  /** 按钮拆掉了，在等新的来接 */
  leaving?: ReturnType<typeof setTimeout>;
}
/** 正在进行的通话，同时只有一个 */
let live: Call | undefined;

function renderCall(root: HTMLElement, ctx: WebContext): () => void {
  let closeMenu: (() => void) | undefined;
  const b = button();
  b.append(svg([PHONE]));
  const box = boxOf(b);
  /** 这个按钮管着的通话 */
  const own = () => (live?.ctx === ctx ? live : undefined);
  const draw = () => {
    const m = msg(ctx.locale);
    root.textContent = "";
    const state = shown(ctx.cwd);
    if (!state?.supported || !state.installed || !navigator.mediaDevices?.getUserMedia || !("AudioWorkletNode" in globalThis)) return;
    const on = own() !== undefined;
    label(b, on ? m.hangUp : ctx.session === undefined ? m.callNoSession : m.call);
    b.setAttribute("aria-pressed", String(on));
    b.style.color = on ? "var(--error)" : "";
    b.disabled = !on && ctx.session === undefined;
    root.append(box);
  };

  const start = async () => {
    const { session, cwd } = ctx;
    // 正在听写
    if (session === undefined || capture) return;
    const m = msg(ctx.locale);
    const at = cwd === undefined ? {} : { cwd };
    let audio: AudioContext;
    try {
      audio = new AudioContext();
    } catch (e) {
      return ctx.toast(m.failed(errMsg(e)), "error");
    }
    hush();
    const call: Call = { session, cwd, ctx, draw, hangUp: () => end(), onEvent: (e) => onEvent(e) };
    const id = ctx.call<string>("voice@1", "call", [audio.sampleRate, session], at);
    id.catch(() => {});
    let mine: string | undefined;
    let stream: MediaStream | undefined;
    let rec: Recording | undefined;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let over = false;
    let sound = false;
    let voiceless = false;
    /** 用户正在说的时候来的回复：等他说完，还作数再念 */
    let held: string[] = [];
    /** 上次看到 jade 在说、又不能边说边听的时刻 */
    let spoke = -Infinity;
    /** 上次看到 jade 在说的时刻 */
    let talked = -Infinity;
    /** 麦克风去掉了页面自己放的声音 */
    let clean = false;
    /** 能边说边听：系统的声音不经过页面，不一定去得掉 */
    const hears = () => clean && !!known.get(cwd ?? "")?.interrupt && !systemTalking();
    /** 正在听的这句可能是回声：和这个时刻以后还在念的比。不是 jade 说着的时候开始的就没有 */
    let during: number | undefined;
    /** 正在听的这句从第几秒开始；识别程序不说时没有 */
    let began: number | undefined;
    /** 给识别的声音 */
    const mic = new Heard(audio.sampleRate);
    /** 识别程序说的下一句的开头：出了字才用 */
    let heardFrom: number | undefined;
    /** 比过声音的那句字和结果：字没变就不再比 */
    let compared: { text: string; same: boolean } | undefined;
    /** 新的一句：是不是 jade 说着的时候开始的。late：不知道什么时候开口时，出字最多晚这么久 */
    const starts = (start: number | undefined, late: number) => {
      compared = undefined;
      began = start;
      if (start === undefined) during = Date.now() - talked < late ? Date.now() - BEFORE_MS : undefined;
      else {
        const at = mic.when(start);
        during = player.sounded(at, DELAY_MS) ? at - DELAY_MS : undefined;
      }
    };
    /** 识别给的字，没有去掉不算的 */
    let raw = "";
    /** 没做回声消除的那一路，和它还没用的几块声音：两路一样快，谁先到不一定 */
    let plain: Recording | undefined;
    const blocks: Float32Array[] = [];
    const leak = new Leak();
    /** 没做回声消除的那一路的声音 */
    const bare = new Heard(audio.sampleRate);
    /** 上次看漏没漏进来的时刻 */
    let checked = 0;
    /** 戴着耳机：听没做回声消除的 */
    let worn = false;
    /** 这些字不是用户要说的：jade 自己的回声，或者只是在附和 */
    const ignored = (text: string, end?: number) => {
      const from = during;
      if (from === undefined) return false;
      if (speaking() && nods(text)) return true;
      if (began !== undefined && (compared?.text !== text || end !== undefined)) {
        compared = { text, same: (alike(mic.clips(), player.sounds, mic.when(began), end === undefined ? mic.end() : mic.when(end)) ?? 0) >= ALIKE };
      }
      if (!(began !== undefined && compared?.same) && !echoes(text, player.spoken.flatMap((s) => (s.end > from ? [s.text] : [])))) return false;
      // 耳机摘了
      if (worn) leak.reset();
      worn = false;
      return true;
    };
    const cutIn = () => {
      held = [];
      hush();
      // 用户要说话了：不等回声
      spoke = -Infinity;
    };
    const it: Capture = { phase: "asking", text: "", silent: false, mic: "", hold: false, level: () => 0, stop: () => end(), cancel: () => end(), call: { talking: () => speaking() && (hears() ? "open" : "deaf"), cutIn } };
    const tell = () => void (capture === it && show(it));
    const end = (why?: string, level: "info" | "error" = "error") => {
      if (over) return;
      over = true;
      clearTimeout(quiet);
      hush();
      plain?.drop();
      if (rec) rec.drop();
      else release(audio, stream);
      id.then((x) => call.ctx.call("voice@1", "cancel", [x], at)).catch(() => {});
      listening.delete(call);
      clearTimeout(call.leaving);
      if (live === call) live = undefined;
      if (capture === it) show(undefined);
      if (why) call.ctx.toast(why, level);
      call.draw();
    };
    const read = (text: string) =>
      speak(call.ctx, text, () => {
        // 只说一次
        if (!voiceless) call.ctx.toast(m.noVoice, "warning");
        voiceless = true;
      });
    live = call;
    listening.add(call);
    const onEvent = (e: VoiceEvent) => {
      if (e.kind === "said") {
        if (e.id !== mine) return;
        // 很短的一句：没出过字就说完了
        if (!raw || e.start !== undefined) starts(e.start, LATE_MS + PAUSE_MS);
        // 不算的：接下来 hear 给空的字，放着的接着念
        if (ignored(e.text, e.end)) return;
        held = [];
        hush();
        it.text = raw = "";
        tell();
        call.ctx.send(e.text).catch((err: unknown) => call.ctx.toast(m.failed(errMsg(err)), "error"));
      } else if (e.kind === "hearing") {
        if (e.id === mine) heardFrom = e.start;
      } else if (e.kind === "install" || e.kind === "install-natural" || e.session !== session) return;
      else if (e.kind === "input") {
        held = [];
        hush();
      } else if (e.kind === "say" || e.kind === "waiting") {
        const text = e.kind === "say" ? e.text : m.allow;
        if (it.text) held.push(text);
        else read(text);
      }
    };
    show(it);
    draw();

    // 一段接一段地给，顺序不会乱
    let sending: Promise<unknown> = id.then((x) => (mine = x));
    sending.catch((e: unknown) => end(m.failed(errMsg(e))));
    const give = (cleaned: Float32Array) => {
      if (over) return;
      const other = blocks.shift();
      if (other) {
        bare.add(other, Date.now());
        leak.add(other, player.sounding());
        // 音量小、底噪大时听不出漏没漏，但识别程序照样听得出字：再和放出去的声音比。戴着时也隔一会看一次
        if (player.sounding() && (worn ? Date.now() - checked >= WORN_MS : leak.none())) {
          checked = Date.now();
          const leaks = alike(bare.clips(), player.sounds, bare.end() - WORN_MS, bare.end());
          worn = leaks === undefined ? worn : leaks < LEAKS;
          if (!worn) leak.reset();
        }
      }
      const samples = worn && other ? other : cleaned;
      if (speaking()) {
        talked = Date.now();
        if (!hears()) spoke = talked;
      }
      // jade 在说话：给静音，不把它自己的话听进去。不能不给，那样算挂断了
      const deaf = Date.now() - spoke < ECHO_MS;
      if (!deaf && !sound && samples.some((v) => Math.abs(v) >= SOUND)) {
        sound = true;
        it.silent = false;
        tell();
      }
      const given = deaf ? new Float32Array(samples.length) : samples;
      mic.add(given, Date.now());
      const pcm = toBase64(pcm16([given]));
      sending = sending.then(async () => {
        if (over) return;
        const text = await call.ctx.call<string | null>("voice@1", "hear", [mine, pcm], at);
        if (over || typeof text !== "string") return;
        if (text && !raw) starts(heardFrom, LATE_MS);
        raw = text;
        const words = text && ignored(text) ? "" : text;
        if (words === it.text) return;
        if (words && speaking()) {
          // 开口了：停下。没说成一句话（杂音）时从断的那句接着念
          held = [...player.rest(), ...held];
          hush();
        }
        it.text = words;
        tell();
        // 听到的不是话，或者说完的已经发走了
        if (!words) for (const t of held.splice(0)) read(t);
      });
      sending.catch((e: unknown) => end(m.failed(errMsg(e))));
    };
    /** 再开一路没做回声消除的。只在 Chromium 里：别的浏览器同一个麦克风开两次，可能前一次就没声音了。开不了就只用原来的 */
    const listenPlain = async (first: MediaStream) => {
      if (!("userAgentData" in navigator)) return;
      let second: MediaStream | undefined;
      try {
        const deviceId = first.getAudioTracks()[0]?.getSettings?.().deviceId;
        second = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, ...(deviceId ? { deviceId } : {}) } });
        const off = second.getAudioTracks()[0]?.getSettings?.().echoCancellation === false;
        const r = !over && off ? await record(audio, second, (x) => void (blocks.push(x) > 3 && blocks.shift()), () => (worn = false)) : undefined;
        if (over || !r) for (const t of second.getTracks()) t.stop();
        else plain = r;
      } catch {
        for (const t of second?.getTracks() ?? []) t.stop();
      }
    };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      if (over) return release(audio, stream);
      const r = await record(audio, stream, give, () => end(m.hungUp));
      if (over) return r.drop();
      rec = r;
      // 有的浏览器写的是去掉哪些声音
      const echo: unknown = stream.getAudioTracks()[0]?.getSettings?.().echoCancellation;
      clean = echo === true || echo === "all";
      if (clean && known.get(cwd ?? "")?.interrupt) void listenPlain(stream);
    } catch (e) {
      const name = (e as { name?: string }).name;
      return end(name === "NotAllowedError" ? m.denied : name === "NotFoundError" ? m.noMic : m.failed(errMsg(e)));
    }
    quiet = setTimeout(() => {
      if (sound) return;
      it.silent = true;
      tell();
    }, CALL_SILENT_MS);
    Object.assign(it, { phase: "recording", since: Date.now(), mic: stream.getAudioTracks()[0]?.label ?? "", level: rec.level });
    tell();
  };

  b.addEventListener("click", () => {
    const mine = own();
    if (mine) mine.hangUp();
    else if (lacksNatural(ctx) && !keepsSystem()) closeMenu = offerNatural(ctx, box, () => void start());
    else void start();
  });
  offerOnRightClick(ctx, b, box, (close) => (closeMenu = close));
  globalThis.speechSynthesis?.getVoices();
  const offEvents = ctx.on<VoiceEvent>("voice@1", (e) => e && own()?.onEvent(e));
  const leave = (c: Call | undefined) => {
    if (!c || live !== c) return;
    c.hangUp();
    ctx.toast(msg(ctx.locale).hungUp);
  };
  // 按钮重建了：接着原来的通话
  if (live && live.session === ctx.session && live.cwd === ctx.cwd) {
    clearTimeout(live.leaving);
    Object.assign(live, { ctx, draw });
  }
  let { session, cwd } = ctx;
  const off = ctx.subscribe(() => {
    if (ctx.session !== session || ctx.cwd !== cwd) {
      // 看不见的会话不该还在听
      leave(own());
      ({ session, cwd } = ctx);
    }
    draw();
  });
  stateWatchers.add(draw);
  draw();
  return () => {
    stateWatchers.delete(draw);
    closeMenu?.();
    off();
    offEvents();
    const mine = own();
    if (mine) mine.leaving = setTimeout(() => leave(mine), HANDOVER_MS);
  };
}

export default function (web: WebAPI) {
  const when = (ctx: WebContext) => ctx.cwd !== undefined;
  web.composer({ id: "capture", title: (loc) => msg(loc).dictate, align: "above", when, render: renderCapture });
  // 管的是整个会话，不是往输入框里写东西：放标题栏
  web.toolbar({ id: "read", title: (loc) => msg(loc).readOff, order: 90, when, render: renderReader });
  web.toolbar({ id: "call", title: (loc) => msg(loc).call, order: 95, when, render: renderCall });
  web.composer({ id: "dictate", title: (loc) => msg(loc).dictate, align: "right", order: 100, when, render: renderMic });
}
