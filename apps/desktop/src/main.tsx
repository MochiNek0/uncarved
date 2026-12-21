// 桌面版的启动页（本地的 index.html，docs/design/web.md 第 5 节）：窗口的界面由 jade 自己提供（jade --web），这一页只管把它起来。
// 找 jade（Rust 的 jade_status）；找不到时是装 jade 的页（Setup.tsx，npm install -g）；找到了就让 Rust 起 jade --web（web_start），
// 拿到网址后窗口打开它。jade --web 自己退出时 Rust 把窗口送回这一页，带着 ?exited=<原因>：这时说原因，可以重来、更新 jade。
//
// 窗口自己存的东西（设置、加过的文件夹、更新检查的时间）原来在这一页的 localStorage 里；网页换了 origin 拿不到，
// 所以打开时带在网址的 # 后面（carry），网页那边只在自己还没有时收下（apps/jade/webui/src/carry.ts）

import "./prefs.ts";
import { Channel, invoke } from "@tauri-apps/api/core";
import { createSignal, Match, onMount, Switch } from "solid-js";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web";
import { messages } from "./i18n.ts";
import { I } from "./icons.tsx";
import { Setup, type SetupState } from "./Setup.tsx";
import { WindowControls } from "./Window.tsx";
import "./styles.css";

interface JadeStatus {
  jade: string | null;
  node: string | null;
  npm: string | null;
}

type JadeEvent = { type: "line"; line: string } | { type: "exit"; code: number | null; stderr: string };

const tauriSetup = {
  status: (refresh: boolean) => invoke<JadeStatus>("jade_status", { refresh }),
  async install(line: (line: string) => void): Promise<number | null> {
    const events = new Channel<JadeEvent>();
    const done = new Promise<number | null>((resolve) => {
      events.onmessage = (e) => (e.type === "line" ? line(e.line) : resolve(e.code));
    });
    await invoke("jade_install", { onEvent: events });
    return done;
  },
};

/** 带给网页的 localStorage 键（prefs.ts、updates.ts，和以前记的文件夹） */
const CARRY = ["jade.prefs", "jade.updateCheck", "jade.updateCheck:prerelease", "jade.folders", "jade.lastFolder"];
/** 装 jade 的页留着 npm 输出的这么多行 */
const SETUP_LOG = 200;

const m = messages(
  {
    exited: "jade stopped.",
    failed: "jade could not start the window.",
    tooOld: "This jade is too old for this app. Update jade, then it will start.",
    again: "Start again",
    update: "Update jade",
    installedNotFound: "npm says jade is installed, but it is still not found. Check that npm's global folder is on PATH, then Check again.",
  },
  {
    exited: "jade 停了。",
    failed: "jade 没能把窗口起来。",
    tooOld: "装的 jade 太旧，这个版本的桌面版用不了。更新 jade 后就能启动。",
    again: "重新启动",
    update: "更新 jade",
    installedNotFound: "npm 说装好了，但还是找不到 jade。看看 npm 的全局目录在不在 PATH 里，然后点“重新检查”。",
  },
);

function carry(): string {
  const out: Record<string, string> = {};
  for (const k of CARRY) {
    const v = localStorage.getItem(k);
    if (v !== null) out[k] = v;
  }
  return Object.keys(out).length ? `#carry=${encodeURIComponent(JSON.stringify(out))}` : "";
}

/** 没装 Node 时 Setup 指去的下载页：open_url 只放行它（和桌面版的发布页） */
const openUrl = (url: string) => invoke<void>("open_url", { url });

/** Rust 的 JADE_TOO_OLD（src-tauri/src/lib.rs）：装的 jade 没有 --web */
const TOO_OLD = "jade is too old for this app";

function hideSplash() {
  const el = document.getElementById("splash");
  if (!el) return;
  el.classList.add("gone");
  setTimeout(() => el.remove(), 300);
}

function Launcher() {
  const [st, setSt] = createStore<{ setup?: SetupState; error?: string; exited?: boolean }>({});
  const [busy, setBusy] = createSignal(false);

  /** 找 jade，找到了就起 jade --web、打开它。justInstalled：刚装完还找不到时在日志里说一句 */
  async function start(refresh: boolean, justInstalled = false) {
    if (busy()) return;
    setBusy(true);
    try {
      const found = await tauriSetup.status(refresh).catch(() => undefined);
      if (found && !found.jade) {
        const log = st.setup?.log ?? [];
        setSt({ error: undefined, setup: { phase: "missing", ...(found.node ? { node: found.node } : {}), npm: !!found.npm, log: justInstalled ? [...log, m().installedNotFound] : log } });
        hideSplash();
        return;
      }
      const url = await invoke<string>("web_start");
      location.replace(url + carry());
    } catch (e) {
      setSt({ setup: undefined, exited: false, error: e instanceof Error ? e.message : String(e) });
      hideSplash();
    } finally {
      setBusy(false);
    }
  }

  async function recheck() {
    if (!st.setup || st.setup.phase === "installing") return;
    setSt("setup", "phase", "checking");
    await start(true);
  }

  /** 正在装：下面先 await 了一次 jade_status 才把 phase 设成 installing，连点两下不能起两个 npm */
  let installing = false;

  /** npm install -g @uncarved/jade：没装时是装，装了旧的时是更新 */
  async function installJade() {
    if (installing || st.setup?.phase === "installing") return;
    installing = true;
    try {
      await install();
    } finally {
      installing = false;
    }
  }

  async function install() {
    const found = await tauriSetup.status(false).catch(() => undefined);
    setSt({ error: undefined, setup: { phase: "installing", ...(found?.node ? { node: found.node } : {}), npm: !!found?.npm, log: [] } });
    let code: number | null;
    try {
      code = await tauriSetup.install((line) => {
        setSt("setup", "log", (log) => [...log, line].slice(-SETUP_LOG));
      });
    } catch (e) {
      setSt("setup", "log", (log) => [...log, e instanceof Error ? e.message : String(e)]);
      setSt("setup", "phase", "failed");
      return;
    }
    if (code !== 0) {
      setSt("setup", "phase", "failed");
      return;
    }
    await start(true, true);
  }

  onMount(() => {
    const exited = new URLSearchParams(location.search).get("exited");
    if (exited !== null) {
      history.replaceState(null, "", location.pathname);
      setSt({ exited: true, error: exited });
      hideSplash();
      return;
    }
    void start(false);
  });

  return (
    <div class="launcher">
      <div class="window-bar" data-tauri-drag-region>
        <WindowControls />
      </div>
      <Switch>
        <Match when={st.setup}>{(s) => <Setup app={{ installJade, recheck }} setup={s()} openUrl={openUrl} />}</Match>
        <Match when={st.error !== undefined && st.error.includes(TOO_OLD)}>
          <div class="setup launcher-error">
            <h2>
              <I.error size={18} /> {m().tooOld}
            </h2>
            <div class="row">
              <button class="primary" disabled={busy()} onClick={() => void installJade()}>
                <I.download size={14} /> {m().update}
              </button>
              <button disabled={busy()} onClick={() => void start(true)}>
                {m().again}
              </button>
            </div>
          </div>
        </Match>
        <Match when={st.error !== undefined}>
          <div class="setup launcher-error">
            <h2>
              <I.error size={18} /> {st.exited ? m().exited : m().failed}
            </h2>
            <pre class="setup-log">{st.error}</pre>
            <div class="row">
              <button class="primary" disabled={busy()} onClick={() => void start(true)}>
                {m().again}
              </button>
              <button disabled={busy()} onClick={() => void installJade()}>
                <I.download size={14} /> {m().update}
              </button>
            </div>
          </div>
        </Match>
      </Switch>
    </div>
  );
}

render(() => <Launcher />, document.getElementById("root")!);
