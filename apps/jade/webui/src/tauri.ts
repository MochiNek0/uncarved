// 窗口里经 Rust 做的事（src-tauri/src/remote_image.rs）：
// jade --web 的网页在桌面版的窗口里时（web.tsx）：网上的图片（有缓存，Rust 的 reqwest 下载）。
// 终端（/api/shells、/ws/term，plugins/webui/terminal.ts）和 HTML 预览（preview.ts）都在 jade 那边；工作区的文件、附件的图片、"用默认程序打开"也在 jade 那边（/api）
// 启动页找/装 jade 在 apps/desktop/src/main.tsx

import { invoke } from "@tauri-apps/api/core";
import type { PanelHost } from "./panel.ts";

/** 右栏里浏览器做不到的：网上的图片（remote_image.rs），下载后给 blob: 网址 */
export const tauriPanel: Pick<PanelHost, "remoteImageUrl"> = {
  async remoteImageUrl(url) {
    const bytes = await invoke<ArrayBuffer>("fetch_image", { url });
    // Rust 那边只收 PNG、JPEG、GIF、WebP、SVG；前四种看文件头就认得，SVG 要标上类型 <img> 才显示
    const head = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
    const raster = [[0x89, 0x50], [0xff, 0xd8], [0x47, 0x49], [0x52, 0x49]].some(([a, b]) => head[0] === a && head[1] === b);
    return URL.createObjectURL(new Blob([bytes], raster ? {} : { type: "image/svg+xml" }));
  },
};
