// jade 的浏览器扩展（设计文档 5.4 第 10 项）：jade 的 computer use 在 127.0.0.1 上开一个 WebSocket 服务（browser.ts），这里去连；
// 收到命令就在最近聚焦的窗口的活动标签页里跑 dom.js 的一个函数，把结果交回（只读页面、找位置、滚动、设 <select> 的选项，没有执行任意脚本的命令）。
//
// 0.3 起还有 jade 的窗口（设计文档 5.9）：jade 在这个 Chrome 里开一个自己的窗口（不抢焦点），用 chrome.debugger 接上它的标签页，
// 截图、点击、打字都经 DevTools 协议发给那个标签页，不碰用户的鼠标键盘、不碰用户的标签页。接着的时候 Chrome 顶上显示"正在调试"的提示条，
// 用户关掉提示条就断开了。cdp 命令只对 jade 的那个标签页有效。

const SERVER = "ws://127.0.0.1:47615/jade";
let ws;
/** 对方证明了自己是 jade 的连接：推事件用 */
let trustedWs;

// 连过来的是不是 jade：本机别的程序也能在 jade 没开时占住这个端口。jade 把密钥写在这个文件夹的 key.txt 里
// （jade 把扩展复制到 $JADE_HOME/browser-extension 并写下密钥，要从那里加载），两边各证明一次自己知道它（见 browser.ts 开头）
async function readKey() {
  try {
    const r = await fetch(chrome.runtime.getURL("key.txt"));
    if (!r.ok) return undefined;
    const k = (await r.text()).trim();
    return /^[0-9a-f]{64}$/.test(k) ? k : undefined;
  } catch {
    return undefined;
  }
}

async function proof(key, who, nonce) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${who} ${nonce}`)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function connect() {
  if (ws && ws.readyState <= WebSocket.OPEN) return;
  let sock;
  try {
    sock = new WebSocket(SERVER);
  } catch {
    return;
  }
  ws = sock;
  // 对方证明了自己是 jade 之后才执行命令
  let trusted = false;
  let nonce;
  /** jade 应当回的 welcome：发 hello 之前算好，收到时同步核对（之后紧跟着的命令不会赶在核对之前到） */
  let expected;
  sock.onmessage = async (e) => {
    let m;
    try {
      m = JSON.parse(e.data);
    } catch {
      return;
    }
    if (!trusted) {
      if (typeof m.challenge === "string" && nonce === undefined) {
        nonce = "";
        const key = await readKey();
        if (!key) {
          showConnected(false, "no key: load this extension from the browser-extension folder in jade's home");
          sock.close();
          return;
        }
        const mine = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
        const answer = await proof(key, "extension", m.challenge);
        expected = await proof(key, "jade", mine);
        nonce = mine;
        if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ hello: { version: chrome.runtime.getManifest().version, agent: navigator.userAgent }, nonce: mine, proof: answer }));
        return;
      }
      if (typeof m.welcome === "string" && expected !== undefined && m.welcome === expected) {
        trusted = true;
        trustedWs = sock;
        showConnected(true);
        return;
      }
      // 不是 jade（或者密钥对不上）：什么都不做，断开
      sock.close();
      return;
    }
    // jade 每 20 s 发一次：收到消息 service worker 就不会被停掉
    if (m.cmd === "ping") return;
    let reply;
    try {
      reply = { id: m.id, ok: true, result: await handle(m.cmd, m.args || {}) };
    } catch (err) {
      reply = { id: m.id, ok: false, error: String((err && err.message) || err) };
    }
    if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(reply));
  };
  sock.onclose = () => {
    if (trustedWs === sock) trustedWs = undefined;
    if (ws === sock) {
      ws = undefined;
      if (trusted) showConnected(false);
    }
  };
}

// 工具栏图标的提示文字说接上 jade 没有（不加角标：会盖住吉祥物）
function showConnected(on, why) {
  chrome.action.setTitle({ title: on ? "jade computer use: connected to jade" : `jade computer use: ${why || "jade is not running"}` }).catch(() => {});
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || tab.id === undefined) throw new Error("no active tab");
  return tab;
}

const FNS = new Set(["snapshot", "page", "reveal", "choose", "probe", "mark", "unmark", "media"]);

async function handle(cmd, args) {
  if (cmd === "tab") {
    const t = await activeTab();
    // focused：这个窗口此刻有系统的焦点。别的程序、同一个 Chrome 的另一个个人资料在前台时是 false，
    // jade 据此认出前台的不是这里的窗口（只比标题时，两个窗口开着同一页会认错）
    const w = await chrome.windows.get(t.windowId);
    return { id: t.id, url: t.url || "", title: t.title || "", focused: !!w.focused };
  }
  if (cmd === "run") {
    if (!FNS.has(args.fn)) throw new Error(`unknown function ${args.fn}`);
    // 去掉高亮框的那个标签页可能已经不在前面了（点开了新标签页）：照样去掉，不然框一直留在那里
    const tab = args.fn === "unmark" && args.tab !== undefined ? { id: args.tab } : await activeTab();
    if (args.tab !== undefined && args.tab !== tab.id) throw new Error("the active tab changed");
    const target = args.allFrames ? { tabId: tab.id, allFrames: true } : { tabId: tab.id, frameIds: [0] };
    await chrome.scripting.executeScript({ target, files: ["dom.js"] });
    // 页面里抛出的错误 executeScript 不交回（result 只是空的）：自己接住，把消息带回去
    const results = await chrome.scripting.executeScript({
      target,
      func: async (fn, a) => {
        try {
          return { ok: await globalThis.__jade[fn](a) };
        } catch (e) {
          return { error: String((e && e.message) || e) };
        }
      },
      args: [args.fn, args.args || {}],
    });
    const frames = args.allFrames ? await chrome.webNavigation.getAllFrames({ tabId: tab.id }) : [];
    const byId = new Map((frames || []).map((f) => [f.frameId, f]));
    return results.map((r) => ({
      frameId: r.frameId,
      parentFrameId: r.frameId === 0 ? -1 : (byId.get(r.frameId)?.parentFrameId ?? -1),
      url: byId.get(r.frameId)?.url ?? "",
      result: r.result?.ok ?? null,
      ...(r.result?.error ? { error: r.result.error } : {}),
    }));
  }
  if (cmd === "cdp.open") return openJadeTab();
  if (cmd === "cdp.follow") return followTab(args.tab);
  if (cmd === "cdp") {
    // 只放行 jade 用到的命令（jade-browser.ts 的 CdpTab）：别的（例如读整个浏览器的 cookie）一律拒绝
    if (!CDP_ALLOWED.has(args.method)) throw new Error(`${args.method} is not allowed`);
    const tab = await jadeTab();
    if (tab === undefined || args.tab !== tab) throw new Error("that is not jade's tab");
    return chrome.debugger.sendCommand({ tabId: tab }, String(args.method), args.params || {});
  }
  if (cmd === "cdp.close") {
    const tab = await jadeTab();
    if (tab !== undefined) await chrome.debugger.detach({ tabId: tab }).catch(() => {});
    await setJadeTab(undefined);
    return true;
  }
  throw new Error(`unknown command ${cmd}`);
}

// —— jade 的窗口 ——

/** jade 能在自己的标签页上用的 DevTools 命令 */
const CDP_ALLOWED = new Set([
  "Page.enable", "Page.navigate", "Page.captureScreenshot", "Page.getLayoutMetrics", "Page.addScriptToEvaluateOnNewDocument",
  "Runtime.evaluate",
  "Input.dispatchMouseEvent", "Input.dispatchKeyEvent", "Input.insertText", "Input.setInterceptDrags", "Input.dispatchDragEvent",
  "Emulation.setDeviceMetricsOverride", "Emulation.setFocusEmulationEnabled",
]);
// 标签页的编号存在 storage.session 里：service worker 被停掉再起来时还认得它

async function jadeTab() {
  const { jadeTab: id } = await chrome.storage.session.get("jadeTab");
  if (id === undefined) return undefined;
  try {
    await chrome.tabs.get(id);
    return id;
  } catch {
    await setJadeTab(undefined);
    return undefined;
  }
}

async function setJadeTab(id) {
  if (id === undefined) await chrome.storage.session.remove("jadeTab");
  else await chrome.storage.session.set({ jadeTab: id });
}

/** 接上 debugger；已经接着时 Chrome 报错，当作接着 */
async function attach(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    return true;
  } catch (e) {
    if (/already attached/i.test(String((e && e.message) || e))) return false;
    throw e;
  }
}

/** 有 jade 的窗口就用它，没有就开一个（不抢焦点）；fresh：刚接上，jade 要重新设一遍视口、注入脚本 */
async function openJadeTab() {
  let tab = await jadeTab();
  if (tab === undefined) {
    const w = await chrome.windows.create({ url: "about:blank", focused: false, width: 1300, height: 960, type: "normal" });
    tab = w.tabs[0].id;
    await setJadeTab(tab);
  }
  const fresh = await attach(tab);
  return { tab, fresh };
}

/** jade 的页面开了新标签页（target=_blank）：jade 换过去 */
async function followTab(tab) {
  const now = await jadeTab();
  if (typeof tab !== "number") throw new Error("no tab");
  const t = await chrome.tabs.get(tab);
  if (now === undefined || t.openerTabId !== now) throw new Error("that tab was not opened by jade's tab");
  if (now !== undefined) await chrome.debugger.detach({ tabId: now }).catch(() => {});
  await setJadeTab(tab);
  const fresh = await attach(tab);
  return { tab, fresh };
}

function push(name, data) {
  if (trustedWs && trustedWs.readyState === WebSocket.OPEN) trustedWs.send(JSON.stringify({ event: { name, data } }));
}

chrome.debugger.onEvent.addListener(async (src, method, params) => {
  if (src.tabId !== undefined && src.tabId === (await jadeTab())) push("cdp", { tab: src.tabId, method, params: params || {} });
});
// 用户关掉了提示条、关掉了窗口：jade 下一次用时重新开、重新接
chrome.debugger.onDetach.addListener(async (src, reason) => {
  if (src.tabId !== undefined) push("detached", { tab: src.tabId, reason });
});
chrome.tabs.onCreated.addListener(async (t) => {
  const now = await jadeTab();
  if (now !== undefined && t.openerTabId === now) push("opened", { tab: t.id, opener: now });
});
chrome.tabs.onRemoved.addListener(async (id) => {
  const { jadeTab: was } = await chrome.storage.session.get("jadeTab");
  if (was === id) {
    await setJadeTab(undefined);
    push("detached", { tab: id, reason: "closed" });
  }
});

// jade 没开着时连不上：每 30 s（alarms 的下限）再试；切标签页、切窗口时也试，用户切到浏览器时很快接上
chrome.alarms.create("connect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.tabs.onActivated.addListener(connect);
chrome.windows.onFocusChanged.addListener(connect);
connect();
