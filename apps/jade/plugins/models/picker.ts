// 输入框下面的模型选择器（jade/models 的浏览器一半经 composer 插槽登记，decoupling.md 4.2）。
// 原来写在界面里（webui 的 Toolbar.tsx），现在界面不知道有"模型"这回事：停用 jade/models 时选择器自然不在。
//
// 照 deepseek-harness：按钮上是模型和思考力度；打开后第一层是"模型""思考力度"两行，各自点进去选。
// 模型按服务分组，多于 4 个时有搜索（上下键选、回车确定）。保存过的模型经 models@1.choose 直接换，不弹对话框：
// 有会话时换的是这个会话的（同时成为新会话的默认），别的会话不变；没有会话时只换默认。

import type { WebContext } from "@uncarved/jade-api/web";
import type { ModelOptions, ModelPrice, ModelService } from "./types.ts";

const EN = {
  model: "Model",
  noModel: "No model",
  modelMissing: (name: string) => `${name} (missing)`,
  modelMissingHint: "This session's model is no longer saved, so its requests fail. Choose another model.",
  default: "default",
  retry: "Retry",
  effort: "Reasoning effort",
  none: "None",
  loading: "Loading",
  manageModels: "Manage models…",
  searchModels: "Search models",
  noMatch: "No match",
  noModels: "No models yet.",
  addProvider: "Add a model provider",
  perMillion: (summary: string) => `Per million tokens: ${summary}`,
  summary: (input: string, output: string, rules: number) => `${input} in · ${output} out${rules ? ` · ${rules} time-based price${rules > 1 ? "s" : ""}` : ""}`,
  defaultEffort: "Default",
  serviceDefault: "service default",
};

const ZH: typeof EN = {
  model: "模型",
  noModel: "没有模型",
  modelMissing: (name) => `${name}（不在了）`,
  modelMissingHint: "这个会话用的模型已经不在保存的模型里，它的请求会失败。请换一个模型。",
  default: "默认",
  retry: "重试",
  effort: "思考力度",
  none: "无",
  loading: "正在加载",
  manageModels: "管理模型…",
  searchModels: "搜索模型",
  noMatch: "没有匹配的",
  noModels: "还没有模型。",
  addProvider: "添加模型服务商",
  perMillion: (summary) => `每百万 token：${summary}`,
  summary: (input, output, rules) => `输入 ${input} · 输出 ${output}${rules ? ` · ${rules} 条按时间的价格` : ""}`,
  defaultEffort: "默认",
  serviceDefault: "服务商默认",
};

const msg = (loc: string) => (loc === "zh" ? ZH : EN);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const SYMBOL: Record<ModelPrice["currency"], string> = { USD: "$", CNY: "¥" };

/** 名字按查询排：开头就对上的在前，其次是包含的，再次是按顺序含有这些字母的 */
export function rankModels<T extends { name: string }>(list: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return list;
  const score = (n: string) => {
    const s = n.toLowerCase();
    if (s.startsWith(q)) return 0;
    if (s.includes(q)) return 1;
    let i = 0;
    for (const ch of s) if (ch === q[i]) i++;
    return i === q.length ? 2 : -1;
  };
  return list
    .map((item, i) => ({ item, i, sc: score(item.name) }))
    .filter((x) => x.sc >= 0)
    .sort((a, b) => a.sc - b.sc || a.i - b.i)
    .map((x) => x.item);
}

/** 选择器里的短写：例如 "$3 / $15"，有按时间的单价时加个 "+" */
export function pickerPrice(p: ModelPrice | undefined): string {
  if (!p) return "";
  const s = SYMBOL[p.currency];
  return `${s}${p.input} / ${s}${p.output}${p.rules?.length ? "+" : ""}`;
}

/** 一句话：例如 "$3 in · $15 out · 1 time-based price"；没有单价时空的 */
export function pickerPriceSummary(p: ModelPrice | undefined, loc = "en"): string {
  if (!p) return "";
  const s = SYMBOL[p.currency];
  return msg(loc).summary(`${s}${p.input}`, `${s}${p.output}`, p.rules?.length ?? 0);
}

/** 一行模型：分组（服务）、名字 */
interface Row {
  group: string;
  name: string;
  current?: boolean;
  efforts?: string[];
  effort?: string;
  defaultEffort?: string;
}

type Attrs = { className?: string; text?: string; title?: string; disabled?: boolean };
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs, ...children: (Node | string | undefined | false)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs?.className) el.className = attrs.className;
  if (attrs?.text !== undefined) el.textContent = attrs.text;
  if (attrs?.title !== undefined) el.title = attrs.title;
  if (attrs?.disabled && "disabled" in el) (el as HTMLButtonElement).disabled = true;
  for (const c of children) if (c) el.append(typeof c === "string" ? document.createTextNode(c) : c);
  return el;
}

/**
 * 每个会话上回取到的（ctxKey → options）。界面换会话、换页时会重新画这个按钮：先用上回的，取到了再更新，
 * 不每次都先变成省略号、把旁边的按钮挤来挤去
 */
const known = new Map<string, ModelOptions>();
const MAX_KNOWN = 200;
/** 按钮上写过什么（ctxKey → 字），存在浏览器里：重启以后打开以前的会话，一开始就是它自己的模型 */
const LABELS_KEY = "jade.modelLabels";
const labels = new Map<string, string>(
  (() => {
    try {
      const v: unknown = JSON.parse(localStorage.getItem(LABELS_KEY) ?? "[]");
      return Array.isArray(v) ? v.filter((x): x is [string, string] => Array.isArray(x) && typeof x[0] === "string" && typeof x[1] === "string") : [];
    } catch {
      return [];
    }
  })(),
);
const remember = (key: string, label: string) => {
  if (labels.get(key) === label) return;
  labels.delete(key);
  labels.set(key, label);
  if (labels.size > MAX_KNOWN) labels.delete(labels.keys().next().value!);
  try {
    localStorage.setItem(LABELS_KEY, JSON.stringify([...labels]));
  } catch {
    // 存不了：这次开着就行
  }
};
/** 从没见过的会话：先留着按钮上原来的字，等它打开；这么久还没有才写省略号 */
const HOLD_MS = 5000;
/** 按钮上最后的字：重新画按钮时接着用 */
let lastLabel = "";
/** 会话还没打开完时隔这么久再问，每次加倍，最多隔 RETRY_MAX_MS（插件清单变了在等用户回答时会很久） */
const RETRY_MS = 50;
const RETRY_MAX_MS = 2400;

export function renderModelPicker(root: HTMLElement, ctx: WebContext): () => void {
  const t = () => msg(ctx.locale);
  root.classList.add("model-picker");
  const button = h("button", { className: "menu-button" });
  root.append(button);

  let options: ModelOptions | undefined;
  /** options 是哪个工作区、会话的（ctxKey）：换了会话还没取回来时不拿旧的当真 */
  let optionsFor: string | undefined;
  let failed: string | undefined;
  let prices = new Map<string, ModelPrice>();
  let pane: "root" | "model" | "effort" = "root";
  let query = "";
  let hi = 0;
  /** 正在换的那一行（"分组\0名字"，或 "effort\0力度"） */
  let pending: string | undefined;
  let showLoading = false;
  let loadingTimer: ReturnType<typeof setTimeout> | undefined;
  let prefetchTimer: ReturnType<typeof setTimeout> | undefined;
  let seq = 0;
  let disposed = false;
  /** 打开着时：面板元素和收起它的函数 */
  let pop: { el: HTMLElement; close: () => void } | undefined;
  let search: HTMLInputElement | undefined;
  let itemButtons: HTMLButtonElement[] = [];

  const rows = (): Row[] => (options?.groups ?? []).flatMap((g) => g.models.map((x) => ({ group: g.name, ...x })));
  const current = () => rows().find((r) => r.current);
  const key = (r: Row) => `${r.group}\u0000${r.name}`;
  const effortOf = (r: Row | undefined) => (r?.efforts ? (r.effort ?? r.defaultEffort ?? t().default) : undefined);
  const shown = () => {
    const all = rows();
    const list = rankModels(all, all.length > 4 ? query : "");
    // 分组的顺序照原来的，组里按排好的
    const groups: { name: string; rows: Row[] }[] = [];
    for (const r of all) if (!groups.some((g) => g.name === r.group)) groups.push({ name: r.group, rows: [] });
    for (const r of list) groups.find((g) => g.name === r.group)!.rows.push(r);
    return groups.filter((g) => g.rows.length > 0);
  };
  const flat = () => shown().flatMap((g) => g.rows);

  const ctxKey = () => `${ctx.cwd ?? ""}\u0000${ctx.session ?? ""}`;
  /** options 是现在这个会话的 */
  const fresh = () => options !== undefined && optionsFor === ctxKey();

  let guessing = false;
  /** 会话还没打开完，过一会儿再问 */
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryMs = RETRY_MS;
  /** 现在画着的（和要画的一样时不动它） */
  let drawn = "";
  let drawnText = "";
  /** 在哪个会话（ctxKey）里换了模型：新会话的默认也跟着变成了它 */
  let chose: string | undefined;
  let guessTimer: ReturnType<typeof setTimeout> | undefined;
  /** 刚画出来、换了会话：上回取到过的马上用上 */
  const recall = () => {
    const was = known.get(ctxKey());
    // 没取到过的：上一个会话的不留着，打开列表时不当成这个会话的
    options = was;
    optionsFor = was && ctxKey();
    clearTimeout(guessTimer);
    retryMs = RETRY_MS;
    guessing = !was;
    if (guessing)
      guessTimer = setTimeout(() => {
        guessing = false;
        drawButton();
      }, HOLD_MS);
  };

  /** 按钮上：模型名，有思考力度时加上。还没取到这个会话的时写它上回的；从没见过的先不动，等久了显示省略号，不说"没有模型" */
  const label = () => {
    if (!fresh() && !failed) return labels.get(ctxKey()) ?? ((guessing && lastLabel) || "…");
    const cur = options?.current;
    if (!cur) return options?.missing ? t().modelMissing(options.missing) : t().noModel;
    const e = effortOf(current());
    return e ? `${cur} · ${e}` : cur;
  };

  const drawButton = () => {
    const missing = fresh() && !options?.current && !!options?.missing;
    const text = label();
    if (text !== "…") lastLabel = text;
    if (fresh() && options?.current) remember(ctxKey(), text);
    const next = JSON.stringify([text, missing, !!pending, ctx.locale]);
    if (next === drawn) return;
    // 换了名字：淡入，不硬切。第一次画的不用
    const fade = drawn !== "" && text !== drawnText && !matchMedia("(prefers-reduced-motion: reduce)").matches;
    drawn = next;
    drawnText = text;
    button.title = missing ? t().modelMissingHint : t().model;
    const name = h("span", { className: missing ? "label t-warn" : "label", text });
    if (fade) name.animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: 140, easing: "ease-out" });
    button.replaceChildren(name, pending ? ctx.icon("busy", { size: 13, spin: true }) : ctx.icon("menu", { size: 13 }));
  };

  /** 当前的会话：有会话时 options、choose 都带上它 */
  const sessionArgs = () => (ctx.session ? [ctx.session] : []);

  const load = () => {
    clearTimeout(prefetchTimer);
    clearTimeout(retryTimer);
    const mine = ++seq;
    failed = undefined;
    clearTimeout(loadingTimer);
    // 只在等了 150 ms 还没有结果时显示"正在加载"，本地很快返回时不闪一下
    if (!options) {
      loadingTimer = setTimeout(() => {
        if (!options && !failed && !disposed) {
          showLoading = true;
          drawPop();
        }
      }, 150);
    }
    const session = sessionArgs();
    const forKey = ctxKey();
    ctx
      .call<ModelOptions>("models@1", "options", session)
      .then((res) => {
        if (disposed || mine !== seq) return;
        options = res;
        optionsFor = forKey;
        // 刚在这个会话里换的，也是新会话的默认
        if (chose === forKey && res.current) remember(`${ctx.cwd ?? ""}\u0000`, label());
        chose = undefined;
        known.delete(forKey);
        known.set(forKey, res);
        if (known.size > MAX_KNOWN) known.delete(known.keys().next().value!);
      })
      .catch((e: unknown) => {
        if (disposed || mine !== seq) return;
        // 会话还没在 jade 里打开完：不拿新会话的默认顶替（多半不是它的模型），打开了再问
        if (session.length && /no open session/.test(errText(e))) {
          clearTimeout(retryTimer);
          retryTimer = setTimeout(load, retryMs);
          retryMs = Math.min(RETRY_MAX_MS, retryMs * 2);
          return;
        }
        options = undefined;
        failed = errText(e);
      })
      .finally(() => {
        if (disposed || mine !== seq) return;
        clearTimeout(loadingTimer);
        // 还没取到、也没出错：会话还没打开完，过一会儿再问
        showLoading = !options && !failed;
        draw();
      });
    ctx
      .call<ModelService[]>("models@1", "services")
      .then((list) => {
        if (disposed || mine !== seq) return;
        prices = new Map(list.flatMap((s) => s.models.flatMap((x) => (x.price ? [[`${s.label}\u0000${x.name}`, x.price] as const] : []))));
        drawPop();
      })
      .catch(() => {});
  };

  /** 新会话的默认（或者它的思考力度）可能变了：各个工作区记着的作废 */
  const forgetDefaults = () => {
    for (const m of [known, labels]) for (const k of [...m.keys()]) if (k.endsWith("\u0000")) m.delete(k);
  };
  const choose = async (r: Row) => {
    // 列出来的还是上一个会话的：r.current 不作数，等这个会话的取回来
    if (pending || !fresh()) return;
    if (r.current) return pop?.close();
    pending = key(r);
    const forKey = ctxKey();
    draw();
    try {
      await ctx.call("models@1", "choose", [r.group, r.name, ...sessionArgs()]);
      forgetDefaults();
      chose = forKey;
      pending = undefined;
      if (disposed) return;
      pop?.close();
    } catch (e) {
      pending = undefined;
      if (disposed) return;
      ctx.toast(errText(e), "error");
    }
    load();
  };
  const chooseEffort = async (effort: string | undefined) => {
    const r = current();
    if (!r || pending || !fresh()) return;
    if ((r.effort ?? undefined) === effort) return pop?.close();
    pending = `effort\u0000${effort ?? ""}`;
    draw();
    try {
      await ctx.call("models@1", "setEffort", effort === undefined ? [r.group, r.name] : [r.group, r.name, effort]);
      forgetDefaults();
      pending = undefined;
      if (disposed) return;
      pop?.close();
    } catch (e) {
      pending = undefined;
      if (disposed) return;
      ctx.toast(errText(e), "error");
    }
    load();
  };

  const manage = () => {
    pop?.close();
    ctx.openPage("models");
  };

  const check = (on: boolean, busy: boolean) => h("span", { className: "check" }, busy ? ctx.icon("busy", { spin: true }) : on ? ctx.icon("done") : undefined);
  const loadingNote = () => h("div", { className: "menu-note t-dim" }, ctx.icon("busy", { spin: true }), ` ${t().loading}`);
  const setHi = (i: number) => {
    hi = i;
    itemButtons.forEach((b, j) => b.classList.toggle("hi", j === hi && rows().length > 4));
  };
  const drill = (to: "model" | "effort") => {
    query = "";
    hi = 0;
    pane = to;
    drawPop();
    if (to === "model") queueMicrotask(() => search?.focus());
  };

  /** 模型那一层的列表（搜索框不重画，打字时不丢焦点） */
  const drawList = (scroll: HTMLElement) => {
    scroll.replaceChildren();
    itemButtons = [];
    if (!options && !failed && showLoading) scroll.append(loadingNote());
    const groups = shown();
    const list = groups.flatMap((g) => g.rows);
    if (options && !list.length) {
      const note = h("div", { className: "menu-note t-dim" });
      if (query) note.append(t().noMatch);
      else {
        const add = h("button", { className: "link", text: t().addProvider });
        add.onclick = manage;
        note.append(`${t().noModels} `, add);
      }
      scroll.append(note);
    }
    if (hi < 0 || hi >= list.length) hi = 0;
    const total = rows().length;
    for (const g of groups) {
      scroll.append(h("div", { className: "menu-group sticky", text: g.name }));
      for (const r of g.rows) {
        const i = itemButtons.length;
        const price = prices.get(key(r));
        const b = h(
          "button",
          { className: `menu-item ${r.current ? "on" : ""} ${i === hi && total > 4 ? "hi" : ""}`, disabled: !!pending && pending !== key(r) },
          check(!!r.current, pending === key(r)),
          h("span", { className: "menu-text", text: r.name }),
          effortOf(r) && r.effort ? h("span", { className: "hint", text: r.effort }) : undefined,
          price ? h("span", { className: "hint price-hint", text: pickerPrice(price), title: t().perMillion(pickerPriceSummary(price, ctx.locale)) }) : undefined,
        );
        b.onmouseenter = () => setHi(i);
        b.onclick = () => void choose(r);
        itemButtons.push(b);
        scroll.append(b);
      }
    }
  };

  const drawPop = () => {
    if (!pop) return;
    const el = pop.el;
    const focused = search !== undefined && document.activeElement === search;
    el.replaceChildren();
    search = undefined;
    itemButtons = [];
    const list = h("div", { className: "menu-list picker" });
    el.append(list);
    if (failed) {
      const retry = h("button", { className: "link", text: t().retry });
      retry.onclick = load;
      list.append(h("div", { className: "menu-note t-error" }, `${failed} `, retry));
    }
    const cur = current();
    if (pane === "root") {
      const model = h("button", { className: "menu-item drill" }, h("span", { className: "menu-key", text: t().model }), options?.current || !options?.missing
          ? h("span", { className: "menu-value", text: options?.current ?? t().none })
          : h("span", { className: "menu-value t-warn", text: t().modelMissing(options.missing), title: t().modelMissingHint }), ctx.icon("collapsed", { size: 14 }));
      model.onclick = () => drill("model");
      list.append(model);
      if (cur?.efforts) {
        const effort = h("button", { className: "menu-item drill" }, h("span", { className: "menu-key", text: t().effort }), h("span", { className: "menu-value", text: effortOf(cur) ?? "" }), ctx.icon("collapsed", { size: 14 }));
        effort.onclick = () => drill("effort");
        list.append(effort);
      }
      if (!options && !failed && showLoading) list.append(loadingNote());
      const m = h("button", { className: "menu-item" }, h("span", { className: "check" }, ctx.icon("settings")), h("span", { text: t().manageModels }));
      m.onclick = manage;
      list.append(h("div", { className: "menu-sep" }), m);
    } else if (pane === "model") {
      if (options?.current) {
        const back = h("button", { className: "menu-item back" }, ctx.icon("left", { size: 14 }), " ", h("span", { text: t().model }));
        back.onclick = () => {
          pane = "root";
          drawPop();
        };
        list.append(back);
      }
      const scroll = h("div", { className: "menu-scroll" });
      if (rows().length > 4) {
        const input = h("input");
        input.value = query;
        input.placeholder = t().searchModels;
        input.oninput = () => {
          query = input.value;
          hi = 0;
          drawList(scroll);
        };
        input.onkeydown = (e) => {
          const all = flat();
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (all.length) setHi((hi + (e.key === "ArrowDown" ? 1 : all.length - 1)) % all.length);
          } else if (e.key === "Enter" || (e.key === "Tab" && !e.shiftKey && all.length)) {
            e.preventDefault();
            const r = all[hi];
            if (r) void choose(r);
          }
        };
        search = input;
        list.append(h("div", { className: "menu-search" }, ctx.icon("search", { size: 14 }), input));
      }
      list.append(scroll);
      drawList(scroll);
      if (focused) search?.focus();
    } else {
      const back = h("button", { className: "menu-item back" }, ctx.icon("left", { size: 14 }), " ", h("span", { text: t().effort }));
      back.onclick = () => {
        pane = "root";
        drawPop();
      };
      list.append(back);
      for (const e of cur?.efforts ?? []) {
        const b = h("button", { className: `menu-item ${cur?.effort === e ? "on" : ""}`, disabled: !!pending }, check(cur?.effort === e, pending === `effort\u0000${e}`), h("span", { text: e }));
        b.onclick = () => void chooseEffort(e);
        list.append(b);
      }
      const d = h(
        "button",
        { className: `menu-item ${cur?.effort === undefined ? "on" : ""}`, disabled: !!pending },
        check(cur?.effort === undefined, pending === "effort\u0000"),
        h("span", { className: "menu-text", text: t().defaultEffort }),
        h("span", { className: "hint", text: cur?.defaultEffort ?? t().serviceDefault }),
      );
      d.onclick = () => void chooseEffort(undefined);
      list.append(d);
    }
  };

  const draw = () => {
    drawButton();
    drawPop();
  };

  // 悬停、聚焦按钮时预取，第一次打开时不先显示"正在加载"再跳高度
  const prefetch = () => {
    if (!options) load();
  };
  button.addEventListener("pointerenter", prefetch);
  button.addEventListener("focus", prefetch);
  button.onclick = () => {
    if (pop) return pop.close();
    pane = options?.current ? "root" : "model";
    query = "";
    hi = 0;
    ctx.menu(
      root,
      (el, c) => {
        pop = { el, close: c };
        drawPop();
      },
      {
        align: "right",
        up: true,
        onEscape: () => {
          if (pane === "root") return false;
          pane = "root";
          drawPop();
          return true;
        },
        onClose: () => {
          pop = undefined;
          search = undefined;
          itemButtons = [];
        },
      },
    );
    load();
    if (!options?.current) queueMicrotask(() => search?.focus());
  };

  recall();
  drawButton();
  // 换了工作区、会话：马上重新取（按钮先用上回的）；语言变了、工作区的 jade 重启了：稍等一下合在一起取。
  // 模型换了（别处换的、/model、一轮结束时）由 models@1 的事件告诉
  let lastKey = ctxKey();
  const offCtx = ctx.subscribe(() => {
    clearTimeout(prefetchTimer);
    if (ctxKey() !== lastKey) {
      lastKey = ctxKey();
      recall();
      draw();
      load();
      return;
    }
    drawButton();
    // 会话刚打开完：马上问，不用等
    prefetchTimer = setTimeout(load, fresh() ? 150 : 0);
  });
  const offEvents = ctx.on("models@1", () => load());
  load();

  return () => {
    disposed = true;
    clearTimeout(loadingTimer);
    clearTimeout(prefetchTimer);
    clearTimeout(guessTimer);
    clearTimeout(retryTimer);
    offCtx();
    offEvents();
    pop?.close();
  };
}
