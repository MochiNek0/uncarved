// 用户的浏览器里 jade 的标签页（chrome-tab.ts）：真的浏览器加载 jade 的扩展（无头，--load-extension），扩展连到 jade 的服务，
// jade 经扩展的 chrome.debugger 在它开的标签页里填表、拖放、聊天。桌面驱动是假的，绝不碰真键鼠。
// 用 Edge：Chrome 159 不再认 --load-extension（加了 DisableLoadExtensionCommandLineSwitch 也不认），Edge 还认。
// 复制出来的扩展改连一个空着的端口：另一个 jade 开着 computer use 占着扩展的固定端口时照样能跑。没有 Edge 时跳过。

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BRIDGE_PORT, EXTENSION_ID, startBridge, type Bridge, type Conn } from "../plugins/computer/browser.ts";
import { canDrive, ChromeTab } from "../plugins/computer/chrome-tab.ts";
import type { Driver, Element } from "../plugins/computer/driver.ts";
import { JADE_BROWSER_ID, JadeBrowser, jadeBrowserDriver, type WebTask } from "../plugins/computer/jade-browser.ts";
import { findUserBrowser, listUserBrowsers, profileKey, profileLabel, profileOf } from "../plugins/computer/user-browser.ts";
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

describe("finding and opening the browser that has the extension", () => {
  const folder = path.join(os.tmpdir(), "jade-home", "browser-extension");
  const programs = { Chrome: "Google/Chrome/Application/chrome.exe", Edge: "Microsoft/Edge/Application/msedge.exe" };
  const datas = { Chrome: "Google/Chrome/User Data", Edge: "Microsoft/Edge/User Data" };
  const write = (file: string, data: unknown) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
  };
  const prefs = (e: object) => ({ extensions: { settings: { [EXTENSION_ID]: e } } });

  test.skipIf(process.platform !== "win32")("the profile used last wins, disabled or foreign copies do not count, and a running browser goes first", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "jade-user-browser-"));
    try {
      const env = { LOCALAPPDATA: root, ProgramFiles: path.join(root, "pf"), "ProgramFiles(x86)": path.join(root, "pf86") };
      for (const p of Object.values(programs)) write(path.join(root, "pf", p), "");
      const data = path.join(root, datas.Chrome);
      write(path.join(data, "Local State"), { profile: { last_used: "Profile 3" } });
      write(path.join(data, "Default/Secure Preferences"), prefs({ path: folder, disable_reasons: [1] }));
      write(path.join(data, "Profile 1/Secure Preferences"), prefs({ path: path.join(root, "elsewhere") }));
      expect(await findUserBrowser(folder, env)).toBeUndefined();
      write(path.join(data, "Profile 2/Preferences"), prefs({ path: folder }));
      expect(await findUserBrowser(folder, env)).toMatchObject({ name: "Chrome", profile: "Profile 2" });
      write(path.join(data, "Profile 3/Secure Preferences"), prefs({ path: folder.toUpperCase() }));
      expect(await findUserBrowser(folder, env)).toMatchObject({ name: "Chrome", profile: "Profile 3", data });
      write(path.join(root, datas.Edge, "Default/Secure Preferences"), prefs({ path: folder }));
      expect((await findUserBrowser(folder, env))!.name).toBe("Chrome");
      write(path.join(root, datas.Edge, "lockfile"), "");
      expect(await findUserBrowser(folder, env)).toMatchObject({ name: "Edge", profile: "Default" });
      // 指定了就只要那个，没开着也是它；没装扩展的不行
      expect(await findUserBrowser(folder, env, "Chrome/Profile 2")).toMatchObject({ name: "Chrome", profile: "Profile 2" });
      expect(await findUserBrowser(folder, env, "Chrome/Default")).toBeUndefined();
      write(path.join(data, "Local State"), { profile: { last_used: "Profile 3", info_cache: { "Profile 2": { name: "Work" } } } });
      const all = await listUserBrowsers(folder, env);
      expect(all.map(profileKey)).toEqual(["Chrome/Profile 3", "Chrome/Profile 2", "Edge/Default"]);
      expect(all.map(profileLabel)).toEqual(["Chrome (Profile 3)", 'Chrome "Work" (Profile 2)', "Edge (Default)"]);
      const id = "0123456789abcdef".repeat(2);
      write(path.join(data, "Profile 2/Local Extension Settings", EXTENSION_ID, "000003.log"), `\u0001profile"${id}"`);
      expect((await profileOf(id, all))?.profile).toBe("Profile 2");
      expect(await profileOf("f".repeat(32), all)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the desktop shows what jade does only while it works on the desktop, not while it works in a page", async () => {
    const log: string[] = [];
    const desk = {
      foreground: async () => 1, activate: async () => {},
      status: (t: string) => void log.push(t), rest: (quiet?: boolean) => void log.push(quiet ? "off" : "done"),
    } as unknown as Driver;
    const page = { kind: "jade", available: true, isOpen: true, dialog: undefined, ready: async () => {}, answer: async () => {}, overlay: async () => {}, rest: async () => {}, close: () => {}, open: async () => ({ loaded: true }) };
    const w = jadeBrowserDriver(desk, { jade: page as unknown as JadeBrowser });
    const s = new AbortController().signal;
    w.status!("click [1]");
    // 要去开网页的那一步：桌面上不说
    w.status!("open https://a.test", true);
    await w.open("https://a.test", s);
    w.status!("click [2]");
    w.status!("bring Notepad to the front");
    await w.activate!(5, s);
    w.rest!();
    expect(log).toEqual(["click [1]", "off", "bring Notepad to the front", "done"]);
  });

  test("a web task opens that browser when the extension is not connected, and gives the front window back", async () => {
    const log: string[] = [];
    let front = 42;
    const fake = (kind: "jade" | "chrome") => ({
      kind, available: kind === "jade", isOpen: true, dialog: undefined,
      ready: async () => {}, answer: async () => {}, overlay: async () => {}, status: async () => {}, rest: async () => {}, close: () => {},
      open: async (url: string) => (log.push(`${kind} ${url}`), { loaded: true }),
    });
    const chrome = fake("chrome");
    const desk = { foreground: async () => front, activate: async (id: number) => void (log.push(`front ${id}`), (front = id)) } as unknown as Driver;
    let works = true;
    const w = jadeBrowserDriver(desk, {
      jade: fake("jade") as unknown as JadeBrowser,
      chrome: chrome as unknown as ChromeTab,
      launch: async () => void (log.push("launch"), works && ((chrome.available = true), (front = 7))),
    });
    const s = new AbortController().signal;
    await w.open("https://a.test", s);
    await w.open("https://b.test", s);
    expect(log).toEqual(["launch", "front 42", "chrome https://a.test", "chrome https://b.test"]);
    // 没有装了扩展的浏览器：用 jade 自己的
    log.length = 0;
    works = chrome.available = false;
    await w.open("https://c.test", s);
    expect(log).toEqual(["launch", "jade https://c.test"]);
  });
});

describe("several browser profiles have the extension", () => {
  const signal = new AbortController().signal;
  const conn = (profile: string, focused: number): Conn => ({
    hello: { version: "0.8.0", code: "0.8.0", cdp: true, profile, focused },
    request: async <T>(cmd: string) => (cmd === "cdp.open" ? { tab: 1, fresh: true } : {}) as T,
    onEvent: () => () => {},
  });
  const setup = (conns: Conn[], wanted?: string) => {
    const s = { conns, wanted, task: {} as WebTask | undefined, launched: 0 };
    const tab = new ChromeTab(() => ({ conns: () => s.conns }) as unknown as Bridge, "0.8.0", { wanted: () => s.wanted, of: async (id) => `Chrome/${id}` });
    // 只看挑了哪个：不真的打开网页
    tab.open = async () => ({ loaded: true });
    tab.answer = async () => undefined as never;
    const jade = { kind: "jade", isOpen: true, ready: async () => {}, answer: async () => {}, open: async () => ({ loaded: true }) } as unknown as JadeBrowser;
    const d = jadeBrowserDriver({ foreground: async () => 1 } as unknown as Driver, { jade, chrome: tab, launch: async () => void s.launched++, task: () => s.task, wanted: () => s.wanted });
    return { s, open: () => d.open("https://a.test", signal) };
  };

  test("the one used last is picked, and the task stays there when the user moves to another", async () => {
    const a = conn("A", 1), b = conn("B", 2);
    const { s, open } = setup([a, b]);
    expect(await open()).toContain("(Chrome/B)");
    a.hello!.focused = 3;
    expect(await open()).toContain("(Chrome/B)");
    s.task = {};
    expect(await open()).toContain("(Chrome/A)");
  });

  test("a chosen profile is used even when another was used last; when it is not connected no other profile is", async () => {
    const { s, open } = setup([conn("A", 1), conn("B", 2)], "Chrome/A");
    expect(await open()).toContain("(Chrome/A)");
    s.task = {};
    s.wanted = "Chrome/C";
    const said = await open();
    expect(s.launched).toBe(1);
    expect(said).toContain("jade's browser (without the user's sign-ins");
    expect(said).toContain("Chrome/C");
    // 中途连上了也不换
    s.conns.push(conn("C", 0));
    expect(await open()).toContain("jade's browser (");
    s.task = {};
    expect(await open()).toContain("(Chrome/C)");
  });

  test("a profile that goes away in the middle of a task is an error, not a move to another; one that comes back is used again", async () => {
    const b = conn("B", 2);
    const { s, open } = setup([conn("A", 1), b]);
    await open();
    s.conns = [s.conns[0]!];
    const why = await open().then(() => "(it succeeded)", (e: Error) => e.message);
    expect(why).toContain("(Chrome/B) is no longer connected");
    expect(s.launched).toBe(0);
    setTimeout(() => s.conns.push(conn("B", 0)), 200);
    expect(await open()).toContain("(Chrome/B)");
  });
});

test("an extension older than 0.3 cannot drive a tab", () => {
  expect(canDrive("0.2.0")).toBe(false);
  expect(canDrive(undefined)).toBe(false);
  expect(canDrive("0.3.0")).toBe(true);
  expect(canDrive("1.0.0")).toBe(true);
});

// jade 只在 Windows 上接扩展（index.ts 的 startBrowser）
describe.skipIf(!exe || process.platform !== "win32")("jade's tab in the user's browser, through the extension", () => {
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
    writeFileSync(bg, src.replace(`127.0.0.1:${BRIDGE_PORT}/`, `127.0.0.1:${freePort}/`).replace("async function handle(cmd, args) {", '$&\n  if (cmd === "test.tabs") return chrome.tabs.query({});\n  if (cmd === "test.groups") return chrome.tabGroups.query({});\n  if (cmd === "test.debugged") return (await chrome.debugger.getTargets()).filter((t) => t.attached && t.tabId !== undefined).map((t) => t.tabId);\n  if (cmd === "test.new") return chrome.tabs.create({ url: "about:blank", active: false });'));
    // 测试要看标签栏上的图标（favIconUrl），jade 自己用不着这个权限
    const mf = path.join(ext, "manifest.json");
    const manifest = JSON.parse(readFileSync(mf, "utf8")) as { permissions: string[] };
    writeFileSync(mf, JSON.stringify({ ...manifest, permissions: [...manifest.permissions, "tabs"] }));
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
    // Edge 退出得慢时文件还占着（Bun 的 rmSync 不管 maxRetries）：自己重试，最多 20 秒；还不行就留在临时目录里
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {}
    }
  });

  test("the extension is new enough, and the window list says jade's browser is a tab in the user's browser", async () => {
    expect(tab.available).toBe(true);
    const list = await d.windows!(signal);
    expect(list.at(-1)).toMatchObject({ id: JADE_BROWSER_ID, app: "jade browser", title: "jade browser (a tab in the user's browser)" });
  });

  test("the extension says which profile it is in, and that profile's folder is found while the browser runs", async () => {
    const id = bridge.conns()[0]!.hello!.profile!;
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    const b = { name: "Edge", exe: exe!, data: path.join(dir, "profile"), profile: "Default" };
    expect(await profileOf(id, [{ ...b, profile: "Profile 1" }, b])).toEqual(b);
  });

  test("jade's tab opens in the window the user already has, behind their tab, and is used again by the next jade", async () => {
    type Tab = { id: number; windowId: number; active: boolean; url: string };
    const tabs = () => bridge.conns()[0]!.request<Tab[]>("test.tabs", {}, signal);
    const before = await tabs();
    await d.open(site.url("/form"), signal);
    const after = await tabs();
    const added = after.filter((t) => !before.some((b) => b.id === t.id));
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ windowId: before[0]!.windowId, active: false });
    expect(after.find((t) => t.active)!.id).toBe(before.find((t) => t.active)!.id);
    // jade 退出（断开 debugger）再来：还是那个标签页
    tab.close();
    await new Promise((r) => setTimeout(r, 300));
    await d.open(site.url("/chat"), signal);
    expect((await tabs()).map((t) => t.id)).toEqual(after.map((t) => t.id));
    // 后台的标签页也截得快（截屏流开着）：第一张以后远不到一秒
    await d.screenshot(1280, signal, 80);
    const t0 = Date.now();
    for (let i = 0; i < 3; i++) await d.screenshot(1280, signal, 80);
    expect((Date.now() - t0) / 3).toBeLessThan(700);
  });

  test("filling a form, dragging, and typing Chinese in a chat all go through chrome.debugger", async () => {
    site.reset("c1");
    expect(await d.open(site.url("/form"), signal)).toContain("jade's tab in the user's browser");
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

  test("an older extension reloads itself once jade has put newer files in its folder", async () => {
    // 只换脚本、不动 manifest：jade 要看脚本自己报的 code。用户那里 manifest 早就是新的，跑的还是缓存着的旧脚本，只看 version 就漏了
    const file = path.join(dir, "extension", "background.js");
    const js = readFileSync(file, "utf8");
    const { version } = JSON.parse(readFileSync(path.join(dir, "extension", "manifest.json"), "utf8")) as { version: string };
    expect(js).toContain(`const CODE = "${version}";`);
    writeFileSync(file, js.replace(`const CODE = "${version}";`, 'const CODE = "99.0.0";'));
    const next = new ChromeTab(() => bridge, "99.0.0");
    const w = jadeBrowserDriver(base, { jade: spare, chrome: next });
    expect(await w.open(site.url("/form"), signal)).toContain("jade's tab in the user's browser");
    expect(bridge.conns().map((c) => c.hello?.code)).toEqual(["99.0.0"]);
    expect(await next.evaluate<string>("location.pathname")).toBe("/form");
  });

  test("a pop-up that closes itself (signing in, paying): jade goes back to the page that opened it", async () => {
    await d.open(site.url("/form"), signal);
    const first = await tab.evaluate<string>("location.href");
    const watching = async () => (await bridge.conns()[0]!.request<{ id: number; active: boolean }[]>("test.tabs", {}, signal)).find((t) => t.active)!.id;
    const users = await watching();
    await tab.evaluate(`document.body.insertAdjacentHTML("afterbegin", '<button id=pop onclick="window.open(\\'/chat\\')">Sign in</button>'), window.mark = "same page"`);
    await d.click(...center(await find("button", "Sign in")), "left", 1, signal);
    await new Promise((r) => setTimeout(r, 1000));
    expect(await d.title(signal)).toContain("jade browser");
    expect(await tab.evaluate<string>("location.pathname")).toBe("/chat");
    // 用户还看着自己的标签页，没有被弹窗切走
    expect(await watching()).toBe(users);
    await tab.evaluate("void setTimeout(() => window.close(), 50)");
    await new Promise((r) => setTimeout(r, 1000));
    await d.title(signal);
    expect(await tab.evaluate<string>("location.href")).toBe(first);
    expect(await tab.evaluate<string>("window.mark")).toBe("same page");
    // target=_blank 的链接也一样
    await tab.evaluate(`document.body.insertAdjacentHTML("afterbegin", '<a href="/scroll" target="_blank">More</a>')`);
    await d.click(...center(await find("hyperlink", "More")), "left", 1, signal);
    await new Promise((r) => setTimeout(r, 1000));
    await d.title(signal);
    expect(await tab.evaluate<string>("location.pathname")).toBe("/scroll");
    expect(await watching()).toBe(users);
    // 用户自己开的标签页不跟
    await bridge.conns()[0]!.request("test.new", {}, signal);
    await new Promise((r) => setTimeout(r, 500));
    await d.title(signal);
    expect(await tab.evaluate<string>("location.pathname")).toBe("/scroll");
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
    await tab.ready(signal);
    expect(await tab.evaluate<boolean>("!!document.getElementById('__jade_overlay')")).toBe(false);
  });

  test("jade's tab is in a green jade group only while jade works, and the user's own groups are left alone", async () => {
    type Tab = { id: number; groupId: number; active: boolean };
    const ask = <T>(cmd: string) => bridge.conns()[0]!.request<T>(cmd, {}, signal);
    const groups = () => ask<{ id: number; title: string; color: string }[]>("test.groups");
    const until = async (n: number) => {
      for (let i = 0; i < 40 && (await groups()).length !== n; i++) await new Promise((r) => setTimeout(r, 50));
      return groups();
    };
    await d.open(site.url("/form"), signal);
    const [g] = await until(1);
    expect(g).toMatchObject({ title: "jade", color: "green" });
    const inside = (await ask<Tab[]>("test.tabs")).filter((t) => t.groupId === g!.id);
    expect(inside).toHaveLength(1);
    expect(inside[0]!.active).toBe(false);
    d.rest!();
    expect(await until(0)).toEqual([]);
    expect((await ask<Tab[]>("test.tabs")).some((t) => t.id === inside[0]!.id)).toBe(true);
    // 接着做：又标上；jade 退出也解散
    await d.title(signal);
    await d.open(site.url("/chat"), signal);
    expect(await until(1)).toHaveLength(1);
    tab.close();
    expect(await until(0)).toEqual([]);
  });

  test("when a task is done jade lets go of the tab (the debugging bar goes away) and takes the same one again next time", async () => {
    const debugged = () => bridge.conns()[0]!.request<number[]>("test.debugged", {}, signal);
    await d.open(site.url("/form"), signal);
    const [id, ...more] = await debugged();
    expect(id).toBeNumber();
    expect(more).toEqual([]);
    await tab.evaluate("void (window.mark = 'kept')");
    const page = await tab.evaluate<string>("document.title");
    d.rest!();
    await tab.rest();
    expect(await debugged()).toEqual([]);
    // 标签页还在：窗口列表里照样写着它的标题
    expect((await d.windows!(signal)).find((w) => w.id === JADE_BROWSER_ID)!.title).toStartWith(`${page} - jade browser`);
    // 刚收尾就接着做：等断开完再接，还是那一页，读得到、点得了
    await d.activate!(JADE_BROWSER_ID, signal);
    d.rest!();
    await d.activate!(JADE_BROWSER_ID, signal);
    expect(await debugged()).toEqual([id!]);
    expect(await tab.evaluate<string>("window.mark")).toBe("kept");
    expect(await find("button", "Submit")).toBeDefined();
    // 对话框开着时不放手，不然没法回答
    await tab.evaluate("void setTimeout(() => alert('hi'))");
    for (let i = 0; i < 40 && !tab.dialog; i++) await new Promise((r) => setTimeout(r, 50));
    await tab.rest();
    expect(await debugged()).toEqual([id!]);
    await tab.answer(true);
  });

  test("the sound of a video comes back through the extension, a minute of it too", async () => {
    await d.open(site.url("/form"), signal);
    // 3 秒 440 Hz 的 WAV，页面里现做
    await tab.evaluate(`(async () => {
      const n = 3 * 8000, b = new DataView(new ArrayBuffer(44 + n)), s = (o, t) => [...t].forEach((c, i) => b.setUint8(o + i, c.charCodeAt(0)));
      s(0, "RIFF"); b.setUint32(4, 36 + n, true); s(8, "WAVEfmt "); b.setUint32(16, 16, true); b.setUint16(20, 1, true); b.setUint16(22, 1, true);
      b.setUint32(24, 8000, true); b.setUint32(28, 8000, true); b.setUint16(32, 1, true); b.setUint16(34, 8, true); s(36, "data"); b.setUint32(40, n, true);
      for (let i = 0; i < n; i++) b.setUint8(44 + i, 128 + 60 * Math.sin((i * 2 * Math.PI * 440) / 8000));
      const v = document.createElement("video"); v.id = "v"; v.muted = true; v.style.cssText = "position:fixed;top:0;left:0;width:300px;height:200px;background:#000";
      v.src = URL.createObjectURL(new Blob([b.buffer], { type: "audio/wav" })); document.body.append(v); await new Promise((r) => (v.oncanplay = r));
    })()`);
    expect(await tab.dom<object>("playback", { play: true }, true)).toMatchObject({ time: 0, duration: 3 });
    expect(await tab.dom<string>("listen", {}, true)).toBe("");
    await new Promise((r) => setTimeout(r, 1500));
    const { pcm } = await tab.dom<{ pcm: string }>("heard", {});
    const raw = Buffer.from(pcm, "base64");
    expect(raw.length / 32000).toBeGreaterThan(1);
    expect(Math.max(...Array.from({ length: 2000 }, (_, i) => Math.abs(raw.readInt16LE(16000 + i * 2))))).toBeGreaterThan(5000);
    // 60 秒的声音有这么大
    expect((await tab.evaluate<string>("'A'.repeat(2_600_000)")).length).toBe(2_600_000);
    // 没有视频的页面：说出原因
    await tab.evaluate("v.remove(), 0");
    expect(await tab.dom<string>("listen", {}, true)).toContain("no video on the page");
  });

  test("the tab strip shows which tab jade is using: its icon is jade's until jade is done, moves on or goes away", async () => {
    const png = (n: number) => `data:image/png;base64,${readFileSync(fileURLToPath(new URL(`../plugins/computer/extension/icons/icon${n}.png`, import.meta.url))).toString("base64")}`;
    const icons = async () => {
      const all = await bridge.conns()[0]!.request<{ url: string; favIconUrl?: string }[]>("test.tabs", {}, signal);
      return Object.fromEntries(all.map((t) => [t.url.startsWith("http") ? new URL(t.url).pathname + new URL(t.url).hash : t.url, t.favIconUrl === png(32) ? "jade" : [png(128), png(48)].includes(t.favIconUrl ?? "") ? "own" : t.favIconUrl?.startsWith("data:image/svg") ? "plain" : (t.favIconUrl ?? "")]));
    };
    // 先等一会儿，免得读到的是换之前的；Chrome 换图标快慢不定（换回页面自己的实测 0.5～1.35 s，机器忙时更久），没到就接着看
    const icon = async (at: string, want: string) => {
      await new Promise((r) => setTimeout(r, 1200));
      for (let i = 0; i < 80 && (await icons())[at] !== want; i++) await new Promise((r) => setTimeout(r, 100));
      expect((await icons())[at]).toBe(want);
    };
    // 前面的测试留下了同网址的标签页：用 #strip 分开
    await d.open(site.url("/scroll"), signal);
    await d.open(site.url("/form") + "#strip", signal);
    await tab.evaluate(`document.head.insertAdjacentHTML("beforeend", '<link rel="shortcut icon" href="${png(128)}">')`);
    await new Promise((r) => setTimeout(r, 300));
    const before = await tab.changes();
    d.status!("click");
    await icon("/form#strip", "jade");
    // 页面中途换图标：下一步又是 jade 的
    await tab.evaluate(`document.head.insertAdjacentHTML("beforeend", '<link rel="icon" href="${png(48)}">')`);
    d.status!("type");
    await icon("/form#strip", "jade");
    expect((await tab.changes()).key).toBe(before.key);
    d.rest!();
    await icon("/form#strip", "own");
    await tab.ready(signal);
    expect(await tab.evaluate<string[]>("[...document.querySelectorAll('link')].filter((l) => /icon/.test(l.rel) || l.id || l.dataset.jadeRel).map((l) => l.outerHTML)")).toEqual([`<link rel="shortcut icon" href="${png(128)}">`, `<link rel="icon" href="${png(48)}">`]);

    // 页面没写图标、网站也没有 /favicon.ico 的：是普通的地球，不会一直留着 jade 的。跟着链接去了新标签页：标识跟过去，原来的去掉
    await d.open(site.url("/chat") + "#strip", signal);
    await tab.evaluate(`document.body.insertAdjacentHTML("afterbegin", '<a href="/scroll#strip" target="_blank" style="position:fixed;top:0;left:0;z-index:9">More</a>')`);
    d.status!("click");
    await icon("/chat#strip", "jade");
    await d.click(...center(await find("hyperlink", "More")), "left", 1, signal);
    await new Promise((r) => setTimeout(r, 800));
    await d.screenshot(1280, signal, 80);
    d.status!("look");
    await icon("/scroll#strip", "jade");
    await icon("/chat#strip", "plain");

    // jade 突然没了（被强行关掉）：扩展自己去掉。Bun 1.3.9 在 Windows 上重开同一个端口后收不到连接（1.4、Node 没有这个问题），跳过
    if (Bun.semver.satisfies(Bun.version, ">=1.4.0")) {
      const port = freePort, keyNow = readFileSync(path.join(dir, "extension", "key.txt"), "utf8");
      bridge.close();
      await new Promise((r) => setTimeout(r, 1500));
      bridge = startBridge({ key: keyNow, port });
      for (let i = 0; i < 400 && !bridge.conns().some((c) => c.hello); i++) await new Promise((r) => setTimeout(r, 100));
      await icon("/scroll#strip", "plain");
    }

    // 内容策略不许 data: 图片的网站换不了图标：标题前面写上，模型读到的还是原来的标题
    await d.open(site.url("/form") + "#csp", signal);
    await tab.evaluate(`document.head.insertAdjacentHTML("beforeend", '<meta http-equiv="Content-Security-Policy" content="img-src https:">')`);
    d.rest!();
    await new Promise((r) => setTimeout(r, 1200));
    await tab.ready(signal);
    const title = await tab.evaluate<string>("document.title");
    d.status!("look");
    // 机器忙时换标题要等一会儿
    const until = async (want: string) => {
      for (let i = 0; i < 50 && (await tab.evaluate<string>("document.title")) !== want; i++) await new Promise((r) => setTimeout(r, 100));
      expect(await tab.evaluate<string>("document.title")).toBe(want);
    };
    await until(`🟢 jade · ${title}`.trim());
    expect(await d.title(signal)).toBe(`${title} - jade browser`);
    expect(JSON.stringify([await d.elements(200, signal), await d.page!(20000, signal)])).not.toContain("jade ·");
    d.rest!();
    await tab.ready(signal);
    await until(title);
  });
});
