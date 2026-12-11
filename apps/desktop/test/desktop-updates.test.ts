import { describe, expect, test } from "bun:test";
import { createDesktopUpdates, type Updates } from "../src/desktop-updates.ts";

const release = { version: "0.2.0", url: "https://github.com/MochiNek0/uncarved/releases/tag/desktop-v0.2.0" };
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

function fake(overrides: Partial<Updates> = {}) {
  const notes: string[] = [];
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
  const u = createDesktopUpdates(updates, { available: (v) => `${v} available`, download: "Download", ready: (v) => `${v} ready`, installFailed: (why) => why }, (m) => notes.push(m));
  return { u, updates, notes };
}

describe("shared desktop update state", () => {
  test("automatic download shares progress and ready state with the settings page", async () => {
    const downloading = deferred<void>();
    const { u, notes } = fake({ download: async (_v, progress) => { progress?.(0.5); await downloading.promise; } });
    const task = u.check(true);
    await Bun.sleep(0);
    expect(u.status()).toMatchObject({ kind: "downloading", release, fraction: 0.5 });
    downloading.resolve();
    await task;
    expect(u.status()).toEqual({ kind: "ready", release });
    expect(notes).toEqual(["0.2.0 ready"]);
  });

  test("restores a pending update and does not download it again", async () => {
    let downloads = 0;
    const { u } = fake({ pending: async () => "0.2.0", download: async () => { downloads++; } });
    await u.restore();
    expect(u.status()).toMatchObject({ kind: "ready", release: { version: "0.2.0" } });
    await u.download();
    expect(downloads).toBe(0);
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
    const { u, notes } = fake({ pending: async () => "0.2.0", install: async () => { throw new Error("installer failed"); } });
    await u.restore();
    await u.install();
    expect(u.status()).toMatchObject({ kind: "ready", release: { version: "0.2.0" }, warning: "installer failed" });
    expect(notes).toEqual(["installer failed"]);
  });

  test("uses the selected channel and exposes its last check time", async () => {
    let seen: string | undefined;
    const manager = createDesktopUpdates({ version: "0.1.0", check: async (_force, channel) => { seen = channel; return undefined; }, lastChecked: () => 123, pending: async () => null, open: async () => {}, download: async () => {}, install: async () => {} }, { available: (v) => v, download: "Download", ready: (v) => v, installFailed: (e) => e }, () => {}, () => "prerelease");
    expect(manager.lastChecked()).toBe(123);
    await manager.check();
    expect(seen).toBe("prerelease");
    expect(manager.status()).toEqual({ kind: "current" });
  });

  test("manual checks bypass the cache and keep check failures visible", async () => {
    const forces: (boolean | undefined)[] = [];
    const { u } = fake({ check: async (force) => { forces.push(force); throw new Error("offline"); } });
    await u.check();
    expect(forces).toEqual([true]);
    expect(u.status()).toEqual({ kind: "failed", why: "offline" });
  });
});
