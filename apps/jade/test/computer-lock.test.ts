// jade/computer 的屏幕锁：跨会话、跨进程同一时间只有一个 use_computer 在操作屏幕

import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bootTime, lockFile, ScreenBusy, withScreen } from "../plugins/computer/lock.ts";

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
    expect(seen).toMatch(new RegExp(`^${process.pid} [0-9a-f-]{36} ${bootTime()}$`));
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

  test("takes over a lock written before the last restart, though its process id now belongs to a live process", async () => {
    const h = home();
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      plant(h, `${other.pid} 00000000-0000-0000-0000-000000000000 ${bootTime() - 3600}`);
      let waited = false;
      expect(await withScreen(h, never, () => (waited = true), async () => true, 300)).toBe(true);
      expect(waited).toBe(false);
      // 这次开机写的照常等
      plant(h, `${other.pid} 00000000-0000-0000-0000-000000000000 ${bootTime()}`);
      expect(await withScreen(h, never, () => {}, async () => true, 300).catch((e) => e)).toBeInstanceOf(ScreenBusy);
    } finally {
      other.kill();
    }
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

  test("processes taking over a stale lock at the same time never hold the screen together", async () => {
    const h = home();
    const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((r) => gone.on("exit", r));
    plant(h, String(gone.pid));
    const log = path.join(h, "log");
    writeFileSync(log, "");
    const lock = path.join(import.meta.dir, "../plugins/computer/lock.ts").replace(/\\/g, "/");
    // 每个进程拿到锁后记 enter，等一会儿再记 leave：有两个 enter 挨着就是同时持有了
    const script = `
      import { appendFileSync } from "node:fs";
      import { withScreen } from "${lock}";
      await withScreen(${JSON.stringify(h)}, new AbortController().signal, () => {}, async () => {
        appendFileSync(${JSON.stringify(log)}, "enter\\n");
        await Bun.sleep(150);
        appendFileSync(${JSON.stringify(log)}, "leave\\n");
      }, 20_000);
    `;
    const runs = Array.from({ length: 6 }, () => {
      const p = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      p.stderr!.on("data", (d) => (err += d));
      return new Promise<string>((r) => p.on("exit", (code) => r(code === 0 ? "" : `exit ${code}: ${err}`)));
    });
    expect((await Promise.all(runs)).filter(Boolean)).toEqual([]);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines.length).toBe(12);
    for (let i = 0; i < lines.length; i += 2) expect(lines.slice(i, i + 2)).toEqual(["enter", "leave"]);
    expect(existsSync(lockFile(h))).toBe(false);
  }, 60_000);

  test("a lock left with this process's id and an unknown token is taken over", async () => {
    const h = home();
    plant(h, `${process.pid} 00000000-0000-0000-0000-000000000000`);
    expect(await withScreen(h, never, () => {}, async () => true, 300)).toBe(true);
  });

  test("calls in one process never hold the screen together, nor let another process in while one holds it", async () => {
    const h = home();
    let inside = 0;
    let overlap = false;
    const run = () =>
      withScreen(h, never, () => {}, async () => {
        if (++inside > 1) overlap = true;
        // 持有期间锁文件一直是这次调用的：没被同进程里等着的调用当过期删掉
        const text = readFileSync(lockFile(h), "utf8");
        await Bun.sleep(5);
        expect(readFileSync(lockFile(h), "utf8")).toBe(text);
        inside--;
      }, 10_000);
    await Promise.all(Array.from({ length: 8 }, run));
    expect(overlap).toBe(false);
    expect(existsSync(lockFile(h))).toBe(false);
  });

  test("releases the lock when the work throws", async () => {
    const h = home();
    await withScreen(h, never, () => {}, async () => {
      throw new Error("boom");
    }).catch(() => {});
    expect(existsSync(lockFile(h))).toBe(false);
  });
});
