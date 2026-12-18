import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vite";
import base from "./vite.config.ts";

// jade --web 的界面（web.html → src/web.tsx）：构建到 jade/webui 插件的 ui/ 里，跟着 jade 发布（docs/design/web.md 4.5）
export default mergeConfig(
  base,
  defineConfig({
    build: {
      outDir: fileURLToPath(new URL("../jade/plugins/webui/ui", import.meta.url)),
      emptyOutDir: true,
      rollupOptions: { input: { web: fileURLToPath(new URL("./web.html", import.meta.url)) } },
    },
  }),
);
