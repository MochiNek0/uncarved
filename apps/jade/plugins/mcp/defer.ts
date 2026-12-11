// MCP 工具的延迟加载：服务多了，工具定义每次请求都带着，往往比对话本身还大。
// 所有 MCP 工具的定义合计超过预算（deferTokens，默认上下文窗口的 10%）时，请求里不放它们的定义，
// 系统提示词里只按服务列出工具名；模型用 mcp_search 按关键词（或完整的工具名）找，找到的工具从下一步起放回请求。
//
// 工具本身一直注册在内核里，只在 context.build 里把没加载的定义从请求中拿掉：执行、审批（按工具名、effect）都和不延迟时一样。
// 会话的工具表要到下一项工作才重挂，所以不能等找到了再注册。
// 加载过的工具在会话里一直留着（只增不减）。每加载一次请求的工具列表就变一次；工具定义排在请求的最前面
// （Anthropic、OpenAI 的缓存前缀都是工具、系统提示词、消息），所以那次请求整段重新写缓存，长会话里代价不小：
// 提示词和工具说明都让模型一次把要用的工具找齐。
// 哪些加载过从历史里推出来（mcp_search 结果里的 "Loaded tools:" 一行、模型调用过的工具），恢复会话后照样在；
// 压缩掉了的也记在内存里，同一个进程里不会丢。

import type { Block, Message, Tool } from "uncarved";
import { estimateTokens } from "./project.ts";

export const SEARCH_TOOL = "mcp_search";
/** 没有上下文窗口可参照时的预算 */
const FALLBACK_BUDGET = 10_000;
/** 默认：上下文窗口的这么多 */
const DEFAULT_SHARE = 0.1;
const DEFAULT_MATCHES = 5;
const MAX_MATCHES = 20;
/** 搜索结果里每个工具的说明最多多长 */
const MAX_DESCRIPTION = 400;
const LOADED = "Loaded tools: ";

/** 一个可以延迟的 MCP 工具 */
export interface Deferrable {
  /** 交给模型的名字 mcp__<服务>__<工具> */
  name: string;
  server: string;
  description: string;
  /** 定义（名字、说明、schema）大约多少 token */
  tokens: number;
}

export function toolTokens(t: Pick<Tool, "name" | "description" | "inputSchema">): number {
  return estimateTokens(JSON.stringify({ name: t.name, description: t.description, input_schema: t.inputSchema }));
}

/**
 * 配置的 deferTokens 换成预算：false 或 "off" 从不延迟，true 或 0 总是延迟，正数或 "20k" 是固定的 token 数（取整），
 * "10%" 是当前模型上下文窗口的比例。不设或写错（负数、别的写法）时是窗口的 10%（不知道窗口时 10k）
 */
export function deferBudget(value: unknown, contextWindow: number | undefined): number {
  if (value === false || value === "off") return Infinity;
  if (value === true || value === 0 || value === "0") return 0;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.max(1, Math.round(value));
  if (typeof value === "string") {
    const tokens = /^\s*(\d+(?:\.\d+)?)\s*([km]?)\s*$/i.exec(value);
    if (tokens) {
      const n = Math.round(Number(tokens[1]) * ({ k: 1000, m: 1_000_000 }[tokens[2]!.toLowerCase()] ?? 1));
      if (n > 0) return n;
    }
    const percent = /^\s*(\d+(?:\.\d+)?)\s*%\s*$/.exec(value);
    if (percent && Number(percent[1]) > 0 && Number(percent[1]) <= 100) return contextWindow ? Math.floor((contextWindow * Number(percent[1])) / 100) : FALLBACK_BUDGET;
  }
  return contextWindow ? Math.floor(contextWindow * DEFAULT_SHARE) : FALLBACK_BUDGET;
}

/** 系统提示词里延迟的工具：按服务列出工具名。名字来自外部服务，调用方标为不可信 */
export function deferredPrompt(tools: Deferrable[]): string | undefined {
  if (tools.length === 0) return undefined;
  const byServer = new Map<string, string[]>();
  for (const t of tools) {
    const prefix = `mcp__${t.server}__`;
    const short = t.name.startsWith(prefix) ? t.name.slice(prefix.length) : t.name;
    byServer.set(t.server, [...(byServer.get(t.server) ?? []), short]);
  }
  return [
    "# MCP tools (deferred)",
    `These tools from MCP servers are available, but their definitions are not loaded, to save context. A tool's full name is mcp__<server>__<tool>. ` +
      `Before using one, call ${SEARCH_TOOL} with a few words about the task, or with the full names of the tools you need; the tools it finds can be called from your next step. ` +
      `Find all the tools the task will need in one call (several full names separated by commas): each load changes the tool list, and the whole prompt cache is rebuilt.`,
    "",
    ...[...byServer].map(([server, names]) => `- ${server}: ${names.join(", ")}`),
  ].join("\n");
}

/** 搜索用的词：字母数字连成的词，中日韩文字每两个字一组（只有一个字时就是这个字） */
function terms(text: string): string[] {
  const out = new Set<string>();
  for (const w of text.toLowerCase().match(/[a-z0-9]+|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+/g) ?? []) {
    if (/^[a-z0-9]/.test(w)) {
      if (w.length > 1 || /\d/.test(w)) out.add(w);
    } else if (w.length === 1) out.add(w);
    else for (let i = 0; i + 1 < w.length; i++) out.add(w.slice(i, i + 2));
  }
  return [...out];
}

/**
 * 查询里写了完整工具名的，直接选它们；否则按关键词排序：词在工具名或服务名里 3 分，在说明里 1 分。
 * 名字去掉 mcp__ 前缀再比，否则查询里的 "mcp" 会让每个工具都对上
 */
export function searchTools(tools: Deferrable[], query: string, limit = DEFAULT_MATCHES): Deferrable[] {
  const byName = new Map(tools.map((t) => [t.name.toLowerCase(), t]));
  // 工具名只有字母数字、_ 和 -（mcpToolName）：句末的标点不算进名字
  const exact = (query.match(/mcp__[\w-]+/gi) ?? []).map((n) => byName.get(n.toLowerCase())).filter((t): t is Deferrable => t !== undefined);
  if (exact.length) return [...new Set(exact)].slice(0, MAX_MATCHES);
  const words = terms(query);
  if (words.length === 0) return [];
  const scored: { t: Deferrable; score: number }[] = [];
  for (const t of tools) {
    const name = t.name.toLowerCase().replace(/^mcp__/, "");
    const description = t.description.toLowerCase();
    let score = 0;
    for (const w of words) score += (name.includes(w) ? 3 : 0) + (description.includes(w) ? 1 : 0);
    if (score > 0) scored.push({ t, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.t.name.localeCompare(b.t.name))
    .slice(0, Math.min(Math.max(1, limit), MAX_MATCHES))
    .map((x) => x.t);
}

/** 历史里加载过的工具：mcp_search 结果里的 "Loaded tools:" 一行，以及模型调用过的 MCP 工具 */
export function loadedIn(messages: readonly Message[]): Set<string> {
  const out = new Set<string>();
  const searches = new Set<string>();
  for (const m of messages) {
    for (const b of m.content) {
      if (b.kind === "tool_use") {
        if (b.name === SEARCH_TOOL) searches.add(b.id);
        else if (b.name.startsWith("mcp__")) out.add(b.name);
      } else if (b.kind === "tool_result" && searches.has(b.toolUseId)) {
        for (const c of b.content as Block[]) {
          if (c.kind !== "text") continue;
          const line = c.text.split("\n").find((l) => l.startsWith(LOADED));
          if (line) for (const n of line.slice(LOADED.length).split(",")) if (n.trim()) out.add(n.trim());
        }
      }
    }
  }
  return out;
}

/**
 * mcp_search 工具。catalog() 给现在延迟着的工具，load() 记下找到的（从下一步起放回请求）。
 * 不延迟时这个工具不出现在请求里
 */
export function searchTool(catalog: () => Deferrable[], load: (names: string[]) => void): Tool {
  return {
    name: SEARCH_TOOL,
    description:
      'Find and load MCP tools whose definitions are deferred (listed in the system prompt under "# MCP tools (deferred)"). ' +
      "Give a few words about what you need to do, or the full names of the tools (mcp__<server>__<tool>, several separated by commas). " +
      "The tools found can be called directly from your next step. " +
      "Load every tool the task needs in one call rather than one at a time: each load rebuilds the prompt cache.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "keywords about the task, or full tool names" },
        limit: { type: "integer", description: `the most tools to load (default ${DEFAULT_MATCHES}, at most ${MAX_MATCHES})` },
      },
      required: ["query"],
      additionalProperties: false,
    },
    effect: "read",
    concurrency: "safe",
    idempotent: true,
    async execute(input) {
      const { query, limit } = input as { query?: unknown; limit?: unknown };
      if (typeof query !== "string" || !query.trim()) return { content: "Give a query: keywords, or full tool names.", isError: true };
      const tools = catalog();
      if (tools.length === 0) return { content: "No MCP tools are deferred now: the tools of the connected MCP servers are already available." };
      const found = searchTools(tools, query, typeof limit === "number" ? limit : DEFAULT_MATCHES);
      if (found.length === 0) {
        return { content: `No deferred MCP tool matches ${JSON.stringify(query)}. Try other words, or give full names from the list in the system prompt.` };
      }
      load(found.map((t) => t.name));
      return {
        content: [
          ...found.map((t) => {
            const d = t.description.replace(/\s+/g, " ").trim();
            return `- ${t.name}: ${d.length > MAX_DESCRIPTION ? `${d.slice(0, MAX_DESCRIPTION)}…` : d}`;
          }),
          "",
          `${LOADED}${found.map((t) => t.name).join(", ")}`,
          "These tools can be called from your next step; their parameters come with them.",
        ].join("\n"),
      };
    },
  };
}
