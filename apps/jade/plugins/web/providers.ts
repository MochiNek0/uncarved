// 搜索服务的轻量元数据与配置解析：index.ts 启动路径只需这些，不必在启动时加载完整的 web.ts。

/** 每次搜索返回的条数：默认值和 JADE_SEARCH_RESULTS 的上限 */
export const DEFAULT_RESULTS = 10;
export const MAX_RESULTS = 20;

export interface SearchProviderMeta {
  name: string;
  env: string;
  signup: string;
}

/**
 * 支持的服务元数据，按默认调用顺序排列：免费额度可持续的在前（不限量 > 每天重置 > 每月重置 > 一次性）。
 * 都能搜索也能读网页。接口参考 https://github.com/MochiNek0/dsh-web-search-free
 */
export const SEARCH_PROVIDER_META: readonly SearchProviderMeta[] = [
  {
    name: "tinyfish",
    env: "TINYFISH_API_KEY",
    signup: "free, rate-limited only · https://www.tinyfish.ai/pricing",
  },
  {
    name: "anysearch",
    env: "ANYSEARCH_API_KEY",
    signup: "1,000 calls/day · https://anysearch.com/pricing",
  },
  {
    name: "tavily",
    env: "TAVILY_API_KEY",
    signup: "1,000 credits/month · https://tavily.com",
  },
  {
    name: "exa",
    env: "EXA_API_KEY",
    signup: "$10 credit/month · https://dashboard.exa.ai",
  },
  {
    name: "firecrawl",
    env: "FIRECRAWL_API_KEY",
    signup: "1,000 credits/month · https://www.firecrawl.dev",
  },
  {
    name: "jina",
    env: "JINA_API_KEY",
    signup: "10M tokens once (~1,000 searches) · https://jina.ai/api-key",
  },
];

export function checkOrder(order: string[]): void {
  const unknown = order.filter((n) => !SEARCH_PROVIDER_META.some((p) => p.name === n));
  if (unknown.length) throw new Error(`unknown search service ${unknown.join(", ")}; choose from ${SEARCH_PROVIDER_META.map((p) => p.name).join(", ")}`);
}

/**
 * 配置项 search（或旧 jade 的 JADE_SEARCH）：逗号分隔的服务名或服务名的数组。不设时返回 undefined；
 * 不认识的服务名抛错，错误信息里带来源 label
 */
export function parseOrder(value: unknown, label: string): string[] | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const list = typeof value === "string" ? value.split(",") : Array.isArray(value) && value.every((v) => typeof v === "string") ? (value as string[]) : undefined;
  if (!list) throw new Error(`${label} must be a comma-separated list of search services, got ${JSON.stringify(value)}`);
  const named = list.map((s) => s.trim().toLowerCase()).filter(Boolean);
  try {
    checkOrder(named);
  } catch (e) {
    throw new Error(`${label}: ${(e as Error).message}`);
  }
  return named.length ? named : undefined;
}

/** 配置项 results（或旧 jade 的 JADE_SEARCH_RESULTS）：每次搜索返回的条数，1 到 MAX_RESULTS */
export function parseResults(value: unknown, label: string): number {
  const raw = typeof value === "string" ? value.trim() : value;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_RESULTS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_RESULTS) throw new Error(`${label} must be an integer from 1 to ${MAX_RESULTS}, got ${JSON.stringify(value)}`);
  return n;
}
