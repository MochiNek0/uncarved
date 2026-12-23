// 用户的 Chrome 里 jade 的窗口（chrome-tab.ts）：真的浏览器加载 jade 的扩展（无头，--load-extension），扩展连到 jade 的服务，
// jade 经扩展的 chrome.debugger 在它开的窗口里填表、拖放、聊天。桌面驱动是假的，绝不碰真键鼠。
// 用 Edge：Chrome 159 不再认 --load-extension（加了 DisableLoadExtensionCommandLineSwitch 也不认），Edge 还认。
// 要扩展的固定端口（47615）空着、有 Edge：另一个 jade 开着 computer use 占着端口时跳过。

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BRIDGE_PORT, startBridge, type Bridge } from "../plugins/computer/browser.ts";
import { canDrive, ChromeTab } from "../plugins/computer/chrome-tab.ts";
import type { Driver, Element } from "../plugins/computer/driver.ts";
import { JADE_BROWSER_ID, JadeBrowser, jadeBrowserDriver } from "../plugins/computer/jade-browser.ts";
import { findBrowser } from "../plugins/screenshot/tool.ts";
import { startSite, type Site } from "../scripts/bench-computer/site.ts";

setDefaultTimeout(90_000);
const EDGE = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/microsoft-edge",
];
const exe = EDGE.find((p) => existsSync(p));
// jade 自己的浏览器（后备，这里不该被用到）
const fallback = findBrowser(process.env) ?? exe;
const portFree = await new Promise<boolean>((resolve) => {
  const s = createServer();
  s.once("error", () => resolve(false));
  s.listen(BRIDGE_PORT, "127.0.0.1", () => s.close(() => resolve(true)));
});

test("an extension older than 0.3 cannot drive a tab", () => {
  expect(canDrive("0.2.0")).toBe(false);
  expect(canDrive(undefined)).toBe(false);
  expect(canDrive("0.3.0")).toBe(true);
  expect(canDrive("1.0.0")).toBe(true);
});

describe.skipIf(!exe || !portFree)("jade's window in the user's Chrome, through the extension", () => {
  let site: Site;
  let bridge: Bridge;
  let chrome: ChildProcess;
  let dir: string;
  let d: ReturnType<typeof jadeBrowserDriver>;
  let tab: ChromeTab;
  const calls: string[] = [];
  const signal = new AbortController().signal;
  const center = (e: Element) => [Math.round(e.x + e.width / 2), Math.round(e.y + e.height / 2)] as const;
  const find = async (role: string, name: string) => {
    const els = await d.elements(200, signal);
    const e = els.find((x) => x.role === role && x.name.includes(name));
    if (!e) throw new Error(`no ${role} "${name}" in ${JSON.stringify(els.map((x) => `${x.role} ${x.name}`))}`);
    return e;
  };

  beforeAll(async () => {
    site = await startSite();
    dir = mkdtempSync(path.join(os.tmpdir(), "jade-chrome-tab-"));
    const ext = path.join(dir, "extension");
    cpSync(fileURLToPath(new URL("../plugins/computer/extension", import.meta.url)), ext, { recursive: true });
    const key = randomBytes(32).toString("hex");
    writeFileSync(path.join(ext, "key.txt"), key);
    bridge = startBridge({ key });
    chrome = spawn(
      exe!,
      [
        "--headless=new",
        `--user-data-dir=${path.join(dir, "profile")}`,
        `--load-extension=${ext}`,
        "--no-first-run",
        "--no-default-browser-check",
        "about:blank",
      ],
      { stdio: "ignore" },
    );
    for (let i = 0; i < 200 && !bridge.conns().length; i++) await new Promise((r) => setTimeout(r, 100));
    if (!bridge.conns().length) throw new Error(`the extension did not connect (${bridge.rejected() ?? bridge.error() ?? "no answer"})`);
    tab = new ChromeTab(() => bridge);
    const no = (name: string) => async () => {
      calls.push(name);
      throw new Error(`desktop ${name} must not be used`);
    };
    const base: Driver = {
      screenshot: no("screenshot"),
      click: no("click"),
      move: no("move"),
      drag: no("drag"),
      type: no("type"),
      key: no("key"),
      scroll: no("scroll"),
      scrollTo: no("scrollTo"),
      settle: no("settle"),
      foreground: async () => 42,
      title: async () => "Terminal",
      elements: no("elements"),
      windows: async () => [{ id: 42, title: "Terminal", app: "wt.exe", minimized: false, active: true }],
      check: async () => void calls.push("check"),
      close: () => {},
    };
    // jade 自己的浏览器只是后备：这里扩展连着，不该被起
    const jade = new JadeBrowser({ exe: fallback!, profile: path.join(dir, "jade-profile"), headless: true });
    d = jadeBrowserDriver(base, { jade, chrome: tab });
  });
  afterAll(async () => {
    tab?.close();
    bridge?.close();
    chrome?.kill();
    await site?.close();
    await new Promise((r) => setTimeout(r, 1000));
    rmSync(dir, { recursive: true, force: true });
  });

  test("the extension is new enough, and the window list says jade's browser is a window in the user's Chrome", async () => {
    expect(tab.available).toBe(true);
    const list = await d.windows!(signal);
    expect(list.at(-1)).toMatchObject({ id: JADE_BROWSER_ID, app: "jade browser", title: "jade browser (a window in the user's Chrome)" });
  });

  test("filling a form, dragging, and typing Chinese in a chat all go through chrome.debugger", async () => {
    site.reset("c1");
    expect(await d.open(site.url("/form"), signal)).toContain("jade's window in the user's Chrome");
    const shot = await d.screenshot(1280, signal, 80);
    expect(shot).toMatchObject({ width: 1280, height: 800, via: "cdp" });
    await d.click(...center(await find("edit", "Full name")), "left", 1, signal);
    await d.type("Ada Lovelace", signal);
    await d.click(...center(await find("edit", "Email")), "left", 1, signal);
    await d.type("ada@example.com", signal);
    expect(await d.choose!(...center(await find("combobox", "Plan")), "Pro", signal)).toMatchObject({ handled: true, name: "Pro" });
    await d.click(...center(await find("checkbox", "I agree")), "left", 1, signal);
    await d.click(...center(await find("button", "Submit")), "left", 1, signal);
    await new Promise((r) => setTimeout(r, 300));
    expect(site.last("form")).toEqual({ name: "Ada Lovelace", email: "ada@example.com", plan: "pro", agree: true });

    site.reset("c2");
    await d.open(site.url("/drag"), signal);
    await d.drag(...center(await find("listitem", "carrot")), ...center(await find("list", "Vegetables")), "left", signal);
    await new Promise((r) => setTimeout(r, 300));
    expect((site.last("drag") as { vegetables: string[] }).vegetables).toEqual(["carrot"]);

    site.reset("c3");
    await d.open(site.url("/chat"), signal);
    await d.click(...center(await find("button", "Mei Chen")), "left", 1, signal);
    await d.type("下午三点\n", signal);
    await new Promise((r) => setTimeout(r, 300));
    expect(site.all("chat")).toEqual([{ to: "Mei Chen", text: "下午三点" }]);
    // 桌面驱动只被问过急停
    expect(calls.filter((c) => c !== "check")).toEqual([]);
  });
});
