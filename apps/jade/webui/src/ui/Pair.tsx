// 从远程打开、还没配对的设备看到的一页（docs/design/remote.md 4.2）：网址里带着一次性码时用它配对，
// 没有时申请配对，等电脑上核对短码后批准

import { createSignal, Match, onCleanup, Switch } from "solid-js";
import { messages } from "../i18n.ts";
import { I } from "./icons.tsx";

const m = messages(
  {
    title: "Pair this device with Jade",
    pairing: "Pairing…",
    codeFailed: "This pairing code has expired or was already used. Make a new one on the computer, or ask to pair below.",
    intro: "Once paired, this device can read and change files and run commands on the computer through Jade.",
    name: "Name of this device",
    ask: "Ask to pair",
    check: "On the computer, open Settings → Remote and approve this device if the code there is the same:",
    waiting: "Waiting for approval…",
    denied: "The request was declined on the computer.",
    gone: "The request expired. Ask again.",
    busy: "Too many requests are waiting. Try again in a few minutes.",
    noStorage: "This browser does not let the page store its key. Leave private browsing and try again.",
    failed: (why: string) => `Could not reach jade: ${why}`,
  },
  {
    title: "把这台设备和 Jade 配对",
    pairing: "正在配对……",
    codeFailed: "这个配对码过期了，或者已经用过。在电脑上重新生成一个，或者在下面申请配对。",
    intro: "配对以后，这台设备可以经 Jade 读写电脑上的文件、运行命令。",
    name: "这台设备的名字",
    ask: "申请配对",
    check: "在电脑上打开“设置 → 远程”，那里显示的短码和下面一样时批准：",
    waiting: "等待批准……",
    denied: "电脑上拒绝了这次申请。",
    gone: "申请过期了，请重新申请。",
    busy: "等待批准的申请太多了，过几分钟再试。",
    noStorage: "浏览器不让这一页保存密钥。请退出无痕浏览再试。",
    failed: (why) => `连不上 jade：${why}`,
  },
);

/** 默认的名字：看得出是哪台就行，用户能改 */
export function deviceName(ua: string): string {
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "";
  const browser = /Edg/.test(ua) ? "Edge" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "";
  return [os, browser].filter(Boolean).join(" · ");
}

const POLL_MS = 2_000;

export function Pair(props: {
  /** 网址里的一次性码 */
  code?: string | undefined;
  api: <T>(method: string, params: Record<string, unknown>) => Promise<T>;
  /** 存下令牌，存不了时 false */
  save: (token: string) => boolean;
  done: () => void;
}) {
  type State = "idle" | "pairing" | { short: string };
  const [state, setState] = createSignal<State>(props.code ? "pairing" : "idle");
  const [error, setError] = createSignal("");
  const [name, setName] = createSignal(deviceName(navigator.userAgent));
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));

  const stop = (why: string) => {
    setError(why);
    setState("idle");
  };
  const finish = (token: string) => (props.save(token) ? props.done() : stop(m().noStorage));
  const text = (e: unknown) => m().failed(e instanceof Error ? e.message : String(e));

  if (props.code)
    void props.api<{ token: string | null }>("pair/claim", { code: props.code, name: name() }).then(
      (r) => (r.token ? finish(r.token) : stop(m().codeFailed)),
      (e) => stop(text(e)),
    );

  const ask = async () => {
    setError("");
    setState("pairing");
    // 令牌由这台设备自己生成：电脑上批准之前它没有用，短码换不了它
    const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
    try {
      const r = await props.api<{ short: string } | null>("pair/request", { token, name: name() });
      if (!r) return stop(m().busy);
      setState({ short: r.short });
    } catch (e) {
      return stop(text(e));
    }
    const poll = async () => {
      // 手机会切出去、断网：问不到就接着问，过期由那边说
      const r = await props.api<string>("pair/outcome", { token }).catch(() => "pending");
      if (r === "approved") finish(token);
      else if (r === "denied") stop(m().denied);
      else if (r === "gone") stop(m().gone);
      else timer = setTimeout(() => void poll(), POLL_MS);
    };
    timer = setTimeout(() => void poll(), POLL_MS);
  };
  const short = () => {
    const s = state();
    return typeof s === "object" ? s.short : undefined;
  };

  return (
    <div class="pair">
      <h1>{m().title}</h1>
      <p class="t-dim">{m().intro}</p>
      <Switch>
        <Match when={short()}>
          {(s) => (
            <>
              <p>{m().check}</p>
              <div class="pair-code">{s()}</div>
              <p class="t-dim pair-wait">
                <I.busy spin /> {m().waiting}
              </p>
            </>
          )}
        </Match>
        <Match when={state() === "pairing"}>
          <p class="t-dim pair-wait">
            <I.busy spin /> {m().pairing}
          </p>
        </Match>
        <Match when={state() === "idle"}>
          {error() && (
            <div class="form-error" role="alert">
              <I.error size={14} /> <span>{error()}</span>
            </div>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void ask();
            }}
          >
            <label>
              <span class="t-dim">{m().name}</span>
              <input value={name()} maxLength={64} onInput={(e) => setName(e.currentTarget.value)} />
            </label>
            <button class="primary" type="submit">
              {m().ask}
            </button>
          </form>
        </Match>
      </Switch>
    </div>
  );
}
