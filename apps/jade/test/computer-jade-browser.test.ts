// jade 自己的浏览器（jade-browser.ts）：真的无头 Chrome / Edge，桌面驱动是假的（只记调用、绝不碰真键鼠）。
// 用评测台的本地网页：表单（读控件、按坐标点、打字、下拉框、勾选、提交）、拖放（HTML5）、聊天（中文、回车）、新标签页、按键。
// 没有 Chrome / Edge 的机器上跳过。

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import type { Driver, Element } from "../plugins/computer/driver.ts";
import { JADE_BROWSER_ID, JadeBrowser, jadeBrowserDriver, keyDef, macEdit } from "../plugins/computer/jade-browser.ts";
import { addSeen, computerTool, unseen } from "../plugins/computer/tool.ts";
import { decodeWav } from "../plugins/speech/wav.ts";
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
    // 浏览器的子进程退出得慢时文件还占着（Bun 的 rmSync 不管 maxRetries）：自己重试，最多 20 秒；还不行就留在临时目录里
    for (let i = 0; i < 40; i++) {
      try {
        rmSync(profile, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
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

  test("on a Mac, ctrl+a and cmd+a both select all: what is typed next replaces the text", async () => {
    // 编辑命令由浏览器执行，别的系统上也认：这样不用 Mac 就能试
    const m = jadeBrowserDriver(desktop().base, { jade: jb, mac: true });
    for (const mod of ["ctrl", "meta"]) {
      site.reset(`mac-${mod}`);
      await m.open(site.url("/scroll"), signal);
      await m.click(...center(await find("edit", "secret word")), "left", 1, signal);
      await m.type("abc", signal);
      await m.key([mod, "a"], signal);
      await m.type("plum", signal);
      await m.click(...center(await find("button", "Check")), "left", 1, signal);
      await new Promise((r) => setTimeout(r, 300));
      expect([mod, site.last("scroll")]).toEqual([mod, { word: "plum" }]);
    }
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
    // 不用 expect().rejects：Bun 1.3.9 等它的时候不收 WebSocket 消息，浏览器的回复到不了
    expect(await d.key(["alt", "left"], signal).then(() => "", String)).toContain("ctrl+w closes it");
    await d.key(["ctrl", "w"], signal);
    expect(await at()).toBe("/chat");
  });

  test("watch plays a video from the beginning, holds it between watches and stops it at the end", async () => {
    // 一段 6 秒的 WAV 放在 <video> 里：有总长、能放能跳，不用带视频文件
    const wav = Buffer.alloc(44 + 6 * 8000, 128);
    // 第 3 到 6 秒有声音，前面没有
    for (let i = 3 * 8000; i < 6 * 8000; i++) wav[44 + i] = 128 + Math.round(60 * Math.sin((i * 2 * Math.PI * 440) / 8000));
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
    // 放到结尾时网站报的总长变短一点（B 站 126 → 125.9）：还算同一个视频
    const real = w.playback!.bind(w);
    let stops = 0;
    w.playback = async (a, s) => {
      const r = await real(a, s);
      return r && !a.play && ++stops > 1 ? { ...r, duration: r.duration - 0.6 } : r;
    };
    // 转写换成假的：看录到的是什么
    let heard: { seconds: number; loud: number }[] = [];
    const speech = {
      ready: () => true,
      install: "",
      transcribe: async (file: string) => {
        const x = decodeWav(readFileSync(file));
        heard.push({ seconds: x.length / 16000, loud: x.filter((v) => Math.abs(v) > 0.1).length / 16000 });
        return { speech: [{ start: 0.5, end: 1, text: "你好" }] };
      },
    };
    const { tool } = { tool: computerTool({ driver: () => w, watch: false, speech } as never) };
    const watch = async (args: object) => {
      heard = [];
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
      expect(one).not.toContain("paused part of the time");
      // 前三秒没有声音
      expect(one).toContain("The video made no sound meanwhile");
      const held = await jb.evaluate<number>("v.currentTime");
      expect(held).toBeGreaterThan(1.6);
      await new Promise((r) => setTimeout(r, 1000));
      expect(await jb.evaluate<number>("v.currentTime")).toBe(held);
      // 接着看到结尾：停在那里，网站没机会跳到下一个
      const two = await watch({ seconds: 20 });
      expect(two).toContain("That is the end of the video");
      expect(two).toContain("which is all of it");
      // 静音放也录得到视频自己的声音，长短对得上
      expect(two).toContain("the sound of the video itself");
      expect(two).toContain("你好");
      expect(heard).toHaveLength(1);
      expect(heard[0]!.seconds).toBeGreaterThan(4);
      expect(heard[0]!.loud).toBeGreaterThan(2);
      expect(await jb.evaluate<string>("document.title")).toBe("clip");
      expect(await watch({ seconds: 5 })).toContain("nothing more to watch");
      expect(await watch({ seconds: 1, from: 3 })).toMatch(/Video: 0:03 → 0:0[34]/);
      expect(await jb.evaluate<boolean>("v.paused")).toBe(true);
      // 不是 watch 放的（模型自己点了播放）：到结尾也停住
      await jb.evaluate("v.currentTime = 4.5, void v.play()");
      await new Promise((r) => setTimeout(r, 2500));
      expect(await jb.evaluate<boolean>("v.paused && !v.ended && v.currentTime > 5")).toBe(true);
      expect(await jb.evaluate<string>("document.title")).toBe("clip");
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

  test("a model that cannot see images works on web pages only, and gets no pictures", async () => {
    const desk = desktop();
    const w = jadeBrowserDriver(desk.base, { jade: jb });
    const tool = computerTool({ driver: () => w, textOnly: true, background: true } as never);
    const run = async (input: object) => {
      const r = await tool.execute(input, { signal } as never);
      const blocks = typeof r.content === "string" ? [] : r.content;
      expect(blocks.some((b) => b.kind === "image")).toBe(false);
      return { error: !!r.isError, text: typeof r.content === "string" ? r.content : blocks.map((b) => (b.kind === "text" ? b.text : "")).join("\n") };
    };
    expect(tool.description).toContain("You cannot see images");
    expect(tool.description).not.toContain("give action zoom");
    // 还没有网页：桌面不截、不读（desktop() 的这些方法会报错）
    await w.activate!(42, signal);
    desk.calls.length = 0;
    expect((await run({ action: "screenshot" })).text).toContain("No web page of yours is open");
    expect(await run({ action: "read" })).toMatchObject({ error: true, text: expect.stringContaining("No web page") });
    expect((await run({ action: "key", keys: "enter" })).text).toContain("No web page");
    expect((await run({ code: "return (await look()).elements.length" })).text).toContain("It returned: 0");
    expect((await run({ code: "await act({action: 'type', text: 'x'})" })).text).toContain("No web page");
    expect(desk.calls.filter((c) => c !== "check")).toEqual([]);

    site.reset("t9");
    const page = await run({ action: "open", url: site.url("/form") });
    expect(page.error).toBe(false);
    expect(page.text).toMatch(/\[\d+\] edit/);
    expect(await run({ action: "click", x: 100, y: 100 })).toMatchObject({ error: true, text: expect.stringContaining("needs element") });
    expect((await run({ code: "await look(); await act({action: 'click', x: 5, y: 5})" })).text).toContain("needs element");
    expect(await run({ action: "zoom", x: 1, y: 1 })).toMatchObject({ error: true });
    expect(await run({ action: "window", window: 1 })).toMatchObject({ error: true });
    const n = Number(/\[(\d+)\] edit/.exec(page.text)![1]);
    expect((await run({ actions: [{ action: "click", element: n }, { action: "type", text: "hello" }] })).text).toContain("hello");
    // 接着做下一件事：还开着的网页直接交过去
    const first = await tool.firstLook(signal);
    expect(first.some((b) => b.kind === "image")).toBe(false);
    expect(first.map((b) => (b.kind === "text" ? b.text : "")).join("")).toContain("hello");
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
    expect(r).toMatchObject({ cols: 2, rows: 2, times: got!.times, sound: { error: expect.stringContaining("no video on the page") } });
    // 页面里没有视频
    expect(await w.media!(signal)).toBeUndefined();
  });

  test("an element that went away while the model was thinking is not clicked; one that only counts on is", async () => {
    await d.open(site.url("/form"), signal);
    // 过几秒就收起来的提示，底下是点了会暂停的视频
    await jb.evaluate(`document.body.insertAdjacentHTML("afterbegin", '<div id=under onclick="window.hit=(window.hit||0)+1" style="position:fixed;inset:0 auto auto 0;width:300px;height:200px;z-index:8"></div><button id=toast style="position:fixed;top:20px;left:20px;z-index:9">Play from the start</button><button id=n onclick="window.liked=1" style="position:fixed;top:120px;left:20px;z-index:9">15 watching</button>')`);
    const tool = computerTool({ driver: () => d } as never);
    const run = async (args: object) => {
      const r = await tool.execute(args, { signal } as never);
      return typeof r.content === "string" ? r.content : r.content.map((b) => (b.kind === "text" ? b.text : "")).join("");
    };
    const list = await run({ action: "screenshot" });
    const n = (name: string) => Number(new RegExp(`\\[(\\d+)\\] button "${name}"`).exec(list)![1]);
    await jb.evaluate("toast.remove(), n.textContent = '16 watching', 0");
    expect(await run({ action: "click", element: n("Play from the start") })).toContain("is no longer on the page");
    expect(await jb.evaluate<number>("window.hit || 0")).toBe(0);
    await run({ action: "screenshot" }).then((l) => expect(l).toContain("16 watching"));
    const again = await run({ action: "screenshot" });
    await jb.evaluate("n.textContent = '17 watching', 0");
    await run({ action: "click", element: Number(/\[(\d+)\] button "16 watching"/.exec(again)![1]) });
    expect(await jb.evaluate<number>("window.liked || 0")).toBe(1);
  });

  test("the parts of a video seen so far are joined, and what is left is listed", () => {
    expect(addSeen(addSeen([], 0, 30), 31, 60)).toEqual([[0, 60]]);
    const parts = addSeen(addSeen([], 40, 60), 0, 20);
    expect(parts).toEqual([[0, 20], [40, 60]]);
    expect(unseen(parts, 128)).toEqual([[20, 40], [60, 128]]);
    expect(unseen([[0, 127]], 128)).toEqual([]);
  });

  test("on a Mac the editing shortcuts become cmd with the browser's editing command; other keys stay as they are", () => {
    expect(macEdit(["ctrl", "a"])).toEqual({ keys: ["meta", "a"], command: "selectAll" });
    expect(macEdit(["meta", "v"])).toEqual({ keys: ["meta", "v"], command: "paste" });
    expect(macEdit(["ctrl", "shift", "z"])).toEqual({ keys: ["meta", "shift", "z"], command: "redo" });
    for (const keys of [["a"], ["shift", "a"], ["ctrl", "enter"], ["ctrl", "alt", "a"], ["ctrl", "meta", "a"], ["ctrl", "shift", "a"], ["ctrl"]]) expect(macEdit(keys)).toEqual({ keys });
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

test("a browser that cannot be started is an error of that task, not a crash", async () => {
  const profile = mkdtempSync(path.join(os.tmpdir(), "jade-browser-none-"));
  try {
    const jb = new JadeBrowser({ exe: path.join(profile, "no-such-browser"), profile, headless: true });
    const signal = new AbortController().signal;
    await expect(jb.ready(signal)).rejects.toThrow("could not start jade's browser");
    // 再来一次也一样，没有卡在上一次
    await expect(jb.ready(signal)).rejects.toThrow("could not start jade's browser");
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});
