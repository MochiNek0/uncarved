// jade/computer 的屏幕锁：跨会话、跨进程同一时间只有一个 use_computer 在操作屏幕

import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { lockFile, ScreenBusy, withScreen } from "../plugins/computer/lock.ts";

const home = () => mkdtempSync(path.join(tmpdir(), "jade-screen-"));
const never = new AbortController().signal;
const plant = (h: string, text: string) => {
  mkdirSync(path.dirname(lockFile(h)), { recursive: true });
  writeFileSync(lockFile(h), text);
};

describe("screen lock", () => {
  test("holds the lock while running and removes it after", async () => {
    const h = home();
    const seen = await withScreen(h, never, () => {}, async () => readFileSync(lockFile(h), "utf8"));
    expect(seen).toBe(String(process.pid));
    expect(existsSync(lockFile(h))).toBe(false);
  });

  test("a second call in the same process waits for the first", async () => {
    const h = home();
    const order: string[] = [];
    let release!: () => void;
    const first = withScreen(h, never, () => order.push("first waited"), () => new Promise<void>((r) => (release = () => (order.push("first done"), r()))));
    await Bun.sleep(20);
    const second = withScreen(h, never, () => order.push("second waited"), async () => void order.push("second ran"));
    await Bun.sleep(100);
    expect(order).toEqual(["second waited"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["second waited", "first done", "second ran"]);
  });

  test("waits for another live process and gives up after the timeout", async () => {
    const h = home();
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      plant(h, String(other.pid));
      let waitedFor: number | undefined;
      let ran = false;
      const err = await withScreen(h, never, (pid) => (waitedFor = pid), async () => void (ran = true), 300).catch((e) => e);
      expect(err).toBeInstanceOf(ScreenBusy);
      expect(String(err.message)).toContain(`process ${other.pid}`);
      expect(waitedFor).toBe(other.pid);
      expect(ran).toBe(false);
      // 别人的锁不动
      expect(readFileSync(lockFile(h), "utf8")).toBe(String(other.pid));
    } finally {
      other.kill();
    }
  });

  test("takes over the lock of a process that is gone", async () => {
    const h = home();
    const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((r) => gone.on("exit", r));
    plant(h, String(gone.pid));
    let waited = false;
    const ran = await withScreen(h, never, () => (waited = true), async () => true, 300);
    expect(ran).toBe(true);
    expect(waited).toBe(false);
  });

  test("takes over a lock left with this process's id by an earlier jade", async () => {
    const h = home();
    plant(h, String(process.pid));
    expect(await withScreen(h, never, () => {}, async () => true, 300)).toBe(true);
  });

  test("stops waiting when aborted", async () => {
    const h = home();
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      plant(h, String(other.pid));
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error("stopped")), 100);
      const err = await withScreen(h, ac.signal, () => {}, async () => true, 10_000).catch((e) => e);
      expect(String(err?.message)).toBe("stopped");
    } finally {
      other.kill();
    }
  });

  test("releases the lock when the work throws", async () => {
    const h = home();
    await withScreen(h, never, () => {}, async () => {
      throw new Error("boom");
    }).catch(() => {});
    expect(existsSync(lockFile(h))).toBe(false);
  });
});
