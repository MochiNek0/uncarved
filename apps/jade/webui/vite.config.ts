import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

// jade-api 的 rpc、frontend（补全的函数）、usage（金额的写法）是纯 TypeScript，直接用源码（不用先 build 出 dist）
const src = (file: string) => fileURLToPath(new URL(`../../../packages/jade-api/src/${file}`, import.meta.url));

// 启动画面（web.html）的 logo：写成 data URI，不依赖静态目录之外的路径
const logo = `data:image/svg+xml;base64,${readFileSync(new URL("../assets/logo.svg", import.meta.url)).toString("base64")}`;
const splashLogo = { name: "splash-logo", transformIndexHtml: (html: string) => html.replace('src="../assets/logo.svg"', `src="${logo}"`) };

// jade --web 的界面（web.html → src/web.tsx）：构建到 jade/webui 插件的 ui/ 里，跟着 jade 发布（docs/design/web.md 4.5、第 9 节第 4 步）
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  publicDir: fileURLToPath(new URL("./public", import.meta.url)),
  plugins: [solid(), splashLogo],
  resolve: {
    alias: {
      "@uncarved/jade-api/rpc": src("rpc.ts"),
      "@uncarved/jade-api/frontend": src("frontend.ts"),
      "@uncarved/jade-api/usage": src("usage.ts"),
    },
  },
  clearScreen: false,
  build: {
    target: "es2022",
    outDir: fileURLToPath(new URL("../plugins/webui/ui", import.meta.url)),
    emptyOutDir: true,
    rollupOptions: {
      input: { web: fileURLToPath(new URL("./web.html", import.meta.url)) },
    },
  },
});
