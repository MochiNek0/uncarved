// jade/computer 的浏览器这一层（browser.ts、extension/）：WebSocket 服务、frame 拼位置、两份列表合并、包了一层的驱动，
// 以及 dom.js 本身（在无头 Chrome 里打开一个本地页面直接执行，不经过扩展；没装 Chrome 时跳过）。

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { browserDriver, compose, mediaOnScreen, EXTENSION_ID, frame, merge, sameUrl, sameWindow, startBridge, toScreen, type Bridge, type Conn, type FrameResult, type Snapshot } from "../plugins/computer/browser.ts";
import type { Driver, Element } from "../plugins/computer/driver.ts";

const EXT = path.join(import.meta.dir, "../plugins/computer/extension");

describe("extension", () => {
  test("the ID comes from the manifest's key", () => {
    const key = JSON.parse(readFileSync(path.join(EXT, "manifest.json"), "utf8")).key as string;
    const hex = createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 32);
    expect([...hex].map((h) => String.fromCharCode(97 + parseInt(h, 16))).join("")).toBe(EXTENSION_ID);
  });

  test("background.js connects to the bridge's port", () => {
    expect(readFileSync(path.join(EXT, "background.js"), "utf8")).toContain("ws://127.0.0.1:47615/jade");
  });
});

/** 一个随机的高端口：几个测试同时跑时不撞 */
const port = () => 40000 + Math.floor(Math.random() * 20000);

/**
 * 当扩展用的 WebSocket 客户端，在另一个 Node 进程里跑（Bun 的客户端和服务端在同一个进程里时，客户端关掉连接以后整个进程卡住）。
 * 先和 background.js 一样过密钥核对（key 是 "-" 时像旧版扩展那样不带证明直接发 hello），jade 的 welcome 对不上就断开。
 * 回 tab 等命令原样返回；fail 回错误；big 回 7 万字；close 关掉连接。stdout 打 open（核对通过）、closed 或 error
 */
const CLIENT = `
const { createHmac, randomBytes } = require("node:crypto");
const key = process.argv[2];
const proof = (who, nonce) => createHmac("sha256", key).update(who + " " + nonce).digest("hex");
const ws = new WebSocket("ws://127.0.0.1:" + process.argv[1] + "/jade");
const hello = { version: "0.2.0", agent: "Mozilla/5.0 Chrome/158.0.1.2" };
let nonce, trusted = false, connected = false;
ws.onopen = () => { connected = true; };
// 连上以后被 jade 断开也可能报 error（直接关掉了 socket）
ws.onerror = () => { console.log(connected ? (trusted ? "" : "closed") : "error"); process.exit(1); };
ws.onclose = () => { if (!trusted) console.log("closed"); process.exit(0); };
ws.onmessage = (e) => {
  const m = JSON.parse(String(e.data));
  if (!trusted) {
    if (m.challenge) {
      if (key === "-") return ws.send(JSON.stringify({ hello }));
      nonce = randomBytes(16).toString("hex");
      return ws.send(JSON.stringify({ hello, nonce, proof: proof("extension", m.challenge) }));
    }
    if (m.welcome && m.welcome === proof("jade", nonce)) { trusted = true; console.log("open"); return; }
    return ws.close();
  }
  if (m.cmd === "ping") return;
  if (m.cmd === "close") return ws.close();
  if (m.cmd === "fail") return ws.send(JSON.stringify({ id: m.id, ok: false, error: "nope" }));
  ws.send(JSON.stringify({ id: m.id, ok: true, result: m.cmd === "big" ? "字".repeat(70000) : { cmd: m.cmd, args: m.args } }));
};`;

const KEY = "ab".repeat(32);

/** 起客户端，等它通过核对（open）、被断开（closed）或连不上（error） */
function fakeExtension(p: number, key = KEY): Promise<{ state: string; kill(): void }> {
  const child = spawn("node", ["-e", CLIENT, String(p), key], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  return new Promise((resolve) => {
    let out = "";
    child.stdout!.on("data", (d) => {
      out += d;
      if (/open|closed|error/.test(out)) resolve({ state: out.trim(), kill: () => child.kill() });
    });
    child.on("exit", () => resolve({ state: out.trim() || "exited", kill() {} }));
  });
}

/**
 * 等一个应当失败的 promise，返回错误信息。不用 expect(p).rejects：Bun 的 expect 等它的时候不收网络上的数据，
 * 回复一直到不了，只等到超时（2026-12-04）
 */
const failure = (p: Promise<unknown>) => p.then(() => "(it succeeded)", (e: unknown) => (e instanceof Error ? e.message : String(e)));

async function until(f: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("bridge", () => {
  test("answers requests from the extension, long messages included, and fails what is waiting when it goes away", async () => {
    const p = port();
    const bridge = startBridge({ port: p, key: KEY, allow: () => true });
    const ext = await fakeExtension(p);
    try {
      expect(ext.state).toBe("open");
      await until(() => bridge.conns().length === 1 && bridge.conns()[0]!.hello !== undefined);
      const c = bridge.conns()[0]!;
      expect(c.hello?.agent).toContain("Chrome/158");
      expect(await c.request("tab", { a: 1 }, AbortSignal.timeout(3000))).toEqual({ cmd: "tab", args: { a: 1 } });
      expect(await c.request<string>("big", {}, AbortSignal.timeout(3000))).toHaveLength(70_000);
      expect(await failure(c.request("fail", {}, AbortSignal.timeout(3000)))).toBe("nope");
      expect(await failure(c.request("close", {}, AbortSignal.timeout(3000)))).toContain("disconnected");
      await until(() => bridge.conns().length === 0);
    } finally {
      ext.kill();
      bridge.close();
    }
  });

  test("only the extension's origin may connect", async () => {
    const p = port();
    const bridge = startBridge({ port: p, key: KEY });
    try {
      expect((await fakeExtension(p)).state).toBe("error");
      expect(bridge.conns()).toHaveLength(0);
    } finally {
      bridge.close();
    }
  });

  test("a client that does not know the key is dropped and never listed", async () => {
    const p = port();
    const bridge = startBridge({ port: p, key: KEY, allow: () => true });
    try {
      expect((await fakeExtension(p, "cd".repeat(32))).state).toBe("closed");
      expect(bridge.rejected()).toContain("different key");
      // 旧版扩展：不带证明
      expect((await fakeExtension(p, "-")).state).toBe("closed");
      expect(bridge.rejected()).toContain("without jade's key");
      expect(bridge.conns()).toHaveLength(0);
    } finally {
      bridge.close();
    }
  });

  test("a request with a signal that has already stopped fails at once", async () => {
    const p = port();
    const bridge = startBridge({ port: p, key: KEY, allow: () => true });
    const ext = await fakeExtension(p);
    try {
      await until(() => bridge.conns().length === 1);
      const stopped = new AbortController();
      stopped.abort(new Error("stopped"));
      const started = Date.now();
      expect(await failure(bridge.conns()[0]!.request("tab", {}, stopped.signal))).toBe("stopped");
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      ext.kill();
      bridge.close();
    }
  });

  test("a second bridge on the same port says the port is taken", async () => {
    const p = port();
    const a = startBridge({ port: p, key: KEY, allow: () => true });
    const b = startBridge({ port: p, key: KEY, allow: () => true });
    try {
      await until(() => b.error() !== undefined);
      expect(b.error()).toContain("in use");
      expect(a.error()).toBeUndefined();
    } finally {
      a.close();
      b.close();
    }
  });

  test("frames use the short, 16-bit and 64-bit lengths", () => {
    expect([...frame(1, Buffer.alloc(5)).subarray(0, 2)]).toEqual([0x81, 5]);
    const mid = frame(1, Buffer.alloc(300));
    expect([mid[1], mid.readUInt16BE(2)]).toEqual([126, 300]);
    const big = frame(1, Buffer.alloc(70_000));
    expect([big[1], Number(big.readBigUInt64BE(2))]).toEqual([127, 70_000]);
  });
});

const snap = (s: Partial<Snapshot>): Snapshot => ({ vw: 1000, vh: 800, dpr: 1, elements: [], frames: [], ...s });
const el = (name: string, x: number, y: number, w = 100, h = 20) => ({ role: "button", name, x, y, w, h });

describe("compose", () => {
  test("puts an iframe's elements where the iframe is, offset and clipped to it", () => {
    const frames: FrameResult<Snapshot>[] = [
      { frameId: 0, parentFrameId: -1, url: "https://a.com/", result: snap({ elements: [el("top", 0, 0), el("bottom", 0, 700)], frames: [{ url: "https://login.a.com/x", x: 300, y: 200, w: 400, h: 300, shown: true, index: 1 }] }) },
      { frameId: 5, parentFrameId: 0, url: "https://login.a.com/x", result: snap({ vw: 400, vh: 300, elements: [el("登录", 10, 10), el("cut", 350, 290, 100, 50)] }) },
    ];
    const out = compose(frames);
    expect(out.map((e) => e.name)).toEqual(["top", "登录", "cut", "bottom"]);
    expect(out[1]).toMatchObject({ x: 310, y: 210, w: 100, h: 20 });
    // 裁到 iframe 露出来的范围：右边、下边截掉
    expect(out[2]).toMatchObject({ x: 650, y: 490, w: 50, h: 10 });
  });

  test("leaves out frames behind something and pairs unmatched frames in order", () => {
    const frames: FrameResult<Snapshot>[] = [
      {
        frameId: 0, parentFrameId: -1, url: "https://a.com/",
        result: snap({ frames: [{ url: "about:blank", x: 0, y: 0, w: 100, h: 100, shown: false, index: 0 }, { url: "https://b.com/start", x: 0, y: 400, w: 100, h: 100, shown: true, index: 0 }] }),
      },
      { frameId: 3, parentFrameId: 0, url: "about:blank", result: snap({ elements: [el("hidden", 0, 0)] }) },
      // 跳转过，网址和 <iframe> 的 src 不一样：剩下一对一，按顺序配
      { frameId: 4, parentFrameId: 0, url: "https://b.com/after-redirect", result: snap({ elements: [el("shown", 0, 0)] }) },
    ];
    expect(compose(frames).map((e) => [e.name, e.y])).toEqual([["shown", 400]]);
  });
});

describe("helpers", () => {
  test("sameUrl decodes and ignores a trailing slash", () => {
    expect(sameUrl("https://s.taobao.com/search?q=%E7%AC%94%E8%AE%B0", "https://s.taobao.com/search?q=笔记")).toBe(true);
    expect(sameUrl("https://a.com/", "https://a.com")).toBe(true);
    expect(sameUrl("https://a.com/x", "https://a.com/y")).toBe(false);
  });

  test("sameWindow: the window title starts with the tab title", () => {
    expect(sameWindow("淘宝 - Google Chrome", "淘宝")).toBe(true);
    expect(sameWindow("jade · agent", "淘宝")).toBe(false);
  });

  test("toScreen scales CSS pixels from the page's corner on screen", () => {
    expect(toScreen({ role: "clickable", name: "从低到高", x: 100, y: 50, w: 40, h: 20 }, { x: 192, y: 180, scale: 1.5 })).toEqual({ role: "clickable", name: "从低到高", x: 342, y: 255, width: 60, height: 30 });
  });

  test("merge keeps the browser's own controls and swaps the page's for the DOM's", () => {
    const uia: Element[] = [
      { role: "tabitem", name: "淘宝", x: 0, y: 0, width: 10, height: 10 },
      { role: "document", name: "", value: "https://a.com/", x: 0, y: 100, width: 1000, height: 800 },
      { role: "button", name: "价格", x: 5, y: 150, width: 10, height: 10, web: true },
      { role: "button", name: "保存密码", x: 800, y: 110, width: 10, height: 10 },
    ];
    const dom: Element[] = [{ role: "clickable", name: "从低到高", x: 5, y: 170, width: 10, height: 10 }];
    expect(merge(uia, dom, 80).map((e) => e.name)).toEqual(["淘宝", "", "保存密码", "从低到高"]);
    expect(merge(uia, dom, 2)).toHaveLength(2);
  });

  test("over the limit, merge keeps what just appeared (a menu at the end of the page) and drops the rest from the end", () => {
    const at = (name: string, fresh?: true): Element & { fresh?: true } => ({ role: "clickable", name, x: 0, y: 0, width: 10, height: 10, ...(fresh ? { fresh } : {}) });
    const uia: Element[] = [{ role: "tabitem", name: "淘宝", x: 0, y: 0, width: 10, height: 10 }];
    const dom = [at("侧栏1"), at("侧栏2"), at("侧栏3"), at("从低到高", true), at("从高到低", true)];
    expect(merge(uia, dom, 4).map((e) => e.name)).toEqual(["淘宝", "侧栏1", "从低到高", "从高到低"]);
    expect(merge(uia, dom, 4).some((e) => "fresh" in e)).toBe(false);
    expect(merge(uia, dom, 80)).toHaveLength(6);
  });
});

/** 只实现 browserDriver 用到的几样 */
function fakeBase(title: string, uia: Element[]): Driver & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async title() {
      return title;
    },
    async elements(max: number, _s: AbortSignal, web?: boolean) {
      asked.push(`elements ${max}${web ? " web" : ""}`);
      return uia.slice(0, max);
    },
    async texts() {
      asked.push("texts");
      return ["uia text"];
    },
    async page() {
      asked.push("page");
      return { text: "uia page", truncated: false };
    },
    async click(x: number, y: number) {
      asked.push(`click ${x} ${y}`);
    },
    async type() {
      asked.push("type");
    },
    async screenshot() {
      asked.push("screenshot");
      return { data: Buffer.from(""), mediaType: "image/jpeg", width: 10, height: 10, shotWidth: 10, shotHeight: 10 };
    },
  } as unknown as Driver & { asked: string[] };
}

function fakeBridge(answer: (cmd: string, args: { fn?: string; args?: Record<string, unknown> }) => unknown): Bridge & { calls: string[] } {
  const calls: string[] = [];
  const conn: Conn = {
    onEvent: () => () => {},
    async request<T>(cmd: string, args: object) {
      const a = args as { fn?: string };
      calls.push(a.fn ? `${cmd} ${a.fn}` : cmd);
      return answer(cmd, args) as T;
    },
  };
  return { calls, conns: () => [conn], error: () => undefined, rejected: () => undefined, close() {} };
}

const UIA: Element[] = [
  { role: "edit", name: "地址和搜索栏", value: "s.taobao.com/search", x: 300, y: 130, width: 600, height: 20 },
  { role: "document", name: "", value: "https://s.taobao.com/search?q=ddr4", x: 192, y: 180, width: 1500, height: 900 },
  { role: "tabitem", name: "价格", x: 500, y: 400, width: 40, height: 20, web: true },
];

describe("browserDriver", () => {
  const tab = { id: 7, url: "https://s.taobao.com/search?q=ddr4", title: "笔记本内存条_淘宝搜索" };
  const answer = (cmd: string, a: { fn?: string; args?: Record<string, unknown> }) => {
    if (cmd === "tab") return tab;
    if (a.fn === "snapshot") return [{ frameId: 0, parentFrameId: -1, url: tab.url, result: snap({ dpr: 1.5, elements: [el("从低到高", 100, 120, 40, 20)], texts: ["DDR4 8G ¥158.85"] }) }];
    if (a.fn === "page") return [{ frameId: 0, parentFrameId: -1, url: tab.url, result: { text: "dom page", truncated: false, images: 0, expanders: [], links: [], pictures: [], below: false } }];
    if (a.fn === "choose") return [{ frameId: 0, parentFrameId: -1, url: tab.url, result: { handled: true, name: `at ${a.args!.x},${a.args!.y}` } }];
    throw new Error(`unexpected ${cmd}`);
  };

  test("lists the browser's controls and the page's from the DOM, on screen", async () => {
    const base = fakeBase("笔记本内存条_淘宝搜索 - Google Chrome", UIA);
    const d = browserDriver(base, fakeBridge(answer));
    const got = await d.elements(80, AbortSignal.timeout(1000));
    expect(got.map((e) => e.name)).toEqual(["地址和搜索栏", "", "从低到高"]);
    expect(got[2]).toMatchObject({ role: "button", x: 192 + 150, y: 180 + 180, width: 60, height: 30 });
    // 紧接着的文字用同一次读到的
    expect(await d.texts!(1000, AbortSignal.timeout(1000))).toEqual(["DDR4 8G ¥158.85"]);
    expect(base.asked).toEqual(["elements 400 web"]);
    expect((await d.page!(100, AbortSignal.timeout(1000)))?.text).toBe("dom page");
    // select：屏幕坐标换回 CSS 像素
    expect(await d.choose!(192 + 150, 180 + 300, "从低到高", AbortSignal.timeout(1000))).toEqual({ handled: true, name: "at 100,200" });
  });

  test("another window in front: everything comes from UI Automation", async () => {
    const base = fakeBase("jade · agent", UIA);
    const bridge = fakeBridge(answer);
    const d = browserDriver(base, bridge);
    expect((await d.elements(80, AbortSignal.timeout(1000))).map((e) => e.name)).toEqual(["地址和搜索栏", "", "价格"]);
    expect(await d.texts!(1000, AbortSignal.timeout(1000))).toEqual(["uia text"]);
    expect((await d.page!(100, AbortSignal.timeout(1000)))?.text).toBe("uia page");
    expect(await d.choose!(300, 400, "x", AbortSignal.timeout(1000))).toEqual({ handled: false });
    expect(bridge.calls.every((c) => c === "tab")).toBe(true);
  });

  test("a page the extension cannot read (chrome://, the web store) falls back to UI Automation", async () => {
    const base = fakeBase("笔记本内存条_淘宝搜索 - Google Chrome", UIA);
    const d = browserDriver(base, fakeBridge((cmd, a) => (cmd === "tab" ? tab : a.fn ? Promise.reject(new Error("Cannot access contents of the page")) : undefined)));
    expect((await d.elements(80, AbortSignal.timeout(1000))).map((e) => e.name)).toEqual(["地址和搜索栏", "", "价格"]);
  });

  test("a window with the same page in front that is not the extension's (another profile) is read with UI Automation", async () => {
    const base = fakeBase("笔记本内存条_淘宝搜索 - Google Chrome", UIA);
    const bridge = fakeBridge((cmd, a) => (cmd === "tab" ? { ...tab, focused: false } : answer(cmd, a)));
    const d = browserDriver(base, bridge);
    expect((await d.elements(80, AbortSignal.timeout(1000))).map((e) => e.name)).toEqual(["地址和搜索栏", "", "价格"]);
    expect(bridge.calls.every((c) => c === "tab")).toBe(true);
  });

  test("read scrolls to the bottom when the page goes on: if it loads more, that text comes back; then it scrolls back", async () => {
    const heights = [1000, 1500, 1500, 1500, 1500, 1500, 1500, 1500, 1500];
    const args: unknown[] = [];
    let pages = 0;
    const d = browserDriver(
      fakeBase("笔记本内存条_淘宝搜索 - Google Chrome", UIA),
      fakeBridge((cmd, a) => {
        if (cmd === "tab") return tab;
        const one = (result: unknown) => [{ frameId: 0, parentFrameId: -1, url: tab.url, result }];
        if (a.fn === "page") return one(pages++ ? { text: "回复 1 回复 2 回复 3", truncated: false, below: false } : { text: "回复 1", truncated: false, below: true });
        if (a.fn === "probe") {
          args.push(a.args);
          return one(a.args?.to === "bottom" ? { top: 120, height: 1000 } : { height: heights.shift() ?? 1500 });
        }
        throw new Error(`unexpected ${cmd} ${a.fn}`);
      }),
    );
    const p = await d.page!(20000, AbortSignal.timeout(5000));
    expect(p).toMatchObject({ text: "回复 1 回复 2 回复 3", below: false, loaded: true });
    expect(args.at(-1)).toEqual({ restore: 120 });
  });

  test("read on a page that loads nothing more when scrolled says there is nothing below, and reads once", async () => {
    let pages = 0;
    const bridge = fakeBridge((cmd, a) => {
      if (cmd === "tab") return tab;
      const one = (result: unknown) => [{ frameId: 0, parentFrameId: -1, url: tab.url, result }];
      if (a.fn === "page") return pages++, one({ text: "全部回复", truncated: false, below: true });
      if (a.fn === "probe") return one(a.args?.to === "bottom" ? { top: 0, height: 3000 } : { height: 3000 });
      throw new Error(`unexpected ${cmd} ${a.fn}`);
    });
    const p = await browserDriver(fakeBase("笔记本内存条_淘宝搜索 - Google Chrome", UIA), bridge).page!(20000, AbortSignal.timeout(5000));
    expect(p).toMatchObject({ text: "全部回复", below: false });
    expect(p?.loaded).toBeUndefined();
    expect(pages).toBe(1);
  });

  test("before a click on the page it marks the spot, and the mark is gone before the next screenshot", async () => {
    const base = fakeBase("笔记本内存条_淘宝搜索 - Google Chrome", UIA);
    const order: string[] = [];
    const bridge = fakeBridge((cmd, a) => {
      if (a.fn === "mark" || a.fn === "unmark") {
        order.push(`${a.fn}${a.args?.x !== undefined ? ` ${a.args.x},${a.args.y} ${a.args.label}` : ""}`);
        return [{ frameId: 0, parentFrameId: -1, url: tab.url, result: true }];
      }
      return answer(cmd, a);
    });
    const d = browserDriver(base, bridge);
    await d.elements(80, AbortSignal.timeout(1000));
    const mark = (s: string) => (order.push(s), s);
    base.asked.length = 0;
    // 网页里的一点（CSS 100,200）：先画框再点；网页外（标签栏）不画
    await d.click(192 + 150, 180 + 300, "left", 1, AbortSignal.timeout(1000));
    mark(base.asked.at(-1)!);
    await d.click(300, 130, "left", 1, AbortSignal.timeout(1000));
    mark(base.asked.at(-1)!);
    await d.screenshot(1280, AbortSignal.timeout(1000));
    mark(base.asked.at(-1)!);
    expect(order).toEqual(["mark 100,200 click", "click 342 480", "click 300 130", "unmark", "screenshot"]);
  });

  test("scroll to: a text the page does not have says so, in the page's own words", async () => {
    const base = fakeBase("笔记本内存条_淘宝搜索 - Google Chrome", UIA);
    const d = browserDriver(base, fakeBridge((cmd) => (cmd === "tab" ? tab : [{ frameId: 0, parentFrameId: -1, url: tab.url, result: null, error: "nothing with that name in the active window" }])));
    expect(await failure(d.reveal!("浩诚科技", undefined, AbortSignal.timeout(1000)))).toContain("nothing with that name");
  });
});

describe("browserDriver: media", () => {
  const tab = { id: 7, url: "https://www.douyin.com/video/1", title: "抖音" };
  const uia: Element[] = [{ role: "document", name: "", value: tab.url, x: 192, y: 180, width: 1500, height: 900 }];
  const dom = { vw: 1000, vh: 600, dpr: 1.5, video: { x: 100, y: -20, w: 300, h: 700, time: 3, duration: 20, live: false, paused: false, ended: false, muted: true, rate: 1, captions: ["字幕"], danmaku: ["弹幕"], others: 1 } };

  test("the video's rect goes on screen, clipped to the viewport; again reads the same tab without UI Automation", async () => {
    const base = fakeBase("抖音 - Google Chrome", uia);
    const bridge = fakeBridge((cmd, a) => (cmd === "tab" ? tab : a.fn === "media" ? [{ frameId: 0, parentFrameId: -1, url: tab.url, result: dom }] : undefined));
    const d = browserDriver(base, bridge);
    const m = await d.media!(AbortSignal.timeout(1000));
    expect(m).toMatchObject({ x: 192 + 150, y: 180, width: 450, height: 900, time: 3, duration: 20, muted: true, captions: ["字幕"], danmaku: ["弹幕"], others: 1 });
    const asked = base.asked.length;
    expect((await d.media!(AbortSignal.timeout(1000), true))?.time).toBe(3);
    expect(base.asked.length).toBe(asked);
    expect(mediaOnScreen({ ...dom, video: null }, { x: 0, y: 0, scale: 1 })).toBeUndefined();
  });

  test("no browser in front: no video", async () => {
    const d = browserDriver(fakeBase("jade · agent", uia), fakeBridge((cmd) => (cmd === "tab" ? tab : undefined)));
    expect(await d.media!(AbortSignal.timeout(1000))).toBeUndefined();
  });
});

// —— dom.js 在真的 Chrome 里 ——

function findChrome(): string | undefined {
  const list =
    process.platform === "win32"
      ? [`${process.env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`, `${process.env["PROGRAMFILES(X86)"]}\\Google\\Chrome\\Application\\chrome.exe`, `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`]
      : process.platform === "darwin"
        ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
        : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return list.find((p) => existsSync(p));
}
const CHROME = findChrome();

const FIXTURE = `<!doctype html><html><head><meta charset="utf-8"><style>
body { margin: 0; font: 14px sans-serif; }
.tabs span { display: inline-block; padding: 4px; }
.menu div { cursor: pointer; padding: 4px; }
.card { cursor: pointer; width: 200px; border: 1px solid; margin: 4px; }
#overlay { position: fixed; left: 600px; top: 0; width: 300px; height: 200px; background: white; }
#under { position: absolute; left: 650px; top: 50px; }
#scroller { height: 80px; width: 200px; overflow: auto; }
#below { margin-top: 2000px; }
</style></head><body>
<a href="https://example.com/">首页</a> <button>搜索</button>
<div class="tabs"><span style="cursor:pointer">价格</span></div>
<div class="menu"><div>从低到高</div><div>从高到低</div></div>
<div class="card"><span>三星 DDR4 8G 笔记本内存条</span> <b>¥260</b></div>
<button id="under">隐藏的按钮</button>
<div id="overlay"><button>关闭</button></div>
<select id="sel"><option>4G</option><option>8G</option><option>16G</option></select>
<input placeholder="请输入搜索文字">
<div id="scroller"><p>1</p><p>2</p><p>3</p><p>4</p><p>5</p></div>
<p>这是一段很长的正文，在屏幕上被截短了，后面还有。</p><a href="javascript:void 0">展开全文</a>
<img alt="paste-20261204-113410.webp" width="300" height="200" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">
<a href="https://example.com/t/12345">一篇标题足够长的帖子的标题</a>
<p>第13楼的回复内容</p><span style="cursor:pointer">展开剩余 5 条回复</span>
<p id="below">页面最下面的一段</p><button>加载更多</button>
<script>window.changed = []; document.getElementById("sel").addEventListener("change", (e) => window.changed.push(e.target.value));</script>
</body></html>`;

/** 起无头 Chrome，开 fixture，执行 dom.js，返回 evaluate */
async function openPage(): Promise<{ evaluate<T>(expr: string): Promise<T>; close(): void }> {
  const profile = mkdtempSync(path.join(tmpdir(), "jade-dom-"));
  const html = path.join(profile, "page.html");
  await Bun.write(html, FIXTURE);
  const proc = spawn(CHROME!, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--window-size=1000,700", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore", windowsHide: true });
  const kill = () => {
    proc.kill();
    // Chrome 退出前可能还占着 profile 里的文件（Windows 上 EBUSY）：删不掉就留在临时目录，不让它算到下一个测试头上
    setTimeout(() => {
      try {
        rmSync(profile, { recursive: true, force: true });
      } catch {}
    }, 1000);
  };
  try {
    let url = "";
    const end = Date.now() + 20_000;
    while (!url) {
      if (Date.now() > end) throw new Error("Chrome did not start");
      try {
        const [p, wsPath] = readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").trim().split("\n");
        if (p && wsPath) url = `ws://127.0.0.1:${p}${wsPath}`;
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    const ws = new WebSocket(url);
    await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
    let next = 0;
    const waiting = new Map<number, (m: { result?: unknown; error?: { message: string } }) => void>();
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id !== undefined) waiting.get(m.id)?.(m);
    };
    const send = <T>(method: string, params: object = {}, sessionId?: string) =>
      new Promise<T>((res, rej) => {
        const id = ++next;
        waiting.set(id, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result as T)));
        ws.send(JSON.stringify({ id, method, params, sessionId }));
      });
    const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: `file:///${html.replace(/\\/g, "/")}` });
    const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const evaluate = async <T>(expression: string) => {
      const r = await send<{ result: { value: T }; exceptionDetails?: { exception?: { description?: string } } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "evaluate failed");
      return r.result.value;
    };
    // 等页面加载完。新标签页先是 about:blank，它的 readyState 也是 complete：要等到换成了 fixture 页面
    const ready = 'location.protocol === "file:" && document.readyState === "complete"';
    for (let i = 0; i < 100 && !(await evaluate<boolean>(ready).catch(() => false)); i++) await new Promise((r) => setTimeout(r, 50));
    if (!(await evaluate<boolean>(ready))) throw new Error("the fixture page did not load");
    await evaluate(readFileSync(path.join(EXT, "dom.js"), "utf8"));
    return {
      evaluate,
      close() {
        ws.close();
        kill();
      },
    };
  } catch (err) {
    kill();
    throw err;
  }
}

describe.skipIf(!CHROME)("dom.js in Chrome", () => {
  test("media finds the visible video, its captions and danmaku over it", async () => {
    const page = await openPage();
    try {
      expect(await page.evaluate("__jade.media().video")).toBeNull();
      await page.evaluate(`document.body.insertAdjacentHTML("afterbegin",
        '<div style="position:fixed;left:0;top:0;width:400px;height:300px;z-index:50">' +
        '<video id="v" muted style="width:400px;height:300px;background:#000"></video>' +
        '<div class="player-subtitle" style="position:absolute;left:10px;bottom:10px"><span class="subtitle-text">第一句字幕</span></div>' +
        '<div class="danmaku-layer"><div class="danmaku-item" style="position:absolute;left:50px;top:20px">前方高能</div></div>' +
        '</div><video style="position:fixed;left:500px;top:0;width:10px;height:10px"></video>')`);
      const m = await page.evaluate<{ dpr: number; video: Record<string, unknown> }>("__jade.media()");
      expect(m.video).toMatchObject({ x: 0, y: 0, w: 400, h: 300, time: 0, duration: null, paused: true, muted: true, captions: ["第一句字幕"], danmaku: ["前方高能"], others: 0 });
    } finally {
      page.close();
    }
  }, 60_000);

  test("snapshot, texts, page, reveal and choose", async () => {
    const page = await openPage();
    try {
      type Snap = Snapshot & { elements: (Snapshot["elements"][number] & { value?: string })[] };
      const s = await page.evaluate<Snap>("__jade.snapshot({ texts: 3000 })");
      const names = s.elements.map((e) => `${e.role} ${e.name}`);
      // 手形的 div 是 clickable，里面继承了手形的不再单列
      expect(names).toContain("clickable 从低到高");
      expect(names).toContain("clickable 价格");
      expect(names.filter((n) => n.includes("三星"))).toEqual(["clickable 三星 DDR4 8G 笔记本内存条 ¥260"]);
      // 被浮层挡住的不列，浮层里的列
      expect(names).toContain("button 关闭");
      expect(names.some((n) => n.includes("隐藏的按钮"))).toBe(false);
      expect(names).toContain("hyperlink 首页");
      expect(names).toContain("edit 请输入搜索文字");
      expect(s.elements.find((e) => e.role === "combobox")?.value).toBe("4G");
      expect(s.elements.find((e) => e.role === "scrollarea")?.scroll?.percent).toBe(0);
      // 视口下面的不列
      expect(names.some((n) => n.includes("加载更多"))).toBe(false);
      expect(s.texts?.some((t) => t.includes("这是一段很长的正文"))).toBe(true);
      // 第一次全不标 fresh；之后新出来的（刚弹出的菜单）才标
      expect(s.elements.some((e) => e.fresh)).toBe(false);
      await page.evaluate(`document.body.insertAdjacentHTML("afterbegin", '<button style="position:fixed;left:0;top:0;z-index:99">刚弹出的</button>')`);
      const again = await page.evaluate<Snap>("__jade.snapshot({})");
      expect(again.elements.filter((e) => e.fresh).map((e) => e.name)).toEqual(["刚弹出的"]);

      const p = await page.evaluate<{ text: string; images: number; expanders: { name: string; before: string; more?: boolean }[]; pictures: { name: string; before: string }[]; links: { name: string; url: string }[]; below: boolean }>("__jade.page({ maxChars: 20000 })");
      expect(p.text).toContain("页面最下面的一段");
      // 前面那段不到 40 字，原样；展开按钮自己的字不算"前面的文字"
      // 折叠的回复、"加载更多"标成 more：后面的东西一定不在文字里
      expect(p.expanders).toEqual([
        { name: "展开全文", before: "这是一段很长的正文，在屏幕上被截短了，后面还有。" },
        { name: "展开剩余 5 条回复", before: "第13楼的回复内容", more: true },
        { name: "加载更多", before: "页面最下面的一段", more: true },
      ]);
      expect(p.images).toBe(1);
      expect(p.pictures).toEqual([{ name: "paste-20261204-113410.webp", before: "这是一段很长的正文，在屏幕上被截短了，后面还有。" }]);
      expect(p.links).toEqual([{ name: "一篇标题足够长的帖子的标题", url: "https://example.com/t/12345" }]);
      expect(p.below).toBe(true);

      const r = await page.evaluate<{ name: string; role: string; count: number; visible: boolean }>('__jade.reveal({ text: "加载更多" })');
      expect(r).toMatchObject({ name: "加载更多", role: "button", count: 1, visible: true });
      expect(await failure(page.evaluate('__jade.reveal({ text: "没有这个" })'))).toContain("nothing with that name");

      // select：坐标是下拉框上的一点（上面的 reveal 滚到了页面底下，先滚回来）
      const box = await page.evaluate<{ x: number; y: number }>('(() => { const s = document.getElementById("sel"); s.scrollIntoView({ block: "center" }); const b = s.getBoundingClientRect(); return { x: b.x + 5, y: b.y + 5 }; })()');
      expect(await page.evaluate(`__jade.choose({ x: ${box.x}, y: ${box.y}, option: "8g" })`)).toEqual({ handled: true, name: "8G" });
      expect(await page.evaluate<string[]>("window.changed")).toEqual(["8G"]);
      expect(await page.evaluate<{ handled: boolean; error?: string }>(`__jade.choose({ x: ${box.x}, y: ${box.y}, option: "32G" })`)).toMatchObject({ handled: true, error: expect.stringContaining('"16G"') });
      expect(await page.evaluate(`__jade.choose({ x: 5, y: 5, option: "8G" })`)).toEqual({ handled: false });

      // mark：框在那一点的元素上，写着在做什么；不挡点击，不进控件列表和文字；unmark 去掉
      expect(await page.evaluate(`__jade.mark({ x: ${box.x}, y: ${box.y}, label: "click" })`)).toBe(true);
      expect(await page.evaluate<string>('document.getElementById("__jade_mark").textContent')).toBe("jade · click");
      expect(await page.evaluate<string>(`document.elementFromPoint(${box.x}, ${box.y}).id`)).toBe("sel");
      const marked = await page.evaluate<Snap>("__jade.snapshot({ texts: 3000 })");
      expect(JSON.stringify(marked)).not.toContain("jade ·");
      expect((await page.evaluate<{ text: string }>("__jade.page({ maxChars: 20000 })")).text).not.toContain("jade ·");
      expect(await page.evaluate("__jade.unmark()")).toBe(true);
      expect(await page.evaluate("!!document.getElementById('__jade_mark')")).toBe(false);

      // probe：滚到底、报回原来的位置，restore 滚回去
      const pr = await page.evaluate<{ top: number; height: number }>('__jade.probe({ to: "bottom" })');
      expect(pr.height).toBeGreaterThan(2000);
      expect(await page.evaluate("document.scrollingElement.scrollTop + innerHeight >= document.scrollingElement.scrollHeight - 2")).toBe(true);
      await page.evaluate(`__jade.probe({ restore: ${pr.top} })`);
      expect(Math.abs((await page.evaluate<number>("document.scrollingElement.scrollTop")) - pr.top)).toBeLessThan(2);
    } finally {
      page.close();
    }
  }, 60_000);
});
