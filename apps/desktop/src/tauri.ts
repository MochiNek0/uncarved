// 窗口里的 Spawn：Rust 那边（src-tauri/src/lib.rs）起 jade，经 Channel 把它的每一行交过来；右栏的文件和终端也在这里接到 Rust

import { Channel, invoke } from "@tauri-apps/api/core";
import type { JadeSetup, JadeStatus } from "./app.ts";
import type { Spawn } from "./jade.ts";
import type { PanelHost } from "./panel.ts";

type JadeEvent = { type: "line"; line: string } | { type: "exit"; code: number | null; stderr: string };

export const tauriSpawn: Spawn = async (cwd, on) => {
  const events = new Channel<JadeEvent>();
  events.onmessage = (e) => (e.type === "line" ? on.line(e.line) : on.exit(e.code, e.stderr));
  const id = await invoke<number>("jade_start", { cwd, onEvent: events });
  return {
    write: (line) => void invoke("jade_send", { id, line }).catch(() => {}),
    close: () => void invoke("jade_stop", { id }).catch(() => {}),
  };
};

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

/** 右栏的工作区文件和终端（Rust 那边的 panel.rs） */
export const tauriPanel: PanelHost = {
  listDir: (cwd, path, checkIgnored) => invoke("list_dir", { cwd, path, checkIgnored }),
  readText: (cwd, path) => invoke("read_text", { cwd, path }),
  async imageUrl(cwd, path) {
    // read_image 只读那四种图片，并且限大小
    const full = /^(?:\/|[a-z]:\/)/i.test(path) ? path : `${cwd.replace(/[\\/]+$/, "")}/${path}`;
    const bytes = await invoke<ArrayBuffer>("read_image", { path: full });
    return URL.createObjectURL(new Blob([bytes]));
  },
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
