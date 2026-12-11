import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

// jade-api 的 rpc、frontend（补全的函数）、usage（金额的写法）是纯 TypeScript，直接用源码（不用先 build 出 dist）
const src = (file: string) => fileURLToPath(new URL(`../../packages/jade-api/src/${file}`, import.meta.url));

// 启动画面（index.html）的 logo：开发服务器不给 ../jade 下的文件，开发和打包都直接写成 data URI
const logo = `data:image/svg+xml;base64,${readFileSync(new URL("../jade/assets/logo.svg", import.meta.url)).toString("base64")}`;
const splashLogo = { name: "splash-logo", transformIndexHtml: (html: string) => html.replace('src="../jade/assets/logo.svg"', `src="${logo}"`) };

export default defineConfig({
  plugins: [solid(), splashLogo],
  resolve: { alias: { "@uncarved/jade-api/rpc": src("rpc.ts"), "@uncarved/jade-api/frontend": src("frontend.ts"), "@uncarved/jade-api/usage": src("usage.ts") } },
  // Tauri 的开发服务器：固定端口，出错时不要换端口
  server: { port: 1420, strictPort: true },
  clearScreen: false,
  build: { target: "es2022", outDir: "dist" },
});
