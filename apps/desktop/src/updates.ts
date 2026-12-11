// 桌面版自己的更新检查：查 GitHub 上 tag 为 desktop-v* 的发布，按稳定版/预发布通道筛选，比现在的新就交给
// Tauri 一侧（src-tauri/src/update.rs）按版本下载、验签名、装；更新不了时提示里的"下载"打开发布页。
// jade 本身的更新是 jade/update 插件管的，经 notify 显示成提示。
// 自动检查每 6 小时一次，结果按通道记在 localStorage；设置的"关于"里可以关掉，也可以马上查

import { gt, valid } from "semver";
import type { UpdateChannel } from "@uncarved/jade-api";

export const REPO = "MochiNek0/uncarved";
export const TAG_PREFIX = "desktop-v";
const RELEASES_URL = `https://api.github.com/repos/${REPO}/releases?per_page=50`;
/** 只打开这下面的网址（Rust 的 open_url 也只认它） */
export const RELEASES_PAGE = `https://github.com/${REPO}/releases/`;
const KEY = "jade.updateCheck";
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const TIMEOUT_MS = 10_000;

export interface Release {
  version: string;
  /** 这个发布的页面，下载在上面 */
  url: string;
}

/** 完整 SemVer 比较；非法版本不算更新 */
export function isNewer(a: string, b: string): boolean {
  return valid(a) !== null && valid(b) !== null && gt(a, b);
}

/** GitHub 的发布列表里所选通道的最新桌面版；默认保留原来的“预发布也算”行为 */
export function newestRelease(list: unknown, channel: UpdateChannel = "prerelease"): Release | undefined {
  if (!Array.isArray(list)) return undefined;
  let best: Release | undefined;
  for (const r of list as { tag_name?: unknown; html_url?: unknown; draft?: unknown; prerelease?: unknown }[]) {
    if (!r || r.draft || typeof r.tag_name !== "string" || !r.tag_name.startsWith(TAG_PREFIX)) continue;
    if ((channel === "prerelease") !== (r.prerelease === true)) continue;
    const version = r.tag_name.slice(TAG_PREFIX.length);
    if (!valid(version)) continue;
    const url = typeof r.html_url === "string" && r.html_url.startsWith(RELEASES_PAGE) ? r.html_url : `${RELEASES_PAGE}tag/${r.tag_name}`;
    if (!best || isNewer(version, best.version)) best = { version, url };
  }
  return best;
}

export async function fetchNewest(channel: UpdateChannel = "stable", fetcher: typeof fetch = fetch): Promise<Release | undefined> {
  const res = await fetcher(RELEASES_URL, { headers: { accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return newestRelease(await res.json(), channel);
}

interface Cache {
  checkedAt: number;
  latest: Release | null;
  channel: UpdateChannel;
}

const keyOf = (channel: UpdateChannel) => channel === "stable" ? KEY : `${KEY}:prerelease`;

/** 设置页显示上次检查时间；缓存损坏或没有查过时 undefined */
export function checkedAt(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage, channel: UpdateChannel = "stable"): number | undefined {
  try {
    const c = JSON.parse(storage?.getItem(keyOf(channel)) ?? "null") as Partial<Cache> | null;
    return c && typeof c.checkedAt === "number" && (c.channel === channel || (channel === "stable" && c.channel === undefined)) ? c.checkedAt : undefined;
  } catch {
    return undefined;
  }
}

export interface CheckOptions {
  current: string;
  channel?: UpdateChannel;
  /** 不管缓存，马上查（设置里的"检查更新"） */
  force?: boolean;
  now?: number;
  newest?: () => Promise<Release | undefined>;
  storage?: Pick<Storage, "getItem" | "setItem">;
}

/**
 * 有比 current 新的桌面版时返回它。不是 force 时距上次查不到 6 小时就用缓存，不发请求。
 * 查不到（断网、GitHub 限流）时 force 的 reject，自动的当作没有；失败也记录检查时间
 */
export async function checkForUpdate(o: CheckOptions): Promise<Release | undefined> {
  const now = o.now ?? Date.now();
  const channel = o.channel ?? "stable";
  const storage = o.storage ?? globalThis.localStorage;
  const key = keyOf(channel);
  let cache: Cache | undefined;
  try {
    const c = JSON.parse(storage?.getItem(key) ?? "null") as Partial<Cache> | null;
    if (c && typeof c.checkedAt === "number" && "latest" in c && (c.channel === channel || (channel === "stable" && c.channel === undefined))) cache = { ...c, channel } as Cache;
  } catch {
    // 坏了就重新查
  }
  if (o.force || !cache || now - cache.checkedAt >= CHECK_EVERY_MS || now < cache.checkedAt) {
    try {
      cache = { checkedAt: now, latest: await (o.newest ?? (() => fetchNewest(channel)))() ?? null, channel };
    } catch (err) {
      if (o.force) throw err;
      cache = { checkedAt: now, latest: cache?.latest ?? null, channel };
    }
    try {
      storage?.setItem(key, JSON.stringify(cache));
    } catch {
      // 存不下下次再查
    }
  }
  return cache?.latest && isNewer(cache.latest.version, o.current) ? cache.latest : undefined;
}
