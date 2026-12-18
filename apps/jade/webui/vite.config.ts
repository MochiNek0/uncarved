import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

// jade-api 的 rpc 是纯 TypeScript 核心契约，直接用源码（不用先 build 出 dist）
const src = (file: string) => fileURLToPath(new URL(`../../../packages/jade-api/src/${file}`, import.meta.url));

// 启动画面（web.html）的 logo：写成 data URI，不依赖静态目录之外的路径
const logo = `data:image/svg+xml;base64,${readFileSync(new URL("../assets/logo.svg", import.meta.url)).toString("base64")}`;
const splashLogo = { name: "splash-logo", transformIndexHtml: (html: string) => html.replace('src="../assets/logo.svg"', `src="${logo}"`) };

// 把不常变的大依赖拆成单独的 chunk：assets 是 immutable 缓存，改界面时浏览器还能复用这些依赖；每块也都在 Vite 的 500 kB 警告线以下。
// xterm 只在 Terminal 的动态 import 里，不放进这里，让它单独成为按需加载的 Terminal chunk
const VENDOR_CHUNKS: Record<string, readonly string[]> = {
  markdown: ["markdown-it", "markdown-it-cjk-friendly", "linkify-it", "mdurl", "uc.micro", "punycode"],
  hljs: ["highlight.js"],
  temml: ["temml"],
  icons: ["lucide-solid"],
  semver: ["semver"],
};

function manualChunks(id: string): string | undefined {
  const file = id.replaceAll("\\", "/");
  for (const [chunk, pkgs] of Object.entries(VENDOR_CHUNKS)) {
    if (pkgs.some((pkg) => file.includes(`/node_modules/${pkg}/`))) return chunk;
  }
  return undefined;
}

// jade --web 的界面（web.html → src/web.tsx）：构建到 jade/webui 插件的 ui/ 里，跟着 jade 发布（docs/design/web.md 4.5、第 9 节第 4 步）
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  publicDir: fileURLToPath(new URL("./public", import.meta.url)),
  plugins: [solid(), splashLogo],
  resolve: {
    alias: {
      "@uncarved/jade-api/rpc": src("rpc.ts"),
    },
  },
  clearScreen: false,
  build: {
    target: "es2022",
    outDir: fileURLToPath(new URL("../plugins/webui/ui", import.meta.url)),
    emptyOutDir: true,
    rollupOptions: {
      input: { web: fileURLToPath(new URL("./web.html", import.meta.url)) },
      output: { manualChunks },
    },
  },
});
