// jade/voice 的浏览器一半：输入框下面的麦克风按钮（听写）和喇叭按钮（朗读回复，默认关）。
//
// 听写：点一下开始录，再点一下停；一边录一边把声音交给服务端识别，停下后字放进录音开始时那个会话的输入框，不自动发送。
// 界面的 CSP 只许 'self' 的脚本，所以录音用的 AudioWorklet 就是这个文件自己：在 worklet 里加载时只登记下面的 Capture。
// 朗读：用系统的声音（speechSynthesis），只用本机的，联网的会把回复发给别人。开始录音、用户又发了话就停。

import type { WebAPI, WebContext } from "@uncarved/jade-api/web";
import { langOf, pcm16, pickVoice, speakable, toBase64 } from "./audio.ts";
import type { VoiceEvent, VoiceState } from "./types.ts";

const EN = {
  dictate: "Voice input",
  dictateHint: "Voice input: what you say is put in the message box",
  holdHint: "In any window, hold the right Ctrl key and speak: it is sent when you let go",
  listening: "Listening… let go to send",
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
};
const ZH: typeof EN = {
  dictate: "语音输入",
  dictateHint: "语音输入：说的话变成字，放进输入框",
  holdHint: "在任何窗口里按住右 Ctrl 说话，松开就发出去",
  listening: "正在听… 松开发送",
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
};
const msg = (loc: string) => (loc === "zh" ? ZH : EN);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 录音最多这么久，到了自己停、照常识别 */
const MAX_MS = 600_000;
/** 比这还短的当作点错了 */
const MIN_SECONDS = 0.3;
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
/** 开着麦克风的（听写按钮）：这时不朗读，不然念的话也录进去了 */
const listening = new Set<object>();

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
  audio.createMediaStreamSource(stream).connect(node);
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
  };
}

function renderMic(root: HTMLElement, ctx: WebContext): () => void {
  let state: VoiceState | undefined;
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
  /** 正在录的 */
  let stop: (() => void) | undefined;
  let drop: (() => void) | undefined;
  let disposed = false;
  let seq = 0;
  let closeMenu: (() => void) | undefined;
  const b = button();
  const box = document.createElement("span");
  box.style.display = "inline-flex";
  box.append(b);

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
  const go = (p: typeof phase) => {
    phase = p;
    if (p === "asking" || p === "recording") listening.add(b);
    else listening.delete(b);
    if (!disposed) draw();
  };

  const refresh = async () => {
    const mine = ++seq;
    try {
      // 不为一个按钮把闲着的 jade 叫起来
      const s = await ctx.call<VoiceState>("voice@1", "state", [], { start: false });
      if (disposed || mine !== seq) return;
      state = s;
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
    if (disposed || phase !== "idle" || !usable()) return;
    // 录的时候换了文件夹也还是交给原来那个 jade
    const at = cwd === undefined ? {} : { cwd };
    hush();
    const fail = (text: string) => {
      ctx.toast(text, "error");
      if (hold) note(text, 5000);
    };
    if (hold) note(m.listening);
    go("asking");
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
      const pcm = toBase64(pcm16([samples]));
      sending = sending.then(async () => ctx.call("voice@1", "hear", [await id, pcm], at));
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
    drop = () => {
      clearTimeout(timer);
      rec.drop();
      cancel();
    };
    stop = () => {
      clearTimeout(timer);
      stop = drop = undefined;
      void finish();
    };
    go("recording");

    const finish = async () => {
      go("thinking");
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
        if (phase !== "idle" || !usable()) return;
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
      ({ session, cwd } = ctx);
      if (drop) {
        abandon();
        phase = "idle";
        if (held) note(undefined);
        held = false;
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
    else if (!listening.size) say(e.text);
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
