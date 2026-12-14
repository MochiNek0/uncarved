// 右栏的终端 tab（外框在 Panel.tsx）：xterm.js 画，Rust 一侧的伪终端跑 shell（panel.rs）。
// tab 不选中时只是藏起来，shell 照常跑；关掉 tab 才结束 shell。shell 退出后 tab 留着，看得到最后的输出。
// 有选中的文字时 Ctrl+C 复制，没有时照常发给 shell（中断）；粘贴走浏览器的粘贴

import { FitAddon } from "@xterm/addon-fit";
import { type ITheme, Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { createEffect, on, onCleanup, onMount } from "solid-js";
import { messages } from "../i18n.ts";
import type { PanelHost, TermHandle } from "../panel.ts";
import { prefs } from "../prefs.ts";

const m = messages(
  { exited: (code: string) => `[The process exited${code}]`, failed: (e: string) => `Cannot start the terminal: ${e}` },
  { exited: (code: string) => `[进程已退出${code}]`, failed: (e: string) => `终端起不来：${e}` },
);

/** 照着窗口现在的主题取颜色 */
function theme(): ITheme {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  return { background: v("--bg"), foreground: v("--fg"), cursor: v("--fg"), cursorAccent: v("--bg"), selectionBackground: v("--accent-soft") || v("--bg-hover") };
}

export function Terminal(props: { host: PanelHost; cwd: string; shell: string; shown: boolean }) {
  let box!: HTMLDivElement;
  const term = new XTerm({
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "monospace",
    fontSize: 13,
    cursorBlink: true,
    scrollback: 5000,
    theme: theme(),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  let handle: TermHandle | undefined;
  let gone = false;
  /** 量一下大小：藏着（宽 0）时不量 */
  const refit = () => {
    if (box.clientWidth > 0 && box.clientHeight > 0) fit.fit();
  };

  term.attachCustomKeyEventHandler((e) => {
    if (e.type === "keydown" && e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "c" && term.hasSelection()) {
      void navigator.clipboard.writeText(term.getSelection());
      term.clearSelection();
      return false;
    }
    return true;
  });

  onMount(() => {
    term.open(box);
    refit();
    const ro = new ResizeObserver(refit);
    ro.observe(box);
    onCleanup(() => ro.disconnect());
    props.host
      .startTerm(props.cwd, props.shell, { cols: term.cols, rows: term.rows }, {
        data: (d) => term.write(d),
        exit: (code) => term.write(`\r\n\x1b[2m${m().exited(code === null ? "" : `: ${code}`)}\x1b[0m\r\n`),
      })
      .then((h) => {
        if (gone) return h.close();
        handle = h;
        term.onData((d) => h.write(d));
        term.onResize(({ cols, rows }) => h.resize(cols, rows));
        // 起 shell 期间大小可能变了
        h.resize(term.cols, term.rows);
      })
      .catch((e: unknown) => term.write(`\x1b[31m${m().failed(e instanceof Error ? e.message : String(e))}\x1b[0m\r\n`));
  });

  // 选中时量大小、拿到焦点
  createEffect(
    on(
      () => props.shown,
      (shown) => {
        if (shown)
          requestAnimationFrame(() => {
            refit();
            term.focus();
          });
      },
    ),
  );
  // 换主题（包括跟着系统换）时换颜色
  const dark = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
  const recolor = () => requestAnimationFrame(() => (term.options.theme = theme()));
  createEffect(on(prefs.theme, recolor, { defer: true }));
  dark?.addEventListener("change", recolor);

  onCleanup(() => {
    gone = true;
    dark?.removeEventListener("change", recolor);
    handle?.close();
    term.dispose();
  });

  // 留白在外层：FitAddon 按 xterm 父元素的宽高算行列，父元素带 padding 时（border-box）会多算，右边和最下面一行被裁掉。
  // class 不叫 terminal：xterm 给它自己的根元素加的就是 "terminal xterm"，同名的样式会再套一遍到 xterm 上
  return (
    <div class="panel-term">
      <div class="panel-term-screen" ref={box} />
    </div>
  );
}
