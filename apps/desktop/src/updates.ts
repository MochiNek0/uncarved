// 桌面版自己的更新检查：查 GitHub 上 tag 为 desktop-v* 的发布（内测版是预发布，也算），比现在的新就交给
// Tauri 一侧（src-tauri/src/update.rs）按版本下载、验签名、装；更新不了时提示里的"下载"打开发布页。
// jade 本身的更新是 jade/update 插件管的，经 notify 显示成提示。
// 自动检查每天最多一次，结果记在 localStorage；设置的"关于"里可以关掉，也可以马上查

export const REPO = "MochiNek0/uncarved";
export const TAG_PREFIX = "desktop-v";
const RELEASES_URL = `https://api.github.com/repos/${REPO}/releases?per_page=50`;
/** 只打开这下面的网址（Rust 的 open_url 也只认它） */
export const RELEASES_PAGE = `https://github.com/${REPO}/releases/`;
const KEY = "jade.updateCheck";
export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 10_000;

export interface Release {
  version: string;
  /** 这个发布的页面，下载在上面 */
  url: string;
}

/** 比较 x.y.z：a 比 b 新时为 true。带预发布后缀（-beta.1）的只比主版本号，主版本号相同时正式版算更新（同 jade 的 update.ts） */
export function isNewer(a: string, b: string): boolean {
  const parse = (v: string) => {
    const [core, pre] = v.trim().replace(/^v/, "").split("-", 2);
    return { parts: core!.split(".").map((n) => Number.parseInt(n, 10) || 0), pre: pre !== undefined };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (d) return d > 0;
  }
  return !x.pre && y.pre;
}

/** GitHub 的发布列表里最新的桌面版：不算草稿、不是 desktop-v* 的（jade 的发布是 jade-v*） */
export function newestRelease(list: unknown): Release | undefined {
  if (!Array.isArray(list)) return undefined;
  let best: Release | undefined;
  for (const r of list as { tag_name?: unknown; html_url?: unknown; draft?: unknown }[]) {
    if (!r || r.draft || typeof r.tag_name !== "string" || !r.tag_name.startsWith(TAG_PREFIX)) continue;
    const version = r.tag_name.slice(TAG_PREFIX.length);
    if (!/^\d+\.\d+\.\d+/.test(version)) continue;
    const url = typeof r.html_url === "string" && r.html_url.startsWith(RELEASES_PAGE) ? r.html_url : `${RELEASES_PAGE}tag/${r.tag_name}`;
    if (!best || isNewer(version, best.version)) best = { version, url };
  }
  return best;
}

export async function fetchNewest(fetcher: typeof fetch = fetch): Promise<Release | undefined> {
  const res = await fetcher(RELEASES_URL, { headers: { accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return newestRelease(await res.json());
}

interface Cache {
  checkedAt: number;
  latest: Release | null;
}

export interface CheckOptions {
  current: string;
  /** 不管缓存，马上查（设置里的"检查更新"） */
  force?: boolean;
  now?: number;
  newest?: () => Promise<Release | undefined>;
  storage?: Pick<Storage, "getItem" | "setItem">;
}

/**
 * 有比 current 新的桌面版时返回它。不是 force 时距上次查不到一天就用缓存，不发请求。
 * 查不到（断网、GitHub 限流）时 force 的 reject，自动的当作没有
 */
export async function checkForUpdate(o: CheckOptions): Promise<Release | undefined> {
  const now = o.now ?? Date.now();
  const storage = o.storage ?? globalThis.localStorage;
  let cache: Cache | undefined;
  try {
    const c = JSON.parse(storage?.getItem(KEY) ?? "null") as Partial<Cache> | null;
    if (c && typeof c.checkedAt === "number" && "latest" in c) cache = c as Cache;
  } catch {
    // 坏了就重新查
  }
  if (o.force || !cache || now - cache.checkedAt >= CHECK_EVERY_MS || now < cache.checkedAt) {
    try {
      cache = { checkedAt: now, latest: (await (o.newest ?? fetchNewest)()) ?? null };
    } catch (err) {
      if (o.force) throw err;
      return undefined;
    }
    try {
      storage?.setItem(KEY, JSON.stringify(cache));
    } catch {
      // 存不下下次再查
    }
  }
  return cache.latest && isNewer(cache.latest.version, o.current) ? cache.latest : undefined;
}
