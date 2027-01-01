// 一个会话的对话：Item 一项一项画出来（desktop.md 4.2），最后是正在流式输出的文字。
// 连着的工具调用、思考、插件事件收成一组（steps.ts）：一行摘要，点开一行一步，不带框；正在跑时摘要下面是当前那一步。
// 要人看的工具项不收进组（等审批、有 diff），但也不画框：和正文一样是一行，点开看块（4.3）。只有一轮改了的文件是卡片。

import type { WebMessageInfo } from "@uncarved/jade-api/web";
import { createContext, createEffect, createMemo, createSignal, For, Index, type JSX, Match, on, onCleanup, onMount, Show, Switch, untrack, useContext } from "solid-js";
import { createStore } from "solid-js/store";
import type { App } from "../app.ts";
import { intlLocale, locale, messages } from "../i18n.ts";
import { hostLine } from "../host-text.ts";
import { runTime } from "../format.ts";
import { mathVersion, newStreamed, onCodeAction, renderMarkdown, streamMarkdown } from "../markdown.ts";
import { fileExists, linkPath, type PanelHost } from "../panel.ts";
import { Pacer } from "../pace.ts";
import { patchNodes } from "../patch.ts";
import { isWebKit, reducedMotion, visible } from "../prefs.ts";
import { type CardBlock, type Item, liveOf } from "../protocol.ts";
import { resolveText, slots } from "../slots.ts";
import { answersOf, doing, nextBatch, reuse, sameSegment, type Segment, segments, summary, userMessages } from "../steps.ts";
import type { SessionState } from "../store.ts";
import { splitFiles } from "../uploads.ts";
import { Blocks, Files } from "./Blocks.tsx";
import { I } from "./icons.tsx";
import { Pulse } from "./Pulse.tsx";
import { createWebContext, SlotIcon } from "./Slots.tsx";
import { Txt } from "./Txt.tsx";

type Of<K extends Item["kind"]> = Extract<Item, { kind: K }>;
const kind = <K extends Item["kind"]>(i: Item, k: K): Of<K> | false => (i.kind === k ? (i as Of<K>) : false);

const m = messages(
  {
    loading: "Loading…",
    showEarlier: "Show earlier messages",
    loadingConversation: "Loading the conversation",
    yourMessages: "Your messages",
    thinking: "Thinking",
    systemPrompt: "System prompt",
    systemPromptChanged: "System prompt changed",
    sections: (n: number) => `${n} sections`,
    chars: (n: string) => `${n} chars`,
    untrusted: "untrusted",
    volatile: "volatile",
    openSubagent: "Open the sub-agent's conversation",
    subagent: "Sub-agent",
    turnFailed: "The turn failed.",
    interrupted: "Interrupted",
    interruptedIn: (t: string) => `Interrupted after ${t}`,
    completedIn: (t: string) => `Completed in ${t}`,
    changedFiles: (n: number) => `Changed ${n} file${n === 1 ? "" : "s"}`,
    more: (n: number) => `${n} more`,
    untracked: "This turn also ran shell commands; what they changed is not listed.",
    answers: "Questions and answers",
    skipped: "Skipped",
    written: (n: string) => `${n} chars written`,
  },
  {
    loading: "正在加载…",
    showEarlier: "显示更早的消息",
    loadingConversation: "正在加载对话",
    yourMessages: "你发的消息",
    thinking: "思考",
    systemPrompt: "系统提示词",
    systemPromptChanged: "系统提示词有变",
    sections: (n) => `${n} 段`,
    chars: (n) => `${n} 字符`,
    untrusted: "不受信任",
    volatile: "易变",
    openSubagent: "打开子 Agent 的对话",
    subagent: "子 Agent",
    turnFailed: "这一轮失败了。",
    interrupted: "已中断",
    interruptedIn: (t) => `已中断，用时 ${t}`,
    completedIn: (t) => `已完成，用时 ${t}`,
    changedFiles: (n) => `改了 ${n} 个文件`,
    more: (n) => `还有 ${n} 个`,
    untracked: "这一轮还跑了 shell 命令，它们改的文件没有列出。",
    answers: "问题与回答",
    skipped: "已跳过",
    written: (n) => `已写 ${n} 字符`,
  },
);

/** 往下滚到离底部这么近算回到"在看最新的"：新内容到了又跟着滚 */
const STICK_PX = 80;

/**
 * 用户点开、收起了哪些项（按项的 id）和组（按组的 key）。放在对话这一层：一步成了一组、组跑完了，画它们的组件会重新画，
 * 点开的状态不跟着丢。点开什么就是在看它：不再跟着新内容往下滚
 */
const Opened = createContext<{ get: (id: string) => boolean | undefined; set: (id: string, open: boolean) => void }>({ get: () => undefined, set: () => {} });

/** 每个会话点开、收起了什么，离开时看到哪（stick：在底部跟着最新的）。放在组件外面：换会话、去别的页再回来都还在 */
const [openedIn, setOpenedIn] = createStore<Record<string, Record<string, boolean>>>({});
const places = new Map<string, { top: number; stick: boolean }>();

/** 换到很长的会话：先画最后一批（steps.ts 的 nextBatch），画出来以后再一批一批往上补，不等几百条全排好版 */
/** 两批之间让出来的时间：这期间画面、按键照常 */
const FILL_MS = 30;
/** 侧栏滑完后一次放回这么多段 */
const RELEASE = 4;

/** 空闲时做；没有 requestIdleCallback 的浏览器（Safari）过一会儿就做。返回取消 */
const whenIdle = (fn: () => void): (() => void) => {
  if (typeof requestIdleCallback === "function") {
    const id = requestIdleCallback(fn);
    return () => cancelIdleCallback(id);
  }
  const id = setTimeout(fn, FILL_MS);
  return () => clearTimeout(id);
};

/** 这一项点开了没有：用户点过就照用户的，否则 fallback */
function useOpen(id: () => string, fallback: () => boolean = () => false) {
  const o = useContext(Opened);
  return [() => o.get(id()) ?? fallback(), (open: boolean) => o.set(id(), open)] as const;
}

/** 流式输出又画了一些：在底部时跟着滚。now：不等下一帧，马上滚 */
const Follow = createContext<(now?: boolean) => void>(() => {});

export function Conversation(props: { app: App; s: SessionState; files?: Pick<PanelHost, "listDir"> | undefined; sliding?: boolean }) {
  let box!: HTMLDivElement;
  let stick = true;
  let lastTop = 0;
  // 往上滚一点就不再跟着滚：以前要离底部 80 px 以上才算，流式输出（思考）时每来一段都把往上滚的一小步拉回底部，
  // 触摸板、平滑滚动一步只有几十 px，就一直跳。到底了、或者往下滚回离底部 80 px 以内时再跟着
  const onScroll = () => {
    const dist = box.scrollHeight - box.scrollTop - box.clientHeight;
    if (dist <= 2) stick = true;
    else if (box.scrollTop < lastTop) stick = false;
    else if (box.scrollTop > lastTop && dist < STICK_PX) stick = true;
    lastTop = box.scrollTop;
    track();
  };
  // 滚轮往上一动就停：平滑滚动的第一个 scroll 事件之前也许已经来了一段输出
  const onWheel = (e: WheelEvent) => {
    if (e.deltaY < 0) stick = false;
  };
  const toBottom = () => {
    if (stick) {
      box.scrollTop = box.scrollHeight;
      lastTop = box.scrollTop;
    }
  };
  // 新内容来了：到下一帧画之前滚一次。一帧里来几段也只量一次高度（量高度要把刚改的重新排版）
  let frame = 0;
  const follow = (now?: boolean) => {
    if (now) return toBottom();
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      toBottom();
    });
  };
  onCleanup(() => cancelAnimationFrame(frame));
  // 离开一个会话时记下看到哪，回来时放回去。刚打开的（还在取第一页）从底部看起
  const leave = (id: string) => void places.set(id, { top: lastTop, stick });
  const arrive = () => {
    const was = props.s.loading ? undefined : places.get(props.s.id);
    stick = was?.stick ?? true;
    if (stick) return toBottom();
    box.scrollTop = was!.top;
    lastTop = box.scrollTop;
  };
  onMount(arrive);
  onCleanup(() => leave(shownId));
  let shownId = props.s.id;
  // 下面换了更高的东西（ask_user 的问题代替了输入框、输入框长高）：看着最新的时候仍然贴着底
  onMount(() => {
    const ro = new ResizeObserver(toBottom);
    ro.observe(box);
    onCleanup(() => ro.disconnect());
  });
  // 离得远的段标上 far：侧栏、右栏滑动时它们不排版、不画（加上 still，见 styles.css），对话很长时少掉帧
  // WebKit（Linux、macOS 的桌面版，Safari）除外：那里 content-visibility 开、关各要卡一下，对话越长越久（几百段时半秒），比照常排版慢得多
  onMount(() => {
    if (typeof IntersectionObserver === "undefined" || isWebKit(navigator.userAgent)) return;
    const io = new IntersectionObserver(
      (es) => {
        for (const e of es) e.target.classList.toggle("far", !e.isIntersecting);
      },
      { root: box, rootMargin: "1000px 0px" },
    );
    const column = box.firstElementChild!;
    for (const el of column.children) io.observe(el);
    const mo = new MutationObserver((rs) => {
      for (const r of rs) {
        for (const n of r.removedNodes) if (n instanceof Element) io.unobserve(n);
        for (const n of r.addedNodes) if (n instanceof Element && n.parentNode === column) io.observe(n);
      }
    });
    mo.observe(column, { childList: true });
    onCleanup(() => (io.disconnect(), mo.disconnect()));
  });
  // 滑完了趁空闲一次放回几段：几百段一起放回来，那一帧要一百多毫秒（慢的机器上三四百）
  createEffect(
    on(
      () => props.sliding,
      (sliding) => {
        const column = box.firstElementChild!;
        if (sliding) {
          for (const el of column.querySelectorAll(":scope > .far")) el.classList.add("still");
          return;
        }
        const held = [...column.querySelectorAll(":scope > .still")];
        let cancel: (() => void) | undefined;
        const release = () => {
          for (const el of held.splice(-RELEASE)) el.classList.remove("still");
          // 宽变了，放回来的段高度和记着的不一样
          toBottom();
          cancel = held.length ? whenIdle(release) : undefined;
        };
        if (held.length) cancel = whenIdle(release);
        onCleanup(() => cancel?.());
      },
      { defer: true },
    ),
  );
  // 新的项、流式输出开始和结束、进度：在底部时跟着滚；流式输出的文字画上去时由 StreamingMarkdown 叫
  // 看最后一项的 id 而不是项数：到了 MAX_ITEMS 之后来一项丢一项，项数不变
  createEffect(on(() => [props.s.items.at(-1)?.id, props.s.live.length, props.s.sending?.item.id, Object.keys(props.s.progress).length, props.s.id], () => follow()));
  createEffect(
    on(
      () => props.s.id,
      (id) => {
        leave(shownId);
        shownId = id;
        arrive();
      },
      { defer: true },
    ),
  );

  const open = {
    // 正在生成的换成了正式的：id 变了，点开的状态照旧
    get: (id: string) => openedIn[props.s.id]?.[props.s.keys[id] ?? id],
    set: (id: string, v: boolean) => {
      if (v) stick = false;
      // 对象并进去，只叫醒看着这一项的
      setOpenedIn(props.s.id, { [props.s.keys[id] ?? id]: v });
    },
  };

  // 段按 key 画（字符串）：组往后加步、项更新时组件留着，展开的状态不丢
  // 没变的段用回上次的对象：一步的状态变了，只有它那一段重算
  // 正在生成的回复接在后面，和正式的项一样分段；每一段的字变多时这里不重算（segments 不看字）
  // 发出去了还没回话的那条也是
  const all = createMemo(() => (props.s.live.length || props.s.sending ? [...props.s.items, ...(props.s.sending ? [props.s.sending.item] : []), ...props.s.live] : props.s.items));
  const segs = createMemo<Segment[]>((prev) => reuse(prev, segments(all(), !!props.s.busy, (i) => props.s.keys[i.id] ?? i.id), (g) => g.key, sameSegment), []);
  // 画的时候 key 带上会话：两个会话里的项可能同名（a9），换会话时不能接着用上一个的组件（会演收起的动画）。
  // 正在发的那条编号不重：从空白页到它的会话是同一个组件
  const drawn = createMemo(() => new Map(segs().map((g) => [g.key.startsWith("sending:") ? g.key : `${props.s.id} ${g.key}`, g])));

  /** 现在画最后几段。上回停在中间的要放回原处，一次画全 */
  const [fill, setFill] = createSignal<{ id: string; n: number }>({ id: "", n: 0 });
  // 第一批只在换会话、第一页到了时算一次（on 里面不跟踪）：跟着正在生成的字重算的话，每来一段都重新计时，上面的一直补不上，画了的还会变少
  const first = createMemo(on([() => props.s.id, () => props.s.loading, () => segs().length === 0], ([id]) => ((places.get(id)?.stick ?? true) ? nextBatch(segs(), 0) : Infinity)));
  const filled = () => (fill().id === props.s.id ? fill().n : first());
  const keys = createMemo(() => {
    const k = [...drawn().keys()];
    return k.length > filled() ? k.slice(-filled()) : k;
  });
  const partial = () => keys().length < drawn().size;
  createEffect(
    on([() => props.s.id, partial, filled, () => props.s.loading], ([id, part, n, loading]) => {
      if (!part) {
        // 都画出来了：以后来的新项不再从上面去掉
        if (n !== Infinity && !loading) setFill({ id, n: Infinity });
        return;
      }
      const timer = setTimeout(() => {
        const height = box.scrollHeight;
        const top = box.scrollTop;
        // 同 earlier：位置自己补
        box.style.overflowAnchor = "none";
        setFill({ id, n: nextBatch(segs(), n) });
        if (stick) toBottom();
        else {
          box.scrollTop = top + box.scrollHeight - height;
          lastTop = box.scrollTop;
        }
        box.style.overflowAnchor = "";
      }, FILL_MS);
      onCleanup(() => clearTimeout(timer));
    }),
  );

  // ---------- 右边的"我发过的"：一条一道横线，指上去展开成列表，点了滚回那条 ----------
  const mine = createMemo<{ id: string; text: string }[]>((prev) => reuse(prev, userMessages(props.s.items), (x) => x.id, (x, y) => x.text === y.text), []);
  /** 现在看到的是哪一条之后的内容：顶上往下 1/3 处之前最后一条 */
  const [at, setAt] = createSignal<string>();
  const track = () => {
    // 只有一条时右边没有刻度，不用找
    if (mine().length <= 1) return;
    const line = box.getBoundingClientRect().top + box.clientHeight / 3;
    let here: string | undefined;
    // 从最后一条往前找：流式输出时贴着底，每帧都要找一次，多半第一个就是
    const msgs = box.querySelectorAll<HTMLElement>(".msg.user[data-id]");
    for (let i = msgs.length - 1; i >= 0 && here === undefined; i--) {
      if (msgs[i]!.getBoundingClientRect().top <= line) here = msgs[i]!.dataset.id;
    }
    setAt(here);
  };
  createEffect(on(() => [mine().length, props.s.id], () => queueMicrotask(track)));
  const jump = (id: string) => {
    setFill({ id: props.s.id, n: Infinity });
    const el = box.querySelector<HTMLElement>(`.msg.user[data-id="${CSS.escape(id)}"]`);
    if (!el) return;
    stick = false;
    box.scrollTo({ top: box.scrollTop + el.getBoundingClientRect().top - box.getBoundingClientRect().top - 16, behavior: "smooth" });
  };

  // 代码块的复制、换行开关（markdown.ts 画的按钮）；文件链接在右栏预览，带行号的跳到那一行
  const onClick = (e: MouseEvent) => {
    if (onCodeAction(e)) return;
    const link = (e.target as Element).closest?.<HTMLElement>("a.file-link.ok[data-path]");
    if (!link) return;
    e.preventDefault();
    const line = Number(link.dataset.line);
    props.app.openFileAt(props.s.ws, link.dataset.path!, line >= 1 ? line : undefined);
  };

  // 文件链接先看文件在不在：在会话的工作区里、有这个文件的才是链接（加 ok），别的换回原来的字。
  // 新画出来的（流式输出、展开、往上翻）都看一遍；没有 Tauri 一侧（测试）时都当成有
  onMount(() => {
    const LINK = "a.file-link:not([data-checked])";
    const check = (root: Element) => {
      const cwd = props.app.state.workspaces[props.s.ws]?.cwd;
      if (!cwd) return;
      for (const a of [...(root.matches(LINK) ? [root as HTMLElement] : []), ...root.querySelectorAll<HTMLElement>(LINK)]) {
        a.dataset.checked = "";
        const rel = linkPath(cwd, a.dataset.path!);
        // 换回原来的字：完整的路径留在提示里（链接的字只是文件名时，看得出指的是哪个）
        const drop = () => {
          if (!a.isConnected) return;
          const span = document.createElement("span");
          span.title = a.title;
          span.append(...a.childNodes);
          a.replaceWith(span);
        };
        if (!rel) drop();
        else if (!props.files) a.classList.add("ok");
        else void fileExists(props.files, cwd, rel).then((ok) => (ok ? a.classList.add("ok") : drop()));
      }
    };
    // 只看新加的：流式输出时每来一段都有改动，不能每次把整个对话找一遍
    const mo = new MutationObserver((records) => {
      for (const r of records) for (const n of r.addedNodes) if (n instanceof Element && n.isConnected) check(n);
    });
    mo.observe(box, { childList: true, subtree: true });
    check(box);
    onCleanup(() => mo.disconnect());
  });

  // 这一轮跑了多久：在跑时每秒走一下
  const [now, setNow] = createSignal(Date.now());
  createEffect(() => {
    if (!props.s.busy || !visible()) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    onCleanup(() => clearInterval(timer));
  });

  const [loading, setLoading] = createSignal(false);
  const earlier = async () => {
    setLoading(true);
    const { id } = props.s;
    const height = box.scrollHeight;
    // 位置由下面补：浏览器自己的滚动锚定再补一次就跳过头了
    box.style.overflowAnchor = "none";
    try {
      await props.app.loadItems(id, true);
      // 留在原来看的位置；等的时候换了会话的，不动那个会话的
      if (props.s.id === id) box.scrollTop += box.scrollHeight - height;
    } finally {
      box.style.overflowAnchor = "";
      setLoading(false);
    }
  };

  return (
    <Opened.Provider value={open}>
      <Follow.Provider value={follow}>
        <div class="conv-wrap">
          <div class="conversation" ref={box} onScroll={onScroll} onWheel={onWheel} onClick={onClick}>
            <div class="column">
              <Show when={props.s.more && !partial()}>
                <button class="earlier" disabled={loading()} onClick={earlier}>
                  {loading() ? m().loading : m().showEarlier}
                </button>
              </Show>
              <Show when={props.s.loading && props.s.items.length === 0}>
                <div class="conv-loading t-dim">
                  <I.busy spin /> {m().loadingConversation}
                </div>
              </Show>
              <For each={keys()}>
                {(key) => <Show when={drawn().get(key)}>{(g) => <SegmentView app={props.app} s={props.s} seg={g()} />}</Show>}
              </For>
              {/* 在跑时最后一行写着跑了多久（同 dsh）。发出请求、回复还没开始时后面是三个跳的点、字闪着光（思考、写字、跑工具各有自己的动画） */}
              <Show when={props.s.busy && props.s.commandProgress === undefined}>
                <div class="working">
                  <span class={doing(props.s) === "waiting" ? "shimmer" : ""}>{props.s.busy}</span>
                  <Show when={props.s.busySince}>{(t) => <span class="run-clock">{runTime(now() - t())}</span>}</Show>
                  {/* 在最后面：一步接一步时它出来、消失，前面的字不左右挪 */}
                  <Show when={doing(props.s) === "waiting"}>
                    <Pulse doing="waiting" />
                  </Show>
                </div>
              </Show>
              <Show when={props.s.commandProgress !== undefined}>
                <div class="print live">
                  <Txt t={props.s.commandProgress} />
                </div>
              </Show>
            </div>
          </div>
          <Show when={mine().length > 1}>
            <nav class="my-messages" aria-label={m().yourMessages}>
              <div class="ticks">
                <For each={mine()}>{(msg) => <span class={`tick ${at() === msg.id ? "on" : ""}`} />}</For>
              </div>
              <div class="my-list">
                <For each={mine()}>
                  {(msg) => (
                    <button class={at() === msg.id ? "on" : ""} title={msg.text} onClick={() => jump(msg.id)}>
                      {msg.text}
                    </button>
                  )}
                </For>
              </div>
            </nav>
          </Show>
        </div>
      </Follow.Provider>
    </Opened.Provider>
  );
}

/** 默认收起、点标题展开的一项：系统提示词 */
function Fold(props: { id: string; title: string; children: JSX.Element }) {
  const [open, setOpen] = useOpen(() => props.id);
  return (
    <div class={`thinking ${open() ? "open" : ""}`}>
      <button class="thinking-head" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <I.collapsed size={13} class="chev" />
        <span>{props.title}</span>
      </button>
      <Show when={open()}>{props.children}</Show>
    </div>
  );
}

const FOLD_MS = 180;
/** 里面变矮了（思考收起、几步并成一组）：高度平滑地变过去，下面的内容不一下子跳上来。变高时不管 */
function Smooth(props: { class: string; children: JSX.Element }) {
  const follow = useContext(Follow);
  let outer!: HTMLDivElement;
  let inner!: HTMLDivElement;
  let was = 0;
  let running: Animation | undefined;
  onMount(() => {
    // 在画之前叫：这一帧就从原来的高度开始
    const ro = new ResizeObserver(() => {
      const now = inner.offsetHeight;
      const from = running ? outer.offsetHeight : was;
      was = now;
      running?.cancel();
      running = undefined;
      outer.style.overflow = "";
      if (!now || from - now < 8 || reducedMotion() || !visible()) return;
      outer.style.overflow = "clip";
      const a = (running = outer.animate([{ height: `${from}px` }, { height: `${now}px` }], { duration: FOLD_MS, easing: "cubic-bezier(0.4, 0, 0.2, 1)" }));
      a.onfinish = () => {
        if (running !== a) return;
        running = undefined;
        outer.style.overflow = "";
      };
      // 刚才按变矮后的高度算过一次布局，贴着底时滚动的位置被压上去了：高度还回来，位置也还回来
      follow(true);
    });
    ro.observe(inner);
    onCleanup(() => ro.disconnect());
  });
  return (
    <div class={props.class} ref={outer}>
      <div ref={inner}>{props.children}</div>
    </div>
  );
}

/**
 * 正在流式输出的 markdown：已经结束的块渲染一次、留在页面里，每次只重新渲染最后两块（markdown.ts 的 streamMarkdown），
 * 其中没变的元素也留着（patch.ts）。
 * 块直接放在这个元素下面，不包一层：样式里的 .md > :last-child 等要看得到它们。
 *
 * 文字匀速放出来（pace.ts），每帧最多画一次；last：不会再来了，放完了叫 onDone；whole：完整的到了，放完时换成整段渲染的。
 *
 * 没写完的长代码块一截一截地接（StreamStep 的 code）。别的大块（长表格、长列表）每次都要整块重新渲染：
 * 画一次用了多久，就歇它的几倍再画下一次，短的照旧来一段画一段
 */
const REST = 4;
const REST_MAX_MS = 250;
/** 这么快就画完的不用歇 */
const QUICK_MS = 4;
function StreamingMarkdown(props: { class: string; text: string; ref?: (el: HTMLDivElement) => void; last?: boolean; whole?: boolean; onDone?: () => void; onUpdate?: (now: boolean) => void; onScroll?: (e: Event) => void }) {
  let el!: HTMLDivElement;
  const st = newStreamed();
  /** 上次的最后两块，和画它们用的原样 */
  let tail: ChildNode[] = [];
  let tailWas: ChildNode[] = [];
  /** 已经结束的块，和画它们用的原样：写完时和整段渲染的比（finish） */
  let settled: ChildNode[] = [];
  let settledWas: ChildNode[] = [];
  /** 没写完的长代码块里还没定下来的那一截 */
  let codeTail: ChildNode[] = [];
  /** 最后一块里接过代码（addCode） */
  let grown = false;
  const addCode = (code: { append: string; tail: string }) => {
    grown = true;
    const box = el.lastElementChild?.querySelector("pre code");
    // 每截自己成一块：往后加时前面的不重新排版
    const piece = (html: string) => {
      const span = document.createElement("span");
      span.style.display = "block";
      span.innerHTML = html;
      box?.append(span);
      return span;
    };
    if (code.append) piece(code.append);
    codeTail = code.tail ? [piece(code.tail)] : [];
  };
  const pacer = new Pacer();
  let frame = 0;
  /** 这之前先不画 */
  let next = 0;
  /** 画在页面上的文字；公式的引擎加载完了也要重画 */
  let drawnText: string | undefined;
  let drawnMath: number | undefined;
  /** now：已经在画这一帧之前（requestAnimationFrame 里）了，再等一帧就先画出没滚到底的一帧，底部那行会上下抖 */
  const draw = (text: string, now: boolean) => {
    drawnText = text;
    drawnMath = mathVersion();
    const start = performance.now();
    const r = streamMarkdown(st, text, true);
    if (r.reset) {
      el.replaceChildren();
      tail = [];
      tailWas = [];
      settled = [];
      settledWas = [];
    }
    // 接着写没写完的长代码块：别的都不动
    if (r.code && !r.tail) {
      for (const n of codeTail) n.remove();
      addCode(r.code);
      return drawn(start, now);
    }
    const t = document.createElement("template");
    // 有新结束的块时它们就是上次最后两块的开头：一起比，留得下来的留着
    t.innerHTML = r.append + r.tail;
    const blocks = [...t.content.childNodes];
    // 一截一截接的代码不在原样里：整个换掉
    const plain = !codeTail.length && !grown;
    if (!plain) for (const n of tail) n.remove();
    const nodes = patchNodes(el, plain ? tail : [], plain ? tailWas : [], blocks);
    codeTail = [];
    grown = false;
    // 结束的块以后不再动：只记最后两块
    t.innerHTML = r.append;
    const done = r.append ? t.content.childNodes.length : 0;
    settled.push(...nodes.slice(0, done));
    settledWas.push(...blocks.slice(0, done));
    tail = nodes.slice(done);
    tailWas = blocks.slice(done);
    if (r.code) addCode(r.code);
    drawn(start, now);
  };
  const drawn = (start: number, now: boolean) => {
    props.onUpdate?.(now);
    const end = performance.now();
    next = end - start < QUICK_MS ? 0 : end + Math.min(REST_MAX_MS, (end - start) * REST);
  };
  /** 写完、放完了：以后就是一段普通的 markdown */
  let finished = false;
  /**
   * 换成整段渲染的（引用式链接这样的要看到全文才对）。多半和画着的一样：一样的块留着，
   * 选中的字、代码块的换行、横着滚到哪都还在，不整段重画
   */
  const finish = () => {
    drawnText = props.text;
    drawnMath = mathVersion();
    const t = document.createElement("template");
    t.innerHTML = renderMarkdown(props.text);
    const whole = [...t.content.childNodes];
    const live = [...settled, ...tail];
    const was = [...settledWas, ...tailWas];
    // 后来又改了（finished）、对不上号：全换
    if (finished || live.length !== el.childNodes.length) el.replaceChildren(...whole);
    else {
      const last = was.length - 1;
      live.forEach((n, i) => {
        const now = whole[i];
        if (!now) n.remove();
        // 一截一截接的代码不在原样里
        else if ((i === last && grown) || !was[i]!.isEqualNode(now)) n.replaceWith(now);
      });
      el.append(...whole.slice(live.length));
    }
    finished = true;
    settled = settledWas = tail = tailWas = codeTail = [];
    props.onUpdate?.(true);
  };
  // 页面在后台时没有帧，回来的第一帧按过去的时间一次补上
  const tick = () => {
    frame = 0;
    const now = performance.now();
    const text = reducedMotion() ? pacer.flush() : pacer.step(now);
    const stale = () => text !== drawnText || mathVersion() !== drawnMath;
    if (stale() && now >= next) draw(text, true);
    if (pacer.pending || stale()) frame = requestAnimationFrame(tick);
    else if (props.last) {
      if (props.whole) finish();
      props.onDone?.();
    }
  };
  createEffect(
    on([() => props.text, mathVersion, () => props.last, () => props.whole], () => {
      if (finished) return void ((props.text !== drawnText || mathVersion() !== drawnMath) && finish());
      pacer.feed(props.text, performance.now(), props.last);
      if (drawnText === undefined) draw(reducedMotion() ? pacer.flush() : pacer.shown, false);
      frame ||= requestAnimationFrame(tick);
    }),
  );
  onCleanup(() => cancelAnimationFrame(frame));
  return (
    <div
      class={props.class}
      ref={(e) => {
        el = e;
        props.ref?.(e);
      }}
      onScroll={props.onScroll}
    />
  );
}

/** 模型的思考：正在想时标题闪着光，默认展开、只露最后几行；想完了就地收起，点开看全文 */
function Thinking(props: { item: Of<"thinking"> }) {
  const follow = useContext(Follow);
  const active = () => {
    const l = liveOf(props.item);
    return l !== undefined && !l.done;
  };
  const [open, setOpen] = useOpen(() => props.item.id, active);
  let body: HTMLDivElement | undefined;
  // 想的时候往下贴：自己滚上去了就不再跟着，回到底部再跟
  let stick = true;
  // 上面有滚掉的内容才淡出上沿：只有一两行时不能盖住文字
  const fade = (el: HTMLDivElement) => el.classList.toggle("more-above", el.scrollTop > 0);
  const onScroll = (e: Event) => {
    const el = e.currentTarget as HTMLDivElement;
    stick = el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
    fade(el);
  };
  return (
    <div class={`thinking ${active() ? "live" : ""} ${open() ? "open" : ""}`}>
      <button class="thinking-head" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <Show when={active()} fallback={<I.collapsed size={13} class="chev" />}>
          <Pulse doing="thinking" />
        </Show>
        <span class={active() ? "shimmer" : ""}>{m().thinking}</span>
      </button>
      <Show when={open()}>
        <Show when={active()} fallback={<div class="thinking-body md" innerHTML={renderMarkdown(props.item.text)} />}>
          <StreamingMarkdown
            class="thinking-body live-body md"
            text={props.item.text}
            ref={(el) => {
              body = el;
              stick = true;
            }}
            // 只露最后几行：写进去之后滚到底；滚上去看之前的内容时不打断
            onScroll={onScroll}
            onUpdate={(now) => {
              if (body) {
                if (stick) body.scrollTop = body.scrollHeight;
                fade(body);
              }
              follow(now);
            }}
          />
        </Show>
      </Show>
    </div>
  );
}

/** 发给模型的系统提示词：每段注明哪个插件加的、来自哪个文件 */
function SystemPrompt(props: { item: Extract<Item, { kind: "system" }> }) {
  const chars = () => props.item.sections.reduce((n, s) => n + s.text.length, 0);
  const title = () =>
    `${props.item.changed ? m().systemPromptChanged : m().systemPrompt} · ${m().sections(props.item.sections.length)} · ${m().chars(chars().toLocaleString(intlLocale()))}`;
  return (
    <Fold id={props.item.id} title={title()}>
      <div class="thinking-body system-body">
        <For each={props.item.sections}>
          {(sec) => (
            <div class="system-section">
              <div class="system-meta">
                {[sec.plugin, sec.source, sec.trusted ? undefined : m().untrusted, sec.stable ? undefined : m().volatile].filter(Boolean).join(" · ")}
              </div>
              <pre>{sec.text}</pre>
            </div>
          )}
        </For>
      </div>
    </Fold>
  );
}

function SegmentView(props: { app: App; s: SessionState; seg: Segment }) {
  return (
    <Show when={"steps" in props.seg && props.seg} fallback={<ItemView app={props.app} s={props.s} item={(props.seg as { item: Item }).item} />}>
      {(g) => <Steps app={props.app} s={props.s} id={g().key} steps={g().steps} live={g().live} />}
    </Show>
  );
}

/** 工具跑完后摘要再显示这么久"在跑" */
const LINGER_MS = 300;
/**
 * 一组过程：平时一行摘要；正在跑时摘要转圈、下面是最后一步；点开是一行一步。
 * 只有一步时没有摘要，直接是那一步：来了第二步才多出摘要，还是这个组件，高度平滑地变（Smooth）。
 * 组里有用户点开的项时也是展开的：点开正在跑的最后一步、只有一步时点开的那项，后面来了新的一步也还在原处
 */
function Steps(props: { app: App; s: SessionState; id: string; steps: Item[]; live: boolean }) {
  const o = useContext(Opened);
  const many = () => props.steps.length > 1;
  const open = () => many() && (o.get(props.id) === true || props.steps.some((i) => o.get(i.id) === true));
  // 收起时连组里点开的项一起收起，不然它们又把组撑开
  const setOpen = (v: boolean) => {
    if (!v) for (const i of props.steps) if (o.get(i.id)) o.set(i.id, false);
    o.set(props.id, v);
  };
  const sum = createMemo(() => summary(props.steps));
  /** 收起时露出来的那一步：正在跑的工具、正在想的思考；只有一步时就是它 */
  const shown = () => {
    const last = props.steps[props.steps.length - 1]!;
    if (!many() || (props.live && last.kind === "tool")) return last;
    const l = liveOf(last);
    return l && !l.done ? last : undefined;
  };
  /** 组里正在跑的工具：转圈；在等审批：扩散的环。别的时候（等模型）动画在对话底部 */
  const state = createMemo(() => {
    if (!props.live) return undefined;
    const t = props.steps.filter((i) => i.kind === "tool");
    if (t.some((i) => i.state === "awaiting")) return "awaiting" as const;
    if (t.some((i) => i.state === "running")) return "tool" as const;
    return undefined;
  });
  /** 几个很快的工具一个接一个：中间那一下还当在跑，图标和字的光不一闪一闪 */
  const [linger, setLinger] = createSignal(false);
  createEffect(
    on(state, (now, was) => {
      const keep = was === "tool" && now === undefined && props.live;
      setLinger(keep);
      if (!keep) return;
      const timer = setTimeout(() => setLinger(false), LINGER_MS);
      onCleanup(() => clearTimeout(timer));
    }),
  );
  const running = () => state() ?? (linger() && props.live ? ("tool" as const) : undefined);
  return (
    <Smooth class={`steps ${many() ? "" : "single"} ${open() ? "open" : ""} ${props.live ? "live" : ""}`}>
      <Show when={many()}>
        <button class="steps-head" aria-expanded={open()} onClick={() => setOpen(!open())}>
          <Show when={running()} fallback={<I.collapsed size={13} class="chev" />}>
            {(r) => <Pulse doing={r()} />}
          </Show>
          <span class={`steps-label ${running() ? "shimmer" : ""}`}>{sum().label}</span>
          <span class="steps-detail">{sum().detail}</span>
        </button>
      </Show>
      <Show
        when={open()}
        fallback={
          <Show when={shown()}>
            {(i) => (
              <div class={many() ? "steps-body" : ""}>
                <ItemView app={props.app} s={props.s} item={i()} />
              </div>
            )}
          </Show>
        }
      >
        <div class="steps-body">
          <Index each={props.steps}>{(i) => <ItemView app={props.app} s={props.s} item={i()} />}</Index>
        </div>
      </Show>
    </Smooth>
  );
}

function ItemView(props: { app: App; s: SessionState; item: Item }) {
  return (
    <Switch>
      <Match when={kind(props.item, "user")}>
        {(i) => (
          <div class="msg user" data-id={i().id}>
            {/* 附件在上、文字气泡在下，都靠右，各自按内容宽：气泡不再被图片撑宽 */}
            <Show when={i().card}>{(card) => <Blocks app={props.app} blocks={card()} onMore={() => props.app.details(props.s.id, i().id)} full={() => props.s.details[i().id]?.card} />}</Show>
            <For each={splitFiles(i().text).files}>
              {(f) => (
                <div class="attached-file" title={f.path}>
                  <I.file size={18} />
                  <span class="attached-text">
                    <span class="attached-name">{f.name}</span>
                    <span class="attached-size">{f.size}</span>
                  </span>
                </div>
              )}
            </For>
            <Show when={splitFiles(i().text).text}>{(t) => <div class="bubble">{t()}</div>}</Show>
            {/* 还没到 jade 那里的没有操作 */}
            <Show when={!i().id.startsWith("sending:")}>
              <MessageActions app={props.app} role="user" message={{ id: i().id, role: "user", text: i().text }} />
            </Show>
          </div>
        )}
      </Match>
      <Match when={kind(props.item, "assistant")}>{(i) => <Reply app={props.app} item={i()} />}</Match>
      <Match when={kind(props.item, "thinking")}>
        {(i) => <Thinking item={i()} />}
      </Match>
      <Match when={kind(props.item, "system")}>{(i) => <SystemPrompt item={i()} />}</Match>
      {/* 工具调用一律不画框：和正文一样是一行，点开看（改了哪些文件在一轮结束的卡片里） */}
      <Match when={answersOf(props.item)}>{(b) => <Answers block={b()} />}</Match>
      <Match when={kind(props.item, "tool")}>{(i) => <ToolCard app={props.app} s={props.s} item={i()} row />}</Match>
      {/* 插件的事件（例如 "[attached @路径]"）不画框：和组里的一步一样是一行普通的字 */}
      <Match when={kind(props.item, "event")}>{(i) => <EventCard app={props.app} s={props.s} item={i()} row />}</Match>
      <Match when={kind(props.item, "print")}>
        {(i) => (
          <div class="print">
            <Txt t={i().text} />
          </div>
        )}
      </Match>
      <Match when={kind(props.item, "turn")}>{(i) => <TurnEnd app={props.app} s={props.s} item={i()} />}</Match>
    </Switch>
  );
}

/** 工具项的状态图标 */
function StateIcon(props: { state: string }) {
  return (
    <Switch fallback={<I.done />}>
      <Match when={props.state === "running"}>
        <Pulse doing="tool" />
      </Match>
      <Match when={props.state === "awaiting"}>
        <Pulse doing="awaiting" />
      </Match>
      <Match when={props.state === "error"}>
        <I.error />
      </Match>
      <Match when={props.state === "denied"}>
        <I.denied />
      </Match>
      <Match when={props.state === "interrupted"}>
        <I.interrupted />
      </Match>
    </Switch>
  );
}

/** 回答过的一组问题：用户那一边的气泡，每个问题淡色在上、回答在下（同 dsh 的 QuestionReplyView） */
function Answers(props: { block: Extract<CardBlock, { type: "answers" }> }) {
  return (
    <div class="msg user">
      <div class="bubble answers" aria-label={m().answers}>
        <dl>
          <For each={props.block.answers}>
            {(a) => (
              <div>
                <dt>
                  <Show when={a.header && a.header !== a.question}>
                    <span class="answers-header">{a.header}</span>
                  </Show>
                  <span>{a.question}</span>
                </dt>
                <dd class={a.answer === undefined ? "skipped" : ""}>{a.answer ?? m().skipped}</dd>
              </div>
            )}
          </For>
        </dl>
      </div>
    </div>
  );
}

function ToolCard(props: { app: App; s: SessionState; item: Of<"tool">; row?: boolean }) {
  // 一组里的一行只在点了时展开：正在跑的那一步不把输出摊开
  const opensItself = () => !props.row && (props.item.state === "running" || props.item.state === "awaiting" || props.item.state === "error");
  /** 用户点过就照用户的，否则按状态 */
  const [open, setOpen] = useOpen(() => props.item.id, opensItself);
  const full = () => props.s.details[props.item.id];
  const more = () => props.app.details(props.s.id, props.item.id);
  // 展开了、还有没发的内容：取来
  createEffect(() => {
    if (open() && props.item.more && !full()) void more();
  });
  const card = () => full()?.card ?? props.item.card;
  // 出错、被拒绝时展开的是完整的原因：和正文一样的字，换行显示全
  const failed = () => props.item.state === "error" || props.item.state === "denied";
  return (
    <div class={`card tool st-${props.item.state} ${props.row ? "row" : ""}`}>
      <div class="card-head" onClick={() => setOpen(!open())}>
        <span class="icon">
          <StateIcon state={props.item.state} />
        </span>
        <span class={`call ${props.item.state === "running" ? "shimmer" : ""}`}>
          <Txt t={props.item.call} />
        </span>
        {/* 子 Agent 的对话（session/watch）：只读地看它在做什么 */}
        <Show when={props.item.child}>
          {(child) => (
            <button
              class="link subagent"
              title={m().openSubagent}
              onClick={(e) => {
                e.stopPropagation();
                void props.app.watch(props.s.id, child());
              }}
            >
              <I.subagent /> {m().subagent}
            </button>
          )}
        </Show>
        {/* 模型还在写参数：写了多少，看得出它没停 */}
        <Show when={liveOf(props.item)?.chars}>{(n) => <span class="result">{m().written(n().toLocaleString(intlLocale()))}</span>}</Show>
        {/* 一行里成功了就不写结果（"Exit code 0"、文件第一行）：没出事不用看 */}
        <Show when={props.item.result !== undefined && !(props.row && props.item.state === "done")}>
          <span class="result">
            <Txt t={props.item.result} />
          </span>
        </Show>
      </div>
      <Show when={props.s.progress[props.item.toolUseId]}>
        <div class="progress">
          <Txt t={props.s.progress[props.item.toolUseId]} />
        </div>
      </Show>
      <Show when={open() && (card()?.length || full()?.details !== undefined)}>
        <div class="card-body">
          {/* 有卡片时 details 是终端界面画的同一份内容（例如写文件的 diff），不再显示一遍 */}
          <Show when={full()?.details !== undefined && !card()?.length}>
            <pre class={`details ${failed() ? "reason" : ""}`}>
              <Txt t={full()!.details} />
            </pre>
          </Show>
          <Show when={card()}>{(c) => <Blocks app={props.app} blocks={c()} onMore={more} full={() => full()?.card} />}</Show>
        </div>
      </Show>
    </div>
  );
}

function EventCard(props: { app: App; s: SessionState; item: Of<"event">; row?: boolean }) {
  const [open, setOpen] = useOpen(() => props.item.id);
  const full = () => props.s.details[props.item.id];
  const card = () => full()?.card ?? props.item.card;
  const expandable = () => props.item.more || (props.item.card?.length ?? 0) > 0;
  const toggle = () => {
    if (!expandable()) return;
    setOpen(!open());
    if (open() && props.item.more) void props.app.details(props.s.id, props.item.id);
  };
  return props.item.as === "user" ? (
    <div class="msg user" data-id={props.item.id}>
      <div class="bubble">
        <Txt t={props.item.line} />
      </div>
    </div>
  ) : (
    <div class={`card event ${props.row ? "row" : ""}`}>
      <div class="card-head" onClick={toggle}>
        <span class="icon">
          <I.event />
        </span>
        <span class="call">
          <Txt t={hostLine(props.item.line)} />
        </span>
      </div>
      <Show when={open()}>
        <div class="card-body">
          <Show when={full()?.details !== undefined}>
            <pre class="details">
              <Txt t={full()!.details} />
            </pre>
          </Show>
          <Show when={card()}>{(c) => <Blocks app={props.app} blocks={c()} onMore={() => props.app.details(props.s.id, props.item.id)} full={() => full()?.card} />}</Show>
        </div>
      </Show>
    </div>
  );
}

/** 一轮结束：出错、被中断时说一句；改了文件时列出来（diff 审阅在 6c） */
/** 改了的文件卡片先列这么多行，多的折叠（desktop.md 5.5） */
const CHANGES_SHOWN = 4;

function TurnEnd(props: { app: App; s: SessionState; item: Of<"turn"> }) {
  const [all, setAll] = createSignal(false);
  const changes = () => props.item.changes ?? [];
  const shown = () => (all() ? changes() : changes().slice(0, CHANGES_SHOWN));
  const reviewing = () => {
    const r = props.app.state.review;
    return r?.session === props.s.id && r.turn === props.item.id ? r.path : undefined;
  };
  return (
    <>
      <Show when={props.item.reason === "error"}>
        <div class="turn-end t-error">{props.item.error ?? m().turnFailed}</div>
      </Show>
      <Show when={props.item.reason === "aborted"}>
        <div class="turn-end t-warn">{props.item.ms !== undefined ? m().interruptedIn(runTime(props.item.ms)) : m().interrupted}</div>
      </Show>
      {/* 只有列得出改了的文件时才有卡片：只跑了 shell 命令（untracked）、没改文件的一轮不写"改了 0 个文件" */}
      <Show when={changes().length}>
        <div class="card changes">
          <div class="card-head">
            <span class="call">
              {m().changedFiles(changes().length)}
            </span>
          </div>
          <Files files={shown()} current={reviewing()} onOpen={(f) => void props.app.openReview(props.s.id, props.item.id, f.path)} />
          <Show when={!all() && changes().length > CHANGES_SHOWN}>
            <button class="link more-files" onClick={() => setAll(true)}>
              {m().more(changes().length - CHANGES_SHOWN)}
            </button>
          </Show>
          <Show when={props.item.untracked}>
            <div class="note t-dim">{m().untracked}</div>
          </Show>
        </div>
      </Show>
      {/* 一轮用了多久：出错、被中断的在上面那行里说 */}
      <Show when={props.item.ms !== undefined && props.item.reason !== "error" && props.item.reason !== "aborted"}>
        <div class="turn-time">{m().completedIn(runTime(props.item.ms!))}</div>
      </Show>
    </>
  );
}

/** 模型的一段回复。正在生成的匀速放出来；完整的到了，把剩下的放完，还是那个元素（不拆掉重画） */
function Reply(props: { app: App; item: Of<"assistant"> }) {
  const follow = useContext(Follow);
  const hasActions = () => slots.messageActions("assistant").length > 0;
  const live = () => liveOf(props.item);
  /** 来的时候正在生成 */
  const streamed = untrack(() => live() !== undefined);
  const [streaming, setStreaming] = createSignal(streamed);
  const body = () => (
    <Show when={streamed} fallback={<div class="msg assistant md" innerHTML={renderMarkdown(props.item.text)} />}>
      <StreamingMarkdown
        // 后面有新的一段了：末尾不再闪
        class={`msg assistant md ${live()?.done || !streaming() ? "" : "streaming"}`}
        text={props.item.text}
        last={!live() || live()!.done === true}
        whole={!live()}
        onUpdate={follow}
        onDone={() => {
          if (live()) return;
          setStreaming(false);
          follow(true);
        }}
      />
    </Show>
  );
  return (
    <Show when={hasActions()} fallback={body()}>
      <div class="msg-entry assistant">
        {body()}
        {/* 还没有正式的消息时按钮先占着位置：完整的到了下面的不往下挪。这时的字不跟着变：不然每来一段都把插件的 when 问一遍 */}
        <div class="msg-actions-seat" inert={live() !== undefined}>
          <MessageActions app={props.app} role="assistant" message={{ id: props.item.id, role: "assistant", text: live() ? untrack(() => props.item.text) : props.item.text }} />
        </div>
      </div>
    </Show>
  );
}

/** 插件注册的消息快捷操作栏（messageAction 插槽）；未注册时不产生多余 DOM */
function MessageActions(props: { app: App; role: "user" | "assistant"; message: WebMessageInfo }) {
  const list = () => slots.messageActions(props.role);
  return (
    <Show when={list().length > 0}>
      <div class="msg-actions">
        <For each={list()}>
          {(act) => {
            const ctx = createWebContext(props.app, act.plugin);
            onCleanup(() => ctx.disposeAll());
            const visible = () => {
              if (!act.when) return true;
              try {
                return act.when(props.message, ctx) !== false;
              } catch (e) {
                console.warn(`plugin ${act.plugin} messageAction.when failed:`, e);
                return false;
              }
            };
            const run = () => {
              Promise.resolve()
                .then(() => act.run(props.message, ctx))
                .catch((e: unknown) => props.app.toast(e instanceof Error ? e.message : String(e)));
            };
            return (
              <Show when={visible()}>
                <button class="icon-button" title={resolveText(act.title, locale())} aria-label={resolveText(act.title, locale())} onClick={run}>
                  <SlotIcon name={act.icon} size={13} />
                </button>
              </Show>
            );
          }}
        </For>
      </div>
    </Show>
  );
}
