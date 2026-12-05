// jade 的浏览器扩展（设计文档 5.4 第 10 项）：jade 的 computer use 在 127.0.0.1 上开一个 WebSocket 服务（browser.ts），这里去连；
// 收到命令就在最近聚焦的窗口的活动标签页里跑 dom.js 的一个函数，把结果交回。
// 只读页面、找位置、滚动、设 <select> 的选项；点击、打字由 jade 用系统的鼠标键盘做。没有执行任意脚本的命令：fn 只能是 dom.js 里的函数。

const SERVER = "ws://127.0.0.1:47615/jade";
let ws;

function connect() {
  if (ws && ws.readyState <= WebSocket.OPEN) return;
  let sock;
  try {
    sock = new WebSocket(SERVER);
  } catch {
    return;
  }
  ws = sock;
  sock.onopen = () => {
    sock.send(JSON.stringify({ hello: { version: chrome.runtime.getManifest().version, agent: navigator.userAgent } }));
    showConnected(true);
  };
  sock.onmessage = async (e) => {
    let m;
    try {
      m = JSON.parse(e.data);
    } catch {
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
    if (ws === sock) {
      ws = undefined;
      showConnected(false);
    }
  };
}

// 工具栏图标的提示文字说接上 jade 没有（不加角标：会盖住吉祥物）
function showConnected(on) {
  chrome.action.setTitle({ title: on ? "jade computer use: connected to jade" : "jade computer use: jade is not running" }).catch(() => {});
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
  throw new Error(`unknown command ${cmd}`);
}

// jade 没开着时连不上：每 30 s（alarms 的下限）再试；切标签页、切窗口时也试，用户切到浏览器时很快接上
chrome.alarms.create("connect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.tabs.onActivated.addListener(connect);
chrome.windows.onFocusChanged.addListener(connect);
connect();
