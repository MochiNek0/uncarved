// 用户的 Chrome 里 jade 的窗口（chrome-tab.ts）：真的浏览器加载 jade 的扩展（无头，--load-extension），扩展连到 jade 的服务，
// jade 经扩展的 chrome.debugger 在它开的窗口里填表、拖放、聊天。桌面驱动是假的，绝不碰真键鼠。
// 用 Edge：Chrome 159 不再认 --load-extension（加了 DisableLoadExtensionCommandLineSwitch 也不认），Edge 还认。
// 复制出来的扩展改连一个空着的端口：另一个 jade 开着 computer use 占着扩展的固定端口时照样能跑。没有 Edge 时跳过。

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
/** 一个空着的端口 */
const freePort = await new Promise<number>((resolve) => {
  const s = createServer();
  s.listen(0, "127.0.0.1", () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => resolve(p));
  });
});

test("an extension older than 0.3 cannot drive a tab", () => {
  expect(canDrive("0.2.0")).toBe(false);
  expect(canDrive(undefined)).toBe(false);
  expect(canDrive("0.3.0")).toBe(true);
  expect(canDrive("1.0.0")).toBe(true);
});

describe.skipIf(!exe)("jade's window in the user's Chrome, through the extension", () => {
  let site: Site;
  let bridge: Bridge;
  let chrome: ChildProcess;
  let dir: string;
  let d: ReturnType<typeof jadeBrowserDriver>;
  let tab: ChromeTab;
  let base: Driver;
  let spare: JadeBrowser;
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
    const bg = path.join(ext, "background.js");
    const src = readFileSync(bg, "utf8");
    expect(src).toContain(`127.0.0.1:${BRIDGE_PORT}/`);
    writeFileSync(bg, src.replace(`127.0.0.1:${BRIDGE_PORT}/`, `127.0.0.1:${freePort}/`));
    bridge = startBridge({ key, port: freePort });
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
    base = {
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
    const jade = (spare = new JadeBrowser({ exe: fallback!, profile: path.join(dir, "jade-profile"), headless: true }));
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
    // 用户的 Chrome 里不固定视口：截图是窗口那时的大小，不缩（图的像素 = 视口 × devicePixelRatio）。
    // 新开的窗口头几百毫秒还在变大小，不和另读一次的视口比
    const shot = await d.screenshot(1280, signal, 80);
    const dpr = await tab.evaluate<number>("devicePixelRatio");
    expect(shot.via).toBe("cdp");
    expect(shot.width).toBeGreaterThan(300);
    expect(shot.shotWidth).toBe(Math.round(shot.width * dpr));
    expect(shot.shotHeight).toBe(Math.round(shot.height * dpr));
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

  test("a pop-up that closes itself (signing in, paying): jade goes back to the page that opened it", async () => {
    await d.open(site.url("/form"), signal);
    const first = await tab.evaluate<string>("location.href");
    await tab.evaluate(`document.body.insertAdjacentHTML("afterbegin", '<button id=pop onclick="window.open(\\'/chat\\')">Sign in</button>'), window.mark = "same page"`);
    await d.click(...center(await find("button", "Sign in")), "left", 1, signal);
    await new Promise((r) => setTimeout(r, 1000));
    expect(await d.title(signal)).toContain("jade browser");
    expect(await tab.evaluate<string>("location.pathname")).toBe("/chat");
    await tab.evaluate("void setTimeout(() => window.close(), 50)");
    await new Promise((r) => setTimeout(r, 1000));
    await d.title(signal);
    expect(await tab.evaluate<string>("location.href")).toBe(first);
    expect(await tab.evaluate<string>("window.mark")).toBe("same page");
  });

  test("a dialog in the page is answered through the extension too", async () => {
    await d.open(site.url("/form"), signal);
    await tab.evaluate("void setTimeout(() => (document.title = String(confirm('Sure?'))), 50)");
    await new Promise((r) => setTimeout(r, 500));
    await d.click(...center(await find("button", "OK")), "left", 1, signal);
    expect(await d.title(signal)).toBe("true - jade browser");
  });

  test("a screenshot larger than asked for is shrunk by the desktop driver, not by Chrome", async () => {
    await d.open(site.url("/form"), signal);
    let got: { crop: { width: number; height: number }; times: readonly number[]; max: number } | undefined;
    const board = async (images: readonly Buffer[], crop: { width: number; height: number }, times: readonly number[], max: number) => {
      got = { crop, times, max };
      return { data: images[0]!, width: 200, height: 150, cols: 1, rows: 1 };
    };
    const w = jadeBrowserDriver({ ...base, board }, { jade: spare, chrome: tab });
    await w.activate!(JADE_BROWSER_ID, signal);
    const v = await tab.viewport();
    expect(await w.screenshot(200, signal, 80)).toMatchObject({ width: v.w, height: v.h, shotWidth: 200, shotHeight: 150 });
    expect(got).toEqual({ crop: expect.objectContaining({ width: Math.round(v.w * v.dpr), height: Math.round(v.h * v.dpr) }), times: [-1], max: 200 });
  });

  test("the user can see what jade does: a pointer and a line in the page, hidden from screenshots, the page text and change tracking", async () => {
    site.reset("c4");
    await d.open(site.url("/form"), signal);
    const submit = await find("button", "Submit");
    await new Promise((r) => setTimeout(r, 300));
    const before = await tab.changes();
    d.status!('click [5] button "Submit"');
    await d.move(...center(submit), signal);
    // 指示层新建、改字、挪指针都不算页面变了（读整页时滚到底再滚回来就算：那是页面真的动了）
    expect((await tab.changes()).key).toBe(before.key);
    const line = () => tab.evaluate<string>("getComputedStyle(document.querySelector('#__jade_overlay .t'), '::after').content");
    expect(await line()).toBe('"jade · click [5] button \\"Submit\\""');
    expect(await tab.evaluate<string>("document.querySelector('#__jade_overlay .p').style.transform")).toBe(`translate(${center(submit)[0]}px, ${center(submit)[1]}px)`);
    // 指示层不是页面的内容：不进控件列表、文字，它动了也不算页面变了
    expect((await d.elements(200, signal)).some((e) => e.name.includes("jade ·"))).toBe(false);
    expect((await d.texts!(5000, signal)).join(" ")).not.toContain("jade");
    expect((await d.page!(20000, signal))?.text).not.toContain("jade ·");
    // 截图时藏起来，截完再显示
    let seen = "";
    const shot = tab.capture.bind(tab);
    tab.capture = async (q, sc) => ((seen = await tab.evaluate<string>("document.getElementById('__jade_overlay').style.visibility")), shot(q, sc));
    await d.screenshot(1280, signal, 80);
    tab.capture = shot;
    expect(seen).toBe("hidden");
    expect(await tab.evaluate<string>("document.getElementById('__jade_overlay').style.visibility")).toBe("visible");
    // 做完了：去掉
    d.rest!();
    await new Promise((r) => setTimeout(r, 300));
    expect(await tab.evaluate<boolean>("!!document.getElementById('__jade_overlay')")).toBe(false);
  });
});
