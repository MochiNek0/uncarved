// 右栏的终端 tab（外框在 Panel.tsx）：xterm.js 画，jade --web 里的伪终端（node-pty，plugins/webui/terminal.ts）跑 shell。
// tab 不选中时只是藏起来，shell 照常跑；关掉 tab 才结束 shell。shell 退出后 tab 留着（调暗），看得到最后的输出，
// 按回车在同一个文件夹用同一种 shell 再起一个。
// 有选中的文字时 Ctrl+C 复制，没有时照常发给 shell（中断）；粘贴走浏览器的粘贴

import { FitAddon } from "@xterm/addon-fit";
import { type ITheme, Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { createEffect, createSignal, For, on, onCleanup, onMount, Show } from "solid-js";
import { messages } from "../i18n.ts";
import type { PanelHost, TermHandle } from "../panel.ts";
import { prefs, touch } from "../prefs.ts";
import { I } from "./icons.tsx";

const m = messages(
  { exited: (code: string) => `[The process exited${code}]`, failed: (e: string) => `Cannot start the terminal: ${e}`, restart: "Press Enter to start it again.", lost: "Connection lost. Reconnecting…", fresh: "The earlier shell has ended. This is a new one." },
  { exited: (code: string) => `[进程已退出${code}]`, failed: (e: string) => `终端起不来：${e}`, restart: "按回车重新启动。", lost: "连接断了，正在重连…", fresh: "原来的 shell 已经结束，这是新开的。" },
);

/** 断线后隔这么久再接，最后一个用到底；看得见时试这么多次还不成就算了 */
const RETRY_MS = [300, 1000, 2000, 5000, 10_000];
const RETRIES = 12;

/** 大小停下来这么久再量：手机的键盘弹出来、收起来时一路都在变，每变一下 shell 都要重画 */
const RESIZE_MS = 80;

/** 照着窗口现在的主题取颜色 */
function theme(): ITheme {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  return { background: v("--bg"), foreground: v("--fg"), cursor: v("--fg"), cursorAccent: v("--bg"), selectionBackground: v("--accent-soft") || v("--bg-hover") };
}

/** @param props.onExit shell 退出了（true）、又起来了（false） */
export function Terminal(props: { host: PanelHost; cwd: string; shell: string; termId?: string; shown: boolean; onExit: (exited: boolean) => void; onTermId?: (id: string | undefined) => void }) {
  let box!: HTMLDivElement;
  const term = new XTerm({
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "monospace",
    fontSize: 13,
    // xterm 6 用 canvas 量字高，取整后比 Cascadia Code 真正的上下沿矮零点几像素，g、j、y 的尾巴正好贴底，行一裁就缺一截：留一点行距
    lineHeight: 1.1,
    // 藏着的不闪（下面跟着 shown 变）
    cursorBlink: props.shown,
    // 手机内存小，键盘弹出来时每行都要重新折
    scrollback: touch() ? 1500 : 5000,
    theme: theme(),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  let handle: TermHandle | undefined;
  let gone = false;
  /** shell 退出了（或起不来）：这时按回车重新起，别的键不管 */
  let exited = false;
  /** 第几次起的 shell：重新起了以后，上一个迟到的事件不管 */
  let run = 0;
  /** 屏幕上的键盘没有的键。Ctrl 按下后管下一个字母 */
  const [ctrl, setCtrl] = createSignal(false);
  const arrow = (c: string) => () => `\x1b${term.modes.applicationCursorKeysMode ? "O" : "["}${c}`;
  const KEYS = [
    { name: "Esc", keys: () => "\x1b" },
    { name: "Tab", keys: () => "\t" },
    { name: "Ctrl" },
    { name: "Ctrl+C", keys: () => "\x03" },
    { name: "Left", icon: I.back, keys: arrow("D") },
    { name: "Up", icon: I.send, keys: arrow("A") },
    { name: "Down", icon: I.downKey, keys: arrow("B") },
    { name: "Right", icon: I.rightKey, keys: arrow("C") },
  ];
  const press = (k: (typeof KEYS)[number]) => {
    if (!k.keys) setCtrl(!ctrl());
    else if (!exited) handle?.write(k.keys());
  };
  /** 量一下大小：藏着（宽 0）时不量 */
  const refit = () => {
    if (box.clientWidth > 0 && box.clientHeight > 0) fit.fit();
  };

  term.attachCustomKeyEventHandler((e) => {
    if (e.type === "keydown" && e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "c" && term.hasSelection()) {
      void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
      term.clearSelection();
      return false;
    }
    return true;
  });

  onMount(() => {
    term.open(box);
    refit();
    let resizing: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      clearTimeout(resizing);
      resizing = setTimeout(refit, RESIZE_MS);
    });
    ro.observe(box);
    onCleanup(() => {
      clearTimeout(resizing);
      ro.disconnect();
    });
    term.onData((d) => {
      if (exited) {
        if (d === "\r") start();
        return;
      }
      if (ctrl() && /^[a-z@[\\\]^_ ]$/i.test(d)) {
        setCtrl(false);
        d = String.fromCharCode(d.toUpperCase().charCodeAt(0) & 0x1f);
      }
      handle?.write(d);
    });
    // xterm 不管手指：上下滑翻看以前的输出。全屏的程序（less、vim）没有以前的输出，滑动当方向键
    let last: number | undefined;
    let rest = 0;
    const row = () => box.clientHeight / term.rows;
    const drag = (e: TouchEvent) => {
      const y = e.touches.length === 1 ? e.touches[0]!.clientY : undefined;
      if (y === undefined || last === undefined) {
        last = y;
        return;
      }
      rest += last - y;
      last = y;
      const lines = Math.trunc(rest / row());
      if (!lines) return;
      rest -= lines * row();
      e.preventDefault();
      if (term.buffer.active.type === "normal") term.scrollLines(lines);
      else if (!exited) handle?.write(arrow(lines > 0 ? "B" : "A")().repeat(Math.abs(lines)));
    };
    box.addEventListener("touchstart", (e) => {
      last = e.touches.length === 1 ? e.touches[0]!.clientY : undefined;
      rest = 0;
    }, { passive: true });
    box.addEventListener("touchmove", drag, { passive: false });
    term.onResize(({ cols, rows }) => handle?.resize(cols, rows));
    start(props.termId);
  });

  const ended = (text: string) => {
    handle = undefined;
    exited = true;
    props.onExit(true);
    term.write(`${text}\r\n\x1b[2m${m().restart}\x1b[0m\r\n`);
  };
  /** 服务端那边的 shell；知道它退出了就没有了 */
  let termId = props.termId;
  // onCleanup 里 props 可能已经取不到了
  const { host } = props;
  /** 断线了：盖在终端上说，不写进屏幕——接上后只补错过的输出，写进去的字会把 vim 这类全屏程序的画面弄乱 */
  const [offline, setOffline] = createSignal(false);
  let retry: { timer: ReturnType<typeof setTimeout>; go: () => void } | undefined;
  /** 过一会儿带着原来的 id 再接。看不见时不试：手机在后台时网络本来就不通，回来时马上接 */
  function again(tries: number) {
    const go = () => {
      if (document.visibilityState !== "visible" || !retry) return;
      clearTimeout(retry.timer);
      retry = undefined;
      if (!gone) start(termId, tries);
    };
    retry = { go, timer: setTimeout(go, RETRY_MS[Math.min(tries, RETRY_MS.length) - 1]) };
  }
  const wake = () => retry?.go();
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("online", wake);
  onCleanup(() => {
    document.removeEventListener("visibilitychange", wake);
    window.removeEventListener("online", wake);
    clearTimeout(retry?.timer);
  });
  /** 起 shell：第一次（可携带 termId 重连恢复屏幕）和退出后按回车时 */
  function start(reattachId?: string, tries = 0) {
    const mine = ++run;
    // 同一个屏幕接着用：只要断线以后的输出
    const resume = tries > 0 && reattachId !== undefined;
    if (exited) term.write("\r\n");
    exited = false;
    props.onExit(false);
    props.host
      .startTerm(props.cwd, props.shell, { cols: term.cols, rows: term.rows, ...(reattachId ? { id: reattachId, resume } : {}) }, {
        ready: (id, reattached) => {
          if (mine !== run) return;
          termId = id;
          setOffline(false);
          if (tries && !reattached) term.write(`\r\n\x1b[2m${m().fresh}\x1b[0m\r\n`);
          props.onTermId?.(id);
        },
        lost: () => {
          if (mine !== run || gone) return;
          handle = undefined;
          setOffline(true);
          again(1);
        },
        replay: (d) => {
          if (mine !== run) return;
          term.reset();
          term.write(d);
        },
        data: (d) => mine === run && term.write(d),
        exit: (code) => {
          if (mine !== run) return;
          termId = undefined;
          ended(`\r\n\x1b[2m${m().exited(code === null ? "" : `: ${code}`)}\x1b[0m`);
        },
      })
      .then((h) => {
        // 关了 tab、又重新起了，或者还没拿到就已经退出了
        if (gone || mine !== run || exited) return h.close();
        handle = h;
        // 起 shell 期间大小可能变了
        h.resize(term.cols, term.rows);
      })
      .catch((e: unknown) => {
        if (mine !== run || gone) return;
        if (tries && tries < RETRIES) return again(tries + 1);
        setOffline(false);
        ended(`\x1b[31m${m().failed(e instanceof Error ? e.message : String(e))}\x1b[0m`);
      });
  }

  // 选中时量大小、拿到焦点
  createEffect(
    on(
      () => props.shown,
      (shown) => {
        term.options.cursorBlink = shown;
        if (shown)
          requestAnimationFrame(() => {
            // 这一帧之前 tab 关了：xterm 已经 dispose
            if (gone) return;
            refit();
            term.focus();
          });
      },
    ),
  );
  // 换主题（包括跟着系统换）时换颜色
  const dark = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
  const recolor = () =>
    requestAnimationFrame(() => {
      if (!gone) term.options.theme = theme();
    });
  createEffect(on(prefs.theme, recolor, { defer: true }));
  dark?.addEventListener("change", recolor);

  onCleanup(() => {
    gone = true;
    run++;
    dark?.removeEventListener("change", recolor);
    handle?.close();
    // 正断着线（或者断了还没发现）时，上面这句到不了服务端，shell 会一直留到宽限期结束
    if (termId) host.endTerm(termId);
    term.dispose();
  });

  // 留白在外层：FitAddon 按 xterm 父元素的宽高算行列，父元素带 padding 时（border-box）会多算，右边和最下面一行被裁掉。
  // class 不叫 terminal：xterm 给它自己的根元素加的就是 "terminal xterm"，同名的样式会再套一遍到 xterm 上
  return (
    <div class="panel-term" style={{ position: "relative" }}>
      <div class="panel-term-screen" ref={box} />
      <Show when={offline()}>
        <div role="status" style={{ position: "absolute", top: "8px", right: "16px", "z-index": 1, padding: "2px 8px", "border-radius": "var(--radius-sm)", background: "var(--bg-hover)", color: "var(--fg)", "font-size": "var(--text-sm)" }}>
          {m().lost}
        </div>
      </Show>
      <Show when={touch()}>
        <div class="panel-term-keys">
          <For each={KEYS}>
            {(k) => (
              // 按下时不抢走焦点：键盘不收起来
              <button aria-label={k.name} aria-pressed={k.keys ? undefined : ctrl()} classList={{ on: !k.keys && ctrl() }} onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={() => press(k)}>
                {k.icon ? k.icon({ size: 16 }) : k.name}
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
