import { describe, expect, test } from "bun:test";
import { createDesktopUpdates, type Updates } from "../src/desktop-updates.ts";

const release = { version: "0.2.0", url: "https://github.com/MochiNek0/uncarved/releases/tag/desktop-v0.2.0" };
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

function fake(overrides: Partial<Updates> = {}, channel?: () => "stable" | "prerelease") {
  const updates: Updates = {
    version: "0.1.0",
    check: async () => release,
    lastChecked: () => undefined,
    pending: async () => null,
    open: async () => {},
    download: async () => {},
    install: async () => {},
    ...overrides,
  };
  return { u: createDesktopUpdates(updates, channel), updates };
}

describe("shared desktop update state", () => {
  test("automatic download shares progress and ready state with the settings page", async () => {
    const downloading = deferred<void>();
    const { u } = fake({ download: async (_v, progress) => { progress?.(0.5); await downloading.promise; } });
    const task = u.check(true);
    await Bun.sleep(0);
    expect(u.status()).toMatchObject({ kind: "downloading", release, fraction: 0.5 });
    downloading.resolve();
    await task;
    expect(u.status()).toEqual({ kind: "ready", release });
  });

  test("an automatic check does not show checking, and finding nothing stays quiet", async () => {
    const checking = deferred<undefined>();
    const { u } = fake({ check: () => checking.promise });
    const task = u.check(true);
    await Bun.sleep(0);
    expect(u.status()).toEqual({ kind: "idle" });
    checking.resolve(undefined);
    await task;
    expect(u.status()).toEqual({ kind: "idle" });
  });

  test("restores a pending update and does not download it again", async () => {
    let downloads = 0;
    const { u } = fake({ pending: async () => "0.2.0", download: async () => { downloads++; } });
    await u.restore();
    expect(u.status()).toMatchObject({ kind: "ready", release: { version: "0.2.0" } });
    await u.download();
    expect(downloads).toBe(0);
  });

  test("a downloaded update stays ready through later checks, found nothing or failed", async () => {
    let result: () => Promise<typeof release | undefined> = async () => undefined;
    const { u } = fake({ pending: async () => "0.2.0", check: () => result() });
    await u.restore();
    await u.check();
    expect(u.status()).toMatchObject({ kind: "ready", release: { version: "0.2.0" } });
    result = async () => { throw new Error("offline"); };
    await u.check();
    await u.check(true);
    expect(u.status()).toMatchObject({ kind: "ready", release: { version: "0.2.0" } });
  });

  test("a newer release found while one is ready is downloaded in its place", async () => {
    const newer = { version: "0.3.0", url: "https://github.com/MochiNek0/uncarved/releases/tag/desktop-v0.3.0" };
    const downloaded: string[] = [];
    const { u } = fake({ pending: async () => "0.2.0", check: async () => newer, download: async (v) => void downloaded.push(v) });
    await u.restore();
    await u.check();
    expect(downloaded).toEqual(["0.3.0"]);
    expect(u.status()).toEqual({ kind: "ready", release: newer });
  });

  test("a check asked for during a download runs after it instead of being dropped", async () => {
    const downloading = deferred<void>();
    const channels: string[] = [];
    let channel: "stable" | "prerelease" = "stable";
    const { u } = fake({ check: async (_f, c) => (channels.push(c!), release), download: () => downloading.promise }, () => channel);
    await u.check();
    const download = u.download();
    channel = "prerelease";
    const check = u.check();
    downloading.resolve();
    await download;
    await check;
    expect(channels).toEqual(["stable", "prerelease"]);
  });

  test("concurrent operations share one download", async () => {
    const downloading = deferred<void>();
    let calls = 0;
    const { u } = fake({ download: async () => { calls++; await downloading.promise; } });
    await u.check();
    const first = u.download();
    const second = u.download();
    expect(first).toBe(second);
    downloading.resolve();
    await first;
    expect(calls).toBe(1);
    expect(u.status().kind).toBe("ready");
  });

  test("a failed download keeps the release so it can be retried", async () => {
    let calls = 0;
    const { u } = fake({ download: async () => { if (++calls === 1) throw new Error("offline"); } });
    await u.check();
    await u.download();
    expect(u.status()).toMatchObject({ kind: "failed", why: "offline", release });
    await u.download();
    expect(calls).toBe(2);
    expect(u.status()).toEqual({ kind: "ready", release });
  });

  test("an install failure keeps the ready state so the same download can be retried", async () => {
    const { u } = fake({ pending: async () => "0.2.0", install: async () => { throw new Error("installer failed"); } });
    await u.restore();
    await u.install();
    expect(u.status()).toMatchObject({ kind: "ready", release: { version: "0.2.0" }, warning: "installer failed" });
  });

  test("uses the selected channel, and the last check time follows the channel and each check", async () => {
    let seen: string | undefined;
    let channel: "stable" | "prerelease" = "prerelease";
    const times = { stable: 1, prerelease: 2 };
    const { u } = fake({ check: async (_force, c) => { seen = c; times.prerelease = 3; return undefined; }, lastChecked: (c) => times[c] }, () => channel);
    expect(u.lastChecked()).toBe(2);
    await u.check();
    expect(seen).toBe("prerelease");
    expect(u.lastChecked()).toBe(3);
    expect(u.status()).toEqual({ kind: "current" });
    channel = "stable";
    expect(u.lastChecked()).toBe(1);
  });

  test("manual checks bypass the cache and keep check failures visible", async () => {
    const forces: (boolean | undefined)[] = [];
    const { u } = fake({ check: async (force) => { forces.push(force); throw new Error("offline"); } });
    await u.check();
    expect(forces).toEqual([true]);
    expect(u.status()).toEqual({ kind: "failed", why: "offline" });
  });
});
