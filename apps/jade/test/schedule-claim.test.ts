// jade/schedule：会话在认领到点的任务时离开（等锁最多 5 秒），任务不能被认领了却没发出去。

import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createTask, editTask } from "../plugins/schedule/index.ts";
import { claimDue, ScheduleStore, unclaim } from "../plugins/schedule/store.ts";

const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);

test("a session that left while waiting to claim claims nothing; a claim it could not send goes back as it was", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "jade-schedule-claim-"));
  try {
    const store = new ScheduleStore(home);
    const once = await createTask(store, { prompt: "remind me", cron: "0 9 * * *", cwd: "/w", recurring: false }, at(2026, 11, 6, 8, 0));
    const now = at(2026, 11, 6, 9, 0);
    const left = new AbortController();
    left.abort();
    expect(await claimDue(store, "/w", "s1", now, new Set(), left.signal)).toEqual([]);
    const [still] = await store.list();
    expect(still!.status).toBe("active");
    expect(still!.last).toBeUndefined();

    // 认领了，还没发出去会话就离开了：放回去，下一个会话照样认领到
    const claimed = await claimDue(store, "/w", "s1", now);
    expect(claimed.map((t) => t.id)).toEqual([once.id]);
    expect((await store.list())[0]!.status).toBe("ended");
    await unclaim(store, claimed);
    const [back] = await store.list();
    expect(back).toEqual(still!);
    expect((await claimDue(store, "/w", "s2", now)).map((t) => t.id)).toEqual([once.id]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a claim that could not start goes back without undoing what the user changed meanwhile", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "jade-schedule-claim-"));
  try {
    const store = new ScheduleStore(home);
    const made = at(2026, 11, 6, 8, 0);
    const now = at(2026, 11, 6, 9, 0);
    const later = at(2026, 11, 6, 9, 1);
    const [renamed, paused] = [
      await createTask(store, { prompt: "a", cron: "0 9 * * *", cwd: "/w", recurring: false }, made),
      await createTask(store, { prompt: "b", cron: "0 9 * * *", cwd: "/w" }, made),
    ];
    const claimed = await claimDue(store, "/w", "", now);
    expect(claimed).toHaveLength(2);
    await editTask(store, renamed.id, "update", { prompt: "a, but better" }, later);
    await editTask(store, paused.id, "pause", {}, later);
    await unclaim(store, claimed);
    const [a, b] = await store.list();
    // 改了内容的：新内容留着，仍然会运行
    expect(a).toMatchObject({ prompt: "a, but better", status: "active", next: renamed.next! });
    expect(a!.last).toBeUndefined();
    // 暂停了的：还是暂停
    expect(b!.status).toBe("paused");
    expect(b!.next).toBeUndefined();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
