import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

// 启动画面（index.html）的 logo：开发服务器不给 ../jade 下的文件，开发和打包都直接写成 data URI
const logo = `data:image/svg+xml;base64,${readFileSync(new URL("../jade/assets/logo.svg", import.meta.url)).toString("base64")}`;
const splashLogo = { name: "splash-logo", transformIndexHtml: (html: string) => html.replace('src="../jade/assets/logo.svg"', `src="${logo}"`) };

// 桌面壳只构建本地启动页（index.html → src/main.tsx）；主界面在 apps/jade/webui/
export default defineConfig({
  plugins: [solid(), splashLogo],
  // Tauri 的开发服务器：固定端口，出错时不要换端口
  server: { port: 1420, strictPort: true },
  clearScreen: false,
  build: { target: "es2022", outDir: "dist" },
});
