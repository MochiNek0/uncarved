import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

// jade-api 的 rpc、frontend（补全的函数）是纯 TypeScript，直接用源码（不用先 build 出 dist）
const src = (file: string) => fileURLToPath(new URL(`../../packages/jade-api/src/${file}`, import.meta.url));

export default defineConfig({
  plugins: [solid()],
  resolve: { alias: { "@uncarved/jade-api/rpc": src("rpc.ts"), "@uncarved/jade-api/frontend": src("frontend.ts") } },
  // Tauri 的开发服务器：固定端口，出错时不要换端口
  server: { port: 1420, strictPort: true },
  clearScreen: false,
  build: { target: "es2022", outDir: "dist" },
});
