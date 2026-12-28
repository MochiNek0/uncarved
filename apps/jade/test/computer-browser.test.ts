// jade/computer 的浏览器这一层（browser.ts、extension/）：WebSocket 服务、frame 拼位置、两份列表合并、包了一层的驱动，
// 以及 dom.js 本身（在无头 Chrome 里打开一个本地页面直接执行，不经过扩展；没装 Chrome 时跳过）。

import { connect, createServer } from "node:net";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { compose, EXTENSION_ID, frame, joinBridge, loadMore, startBridge, toScreen, type FrameResult, type Snapshot } from "../plugins/computer/browser.ts";
import type { Driver, Element } from "../plugins/computer/driver.ts";

const EXT = path.join(import.meta.dir, "../plugins/computer/extension");

describe("extension", () => {
  test("the ID comes from the manifest's key", () => {
    const key = JSON.parse(readFileSync(path.join(EXT, "manifest.json"), "utf8")).key as string;
    const hex = createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 32);
    expect([...hex].map((h) => String.fromCharCode(97 + parseInt(h, 16))).join("")).toBe(EXTENSION_ID);
  });

  test("background.js connects to the bridge's port", () => {
    expect(readFileSync(path.join(EXT, "background.js"), "utf8")).toContain('"127.0.0.1:47615/jade"');
  });

  test("a jade that opens the tab while the last one's leftovers are being cleared keeps the debugger", async () => {
    const calls: string[] = [];
    let attached = false;
    const session: Record<string, unknown> = { jadeTabs: [7] };
    const event = { addListener() {} };
    const chrome = {
      debugger: {
        onEvent: event,
        onDetach: event,
        attach: async () => {
          if (attached) throw new Error("Another debugger is already attached");
          attached = true;
          calls.push("attach");
        },
        detach: async () => {
          attached = false;
          calls.push("detach");
        },
        // 页面过一会儿才有回音
        sendCommand: () => new Promise((r) => setTimeout(r, 50)),
      },
      storage: { session: { get: async (k: string) => ({ [k]: session[k] }), set: async (v: object) => void Object.assign(session, v), remove: async () => {} } },
      tabs: { get: async (id: number) => ({ id }), onCreated: event, onRemoved: event, onActivated: event },
      windows: { onFocusChanged: event },
      alarms: { create() {}, onAlarm: event },
      runtime: { onStartup: event, onInstalled: event },
      action: { setTitle: async () => {} },
    };
    const source = readFileSync(path.join(EXT, "background.js"), "utf8");
    const handle = new Function("chrome", "fetch", `${source}\nreturn handle;`)(chrome, async () => Promise.reject(new Error("off"))) as (cmd: string, args: object) => Promise<unknown>;
    await handle("cdp.open", {});
    const [, opened] = await Promise.all([handle("cdp.leave", {}), handle("cdp.open", {})]);
    expect(opened).toEqual({ tab: 7, fresh: true });
    expect(attached).toBe(true);
    expect(calls).toEqual(["attach", "detach", "attach"]);
  });
});

/** 一个随机的高端口：几个测试同时跑时不撞 */
/** 一个空着的端口：随机抽的会撞上系统正在用的 */
const port = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });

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
    const p = await port();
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
    const p = await port();
    const bridge = startBridge({ port: p, key: KEY });
    try {
      expect((await fakeExtension(p)).state).toBe("error");
      expect(bridge.conns()).toHaveLength(0);
    } finally {
      bridge.close();
    }
  });

  test("a client that does not know the key is dropped and never listed", async () => {
    const p = await port();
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
    const p = await port();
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

  test("a proof that is not ASCII is refused, and jade goes on", async () => {
    const p = await port();
    const bridge = startBridge({ port: p, key: KEY, allow: () => true });
    try {
      await bridge.ready();
      await new Promise<void>((done, fail) => {
        const s = connect(p, "127.0.0.1", () => s.write("GET /peer HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: jade\r\nConnection: Upgrade\r\n\r\n"));
        s.once("data", () => s.write(`${JSON.stringify({ proof: "中".repeat(64), nonce: "0".repeat(32) })}\n`));
        s.once("close", () => done());
        s.once("error", fail);
        setTimeout(() => fail(new Error("not closed")), 3000);
      });
      expect(bridge.error()).toBeUndefined();
      const ext = await fakeExtension(p);
      expect(ext.state).toBe("open");
      ext.kill();
    } finally {
      bridge.close();
    }
  });

  test("a second bridge on the same port says the port is taken", async () => {
    const p = await port();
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

  test("jades share the extension: the later one works through the first, and takes over when it goes", async () => {
    const p = await port();
    const opts = { port: p, key: KEY, allow: () => true };
    const a = joinBridge(opts);
    await a.ready();
    const b = joinBridge(opts);
    await b.ready();
    expect([a.error(), b.error()]).toEqual([undefined, undefined]);
    let ext = await fakeExtension(p);
    try {
      await until(() => a.conns().length === 1 && b.conns().length === 1);
      const c = b.conns()[0]!;
      expect(c.hello).toEqual(a.conns()[0]!.hello!);
      expect(await c.request("tab", { a: 1 }, AbortSignal.timeout(3000))).toEqual({ cmd: "tab", args: { a: 1 } });
      expect(await c.request<string>("big", {}, AbortSignal.timeout(3000))).toHaveLength(70_000);
      expect(await failure(c.request("fail", {}, AbortSignal.timeout(3000)))).toBe("nope");
      // b 在用标签页：a 晚到的收尾不发给扩展，b 自己的发
      await c.request("cdp.open", {}, AbortSignal.timeout(3000));
      expect(await a.conns()[0]!.request<unknown>("cdp.close", {}, AbortSignal.timeout(3000))).toBe(true);
      expect(await c.request("cdp.close", {}, AbortSignal.timeout(3000))).toEqual({ cmd: "cdp.close", args: {} });
      // a 退出：b 占到端口，扩展连回来
      a.close();
      await until(() => b.conns().length === 0);
      expect(await failure(c.request("tab", {}, AbortSignal.timeout(3000)))).toContain("disconnected");
      ext.kill();
      await b.ready();
      expect(b.error()).toBeUndefined();
      ext = await fakeExtension(p);
      expect(ext.state).toBe("open");
      await until(() => b.conns().length === 1);
    } finally {
      ext.kill();
      a.close();
      b.close();
    }
  });

  test("a jade with another key, or a port held by another program, is reported once ready", async () => {
    const p = await port();
    const a = joinBridge({ port: p, key: KEY });
    await a.ready();
    const b = joinBridge({ port: p, key: "cd".repeat(32) });
    await b.ready();
    expect(b.error()).toContain("in use");
    expect(b.conns()).toHaveLength(0);
    a.close();
    b.close();
    const q = await port();
    const other = createServer((s) => void (s.on("error", () => {}), s.end("HTTP/1.1 403 Forbidden\r\n\r\n")));
    await new Promise<void>((r) => other.listen(q, "127.0.0.1", r));
    const c = joinBridge({ port: q, key: KEY });
    await c.ready();
    expect(c.error()).toContain("in use");
    c.close();
    other.close();
  });

  test("closed while waiting to take the port over: the port is not taken afterwards", async () => {
    const p = await port();
    // 占着端口、一个字节都不回就断开：像正在退出的 jade，等一会儿再抢
    let seen!: () => void;
    const tried = new Promise<void>((r) => (seen = r));
    const leaving = createServer((s) => void (s.on("error", () => {}), s.destroy(), seen()));
    await new Promise<void>((r) => leaving.listen(p, "127.0.0.1", r));
    const b = joinBridge({ port: p, key: KEY });
    await tried;
    await new Promise<void>((r) => leaving.close(() => r()));
    await new Promise((r) => setTimeout(r, 50));
    b.close();
    await b.ready();
    const free = createServer();
    await new Promise<void>((done, fail) => free.once("error", fail).listen(p, "127.0.0.1", done));
    free.close();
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
  test("toScreen scales CSS pixels from the page's corner on screen", () => {
    expect(toScreen({ role: "clickable", name: "从低到高", x: 100, y: 50, w: 40, h: 20 }, { x: 192, y: 180, scale: 1.5 })).toEqual({ role: "clickable", name: "从低到高", x: 342, y: 255, width: 60, height: 30 });
  });
});

describe("loadMore (read in jade's browser)", () => {
  /** page、probe 的回答：probe 先回滚到底之前的位置和高度，之后每次回高度 */
  const fake = (pages: { text: string; truncated: boolean; below: boolean }[], heights: number[]) => {
    const asked: unknown[] = [];
    const run = async <T>(fn: string, args: Record<string, unknown>): Promise<T | undefined> => {
      asked.push({ fn, ...args });
      if (fn === "page") return pages.shift() as T;
      if (fn === "probe") return (args.to === "bottom" ? { top: 120, height: heights[0] } : { height: heights.shift() ?? heights.at(-1) }) as T;
      throw new Error(`unexpected ${fn}`);
    };
    return { run, asked };
  };

  test("when the page goes on after scrolling to the bottom, the longer text comes back; then it scrolls back", async () => {
    const f = fake([{ text: "回复 1 回复 2 回复 3", truncated: false, below: false }], [1000, 1000, 1500, 1500, 1500, 1500, 1500]);
    const p = await loadMore(f.run, { text: "回复 1", truncated: false, below: true }, 20000, AbortSignal.timeout(5000));
    expect(p).toMatchObject({ text: "回复 1 回复 2 回复 3", below: false, loaded: true });
    expect(f.asked.at(-1)).toEqual({ fn: "probe", restore: 120 });
  });

  test("a page that loads nothing more says there is nothing below and is read once", async () => {
    const f = fake([], [3000]);
    const p = await loadMore(f.run, { text: "全部回复", truncated: false, below: true }, 20000, AbortSignal.timeout(5000));
    expect(p).toMatchObject({ text: "全部回复", below: false });
    expect(p.loaded).toBeUndefined();
    expect(f.asked.filter((x) => (x as { fn: string }).fn === "page")).toHaveLength(0);
  });
});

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
