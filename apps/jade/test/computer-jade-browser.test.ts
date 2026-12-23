// jade 自己的浏览器（jade-browser.ts）：真的无头 Chrome / Edge，桌面驱动是假的（只记调用、绝不碰真键鼠）。
// 用评测台的本地网页：表单（读控件、按坐标点、打字、下拉框、勾选、提交）、拖放（HTML5）、聊天（中文、回车）、新标签页、按键。
// 没有 Chrome / Edge 的机器上跳过。

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import type { Driver, Element } from "../plugins/computer/driver.ts";
import { JADE_BROWSER_ID, JadeBrowser, jadeBrowserDriver, keyDef } from "../plugins/computer/jade-browser.ts";
import { addSeen, computerTool, unseen } from "../plugins/computer/tool.ts";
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
    rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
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

  test("a dialog the page shows is listed with its buttons and answered by them, instead of blocking everything", async () => {
    const html = `<title>del</title><style>button{position:fixed;top:300px;width:100px;height:40px}</style>
      <button style="left:0" onclick="document.title=confirm('Delete 3 files?')?'deleted':'kept'">Delete</button>
      <button style="left:200px" onclick="document.title='name '+prompt('Your name?','Bob')">Name</button>
      <button style="left:400px" onclick="alert('Saved');document.title='saved'">Save</button>`;
    await jb.open(`data:text/html,${encodeURIComponent(html)}`, signal);
    await d.activate!(JADE_BROWSER_ID, signal);
    const names = async () => (await d.elements(50, signal)).map((e) => `${e.role} ${e.name}`);
    const before = await d.screenshot(1280, signal, 80);
    const t0 = Date.now();
    await d.click(...center(await find("button", "Delete")), "left", 1, signal);
    expect(await names()).toEqual(['text The page shows a confirm dialog: "Delete 3 files?"', "button OK", "button Cancel"]);
    // 页面停住了：等界面停下不等满，截图是弹出来之前的那张，读页面、点别处说清楚原因
    expect(await d.settle(100, 5000, false, signal)).toMatchObject({ stable: true, changed: true });
    expect((await d.screenshot(1280, signal, 80)).data.equals(before.data)).toBe(true);
    await expect(d.page!(1000, signal)).rejects.toThrow("Delete 3 files?");
    await expect(d.click(50, 320, "left", 1, signal)).rejects.toThrow("click one of its buttons");
    await d.click(...center(await find("button", "Cancel")), "left", 1, signal);
    expect(await d.title(signal)).toBe("kept - jade browser");
    await d.click(...center(await find("button", "Delete")), "left", 1, signal);
    await d.key(["enter"], signal);
    expect(await d.title(signal)).toBe("deleted - jade browser");
    // prompt：全选、打字、确定
    await d.click(...center(await find("button", "Name")), "left", 1, signal);
    expect((await find("edit", "dialog answer")).value).toBe("Bob");
    await d.key(["ctrl", "a"], signal);
    await d.type("小明", signal);
    await d.click(...center(await find("button", "OK")), "left", 1, signal);
    expect(await d.title(signal)).toBe("name 小明 - jade browser");
    await d.click(...center(await find("button", "Save")), "left", 1, signal);
    expect(await names()).toEqual(['text The page shows an alert dialog: "Saved"', "button OK"]);
    await d.key(["esc"], signal);
    expect(await d.title(signal)).toBe("saved - jade browser");
    expect(Date.now() - t0).toBeLessThan(15_000);
    // 对话框开着时打开别的网址：先取消它
    await d.click(...center(await find("button", "Save")), "left", 1, signal);
    expect(await d.open(site.url("/form"), signal)).toContain("opened");
    expect(await d.title(signal)).toBe("Sign up - jade browser");
  });

  test("the browser's own shortcuts work in jade's tab: back, forward, close; no address bar", async () => {
    await d.open(site.url("/form"), signal);
    // 同一页只换 # 后面的：没有新的加载，不等到超时
    const t0 = Date.now();
    await d.open(site.url("/form") + "#part", signal);
    expect(Date.now() - t0).toBeLessThan(5000);
    await d.open(site.url("/form"), signal);
    await d.open(site.url("/chat"), signal);
    const at = async () => (await new Promise((r) => setTimeout(r, 600)), await d.title(signal), jb.evaluate<string>("location.pathname"));
    await d.key(["alt", "left"], signal);
    expect(await at()).toBe("/form");
    await d.key(["alt", "right"], signal);
    expect(await at()).toBe("/chat");
    await expect(d.key(["ctrl", "l"], signal)).rejects.toThrow("use action open");
    // 链接开出来的新标签页（点到广告）：没有上一页，关掉就回到原来的
    await jb.evaluate(`document.body.insertAdjacentHTML("afterbegin", '<a href="/scroll" target="_blank" style="position:fixed;top:0;left:0;z-index:9">Ad</a>')`);
    await d.click(...center(await find("hyperlink", "Ad")), "left", 1, signal);
    expect(await at()).toBe("/scroll");
    await expect(d.key(["alt", "left"], signal)).rejects.toThrow("ctrl+w closes it");
    await d.key(["ctrl", "w"], signal);
    expect(await at()).toBe("/chat");
  });

  test("watch plays a video from the beginning, holds it between watches and stops it at the end", async () => {
    // 一段 6 秒的无声 WAV 放在 <video> 里：有总长、能放能跳，不用带视频文件
    const wav = Buffer.alloc(44 + 6 * 8000, 128);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVEfmt ", 8);
    for (const [at, v] of [[16, 16], [24, 8000], [28, 8000]] as const) wav.writeUInt32LE(v, at);
    for (const [at, v] of [[20, 1], [22, 1], [32, 1], [34, 8]] as const) wav.writeUInt16LE(v, at);
    wav.write("data", 36);
    wav.writeUInt32LE(6 * 8000, 40);
    const html = `<title>clip</title><video id=v autoplay muted loop style="width:400px;height:300px" src="data:audio/wav;base64,${wav.toString("base64")}"></video>
      <script>v.onended = () => document.title = "went on to the next video"</script>`;
    const http = createServer((_, res) => void res.setHeader("content-type", "text/html").end(html.replace(" loop", "")));
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    const desk = desktop();
    const board = async () => ({ data: Buffer.from("x"), width: 10, height: 10, cols: 4, rows: 1 });
    const w = jadeBrowserDriver({ ...desk.base, board, frames: async () => { throw new Error("desktop frames must not be used"); } }, { jade: jb });
    const { tool } = { tool: computerTool({ driver: () => w, watch: false } as never) };
    const watch = async (args: object) => {
      const r = await tool.execute({ action: "watch", ...args }, { signal } as never);
      return typeof r.content === "string" ? r.content : r.content.map((b) => (b.kind === "text" ? b.text : "")).join("");
    };
    try {
      await w.open(`http://127.0.0.1:${(http.address() as { port: number }).port}/`, signal);
      // 模型想的时候它自己放着
      await new Promise((r) => setTimeout(r, 1500));
      const one = await watch({ seconds: 2 });
      expect(one).toMatch(/Video: 0:00 → 0:0[12] of 0:06/);
      expect(one).toContain("the next watch goes on from there");
      const held = await jb.evaluate<number>("v.currentTime");
      expect(held).toBeGreaterThan(1.6);
      await new Promise((r) => setTimeout(r, 1000));
      expect(await jb.evaluate<number>("v.currentTime")).toBe(held);
      // 接着看到结尾：停在那里，网站没机会跳到下一个
      const two = await watch({ seconds: 20 });
      expect(two).toContain("That is the end of the video");
      expect(two).toContain("which is all of it");
      expect(await jb.evaluate<string>("document.title")).toBe("clip");
      expect(await watch({ seconds: 5 })).toContain("nothing more to watch");
      expect(await watch({ seconds: 1, from: 3 })).toMatch(/Video: 0:03 → 0:0[34]/);
      expect(await jb.evaluate<boolean>("v.paused")).toBe(true);
    } finally {
      http.closeAllConnections();
      http.close();
    }
  });

  test("a page that shows a dialog as it loads: open says so, and there is still a picture", async () => {
    const own = jadeBrowserDriver(desktop().base, { jade: jb });
    const http = createServer((_, res) => void res.setHeader("content-type", "text/html").end("<title>hi</title><script>alert('Welcome')</script>"));
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    try {
      expect(await own.open(`http://127.0.0.1:${(http.address() as { port: number }).port}/`, signal)).toContain('alert dialog: "Welcome"');
      const shot = await own.screenshot(1280, signal, 80);
      expect(shot).toMatchObject({ mediaType: "image/png", shotWidth: 1280, shotHeight: 800 });
      expect(shot.data.subarray(1, 4).toString()).toBe("PNG");
      await own.key(["enter"], signal);
      expect(await own.title(signal)).toBe("hi - jade browser");
    } finally {
      http.closeAllConnections();
      http.close();
    }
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

  test("watch in jade's browser: screenshots at the interval, cropped to the region by the desktop driver's board", async () => {
    site.reset("t5");
    await d.open(site.url("/form"), signal);
    let got: { n: number; crop: unknown; times: readonly number[] } | undefined;
    const board = async (images: readonly Buffer[], crop: unknown, times: readonly number[]) => {
      got = { n: images.length, crop, times };
      expect(images.every((b) => b.subarray(0, 2).toString("hex") === "ffd8")).toBe(true);
      return { data: Buffer.from("x"), width: 10, height: 10, cols: 2, rows: 2 };
    };
    const desk = desktop();
    const w = jadeBrowserDriver({ ...desk.base, board, frames: async () => { throw new Error("desktop frames must not be used"); } }, { jade: jb });
    await w.activate!(JADE_BROWSER_ID, signal);
    const r = await w.frames!({ x: 100, y: 50, width: 400, height: 300 }, 4, 150, 1536, 70, signal, "x.wav");
    expect(got!.n).toBe(4);
    expect(got!.crop).toEqual({ x: 100, y: 50, width: 400, height: 300 });
    expect(got!.times[3]!).toBeGreaterThanOrEqual(440);
    expect(r).toMatchObject({ cols: 2, rows: 2, times: got!.times, sound: { error: expect.stringContaining("not recorded") } });
    // 页面里没有视频
    expect(await w.media!(signal)).toBeUndefined();
  });

  test("the parts of a video seen so far are joined, and what is left is listed", () => {
    expect(addSeen(addSeen([], 0, 30), 31, 60)).toEqual([[0, 60]]);
    const parts = addSeen(addSeen([], 40, 60), 0, 20);
    expect(parts).toEqual([[0, 20], [40, 60]]);
    expect(unseen(parts, 128)).toEqual([[20, 40], [60, 128]]);
    expect(unseen([[0, 127]], 128)).toEqual([]);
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
