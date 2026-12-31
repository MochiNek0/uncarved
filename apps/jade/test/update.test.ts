// jade update 和 jade/update 插件：版本比较、每天一次的检查、安装方式、后台升级。从旧 jade 的 test/update.test.ts 移植。

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkForUpdate } from "../plugins/update/index.ts";
import { shimTarget } from "../src/fetch.ts";
import { autoUpdate, autoUpdateEnabled, CHECK_EVERY_MS, detectInstall, fetchLatest, isNewer, newerVersion, readUpdateLog, updater, upgradeHint, VERSION } from "../src/update.ts";

describe("update check", () => {
  test("compares versions", async () => {
    expect(await isNewer("0.1.3", "0.1.2")).toBe(true);
    expect(await isNewer("0.2.0", "0.1.10")).toBe(true);
    expect(await isNewer("0.1.10", "0.1.9")).toBe(true);
    expect(await isNewer("0.1.2", "0.1.2")).toBe(false);
    expect(await isNewer("0.1.1", "0.1.2")).toBe(false);
    expect(await isNewer("0.1.2", "0.1.2-beta.1")).toBe(true);
    expect(await isNewer("0.1.2-beta.1", "0.1.2")).toBe(false);
    expect(await isNewer("0.1.2-beta.10", "0.1.2-beta.2")).toBe(true);
    expect(await isNewer("1.2.3.4", "1.2.3")).toBe(false);
    expect(await isNewer("bad", "0.1.2")).toBe(false);
  });

  test("semver is not loaded until versions are compared: the host and this plugin load at every start", () => {
    const files = ["../src/host.ts", "../plugins/update/index.ts"].map((f) => new URL(f, import.meta.url).href);
    const code = `for (const f of ${JSON.stringify(files)}) await import(f);
      const loaded = () => Object.keys(require.cache).some((k) => /[\\\\/]semver[\\\\/]/.test(k));
      const before = loaded();
      await import("semver");
      console.log(before, loaded());`;
    const r = Bun.spawnSync([process.execPath, "-e", code], { cwd: import.meta.dir });
    expect(r.stderr.toString()).toBe("");
    // 第二个 true 说明这样查得出来
    expect(r.stdout.toString().trim()).toBe("false true");
  });

  test("asks npm at most once per interval and caches the answer", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "jade-update-"));
    let calls = 0;
    const latest = async () => (calls++, "0.2.0");
    expect(await newerVersion(home, { now: 1000, current: "0.1.2", latest })).toBe("0.2.0");
    expect(await newerVersion(home, { now: 2000, current: "0.1.2", latest })).toBe("0.2.0");
    expect(calls).toBe(1);
    expect(await newerVersion(home, { now: 2000, current: "0.2.0", latest })).toBeUndefined();
    expect(await newerVersion(home, { now: 1000 + 24 * 3600 * 1000, current: "0.1.2", latest })).toBe("0.2.0");
    expect(calls).toBe(2);
    expect(JSON.parse(await readFile(path.join(home, "update-check.json"), "utf8")).latest).toBe("0.2.0");
  });

  test("stays quiet when npm cannot be reached or the check is off", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "jade-update-"));
    await writeFile(path.join(home, "update-check.json"), "not json");
    expect(await newerVersion(home, { current: "0.1.2", latest: () => Promise.reject(new Error("offline")) })).toBeUndefined();
    process.env.JADE_UPDATE_CHECK = "off";
    try {
      expect(await newerVersion(home, { current: "0.1.2", latest: async () => "9.9.9" })).toBeUndefined();
    } finally {
      delete process.env.JADE_UPDATE_CHECK;
    }
  });

  test("a forced manual check bypasses cache and the automatic-check switch, and reports network errors", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "jade-update-"));
    let calls = 0;
    const latest = async () => (calls++, "0.3.0");
    expect(await newerVersion(home, { current: "0.1.2", latest })).toBe("0.3.0");
    expect(await newerVersion(home, { current: "0.1.2", latest, force: true })).toBe("0.3.0");
    expect(calls).toBe(2);
    process.env.JADE_UPDATE_CHECK = "off";
    try {
      expect(await newerVersion(home, { current: "0.1.2", latest, force: true })).toBe("0.3.0");
      expect(calls).toBe(3);
      await expect(newerVersion(home, { latest: () => Promise.reject(new Error("offline")), force: true })).rejects.toThrow("offline");
    } finally {
      delete process.env.JADE_UPDATE_CHECK;
    }
  });

  test("stable and prerelease channels use separate caches, and failed checks keep the last result", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "jade-update-"));
    let calls = 0;
    const latest = async () => (calls++, "0.3.0");
    expect(await newerVersion(home, { current: "0.1.2", channel: "stable", now: 1000, latest })).toBe("0.3.0");
    expect(await newerVersion(home, { current: "0.1.2", channel: "prerelease", now: 1000, latest })).toBe("0.3.0");
    expect(calls).toBe(2);
    expect(await newerVersion(home, { current: "0.1.2", channel: "stable", now: 2000, latest })).toBe("0.3.0");
    expect(calls).toBe(2);
    const failing = async () => { throw new Error("offline"); };
    expect(await newerVersion(home, { current: "0.1.2", channel: "stable", now: 1000 + CHECK_EVERY_MS, latest: failing })).toBe("0.3.0");
    expect(await newerVersion(home, { current: "0.1.2", channel: "stable", now: 2000 + CHECK_EVERY_MS, latest: failing })).toBe("0.3.0");
    expect(calls).toBe(2);
  });

  test("npm dist-tags select stable and prerelease versions", async () => {
    const response = (tags: Record<string, string>) => new Response(JSON.stringify({ "dist-tags": tags }), { status: 200 });
    expect(await fetchLatest("stable", undefined, async () => response({ latest: "0.3.0", next: "0.4.0-beta.1" }))).toBe("0.3.0");
    expect(await fetchLatest("prerelease", undefined, async () => response({ latest: "0.3.0", next: "0.4.0-beta.1" }))).toBe("0.4.0-beta.1");
    // 预发布通道取 latest 和 next 里更新的：next 没有或落后时拿到正式版
    expect(await fetchLatest("prerelease", undefined, async () => response({ latest: "0.3.0" }))).toBe("0.3.0");
    expect(await fetchLatest("prerelease", undefined, async () => response({ latest: "0.4.0", next: "0.4.0-beta.1" }))).toBe("0.4.0");
    await expect(fetchLatest("stable", undefined, async () => response({ latest: "0.4.0-beta.1" }))).rejects.toThrow("prerelease");
    await expect(fetchLatest("prerelease", undefined, async () => response({}))).rejects.toThrow("no version");
    // 精简的包信息，包名只转义 /
    let asked: { url: string; accept: string | null } | undefined;
    await fetchLatest("stable", undefined, async (url, init) => {
      asked = { url: String(url), accept: new Headers(init?.headers).get("accept") };
      return response({ latest: "0.3.0" });
    });
    expect(asked).toEqual({ url: "https://registry.npmjs.org/@uncarved%2fjade", accept: "application/vnd.npm.install-v1+json" });
  });

  test("reads only the tail of the update log and reports persistent status", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "jade-update-"));
    expect(await readUpdateLog(home)).toMatchObject({ lines: [], truncated: false, busy: false });
    await writeFile(path.join(home, "update.log"), "first\n" + "x".repeat(70_000) + "\n最后一行");
    await writeFile(path.join(home, "update-attempt.json"), JSON.stringify({ version: "0.3.0", at: 123, ok: true }));
    await writeFile(path.join(home, "update.lock"), "1");
    const log = await readUpdateLog(home, 2);
    expect(log.lines).toHaveLength(2);
    expect(log.lines.at(-1)).toBe("最后一行");
    expect(log.lines[0]!.length).toBeLessThanOrEqual(2001);
    expect(log.truncated).toBe(true);
    expect(log).toMatchObject({ busy: true, attempt: { version: "0.3.0", ok: true } });
    // 比安装超时还旧的锁是异常退出留下的，不算在装
    const old = new Date(Date.now() - 11 * 60 * 1000);
    await utimes(path.join(home, "update.lock"), old, old);
    expect((await readUpdateLog(home)).busy).toBe(false);
  });

  test("detects how jade was installed", () => {
    expect(detectInstall("D:\\code\\uncarved\\apps\\jade").kind).toBe("dev");
    expect(detectInstall("C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@uncarved\\jade").kind).toBe("npm");
    expect(detectInstall("/usr/local/lib/node_modules/@uncarved/jade").kind).toBe("npm");
    expect(detectInstall("/home/u/.bun/install/global/node_modules/@uncarved/jade").kind).toBe("bun");
    expect(detectInstall("/home/u/.local/share/pnpm/global/5/node_modules/@uncarved/jade").kind).toBe("pnpm");
    expect(detectInstall("C:\\Users\\u\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\@uncarved\\jade").kind).toBe("yarn");
    expect(upgradeHint("bun")).toBe("bun add -g @uncarved/jade@latest");
    expect(upgradeHint("npm")).toBe("npm install -g @uncarved/jade@latest");
  });

  test("finds what a .cmd shim starts, since Node cannot start the .cmd itself", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "jade-shim-"));
    await mkdir(path.join(dir, "node_modules", "x"), { recursive: true });
    const cmd = path.join(dir, "x.cmd");
    for (const [name, line, viaNode] of [
      ["x.js", `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\x\\x.js" %*`, true],
      ["x.cjs", `@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\node_modules\\x\\x.cjs" %*\r\n)`, true],
      ["x.exe", `"%dp0%\\node_modules\\x\\x.exe"   %*`, false],
    ] as const) {
      const file = path.join(dir, "node_modules", "x", name);
      await writeFile(cmd, `@ECHO off\r\n${line}\r\n`);
      expect(shimTarget(cmd)).toBeUndefined();
      await writeFile(file, "");
      expect(shimTarget(cmd)).toEqual(viaNode ? [process.execPath, file] : [file]);
    }
    await writeFile(cmd, "@echo something else\r\n");
    expect(shimTarget(cmd)).toBeUndefined();
  });

  const npm = { kind: "npm" as const, dir: "/usr/local/lib/node_modules/@uncarved/jade" };
  const node = (code: string) => [process.execPath, "-e", code];
  // autoUpdate 把安装进程和计时器都 unref 了（jade 退出时不等它）。jade 运行时界面让事件循环一直活着；
  // 测试里没有别的东西撑着，bun test 会一直等下去，所以等结果期间挂一个计时器
  const alive = async <T>(p: Promise<T>): Promise<T> => {
    const keep = setInterval(() => {}, 1000);
    try {
      return await p;
    } finally {
      clearInterval(keep);
    }
  };

  test("installs in the background and writes the log", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "jade-update-"));
    const r = await alive(autoUpdate(home, "0.2.0", { install: npm, command: node("console.log('added 1 package')") }));
    expect(r.status).toBe("installed");
    expect(await readFile(path.join(home, "update.log"), "utf8")).toContain("added 1 package");
    expect(existsSync(path.join(home, "update.lock"))).toBe(false);
    expect(await autoUpdate(home, "0.2.0", { install: npm, command: node("console.log('should not run')") })).toEqual({ status: "skipped", why: "installed" });
  });

  test("does not retry a failed version right away", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "jade-update-"));
    const r = await alive(autoUpdate(home, "0.2.0", { install: npm, command: node("console.error('EACCES'); process.exit(1)") }));
    expect(r).toEqual({ status: "failed", log: path.join(home, "update.log") });
    expect(await readFile(path.join(home, "update.log"), "utf8")).toContain("EACCES");
    expect(await autoUpdate(home, "0.2.0", { install: npm, command: node("") })).toEqual({ status: "skipped", why: "failed-recently" });
    // 手动更新可以绕过冷却，立即重试
    expect((await alive(autoUpdate(home, "0.2.0", { install: npm, command: node(""), force: true }))).status).toBe("installed");
    // 更新的版本照常试
    expect((await alive(autoUpdate(home, "0.2.1", { install: npm, command: node("") }))).status).toBe("installed");
  });

  test("a lock left by a jade that is gone is taken over by only one of them", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "jade-update-"));
    const lock = path.join(home, "update.lock");
    await writeFile(lock, "1");
    const old = new Date(Date.now() - 11 * 60 * 1000);
    await utimes(lock, old, old);
    const runs = await alive(Promise.all(Array.from({ length: 6 }, () => autoUpdate(home, "0.2.0", { install: npm, command: node("setTimeout(() => {}, 300)") }))));
    expect(runs.filter((r) => r.status === "installed").length).toBe(1);
  });

  test("one jade updates at a time, and dev installs never update", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "jade-update-"));
    await writeFile(path.join(home, "update.lock"), "1");
    expect(await autoUpdate(home, "0.2.0", { install: npm, command: node("") })).toEqual({ status: "skipped", why: "busy" });
    expect(await autoUpdate(home, "0.2.0", { install: { kind: "dev", dir: "/src/jade" }, command: node("") })).toEqual({ status: "skipped", why: "unsupported" });
  });

  test("JADE_AUTO_UPDATE=off turns it off", () => {
    expect(autoUpdateEnabled()).toBe(true);
    process.env.JADE_AUTO_UPDATE = "off";
    try {
      expect(autoUpdateEnabled()).toBe(false);
    } finally {
      delete process.env.JADE_AUTO_UPDATE;
    }
  });
});

describe("jade/update", () => {
  const npm = { kind: "npm" as const, dir: "/usr/local/lib/node_modules/@uncarved/jade" };
  const home = () => mkdtemp(path.join(os.tmpdir(), "jade-update-"));
  const alive = async <T>(p: Promise<T>): Promise<T> => {
    const keep = setInterval(() => {}, 1000);
    try {
      return await p;
    } finally {
      clearInterval(keep);
    }
  };

  test("installs a newer jade in the background and says to restart", async () => {
    const notes: string[] = [];
    await alive(checkForUpdate({ update: updater(await home(), { install: npm, latest: async () => "99.0.0", command: [process.execPath, "-e", ""] }), auto: true, notify: (m) => notes.push(m) }));
    expect(notes).toEqual(["jade 99.0.0 was installed in the background; restart jade to use it"]);
  });

  test("a version already installed by an earlier check is not installed or announced again", async () => {
    const notes: string[] = [];
    const update = updater(await home(), { install: npm });
    update.newer = async () => "99.0.0";
    update.upgrade = async () => ({ status: "skipped", why: "installed" });
    await checkForUpdate({ update, auto: true, notify: (m) => notes.push(m) });
    expect(notes).toEqual([]);
  });

  test("with auto off it only tells, and an up-to-date or dev jade says nothing", async () => {
    const notes: string[] = [];
    const notify = (m: string) => void notes.push(m);
    await checkForUpdate({ update: updater(await home(), { install: npm, latest: async () => "99.0.0" }), auto: false, notify });
    expect(notes).toEqual([`jade 99.0.0 is available (you have ${VERSION}); run jade update`]);
    notes.length = 0;
    await checkForUpdate({ update: updater(await home(), { install: npm, latest: async () => VERSION }), auto: true, notify });
    await checkForUpdate({ update: updater(await home(), { install: { kind: "dev", dir: "/src/jade" }, latest: async () => "99.0.0" }), auto: true, notify });
    expect(notes).toEqual([]);
  });
});
