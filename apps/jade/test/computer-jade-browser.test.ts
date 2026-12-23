// jade 自己的浏览器（jade-browser.ts）：真的无头 Chrome / Edge，桌面驱动是假的（只记调用、绝不碰真键鼠）。
// 用评测台的本地网页：表单（读控件、按坐标点、打字、下拉框、勾选、提交）、拖放（HTML5）、聊天（中文、回车）、新标签页、按键。
// 没有 Chrome / Edge 的机器上跳过。

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Driver, Element } from "../plugins/computer/driver.ts";
import { JADE_BROWSER_ID, JadeBrowser, jadeBrowserDriver, keyDef } from "../plugins/computer/jade-browser.ts";
import { findBrowser } from "../plugins/screenshot/tool.ts";
import { startSite, type Site } from "../scripts/bench-computer/site.ts";

setDefaultTimeout(60_000);
const exe = findBrowser(process.env);

/** 假的桌面驱动：只记下被调用了什么；check 是急停检查 */
function desktop() {
  const calls: string[] = [];
  const no = (name: string) => async () => {
    calls.push(name);
    throw new Error(`desktop ${name} must not be used in jade's browser`);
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
    activate: async (id) => void calls.push(`activate ${id}`),
    check: async () => void calls.push("check"),
    close: () => {},
  };
  return { calls, base };
}

describe.skipIf(!exe)("jade's own browser", () => {
  let site: Site;
  let profile: string;
  let jb: JadeBrowser;
  let d: ReturnType<typeof jadeBrowserDriver>;
  let calls: string[];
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
    profile = mkdtempSync(path.join(os.tmpdir(), "jade-browser-test-"));
    jb = new JadeBrowser({ exe: exe!, profile, headless: true });
    const desk = desktop();
    calls = desk.calls;
    d = jadeBrowserDriver(desk.base, { jade: jb });
  });
  afterAll(async () => {
    await jb.shutdown();
    await site.close();
    rmSync(profile, { recursive: true, force: true });
  });

  test("the window list has jade's browser; opening a page makes it the active window, and everything runs in the page", async () => {
    site.reset("t1");
    const before = await d.windows!(signal);
    expect(before.at(-1)).toMatchObject({ id: JADE_BROWSER_ID, app: "jade browser", active: false });
    expect(await d.open(site.url("/form"), signal)).toContain("opened");
    expect(await d.foreground(signal)).toBe(JADE_BROWSER_ID);
    expect((await d.windows!(signal))[0]).toMatchObject({ id: JADE_BROWSER_ID, title: "Sign up - jade browser", active: true });
    const shot = await d.screenshot(1280, signal, 80);
    expect(shot).toMatchObject({ mediaType: "image/jpeg", width: 1280, height: 800, shotWidth: 1280, shotHeight: 800 });
    expect(shot.data.subarray(0, 2).toString("hex")).toBe("ffd8");

    // 表单：按控件中心点、打字、下拉框、勾选、提交
    const els = await d.elements(200, signal);
    expect(els[0]).toMatchObject({ role: "document", name: "Sign up" });
    const name = await find("edit", "Full name");
    await d.click(...center(name), "left", 1, signal);
    await d.type("Ada Lovelace", signal);
    await d.click(...center(await find("edit", "Email")), "left", 1, signal);
    await d.type("ada@example.com", signal);
    const plan = await find("combobox", "Plan");
    expect(await d.choose!(...center(plan), "Team", signal)).toMatchObject({ handled: true, name: "Team" });
    await d.click(...center(await find("checkbox", "I agree")), "left", 1, signal);
    await d.click(...center(await find("button", "Submit")), "left", 1, signal);
    await new Promise((r) => setTimeout(r, 300));
    expect(site.last("form")).toEqual({ name: "Ada Lovelace", email: "ada@example.com", plan: "team", agree: true });
    expect(await d.texts!(2000, signal)).toContain("Thanks, the form was submitted.");
    // 桌面驱动只被问过急停，没有被用来截图、点、打字
    expect(calls.filter((c) => c !== "check")).toEqual([]);
    expect(calls.length).toBeGreaterThan(0);
  });

  test("settle waits for the page to stop changing, and says whether it changed since the baseline", async () => {
    await d.baseline!(signal);
    const quiet = await d.settle(200, 1500, false, signal);
    expect(quiet.stable).toBe(true);
    expect(quiet.sinceBaseline).toBe(false);
    await jb.evaluate("document.body.style.background = 'black'");
    const moved = await d.settle(200, 1500, false, signal);
    expect(moved.sinceBaseline).toBe(true);
    await d.baseline!(signal, true);
  });

  test("HTML5 drag and drop works through the page's own drag events", async () => {
    site.reset("t2");
    await d.open(site.url("/drag"), signal);
    const apple = await find("listitem", "apple");
    const box = await find("list", "Fruit");
    await d.drag(...center(apple), ...center(box), "left", signal);
    await new Promise((r) => setTimeout(r, 300));
    expect((site.last("drag") as { fruit: string[] }).fruit).toEqual(["apple"]);
  });

  test("typing Chinese and pressing enter in a chat, keys with modifiers, scrolling", async () => {
    site.reset("t3");
    await d.open(site.url("/chat"), signal);
    await d.click(...center(await find("button", "Mei Chen")), "left", 1, signal);
    await d.type("评审会下午开始\n", signal);
    await new Promise((r) => setTimeout(r, 300));
    expect(site.all("chat")).toEqual([{ to: "Mei Chen", text: "评审会下午开始" }]);

    await d.open(site.url("/scroll"), signal);
    const doc = (await d.elements(10, signal))[0]!;
    expect(doc.scroll!.percent).toBe(0);
    await d.scroll(640, 400, 5, signal);
    await new Promise((r) => setTimeout(r, 300));
    expect((await d.elements(10, signal))[0]!.scroll!.percent).toBeGreaterThan(0);
    expect(await d.scrollTo(640, 400, "bottom", signal)).toBeGreaterThan(99);
    // 页面顶上的输入框：ctrl+a 全选后打字换掉
    await d.scrollTo(640, 400, "top", signal);
    await d.click(...center(await find("edit", "secret word")), "left", 1, signal);
    await d.type("abc", signal);
    await d.key(["ctrl", "a"], signal);
    await d.type("plum", signal);
    await d.key(["enter"], signal);
    await d.click(...center(await find("button", "Check")), "left", 1, signal);
    await new Promise((r) => setTimeout(r, 300));
    expect(site.last("scroll")).toEqual({ word: "plum" });
  });

  test("a link that opens a new tab: the next step works in the new tab", async () => {
    // data: 网址 tool.ts 的 open 不认（只放 http、https、file），这里直接用 jade 的浏览器打开
    await jb.open(`data:text/html,<title>first</title><a href="${site.url("/form")}" target="_blank">open it</a>`, signal);
    await d.click(...center(await find("hyperlink", "open it")), "left", 1, signal);
    await new Promise((r) => setTimeout(r, 1500));
    expect(await d.title(signal)).toBe("Sign up - jade browser");
  });

  test("switching to another window goes back to the desktop driver; a new task starts on the desktop", async () => {
    await d.activate!(42, signal);
    expect(await d.foreground(signal)).toBe(42);
    expect(calls).toContain("activate 42");
    await d.activate!(JADE_BROWSER_ID, signal);
    expect(await d.foreground(signal)).toBe(JADE_BROWSER_ID);
    await d.resume!(signal);
    expect(await d.foreground(signal)).toBe(42);
  });

  test("key names map to DevTools key events", () => {
    expect(keyDef("enter")).toMatchObject({ key: "Enter", keyCode: 13 });
    expect(keyDef("a")).toMatchObject({ key: "a", code: "KeyA", keyCode: 65, text: "a" });
    expect(keyDef("a", true)).toMatchObject({ key: "A", text: "A" });
    expect(keyDef("f5")).toMatchObject({ key: "F5", keyCode: 116 });
    expect(keyDef("left")).toMatchObject({ key: "ArrowLeft", keyCode: 37 });
    expect(() => keyDef("nope")).toThrow("unknown key");
  });
});
