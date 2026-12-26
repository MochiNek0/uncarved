// jade 的浏览器扩展（设计文档 5.9）：jade 的 computer use 在 127.0.0.1 上开一个 WebSocket 服务（browser.ts），这里去连。
// jade 在用户开着的窗口里开一个自己的标签页（在后台，不切过去；0.6 以前是单独开一个窗口），用 chrome.debugger 接上它，
// 截图、点击、打字都经 DevTools 协议发给那个标签页，不碰用户的鼠标键盘、不碰用户的标签页。接着的时候 Chrome 顶上显示"正在调试"的提示条，用户关掉提示条就断开了。
// cdp 命令只对 jade 的那个标签页有效，只放行 jade 用到的命令（CDP_ALLOWED）。
// 0.4 以前还在用户前台的标签页里读页面（tab、run 命令）；网页收成一条路以后去掉了。

// 这份脚本的版本，和 manifest.json 的一样（测试核对）。不能只报 getManifest().version：文件换了以后重开浏览器，
// Chrome 读的是新的 manifest，跑的却还是缓存着的旧脚本，报出来的版本是新的（2026-12-23 用户那里：manifest 0.7.0、脚本 0.5）
const CODE = "0.9.3";
const HOST = "127.0.0.1:47615/jade";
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

/**
 * 这个个人资料的编号：第一次用时随机生成，存在扩展自己的 storage.local 里。扩展不知道自己在哪个个人资料，
 * jade 按编号在各个人资料的文件夹里找（user-browser.ts 的 profileOf），这样能指定用哪个，不用多要权限
 */
let profileLoading;
function profileId() {
  return (profileLoading ??= (async () => {
    if (!CAN_DRIVE) return undefined;
    const { profile } = await chrome.storage.local.get("profile");
    if (typeof profile === "string" && /^[0-9a-f]{32}$/.test(profile)) return profile;
    const id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    await chrome.storage.local.set({ profile: id });
    return id;
  })().catch(() => {
    profileLoading = undefined;
    return undefined;
  }));
}

/** 用户最近一次用这个个人资料的窗口的时刻：几个个人资料都连着、没指定用哪个时，jade 用最近的 */
async function focusedAt() {
  if (!CAN_DRIVE) return 0;
  const w = await chrome.windows.getLastFocused().catch(() => undefined);
  if (w && w.focused) await chrome.storage.session.set({ focusedAt: Date.now() });
  return (await chrome.storage.session.get("focusedAt")).focusedAt || 0;
}

/**
 * jade 开着没有：先用 fetch 问一声再开 WebSocket。jade 没开时 WebSocket 连不上，浏览器自己往扩展的"错误"里记一条，
 * 代码里拦不住，每 30 s 一次；fetch 连不上不记（2026-12-24 在 Edge 上量过）。jade 对它回 403，读不到内容也没关系，有回音就行
 */
let probing = false;
async function connect() {
  if (probing || (ws && ws.readyState <= WebSocket.OPEN)) return;
  probing = true;
  try {
    await fetch(`http://${HOST}`, { mode: "no-cors", cache: "no-store", signal: AbortSignal.timeout(5000) });
  } catch {
    return;
  } finally {
    probing = false;
  }
  let sock;
  try {
    sock = new WebSocket(`ws://${HOST}`);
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
        const [profile, focused] = await Promise.all([profileId(), focusedAt().catch(() => 0)]);
        nonce = mine;
        // cdp：有 debugger、storage 权限（0.3 的文件换上了、扩展却还没在 chrome://extensions 里重新加载时没有）
        if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ hello: { version: chrome.runtime.getManifest().version, code: CODE, agent: navigator.userAgent, cdp: CAN_DRIVE, profile, focused }, nonce: mine, proof: answer }));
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
      if (trusted) {
        showConnected(false);
        void inTurn(() => leave());
        // 几个 jade 共用这条连接，断了多半是占着端口的那个退出、别的马上接上：先快快地试几次，不等 30 s 一次的 alarms
        for (const ms of [300, 1000, 2500, 5000]) setTimeout(connect, ms);
      }
    }
  };
}

// 工具栏图标的提示文字说接上 jade 没有（不加角标：会盖住吉祥物）
function showConnected(on, why) {
  chrome.action.setTitle({ title: on ? "Jade: connected" : `Jade: ${why || "jade is not running"}` }).catch(() => {});
}

/**
 * 接上、换、放开标签页一个一个做：几个 jade 共用它，上一个的收尾（要等页面回音，最多 1 s）没做完时，
 * 下一个已经接上的话会被这个收尾断开
 */
let turn = Promise.resolve();
function inTurn(fn) {
  const mine = turn.then(fn);
  turn = mine.catch(() => {});
  return mine;
}

async function handle(cmd, args) {
  // jade 换了扩展的文件：重新加载自己。Chrome 不会自己换（重开浏览器也还跑缓存着的旧脚本，2026-12-23 用户那里就是）
  if (cmd === "reload") {
    setTimeout(() => chrome.runtime.reload(), 100);
    return true;
  }
  if (cmd.startsWith("cdp") && !CAN_DRIVE) throw new Error("reload this extension in chrome://extensions to give it the debugger permission");
  if (cmd === "cdp.open") return inTurn(openJadeTab);
  if (cmd === "cdp.follow") return inTurn(() => followTab(args.tab));
  if (cmd === "cdp") {
    // 只放行 jade 用到的命令（jade-browser.ts 的 CdpTab）：别的（例如读整个浏览器的 cookie）一律拒绝
    if (!CDP_ALLOWED.has(args.method)) throw new Error(`${args.method} is not allowed`);
    const tab = await jadeTab();
    if (tab === undefined || args.tab !== tab) throw new Error("that is not jade's tab");
    return chrome.debugger.sendCommand({ tabId: tab }, String(args.method), args.params || {});
  }
  if (cmd === "cdp.mark") return mark(args.on === true);
  if (cmd === "cdp.close") {
    return inTurn(async () => {
      await mark(false);
      const tab = await jadeTab();
      if (tab !== undefined) await chrome.debugger.detach({ tabId: tab }).catch(() => {});
      // 一次 use_computer 做完、jade 退出时：断开以后"正在调试"的提示条才会消失。标签页留着，下一次接着用它，不越开越多
      return true;
    });
  }
  // 正在用标签页的 jade 没收尾就没了，连接还在（别的 jade 占着端口）
  if (cmd === "cdp.leave") return inTurn(leave);
  throw new Error(`unknown command ${cmd}`);
}

// —— jade 的标签页 ——

/**
 * 有没有 debugger、storage 权限。jade 升级时把 0.3 的文件复制过来，Chrome 重启 service worker 时就跑新代码，
 * 但权限要用户在 chrome://extensions 里重新加载才给：这时没有 chrome.debugger。不能因此整个脚本出错（连读页面也没了），
 * 只是不提供 jade 的窗口，jade 退回自己的浏览器
 */
const CAN_DRIVE = !!(chrome.debugger && chrome.storage && chrome.storage.session);

/** jade 能在自己的标签页上用的 DevTools 命令 */
const CDP_ALLOWED = new Set([
  "Page.enable", "Page.navigate", "Page.captureScreenshot", "Page.getLayoutMetrics", "Page.addScriptToEvaluateOnNewDocument",
  "Page.handleJavaScriptDialog", "Page.close", "Page.startScreencast", "Page.stopScreencast",
  "Runtime.evaluate",
  "Input.dispatchMouseEvent", "Input.dispatchKeyEvent", "Input.insertText", "Input.setInterceptDrags", "Input.dispatchDragEvent",
  "Emulation.setDeviceMetricsOverride", "Emulation.clearDeviceMetricsOverride", "Emulation.setFocusEmulationEnabled",
]);
// 标签页的编号存在 storage.session 里：service worker 被停掉再起来时还认得它

// jade 跟着新开的标签页（登录、支付的弹窗）走时，原来的留在下面：弹窗自己关掉以后回到原来的页面，不另开窗口。
// jadeTabs 最后一个是现在的

/** jade 现在的标签页；已经关掉的去掉，回到打开它的那个 */
async function jadeTab() {
  const { jadeTabs = [] } = await chrome.storage.session.get("jadeTabs");
  const left = [...jadeTabs];
  while (left.length) {
    const alive = await chrome.tabs.get(left.at(-1)).then(() => true, () => false);
    if (alive) break;
    left.pop();
  }
  if (left.length !== jadeTabs.length) await chrome.storage.session.set({ jadeTabs: left });
  return left.at(-1);
}

// —— 标签栏上看得出是哪个：jade 干活时它的标签页在一个叫 jade 的绿色标签组里，做完就解散 ——
// Chrome 会把标签组存下来，关掉窗口以后还留着，扩展删不掉存下的（0.5 一直留着组，所以 0.7 去掉了）；把里面的标签页都移出来，存的那份也跟着没了

const GROUP = { title: "jade", color: "green" };
/** 一个一个做：刚开始标、马上又去掉时不会乱 */
let marking = Promise.resolve();
function mark(on) {
  // 没有 tabGroups 权限（还没重新加载）、弹窗里的标签页不能进组：只是给人看的，不管
  return (marking = marking.then(() => (chrome.tabGroups ? (on ? group() : ungroup()) : undefined)).catch(() => {}).then(() => true));
}

async function group() {
  const tab = await jadeTab();
  if (tab === undefined) return;
  const t = await chrome.tabs.get(tab);
  let { jadeGroup } = await chrome.storage.session.get("jadeGroup");
  const g = jadeGroup === undefined ? undefined : await chrome.tabGroups.get(jadeGroup).catch(() => undefined);
  if (!g || g.windowId !== t.windowId) jadeGroup = undefined;
  if (t.groupId !== -1) {
    if (t.groupId === jadeGroup) return;
    // 扩展重新加载过、记的编号没了：认出自己的组。用户自己的组不动
    const own = await chrome.tabGroups.get(t.groupId);
    if (own.title === GROUP.title && own.color === GROUP.color) await chrome.storage.session.set({ jadeGroup: t.groupId });
    return;
  }
  const id = await chrome.tabs.group(jadeGroup === undefined ? { tabIds: [tab], createProperties: { windowId: t.windowId } } : { tabIds: [tab], groupId: jadeGroup });
  await chrome.storage.session.set({ jadeGroup: id });
  await chrome.tabGroups.update(id, { ...GROUP, collapsed: false });
}

/** 按名字和颜色找，不只看记着的编号：扩展在 jade 干活时重新加载过的话，以前的编号没了，组还在 */
async function ungroup() {
  await chrome.storage.session.remove("jadeGroup");
  for (const g of await chrome.tabGroups.query(GROUP)) {
    const tabs = await chrome.tabs.query({ groupId: g.id });
    if (tabs.length) await chrome.tabs.ungroup(tabs.map((t) => t.id));
  }
}

/** jade 走了（退出、被强行关掉）：去掉它在标签页上的标识（标签组、指示层），断开 debugger */
async function leave() {
  if (!CAN_DRIVE) return;
  await mark(false);
  const tab = await jadeTab();
  if (tab === undefined) return;
  const clear = chrome.debugger.sendCommand({ tabId: tab }, "Runtime.evaluate", { expression: "globalThis.__jadeOverlay && __jadeOverlay({ clear: true })" });
  // 页面卡着、开着对话框时没有回音
  await Promise.race([clear.catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
  // 这期间又连上的 jade 要用标签页时排在后面（inTurn），会重新接上
  await chrome.debugger.detach({ tabId: tab }).catch(() => {});
}

/** 从现在起用这个标签页 */
async function useTab(id) {
  const { jadeTabs = [] } = await chrome.storage.session.get("jadeTabs");
  await chrome.storage.session.set({ jadeTabs: [...jadeTabs.filter((t) => t !== id), id] });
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

/** 开新标签页的窗口：用户最近用的那个普通窗口，最小化的排后面（那里截图要两三秒）；一个都没有时 undefined */
async function userWindow() {
  const all = (await chrome.windows.getAll({ windowTypes: ["normal"] })).filter((w) => !w.incognito);
  const last = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined);
  const rank = (w) => (w.state === "minimized" ? 2 : 0) + (last && w.id === last.id ? 0 : 1);
  return all.sort((a, b) => rank(a) - rank(b))[0];
}

/** 有 jade 的标签页就用它；没有就在用户的窗口里开一个，不切过去。没有窗口时才开窗口（不抢焦点）。fresh：刚接上，jade 要重新设一遍视口、注入脚本 */
async function openJadeTab() {
  let tab = await jadeTab();
  if (tab === undefined) {
    // 浏览器刚开、窗口还没出来扩展就连上了：等一等，不然会多开一个窗口
    let w = await userWindow();
    for (let i = 0; !w && i < 30; i++) {
      await new Promise((r) => setTimeout(r, 100));
      w = await userWindow();
    }
    tab = w
      ? (await chrome.tabs.create({ windowId: w.id, url: "about:blank", active: false })).id
      : (await chrome.windows.create({ url: "about:blank", focused: false, width: 1300, height: 960, type: "normal" })).tabs[0].id;
    await useTab(tab);
  }
  const fresh = await attach(tab);
  return { tab, fresh };
}

/** jade 的页面开了新标签页（target=_blank）：jade 换过去 */
async function followTab(tab) {
  const now = await jadeTab();
  if (typeof tab !== "number") throw new Error("no tab");
  await chrome.tabs.get(tab);
  const { jadeOpened = [] } = await chrome.storage.session.get("jadeOpened");
  if (now === undefined || !jadeOpened.some((o) => o.tab === tab && o.by === now)) throw new Error("that tab was not opened by jade's tab");
  await chrome.debugger.detach({ tabId: now }).catch(() => {});
  await useTab(tab);
  const fresh = await attach(tab);
  return { tab, fresh };
}

function push(name, data) {
  if (trustedWs && trustedWs.readyState === WebSocket.OPEN) trustedWs.send(JSON.stringify({ event: { name, data } }));
}

/**
 * jade 的页面刚要开新窗口的时刻（Page.windowOpen，包括 target=_blank 的链接）。jade 的标签页在后台时，Chrome 把新标签页的
 * openerTabId 记成用户正在看的那个，还切到新标签页去，所以不能只看 openerTabId
 */
let opening = 0;
const OPENING_MS = 3000;

/** 新标签页是不是 jade 的页面开的；是的话 opening 用掉，一次只认一个 */
async function openedByJade(t, now) {
  if (t.openerTabId === now) {
    opening = 0;
    return true;
  }
  // Page.windowOpen 可能晚一点到
  for (let i = 0; i < 5; i++) {
    if (Date.now() - opening < OPENING_MS) {
      opening = 0;
      return true;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  return false;
}

if (CAN_DRIVE) {
chrome.debugger.onEvent.addListener(async (src, method, params) => {
  // 截屏流只为了让后台的标签页照常画（jade-browser.ts 的 awake），画面不要
  if (method === "Page.screencastFrame") return;
  if (src.tabId === undefined || src.tabId !== (await jadeTab())) return;
  if (method === "Page.windowOpen") opening = Date.now();
  push("cdp", { tab: src.tabId, method, params: params || {} });
});
// 用户关掉了提示条、关掉了窗口：jade 下一次用时重新开、重新接
chrome.debugger.onDetach.addListener(async (src, reason) => {
  if (src.tabId !== undefined) push("detached", { tab: src.tabId, reason });
});
chrome.tabs.onCreated.addListener(async (t) => {
  const now = await jadeTab();
  if (now === undefined || !(await openedByJade(t, now))) return;
  // 切回用户正在看的标签页
  if (t.active && t.openerTabId !== undefined && t.openerTabId !== now) await chrome.tabs.update(t.openerTabId, { active: true }).catch(() => {});
  const { jadeOpened = [] } = await chrome.storage.session.get("jadeOpened");
  await chrome.storage.session.set({ jadeOpened: [...jadeOpened.slice(-20), { tab: t.id, by: now }] });
  push("opened", { tab: t.id, opener: now });
});
chrome.tabs.onRemoved.addListener(async (id) => {
  // jade 只认自己现在的那个；下一次用时 jadeTab() 回到打开它的标签页
  push("detached", { tab: id, reason: "closed" });
});
}

// jade 没开着时连不上：每 30 s（alarms 的下限）再试；切标签页、切窗口时也试，用户切到浏览器时很快接上
chrome.alarms.create("connect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.tabs.onActivated.addListener(connect);
chrome.windows.onFocusChanged.addListener(async (id) => {
  connect();
  // 只有这个个人资料的窗口；离开时是 WINDOW_ID_NONE
  if (id === chrome.windows.WINDOW_ID_NONE || !CAN_DRIVE) return;
  const at = Date.now();
  await chrome.storage.session.set({ focusedAt: at });
  push("focus", { at });
});
connect();
