// web_fetch、web_search 在对话里怎么显示（登记到 renderers@1）。从旧 jade 的 ui/renderers.ts 移植。

import type { CardBlock, ToolRenderer } from "@uncarved/jade-api/services";

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);
const args = (input: unknown) => (input !== null && typeof input === "object" ? input : {}) as Record<string, unknown>;

/** web_fetch 的结果是 "URL: …" 等几行、空一行、markdown 正文：桌面版的卡片里是正文。图片由桌面版自己显示 */
function pageCard(text: string): CardBlock[] | undefined {
  const at = text.indexOf("\n\n");
  if (!text.startsWith("URL: ") || at < 0) return undefined;
  return [{ type: "markdown", text: text.slice(at + 2) }];
}

export const webRenderers: ToolRenderer[] = [
  {
    tool: "web_fetch",
    summary: (input) => clip(String(args(input).url ?? ""), 120),
    result: ({ text, isError }) => {
      const card = isError ? undefined : pageCard(text);
      return card ? { card } : undefined;
    },
  },
  { tool: "web_search", summary: (input) => clip(String(args(input).query ?? ""), 120) },
];
