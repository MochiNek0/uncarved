// 窗口里经 Rust 做的事（src-tauri/src/lib.rs、panel.rs、preview.rs、remote_image.rs）：
// - 启动页（main.tsx）：找 jade、用 npm 装 jade；
// - jade --web 的网页在桌面版的窗口里时（web.tsx）：终端、HTML 预览、网上的图片（有缓存）。
// 工作区的文件、附件的图片、"用默认程序打开"在 jade 那边（/api），不在这里

import { Channel, invoke } from "@tauri-apps/api/core";
import type { JadeSetup, JadeStatus } from "./app.ts";
import type { PanelHost } from "./panel.ts";

type JadeEvent = { type: "line"; line: string } | { type: "exit"; code: number | null; stderr: string };

/** 找 jade、用 npm 装 jade（Rust 那边的 jade_status、jade_install） */
export const tauriSetup: JadeSetup = {
  status: (refresh) => invoke<JadeStatus>("jade_status", { refresh }),
  async install(line) {
    const events = new Channel<JadeEvent>();
    const done = new Promise<number | null>((resolve) => {
      events.onmessage = (e) => (e.type === "line" ? line(e.line) : resolve(e.code));
    });
    await invoke("jade_install", { onEvent: events });
    return done;
  },
};

type TermEvent = { type: "data"; data: string } | { type: "exit"; code: number | null };

/** 右栏里浏览器做不到的：终端（panel.rs）、HTML 预览（preview.rs）、网上的图片（remote_image.rs） */
export const tauriPanel: Pick<PanelHost, "remoteImageUrl" | "previewUrl" | "shells" | "startTerm"> = {
  async remoteImageUrl(url) {
    const bytes = await invoke<ArrayBuffer>("fetch_image", { url });
    // Rust 那边只收 PNG、JPEG、GIF、WebP、SVG；前四种看文件头就认得，SVG 要标上类型 <img> 才显示
    const head = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
    const raster = [[0x89, 0x50], [0xff, 0xd8], [0x47, 0x49], [0x52, 0x49]].some(([a, b]) => head[0] === a && head[1] === b);
    return URL.createObjectURL(new Blob([bytes], raster ? {} : { type: "image/svg+xml" }));
  },
  async previewUrl(cwd, path) {
    // base 是 127.0.0.1 上预览服务里这个工作区的前缀（带令牌，preview.rs）
    const { base } = await invoke<{ base: string }>("preview_root", { cwd });
    return `${base}${path.split("/").map(encodeURIComponent).join("/")}`;
  },
  shells: () => invoke("term_shells"),
  async startTerm(cwd, shell, size, on) {
    const events = new Channel<TermEvent>();
    events.onmessage = (e) => (e.type === "data" ? on.data(e.data) : on.exit(e.code));
    const id = await invoke<number>("term_start", { cwd, shell, cols: size.cols, rows: size.rows, onEvent: events });
    return {
      write: (data) => void invoke("term_write", { id, data }).catch(() => {}),
      resize: (cols, rows) => void invoke("term_resize", { id, cols, rows }).catch(() => {}),
      close: () => void invoke("term_stop", { id }).catch(() => {}),
    };
  },
};
