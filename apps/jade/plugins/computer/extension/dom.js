// 注入到页面（每个 frame）里的函数，background.js 按名字调用 globalThis.__jade 上的这几个（设计文档 5.4 第 10 项）。
// 坐标都是本 frame 视口的 CSS 像素；拼 frame、换成屏幕坐标在 jade 那边（browser.ts）。
// 测试（computer-browser.test.ts）在无头 Chrome 里直接执行这个文件，不经过扩展。

globalThis.__jade = (() => {
  const MAX_NAME = 200;
  /** 和 windows.ts 的 Expander 一样 */
  const EXPANDER = /^(展开(全文|全部|更多|阅读)?|查看(全文|全部|更多)|阅读全文|显示(全部|更多)|全文|(show|read|see|view) (more|all)|expand|more)\W*$/i;
  /**
   * 折叠起来、点了才加载的回复、评论（"展开剩余 5 条回复"）：和 windows.ts 的 More 一样。
   * 这种按钮后面的内容一定不在页面里，不按前面的文字判断（linux.sb 两帖 8 条回复没读到，2026-12-04）
   */
  const MORE = /^((展开|查看|显示|加载)(剩余|全部|更多|其余|其他)?\s*\d*\s*条?(回复|评论|楼层?|讨论|答案)|(点击)?加载更多(回复|评论|内容)?|load more( \w+)?|(show|view|see|load) (\d+ )?(more |all |previous |earlier |older |remaining )?(\d+ )?(replies|comments|answers|messages)|\d+ more (replies|comments|answers))\W*$/i;
  /** ARIA 角色 -> 控件列表里的叫法（同 UI Automation） */
  const ROLES = {
    button: "button", link: "hyperlink", checkbox: "checkbox", switch: "checkbox", radio: "radiobutton", tab: "tabitem",
    menuitem: "menuitem", menuitemcheckbox: "menuitem", menuitemradio: "menuitem", option: "listitem", treeitem: "treeitem",
    combobox: "combobox", textbox: "edit", searchbox: "edit", slider: "slider", spinbutton: "spinner",
  };
  const INPUTS = { checkbox: "checkbox", radio: "radiobutton", submit: "button", button: "button", reset: "button", image: "button", file: "button", range: "slider", number: "spinner" };
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "TITLE"]);
  /** jade 在自己的窗口里画的指示层（jade-browser.ts 的 OVERLAY）：不是页面的内容 */
  const OVERLAY = "__jade_overlay";
  /** 在指示层里 */
  const inOverlay = (n) => !!(n && n.closest && n.closest("#" + OVERLAY));
  const IMAGE_MIN_W = 120;
  const IMAGE_MIN_H = 80;
  const EXPANDERS_LISTED = 10;
  const PICTURES_LISTED = 10;
  const LINK_MIN = 8;
  const LINK_CHARS = 6000;
  const SCROLL_AREAS = 6;

  const squash = (s) => (s || "").replace(/\s+/g, " ").trim();
  const clip = (s, n = MAX_NAME) => (s.length > n ? s.slice(0, n) : s);
  /** 前面那段文字：太长时只留结尾，前面加 "…"（同 windows.ts，tool.ts 的 expanderNote 认这个） */
  const tail = (s, n) => (s.length > n ? "…" + s.slice(s.length - n) : s);

  /** 每次调用新建：同一次里一个元素的样式只算一次 */
  function styles() {
    const cache = new Map();
    return (el) => {
      let s = cache.get(el);
      if (!s) cache.set(el, (s = getComputedStyle(el)));
      return s;
    };
  }

  /** 父元素，跨过 shadow root 到宿主 */
  const up = (n) => n.parentElement || (n.parentNode && n.parentNode.host) || null;

  /** el 是 hit 本身或它的祖先（跨 shadow root） */
  function holds(el, hit) {
    for (let n = hit; n; n = up(n)) if (n === el) return true;
    return false;
  }

  /** 这一点上最上面的元素，进到打开的 shadow root 里 */
  function hitAt(x, y) {
    let hit = document.elementFromPoint(x, y);
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }

  /** 按文档顺序走所有元素，进到打开的 shadow root 里；fn 返回 false 不进它里面 */
  function walk(root, fn) {
    for (let el = root.firstElementChild; el; el = el.nextElementSibling) {
      if (SKIP.has(el.tagName) || el.id === OVERLAY) continue;
      if (fn(el) === false) continue;
      if (el.shadowRoot) walk(el.shadowRoot, fn);
      walk(el, fn);
    }
  }

  function roleOf(el, style) {
    const aria = (el.getAttribute("role") || "").trim().split(/\s+/)[0];
    if (ROLES[aria]) return ROLES[aria];
    const tag = el.tagName;
    if (tag === "A" && el.hasAttribute("href")) return "hyperlink";
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    if (tag === "SELECT") return "combobox";
    if (tag === "TEXTAREA") return "edit";
    if (tag === "INPUT") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      return t === "hidden" ? null : INPUTS[t] || "edit";
    }
    if (tag === "IFRAME" || tag === "FRAME" || tag === "HTML" || tag === "BODY") return null;
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return "edit";
    if (el.hasAttribute("onclick") || (el.hasAttribute("tabindex") && el.tabIndex >= 0)) return "clickable";
    // 拖得动的（HTML5 拖放，指针常是 grab 不是手形）和有名字的列表（常是放下去的地方）：UI Automation 里是 listitem、list，按编号拖
    if (el.draggable === true && tag !== "A" && tag !== "IMG") return tag === "LI" ? "listitem" : "draggable";
    if ((tag === "UL" || tag === "OL") && (el.getAttribute("aria-label") || "").trim()) return "list";
    // 手形指针、父元素不是：网页自己做的按钮、下拉选项、规格选项（淘宝的"从低到高"）。里面继承了手形的不再算
    if (style(el).cursor === "pointer") {
      const p = up(el);
      if (!p || p === document.body || p === document.documentElement || style(p).cursor !== "pointer") return "clickable";
    }
    return null;
  }

  function labelled(el) {
    const ids = el.getAttribute("aria-labelledby");
    if (!ids) return "";
    const root = el.getRootNode();
    return ids
      .split(/\s+/)
      .map((id) => {
        const t = (root.getElementById && root.getElementById(id)) || document.getElementById(id);
        return t ? t.innerText || t.textContent || "" : "";
      })
      .join(" ");
  }

  function nameOf(el, role) {
    let n = el.getAttribute("aria-label") || labelled(el);
    const field = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT";
    if (!squash(n) && field) {
      if (el.labels && el.labels.length) n = el.labels[0].innerText;
      if (!squash(n) && ["submit", "button", "reset"].includes(el.type)) n = el.value;
      if (!squash(n)) n = el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || "";
    }
    if (!squash(n) && !field && role !== "edit") n = el.innerText;
    if (!squash(n)) {
      const img = el.querySelector && el.querySelector("img[alt]");
      n = (img && img.alt) || el.getAttribute("title") || "";
    }
    return clip(squash(n));
  }

  function valueOf(el, role) {
    if (el.tagName === "INPUT") return el.type === "password" || !["edit", "spinner", "slider"].includes(role) ? undefined : el.value;
    if (el.tagName === "TEXTAREA") return el.value;
    if (el.tagName === "SELECT") return el.selectedOptions[0] ? squash(el.selectedOptions[0].text) : "";
    if (role === "edit") return el.innerText;
    return undefined;
  }

  function checkedOf(el) {
    if (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio")) return el.checked;
    const a = el.getAttribute("aria-checked") || el.getAttribute("aria-pressed");
    return a === "true" ? true : a === "false" ? false : undefined;
  }

  /**
   * 元素在视口里露出来、点得到的一点：先试中心，被挡住（弹窗、浮层）再试另外四点。都点不到返回 null。
   * 中心点得到时给裁到视口里的范围，否则给那一点周围的一小块（jade 点范围的中心）
   */
  function visible(el, r, vw, vh) {
    const x1 = Math.max(0, r.left), y1 = Math.max(0, r.top), x2 = Math.min(vw, r.right), y2 = Math.min(vh, r.bottom);
    if (x2 - x1 < 2 || y2 - y1 < 2) return null;
    const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
    const points = [[cx, cy], [x1 + (x2 - x1) / 4, cy], [x2 - (x2 - x1) / 4, cy], [cx, y1 + (y2 - y1) / 4], [cx, y2 - (y2 - y1) / 4]];
    for (const [i, [x, y]] of points.entries()) {
      const hit = hitAt(x, y);
      if (!hit || !holds(el, hit)) continue;
      return i === 0 ? { x: x1, y: y1, w: x2 - x1, h: y2 - y1 } : { x: x - 4, y: y - 4, w: 8, h: 8 };
    }
    return null;
  }

  /** 能上下滚的区域（不是整页）：滚到了哪里、一屏占多少 */
  function scrollOf(el, style) {
    if (el === document.scrollingElement || el === document.body || el === document.documentElement) return undefined;
    const o = style(el).overflowY;
    if (o !== "auto" && o !== "scroll" && o !== "overlay") return undefined;
    if (el.scrollHeight <= el.clientHeight + 4 || el.clientHeight < 60 || el.clientWidth < 100) return undefined;
    const range = el.scrollHeight - el.clientHeight;
    return { percent: Math.min(100, Math.max(0, (el.scrollTop / range) * 100)), view: (el.clientHeight / el.scrollHeight) * 100 };
  }

  /** iframe 内容区在本 frame 视口里的位置（去掉边框和内边距）和网址；被挡住的 shown 为 false */
  function frameOf(el, r, style, vw, vh) {
    const s = style(el);
    const x = r.left + el.clientLeft + parseFloat(s.paddingLeft || "0");
    const y = r.top + el.clientTop + parseFloat(s.paddingTop || "0");
    const w = el.clientWidth - parseFloat(s.paddingLeft || "0") - parseFloat(s.paddingRight || "0");
    const h = el.clientHeight - parseFloat(s.paddingTop || "0") - parseFloat(s.paddingBottom || "0");
    let url = "about:blank";
    try {
      url = el.src || (el.hasAttribute("srcdoc") ? "about:srcdoc" : "about:blank");
    } catch {}
    return { url, x, y, w, h, shown: !!visible(el, r, vw, vh) };
  }

  /** 文字节点的父元素看得见（display、visibility、content-visibility） */
  function seen() {
    const cache = new Map();
    return (el) => {
      if (!el) return false;
      let v = cache.get(el);
      if (v === undefined) cache.set(el, (v = el.checkVisibility ? el.checkVisibility({ visibilityProperty: true }) : el.getClientRects().length > 0));
      return v;
    };
  }

  /** 视口里看得见的文字，一个块（段落、单元格）一行，按文档顺序，合计最多 maxChars 个字符 */
  function viewText(vw, vh, maxChars, style) {
    const out = [];
    let total = 0;
    let block = null;
    const root = document.body || document.documentElement;
    if (!root) return out;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement && (SKIP.has(n.parentElement.tagName) || inOverlay(n.parentElement)) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    const range = document.createRange();
    for (let n = w.nextNode(); n && total < maxChars; n = w.nextNode()) {
      const t = squash(n.nodeValue);
      if (!t) continue;
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      if (r.width < 1 || r.height < 1 || r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) continue;
      const p = n.parentElement;
      if (style(p).visibility === "hidden") continue;
      let b = p;
      while (b && b !== root && style(b).display.startsWith("inline")) b = b.parentElement;
      if (b === block && out.length) {
        const prev = out[out.length - 1];
        // 中文之间、标点前后不加空格
        const glue = /[　-〿一-鿿＀-￯]$/.test(prev) || /^[　-〿一-鿿＀-￯,.;:!?)]/.test(t) ? "" : " ";
        out[out.length - 1] = prev + glue + t;
      } else out.push(t);
      block = b;
      total += t.length + 1;
    }
    return out;
  }

  /**
   * 控件列表要的：本 frame 视口里能操作、点得到的元素（按文档顺序），能上下滚的区域，iframe 的位置，主 frame 还有看得见的文字
   */
  function snapshot(args) {
    touched = Date.now();
    const vw = innerWidth, vh = innerHeight;
    const style = styles();
    const elements = [];
    const frames = [];
    let areas = 0;
    // 上一次 snapshot 没列过的标 fresh（刚弹出的菜单、刚滚进来的）：列表超出上限时 jade 先留它们。
    // 放在 globalThis 上，重新注入 dom.js 时还在；换了页面就是新的，第一次全都不标
    const first = !globalThis.__jadeSeen;
    const seen = (globalThis.__jadeSeen ||= new WeakSet());
    walk(document, (el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1 || r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) {
        // 自己在视口外，里面的东西（固定定位的浮层）可能在视口里：照样往里走
        return true;
      }
      if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
        frames.push({ ...frameOf(el, r, style, vw, vh), index: elements.length });
        return false;
      }
      const role = roleOf(el, style);
      const scroll = scrollOf(el, style);
      if (!role && !(scroll && areas < SCROLL_AREAS)) return true;
      const box = visible(el, r, vw, vh);
      if (!box) return true;
      const e = { role: role || "scrollarea", name: role ? nameOf(el, role) : clip(squash(el.getAttribute("aria-label") || "")), ...box };
      const value = role ? valueOf(el, role) : undefined;
      if (value !== undefined) e.value = clip(value);
      const checked = checkedOf(el);
      if (checked !== undefined && role) e.checked = checked;
      if (el.getAttribute("aria-selected") === "true" || (el.tagName === "OPTION" && el.selected)) e.selected = true;
      if (el.disabled === true || el.getAttribute("aria-disabled") === "true") e.disabled = true;
      if (scroll) {
        e.scroll = scroll;
        areas++;
      }
      if (!first && !seen.has(el)) e.fresh = true;
      seen.add(el);
      elements.push(e);
      return true;
    });
    const out = { vw, vh, dpr: devicePixelRatio, elements, frames };
    if (args && args.texts) out.texts = viewText(vw, vh, args.texts, style);
    return out;
  }

  /** 网页的文件名或 alt：大图在页面的哪里 */
  function pictureName(el) {
    let n = squash(el.getAttribute("alt") || el.getAttribute("title") || el.getAttribute("aria-label") || "");
    if (!n && el.currentSrc) {
      try {
        n = decodeURIComponent(new URL(el.currentSrc).pathname.split("/").pop() || "");
      } catch {}
    }
    return n.length > 60 ? n.slice(0, 60) + "…" : n;
  }

  /** 能上下滚、最大的那个（整页不滚、内容在一个 div 里滚的网页） */
  function mainScroller(style) {
    const se = document.scrollingElement;
    if (se && se.scrollHeight > se.clientHeight + 2) return se;
    let best = null, area = 0;
    walk(document, (el) => {
      if (!scrollOf(el, style)) return true;
      const a = el.clientWidth * el.clientHeight;
      if (a > area) {
        best = el;
        area = a;
      }
      return true;
    });
    return best;
  }

  /** read：整页文字（含滚出屏幕的），大图、展开按钮、长标题链接，没滚到底没有（同 windows.ts 的 Page） */
  function page(args) {
    const maxChars = args.maxChars || 20000;
    const style = styles();
    const root = document.body || document.documentElement;
    let text = (root && root.innerText) || "";
    const truncated = text.length > maxChars;
    if (truncated) text = text.slice(0, maxChars);
    const vis = seen();
    let images = 0;
    const pictures = [];
    const expanders = [];
    let lastText = "";
    let lastExpander = "";
    const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.nodeType === 1 && (SKIP.has(n.tagName) || n.id === OVERLAY) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (n.nodeType === 3) {
        const t = squash(n.nodeValue);
        if (t && !EXPANDER.test(t) && !MORE.test(t) && vis(n.parentElement)) lastText = tail(t, 40);
        continue;
      }
      const tag = n.tagName;
      if (tag === "IMG" || tag === "CANVAS" || tag === "VIDEO" || tag === "svg") {
        const r = n.getBoundingClientRect();
        if (r.width < IMAGE_MIN_W || r.height < IMAGE_MIN_H) continue;
        images++;
        if (pictures.length < PICTURES_LISTED) pictures.push({ name: tag === "IMG" ? pictureName(n) : "", before: lastText });
        continue;
      }
      const t = n.textContent || "";
      if (t.length > 40) continue;
      const name = squash(t);
      const more = name.length <= 30 && MORE.test(name);
      if (!name || !(more || (name.length <= 12 && EXPANDER.test(name))) || !vis(n)) continue;
      const clickable = tag === "A" || tag === "BUTTON" || n.hasAttribute("onclick") || ROLES[n.getAttribute("role") || ""] || style(n).cursor === "pointer";
      if (!clickable) continue;
      // 按钮和它里面同名的元素是一个：前面的文字一样就只算一次
      const line = name + "\t" + lastText;
      if (line !== lastExpander && expanders.length < EXPANDERS_LISTED) expanders.push({ name, before: lastText, ...(more ? { more: true } : {}) });
      lastExpander = line;
    }
    const links = [];
    const urls = new Set();
    let chars = 0;
    for (const a of document.querySelectorAll("a[href]")) {
      const url = a.href;
      const name = squash(a.innerText || a.getAttribute("aria-label") || "");
      if (name.length < LINK_MIN || !/^https?:/.test(url) || urls.has(url)) continue;
      if (chars + name.length + url.length > LINK_CHARS) break;
      urls.add(url);
      chars += name.length + url.length;
      links.push({ name, url });
    }
    const sc = mainScroller(style);
    let below = false;
    if (sc) {
      const range = sc.scrollHeight - sc.clientHeight;
      below = range > 2 && (sc.scrollTop / range) * 100 < 99;
    }
    return { text, truncated, images, expanders, links, pictures, below };
  }

  /** 能操作的元素（按名字找的时候优先） */
  const OPERABLE = (el) =>
    el.tagName === "A" || el.tagName === "BUTTON" || el.tagName === "SUMMARY" || el.tagName === "SELECT" || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || !!ROLES[el.getAttribute("role") || ""];

  /**
   * scroll to：名字是（或包含）text 的东西滚到看得见的地方。规则同 windows.ts 的 Reveal：名字一样的优先，其次包含；
   * 能操作的优先，其次文字；同一档取最前的；after：只要排在含这段文字的东西后面的；同名的回报每个前面最近的文字
   */
  function reveal(args) {
    const want = squash(args.text).toLowerCase();
    const after = squash(args.after || "").toLowerCase();
    let passed = !after;
    let best = null, bestRank = 9, bestName = "", bestRole = "";
    const prevs = [];
    let last = "";
    const vis = seen();
    const root = document.body || document.documentElement;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.nodeType === 1 && (SKIP.has(n.tagName) || n.id === OVERLAY) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      let name, target, operable;
      if (n.nodeType === 3) {
        name = squash(n.nodeValue);
        target = n.parentElement;
        operable = false;
      } else {
        if (!OPERABLE(n)) continue;
        name = n.getAttribute("aria-label") || (n.tagName === "INPUT" ? n.value || n.placeholder : "") || "";
        name = squash(name) || squash(n.innerText);
        target = n;
        operable = true;
      }
      if (!name || !vis(target)) continue;
      const low = name.toLowerCase();
      const same = low === want;
      if (passed && (same || low.includes(want))) {
        const rank = (same ? 0 : 2) + (operable ? 0 : 1);
        if (rank < bestRank) {
          best = target;
          bestRank = rank;
          bestName = name;
          bestRole = operable ? roleOf(n, styles()) || "button" : "text";
          prevs.length = 0;
        }
        if (rank === bestRank) prevs.push(last);
        continue;
      }
      last = tail(name, 50);
      if (!passed && low.includes(after)) passed = true;
    }
    if (!best) {
      if (!passed) throw new Error("nothing in the active window contains the after text");
      throw new Error(
        "nothing with that name is in the active window" + (after ? " after that text" : "") +
          ': if it loads only when scrolled to (more comments, an endless list), scroll to the bottom or click "load more" first and try again',
      );
    }
    best.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    const r = best.getBoundingClientRect();
    const cy = r.top + r.height / 2, cx = r.left + r.width / 2;
    const shown = cy >= 0 && cy <= innerHeight && cx >= 0 && cx <= innerWidth;
    return { name: clip(bestName, 100), role: bestRole, count: Math.max(1, prevs.length), visible: shown, before: prevs.slice(0, 5) };
  }

  /**
   * select：这一点上是 <select>（或指着它的 label）时直接选上名字对得上的一项，发 input、change 事件。
   * Chrome 的下拉弹出框不在网页里，点开了也读不到选项
   */
  function choose(args) {
    let el = hitAt(args.x, args.y);
    if (el && el.tagName === "LABEL" && el.control) el = el.control;
    while (el && el.tagName !== "SELECT") el = up(el);
    if (!el) return { handled: false };
    const want = squash(args.option).toLowerCase();
    const opts = [...el.options].filter((o) => !o.disabled);
    let o = opts.find((x) => squash(x.text).toLowerCase() === want);
    if (!o) {
      const part = opts.filter((x) => squash(x.text).toLowerCase().includes(want));
      if (part.length === 1) o = part[0];
    }
    if (!o) {
      const seen = opts.slice(0, 30).map((x) => JSON.stringify(squash(x.text).slice(0, 40)));
      return { handled: true, error: `no option ${JSON.stringify(args.option)} in that dropdown; its options: ${seen.join(", ")}` };
    }
    el.focus();
    o.selected = true;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { handled: true, name: squash(o.text) };
  }

  /**
   * 页面能不能往下加载：to bottom 把主要的滚动区滚到底，回原来的位置和高度；不给参数时只回现在的高度；restore 滚回那个位置。
   * jade 据此看滚到底以后有没有加载出更多，不用让模型自己滚、再读一遍（linux.sb 一次全给出来，提示每次都是白跑）
   */
  function probe(args) {
    const sc = mainScroller(styles());
    if (!sc) return null;
    if (args && typeof args.restore === "number") {
      sc.scrollTop = args.restore;
      return { height: sc.scrollHeight };
    }
    const top = sc.scrollTop, height = sc.scrollHeight;
    if (args && args.to === "bottom") sc.scrollTop = sc.scrollHeight;
    return { top, height };
  }

  /**
   * 网页里正在放的视频：看得见的 <video> 里最大的那个（正在放的优先），它的位置（视口的 CSS 像素）、播到哪里，
   * 此刻的字幕（<track> 里正在显示的、视频上面类名像字幕的元素）和弹幕。没有看得见的视频时 video 是 null
   */
  function videos() {
    const vw = innerWidth, vh = innerHeight;
    const vids = [];
    for (const v of document.querySelectorAll("video")) {
      const r = v.getBoundingClientRect();
      const x1 = Math.max(0, r.left), y1 = Math.max(0, r.top), x2 = Math.min(vw, r.right), y2 = Math.min(vh, r.bottom);
      if (x2 - x1 < 40 || y2 - y1 < 40) continue;
      const st = getComputedStyle(v);
      if (st.visibility === "hidden" || st.display === "none" || Number(st.opacity) === 0) continue;
      vids.push({ v, r, area: (x2 - x1) * (y2 - y1), playing: !v.paused && !v.ended && v.readyState > 2 });
    }
    return vids.sort((a, b) => Number(b.playing) - Number(a.playing) || b.area - a.area);
  }

  /** 离结尾这么近就停住（秒）：放完了很多网站会自动跳到下一个视频 */
  const TAIL = 0.3;
  /** 第一次看时已经自己放了不到这么久（秒）：从头看 */
  const JUST_STARTED = 30;
  /** 上次 watch 停住的视频：同一个元素、同一个来源就接着放 */
  let held;
  /** jade 上一次读这一页是什么时候 */
  let touched = 0;
  /** jade 这么久没读这一页（毫秒）就不再管结尾：标签页留给用户了，他自己看时该怎么放就怎么放 */
  const LEFT_ALONE = 180000;
  let unguard = () => {};

  /**
   * jade 放过的视频，快到结尾就停住。两次 watch 之间也守着：模型会自己点播放，那一遍放完一样会跳到下一个视频。
   * 重放时来源可能换成新的，总长差不多就还是它；差得多的（片头广告放完换成正片）不管
   */
  function keepFromEnd(v) {
    unguard();
    const src = v.currentSrc, length = v.duration;
    const check = () => {
      if (!v.isConnected || Date.now() - touched > LEFT_ALONE) return unguard();
      if (v.currentSrc !== src && !(Math.abs(v.duration - length) < 2)) return;
      if (v.duration - v.currentTime < TAIL && !v.paused) v.pause();
    };
    // 后台标签页里定时器可能一秒才跑一次，timeupdate 不受限
    const timer = setInterval(check, 40);
    v.addEventListener("timeupdate", check);
    unguard = () => {
      clearInterval(timer);
      v.removeEventListener("timeupdate", check);
      unguard = () => {};
    };
  }

  /** 放（从 from 秒，或者接着上次的）、停 media 说的那个视频。读不到总长的（直播）返回 null */
  async function playback({ play, from, back = 0 }) {
    touched = Date.now();
    const v = (!play && held && held.v.isConnected ? held.v : videos()[0]?.v) || null;
    if (!v || !Number.isFinite(v.duration) || !(v.duration > 0)) return null;
    const now = () => ({ time: v.currentTime, duration: v.duration, rate: v.playbackRate });
    if (!play) {
      v.pause();
      return now();
    }
    const same = held && held.v === v && held.src === v.currentSrc;
    // back：接着放时往回一点，两段交界处的话不会切掉半句。已经到结尾的不退
    const on = v.currentTime >= v.duration - TAIL * 2 ? v.currentTime : Math.max(0, v.currentTime - back);
    const to = from !== undefined ? from : same ? on : v.currentTime >= JUST_STARTED ? v.currentTime : 0;
    held = { v, src: v.currentSrc };
    keepFromEnd(v);
    if (to >= v.duration - TAIL * 2) {
      v.pause();
      return { ...now(), time: v.duration };
    }
    if (Math.abs(v.currentTime - to) > 0.2) {
      v.pause();
      const sought = new Promise((r) => { v.addEventListener("seeked", r, { once: true }); setTimeout(r, 5000); });
      v.currentTime = to;
      await sought;
    }
    try {
      await Promise.race([v.play(), new Promise((r) => setTimeout(r, 5000))]);
    } catch {
      // 网站不让自动放有声音的：静音再试
      v.muted = true;
      await v.play().catch(() => {});
    }
    return { ...now(), time: to };
  }

  /** 正在录的声音：recorder 和收到的数据 */
  let ears;

  /**
   * 录 media 说的那个视频自己的声音（captureStream：不改变用户听到的，静音放也录得到，别的标签页的声音不会混进来）。
   * 开始录了返回 ""，录不了返回原因。有版权保护的、跨站直接放的（没有 CORS）浏览器不许取
   */
  async function listen() {
    if (ears) hush();
    const v = videos()[0]?.v;
    if (!v) return "there is no video on the page to take the sound from";
    if (!v.captureStream || !globalThis.MediaRecorder) return "this browser cannot take the sound of a video";
    let tracks;
    try {
      const s = v.captureStream();
      for (let i = 0; i < 6 && !s.getAudioTracks().length; i++) await new Promise((r) => setTimeout(r, 50));
      tracks = s.getAudioTracks();
    } catch (e) {
      return "the site does not let the sound of its video be taken (" + ((e && e.message) || e) + ")";
    }
    if (!tracks.length) return "the video has no sound track";
    try {
      const rec = new MediaRecorder(new MediaStream(tracks), { audioBitsPerSecond: 96000 });
      const mine = { rec, chunks: [], tracks };
      rec.ondataavailable = (e) => { if (e.data.size) mine.chunks.push(e.data); };
      await new Promise((ok, no) => { rec.onstart = ok; rec.onerror = () => no(new Error("recording did not start")); rec.start(); setTimeout(ok, 1000); });
      ears = mine;
      return "";
    } catch (e) {
      return String((e && e.message) || e);
    }
  }

  /** 不要了：停下、扔掉 */
  function hush() {
    const e = ears;
    ears = undefined;
    if (!e) return;
    try { if (e.rec.state !== "inactive") e.rec.stop(); } catch {}
    for (const t of e.tracks) t.stop();
  }

  /** 停下，交回录到的：16 kHz 单声道 16 位的 PCM（base64） */
  async function heard() {
    const e = ears;
    if (!e) return { error: "the page was reloaded or changed while the sound was recorded" };
    // jade 自己放起来的：先停住再收，不然收、解码的工夫里放过去的就没录到
    if (held && held.v.isConnected) held.v.pause();
    if (e.rec.state !== "inactive") await new Promise((r) => { e.rec.onstop = r; e.rec.stop(); setTimeout(r, 3000); });
    hush();
    if (!e.chunks.length) return { pcm: "" };
    try {
      const b = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(await new Blob(e.chunks).arrayBuffer());
      const out = new Int16Array(b.length);
      const ch = Array.from({ length: b.numberOfChannels }, (_, i) => b.getChannelData(i));
      for (let i = 0; i < out.length; i++) {
        let x = 0;
        for (const c of ch) x += c[i];
        out[i] = Math.max(-1, Math.min(1, x / ch.length)) * 32767;
      }
      const bytes = new Uint8Array(out.buffer);
      let s = "";
      for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
      return { pcm: btoa(s) };
    } catch (err) {
      return { error: String((err && err.message) || err) };
    }
  }

  function media() {
    touched = Date.now();
    const vw = innerWidth, vh = innerHeight;
    const vids = videos();
    if (!vids.length) return { vw, vh, dpr: devicePixelRatio || 1, video: null };
    const { v, r } = vids[0];
    // 压在视频上、此刻看得见的：弹幕播放器把放完的弹幕留在元素池里藏起来，不能当成正在显示的
    const over = (el) => {
      const q = el.getBoundingClientRect();
      if (!(q.width > 0 && q.height > 0 && q.right > r.left && q.left < r.right && q.bottom > r.top && q.top < r.bottom)) return false;
      // checkVisibility 连祖先的 opacity、display 一起看（Chrome 121 起）
      if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      const st = getComputedStyle(el);
      return st.visibility !== "hidden" && st.display !== "none" && Number(st.opacity) > 0.05;
    };
    const texts = (re) => {
      const out = [];
      for (const el of document.querySelectorAll("[class]")) {
        if (out.length >= MEDIA_TEXTS) break;
        const cls = typeof el.className === "string" ? el.className : el.getAttribute("class") || "";
        if (!re.test(cls) || !over(el)) continue;
        // 只要最里面的那层：外面的容器里也是同一段字
        if ([...el.querySelectorAll("[class]")].some((c) => re.test(typeof c.className === "string" ? c.className : ""))) continue;
        const t = squash(el.innerText || el.textContent);
        if (t && t.length <= MAX_NAME && !out.includes(t)) out.push(t);
      }
      return out;
    };
    const captions = [];
    for (const track of v.textTracks || []) {
      if (track.mode === "disabled" || !track.activeCues) continue;
      for (const cue of track.activeCues) {
        const t = squash(cue.text ? cue.text.replace(/<[^>]+>/g, " ") : "");
        if (t && !captions.includes(t)) captions.push(t);
      }
    }
    for (const t of texts(CAPTION_CLASS)) if (!captions.includes(t)) captions.push(t);
    const d = v.duration;
    return {
      vw, vh, dpr: devicePixelRatio || 1,
      video: {
        x: r.left, y: r.top, w: r.width, h: r.height,
        time: v.currentTime, duration: Number.isFinite(d) ? d : null, live: d === Infinity,
        paused: v.paused, ended: v.ended, muted: v.muted || v.volume === 0, rate: v.playbackRate,
        captions: captions.slice(0, MEDIA_TEXTS), danmaku: texts(DANMAKU_CLASS),
        others: vids.length - 1,
      },
    };
  }

  /** 视频上面的字幕、弹幕元素：按类名认（各站自己画的，不在 <track> 里） */
  const CAPTION_CLASS = /subtitle|caption|(^|[-_\s])cue([-_\s]|$)/i;
  const DANMAKU_CLASS = /danmaku|danmu|barrage|bullet-?(item|chat|comment)|(^|[-_\s])dm([-_\s]|$)|dm-?item/i;
  const MEDIA_TEXTS = 20;

  return { snapshot, page, reveal, choose, probe, media, playback, listen, heard, hush };
})();
