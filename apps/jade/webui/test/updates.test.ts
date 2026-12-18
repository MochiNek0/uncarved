import { describe, expect, test } from "bun:test";
import { CHECK_EVERY_MS, checkForUpdate, isNewer, newestRelease } from "../src/updates.ts";

/** localStorage 的样子 */
function memory() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

const page = (tag: string) => `https://github.com/MochiNek0/uncarved/releases/tag/${tag}`;

describe("desktop updates", () => {
  test("versions compare by number, and a release beats its prerelease", () => {
    expect(isNewer("0.1.1", "0.1.0")).toBe(true);
    expect(isNewer("0.10.0", "0.9.9")).toBe(true);
    expect(isNewer("0.1.0", "0.1.0")).toBe(false);
    expect(isNewer("0.1.0", "0.1.0-beta.2")).toBe(true);
    expect(isNewer("0.1.0-beta.2", "0.1.0")).toBe(false);
    expect(isNewer("0.1.0-beta.10", "0.1.0-beta.2")).toBe(true);
    expect(isNewer("0.1.0-alpha.1", "0.1.0-alpha")).toBe(true);
    expect(isNewer("0.1.0-alpha.beta", "0.1.0-alpha.1")).toBe(true);
    expect(isNewer("0.1.0-beta", "0.1.0-alpha.beta")).toBe(true);
    expect(isNewer("0.1.0+build.2", "0.1.0+build.1")).toBe(false);
    expect(isNewer("01.2.3", "1.2.2")).toBe(false);
    expect(isNewer("1.2.3.4", "1.2.3")).toBe(false);
    expect(isNewer("not-a-version", "1.2.3")).toBe(false);
  });

  test("only desktop-v* releases count, drafts don't, and jade's own releases are skipped", () => {
    const list = [
      { tag_name: "jade-v0.9.0", html_url: page("jade-v0.9.0") },
      { tag_name: "desktop-v0.3.0", html_url: page("desktop-v0.3.0"), draft: true },
      { tag_name: "desktop-v0.1.0", html_url: page("desktop-v0.1.0"), prerelease: true },
      { tag_name: "desktop-v0.2.0", html_url: page("desktop-v0.2.0"), prerelease: true },
      { tag_name: "desktop-vnext", html_url: page("desktop-vnext") },
    ];
    expect(newestRelease(list)).toEqual({ version: "0.2.0", url: page("desktop-v0.2.0") });
    expect(newestRelease([{ tag_name: "jade-v1.0.0" }])).toBeUndefined();
    expect(newestRelease({ message: "API rate limit exceeded" })).toBeUndefined();
    // 页面地址不在发布页下面时自己拼
    expect(newestRelease([{ tag_name: "desktop-v0.4.0", html_url: "https://evil.example/x", prerelease: true }])?.url).toBe(page("desktop-v0.4.0"));
    const stable = { tag_name: "desktop-v0.5.0", prerelease: false };
    const beta = { tag_name: "desktop-v0.6.0-beta.2", prerelease: true };
    expect(newestRelease([stable, beta], "stable")).toEqual({ version: "0.5.0", url: page("desktop-v0.5.0") });
    expect(newestRelease([stable, beta], "prerelease")).toEqual({ version: "0.6.0-beta.2", url: page("desktop-v0.6.0-beta.2") });
    // 预发布通道也收正式版：正式版比手上的测试版新时照样拿到
    const ga = { tag_name: "desktop-v0.7.0", prerelease: false };
    expect(newestRelease([stable, beta, ga], "prerelease")?.version).toBe("0.7.0");
    expect(newestRelease([beta], "stable")).toBeUndefined();
  });

  test("checks at most once per interval unless forced, and keeps the last result when GitHub is unavailable", async () => {
    const storage = memory();
    let calls = 0;
    let latest = { version: "0.1.1", url: page("desktop-v0.1.1") };
    const newest = async () => (calls++, latest);
    const now = 1_000_000;

    expect(await checkForUpdate({ current: "0.1.0", now, newest, storage })).toEqual(latest);
    latest = { version: "0.1.2", url: page("desktop-v0.1.2") };
    // 间隔内用缓存
    expect((await checkForUpdate({ current: "0.1.0", now: now + 1000, newest, storage }))?.version).toBe("0.1.1");
    expect(calls).toBe(1);
    // force 马上查
    expect((await checkForUpdate({ current: "0.1.0", now: now + 2000, newest, storage, force: true }))?.version).toBe("0.1.2");
    expect(calls).toBe(2);
    // 已经是最新
    expect(await checkForUpdate({ current: "0.1.2", now: now + 3000, newest, storage })).toBeUndefined();

    const failing = async () => {
      throw new Error("offline");
    };
    // 查不到：保留上次成功结果，但记录这次检查时间，避免频繁重试
    expect((await checkForUpdate({ current: "0.1.0", now: now + 2000 + CHECK_EVERY_MS, newest: failing, storage }))?.version).toBe("0.1.2");
    expect(await checkForUpdate({ current: "0.1.0", now: now + 3000 + CHECK_EVERY_MS, newest: failing, storage })).toEqual(latest);
    await expect(checkForUpdate({ current: "0.1.0", now, newest: failing, storage, force: true })).rejects.toThrow("offline");
  });

  test("an old cache without a channel is not trusted", async () => {
    const storage = memory();
    storage.setItem("jade.updateCheck", JSON.stringify({ checkedAt: 1000, latest: { version: "0.9.0-beta.1", url: page("desktop-v0.9.0-beta.1") } }));
    let calls = 0;
    const newest = async () => (calls++, undefined);
    expect(await checkForUpdate({ current: "0.1.0", channel: "stable", now: 2000, newest, storage })).toBeUndefined();
    expect(calls).toBe(1);
  });

  test("stable and prerelease checks use separate caches", async () => {
    const storage = memory();
    let calls = 0;
    const newest = async () => (calls++, { version: "0.2.0", url: page("desktop-v0.2.0") });
    await checkForUpdate({ current: "0.1.0", channel: "stable", newest, storage });
    await checkForUpdate({ current: "0.1.0", channel: "prerelease", newest, storage });
    expect(calls).toBe(2);
    await checkForUpdate({ current: "0.1.0", channel: "stable", newest, storage });
    expect(calls).toBe(2);
  });
});
