// 窗口里经 Rust 做的事（src-tauri/src/preview.rs、remote_image.rs）：
// jade --web 的网页在桌面版的窗口里时（web.tsx）：HTML 预览、网上的图片（有缓存）。
// 终端两边都经 jade --web 的 node-pty（plugins/webui/terminal.ts）；工作区的文件、附件的图片、"用默认程序打开"也在 jade 那边（/api）
// 启动页找/装 jade 在 apps/desktop/src/main.tsx

import { invoke } from "@tauri-apps/api/core";
import type { PanelHost } from "./panel.ts";

/** 右栏里浏览器做不到的：HTML 预览（preview.rs）、网上的图片（remote_image.rs） */
export const tauriPanel: Pick<PanelHost, "remoteImageUrl" | "previewUrl"> = {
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
};
