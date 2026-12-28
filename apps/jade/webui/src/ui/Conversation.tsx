// 一个会话的对话：Item 一项一项画出来（desktop.md 4.2），最后是正在流式输出的文字。
// 连着的工具调用、思考、插件事件收成一组（steps.ts）：一行摘要，点开一行一步，不带框；正在跑时摘要下面是当前那一步。
// 要人看的工具项不收进组（出错、被拒、等审批、有 diff），但也不画框：和正文一样是一行，点开看块（4.3）。只有一轮改了的文件是卡片。

import type { WebMessageInfo } from "@uncarved/jade-api/web";
import { createContext, createEffect, createMemo, createSignal, For, Index, type JSX, Match, on, onCleanup, onMount, Show, Switch, useContext } from "solid-js";
import type { App } from "../app.ts";
import { intlLocale, locale, messages } from "../i18n.ts";
import { runTime } from "../format.ts";
import { mathVersion, newStreamed, onCodeAction, renderMarkdown, streamMarkdown } from "../markdown.ts";
import { fileExists, linkPath, type PanelHost } from "../panel.ts";
import { visible } from "../prefs.ts";
import type { CardBlock, Item } from "../protocol.ts";
import { resolveText, slots } from "../slots.ts";
import { answersOf, doing, reuse, sameSegment, type Segment, segments, summary, userMessages } from "../steps.ts";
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
  },
);

/** 往下滚到离底部这么近算回到"在看最新的"：新内容到了又跟着滚 */
const STICK_PX = 80;

/**
 * 用户点开、收起了哪些项（按项的 id）和组（按组的 key）。放在对话这一层：一步成了一组、组跑完了，画它们的组件会重新画，
 * 点开的状态不跟着丢。点开什么就是在看它：不再跟着新内容往下滚
 */
const Opened = createContext<{ get: (id: string) => boolean | undefined; set: (id: string, open: boolean) => void }>({ get: () => undefined, set: () => {} });

/** 这一项点开了没有：用户点过就照用户的，否则 fallback */
function useOpen(id: () => string, fallback: () => boolean = () => false) {
  const o = useContext(Opened);
  return [() => o.get(id()) ?? fallback(), (open: boolean) => o.set(id(), open)] as const;
}

export function Conversation(props: { app: App; s: SessionState; files?: Pick<PanelHost, "listDir"> | undefined }) {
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
  const follow = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      toBottom();
    });
  };
  onCleanup(() => cancelAnimationFrame(frame));
  onMount(toBottom);
  // 下面换了更高的东西（ask_user 的问题代替了输入框、输入框长高）：看着最新的时候仍然贴着底
  onMount(() => {
    const ro = new ResizeObserver(toBottom);
    ro.observe(box);
    onCleanup(() => ro.disconnect());
  });
  // 新的项、流式输出开始和结束、进度：在底部时跟着滚；流式输出的文字画上去时由 StreamingMarkdown 叫
  // 看最后一项的 id 而不是项数：到了 MAX_ITEMS 之后来一项丢一项，项数不变
  createEffect(on(() => [props.s.items.at(-1)?.id, props.s.delta?.kind, Object.keys(props.s.progress).length, props.s.id], follow));
  createEffect(on(() => props.s.id, () => (stick = true)));

  const [opened, setOpened] = createSignal<Record<string, boolean>>({});
  createEffect(on(() => props.s.id, () => setOpened({})));
  const open = {
    get: (id: string) => opened()[id],
    set: (id: string, v: boolean) => {
      if (v) stick = false;
      setOpened((o) => ({ ...o, [id]: v }));
    },
  };

  // 段按 key 画（字符串）：组往后加步、项更新时组件留着，展开的状态不丢
  // 没变的段用回上次的对象：一步的状态变了，只有它那一段重算
  const segs = createMemo<Segment[]>((prev) => reuse(prev, segments(props.s.items, !!props.s.busy), (g) => g.key, sameSegment), []);
  const byKey = createMemo(() => new Map(segs().map((g) => [g.key, g])));

  // ---------- 右边的"我发过的"：一条一道横线，指上去展开成列表，点了滚回那条 ----------
  const mine = createMemo<{ id: string; text: string }[]>((prev) => reuse(prev, userMessages(props.s.items), (x) => x.id, (x, y) => x.text === y.text), []);
  /** 现在看到的是哪一条之后的内容：顶上往下 1/3 处之前最后一条 */
  const [at, setAt] = createSignal<string>();
  const track = () => {
    // 只有一条时右边没有刻度，不用找
    if (mine().length <= 1) return;
    const line = box.getBoundingClientRect().top + box.clientHeight / 3;
    let here: string | undefined;
    for (const el of box.querySelectorAll<HTMLElement>(".msg.user[data-id]")) {
      if (el.getBoundingClientRect().top > line) break;
      here = el.dataset.id;
    }
    setAt(here);
  };
  createEffect(on(() => [mine().length, props.s.id], () => queueMicrotask(track)));
  const jump = (id: string) => {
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
    const height = box.scrollHeight;
    try {
      await props.app.loadItems(props.s.id, true);
      // 留在原来看的位置
      box.scrollTop += box.scrollHeight - height;
    } finally {
      setLoading(false);
    }
  };

  return (
    <Opened.Provider value={open}>
      <div class="conv-wrap">
        <div class="conversation" ref={box} onScroll={onScroll} onWheel={onWheel} onClick={onClick}>
          <div class="column">
            <Show when={props.s.more}>
              <button class="earlier" disabled={loading()} onClick={earlier}>
                {loading() ? m().loading : m().showEarlier}
              </button>
            </Show>
            <Show when={props.s.loading && props.s.items.length === 0}>
              <div class="conv-loading t-dim">
                <I.busy spin /> {m().loadingConversation}
              </div>
            </Show>
            <For each={segs().map((g) => g.key)}>
              {(key) => <Show when={byKey().get(key)}>{(g) => <SegmentView app={props.app} s={props.s} seg={g()} />}</Show>}
            </For>
            <Show when={props.s.delta}>
              {(d) => (
                <Show when={d().kind === "text"} fallback={<LiveThinking text={d().text} onUpdate={follow} />}>
                  <StreamingMarkdown class="msg assistant md streaming" text={d().text} onUpdate={follow} />
                </Show>
              )}
            </Show>
            {/* 在跑时最后一行写着跑了多久（同 dsh）。发出请求、回复还没开始时前面是三个跳的点、字闪着光（思考、写字、跑工具各有自己的动画） */}
            <Show when={props.s.busy && props.s.commandProgress === undefined}>
              <div class="working">
                <Show when={doing(props.s) === "waiting"}>
                  <Pulse doing="waiting" />
                </Show>
                <span class={doing(props.s) === "waiting" ? "shimmer" : ""}>{props.s.busy}</span>
                <Show when={props.s.busySince}>{(t) => <span class="run-clock">{runTime(now() - t())}</span>}</Show>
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
    </Opened.Provider>
  );
}

/** 默认收起、点标题展开的一项：模型的思考、系统提示词 */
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

/**
 * 正在流式输出的 markdown：已经结束的块渲染一次、留在页面里，每次只换掉最后两块（markdown.ts 的 streamMarkdown）。
 * 块直接放在这个元素下面，不包一层：样式里的 .md > :last-child 等要看得到它们。
 *
 * 没写完的长代码块一截一截地接（StreamStep 的 code）。别的大块（长表格、长列表）每次都要整块重新渲染：
 * 画一次用了多久，就歇它的几倍再画下一次，短的照旧来一段画一段
 */
const REST = 4;
const REST_MAX_MS = 250;
/** 这么快就画完的不用歇 */
const QUICK_MS = 4;
function StreamingMarkdown(props: { class: string; text: string; ref?: (el: HTMLDivElement) => void; onUpdate?: () => void; onScroll?: (e: Event) => void }) {
  let el!: HTMLDivElement;
  const st = newStreamed();
  /** 上次的最后两块：下次换掉 */
  let tail: ChildNode[] = [];
  /** 没写完的长代码块里还没定下来的那一截 */
  let codeTail: ChildNode[] = [];
  const addCode = (code: { append: string; tail: string }) => {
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** 这之前先不画 */
  let next = 0;
  const draw = () => {
    timer = undefined;
    const start = performance.now();
    const r = streamMarkdown(st, props.text);
    if (r.reset) {
      el.replaceChildren();
      tail = [];
    }
    // 接着写没写完的长代码块：别的都不动
    if (r.code && !r.tail) {
      for (const n of codeTail) n.remove();
      addCode(r.code);
      return drawn(start);
    }
    for (const n of tail) n.remove();
    if (r.append) el.insertAdjacentHTML("beforeend", r.append);
    const t = document.createElement("template");
    t.innerHTML = r.tail;
    tail = [...t.content.childNodes];
    el.append(t.content);
    if (r.code) addCode(r.code);
    drawn(start);
  };
  const drawn = (start: number) => {
    props.onUpdate?.();
    const end = performance.now();
    next = end - start < QUICK_MS ? 0 : end + Math.min(REST_MAX_MS, (end - start) * REST);
  };
  createEffect(
    on([() => props.text, mathVersion], () => {
      if (timer !== undefined) return;
      const wait = next - performance.now();
      if (wait <= 0) draw();
      else timer = setTimeout(draw, wait);
    }),
  );
  onCleanup(() => clearTimeout(timer));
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

/** 正在流式输出的思考：一出来就有标题（文字闪着光），默认展开，只露最后几行；想完变成上面的 Fold（收起） */
function LiveThinking(props: { text: string; onUpdate: () => void }) {
  const [open, setOpen] = createSignal(true);
  let body: HTMLDivElement | undefined;
  // 想的时候往下贴：自己滚上去了就不再跟着，回到底部再跟
  let follow = true;
  const onScroll = (e: Event) => {
    const el = e.currentTarget as HTMLDivElement;
    follow = el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
  };
  return (
    <div class={`thinking live ${open() ? "open" : ""}`}>
      <button class="thinking-head" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <Pulse doing="thinking" />
        <span class="shimmer">{m().thinking}</span>
      </button>
      <Show when={open()}>
        <StreamingMarkdown
          class="thinking-body live-body md"
          text={props.text}
          ref={(el) => {
            body = el;
            follow = true;
          }}
          // 只露最后几行：写进去之后滚到底；滚上去看之前的内容时不打断
          onScroll={onScroll}
          onUpdate={() => {
            if (body && follow) body.scrollTop = body.scrollHeight;
            props.onUpdate();
          }}
        />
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

/**
 * 一组过程：平时一行摘要；正在跑时摘要转圈、下面是最后一步；点开是一行一步。
 * 组里有用户点开的项时也是展开的：点开正在跑的最后一步、只有一步时点开的那项，后面来了新的一步也还在原处
 */
function Steps(props: { app: App; s: SessionState; id: string; steps: Item[]; live: boolean }) {
  const o = useContext(Opened);
  const open = () => o.get(props.id) === true || props.steps.some((i) => o.get(i.id) === true);
  // 收起时连组里点开的项一起收起，不然它们又把组撑开
  const setOpen = (v: boolean) => {
    if (!v) for (const i of props.steps) if (o.get(i.id)) o.set(i.id, false);
    o.set(props.id, v);
  };
  const sum = createMemo(() => summary(props.steps));
  const last = () => props.steps[props.steps.length - 1];
  /** 组里正在跑的工具：转圈；在等审批：扩散的环。别的时候（等模型）动画在对话底部 */
  const running = () => {
    if (!props.live) return undefined;
    const t = props.steps.filter((i) => i.kind === "tool");
    if (t.some((i) => i.state === "awaiting")) return "awaiting" as const;
    if (t.some((i) => i.state === "running")) return "tool" as const;
    return undefined;
  };
  return (
    <div class={`steps ${open() ? "open" : ""} ${props.live ? "live" : ""}`}>
      <button class="steps-head" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <Show when={running()} fallback={<I.collapsed size={13} class="chev" />}>
          {(r) => <Pulse doing={r()} />}
        </Show>
        <span class={`steps-label ${running() ? "shimmer" : ""}`}>{sum().label}</span>
        <span class="steps-detail">{sum().detail}</span>
      </button>
      <Show
        when={open()}
        fallback={
          <Show when={props.live && last()?.kind === "tool" && last()}>
            {(i) => (
              <div class="steps-body">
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
    </div>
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
            <MessageActions app={props.app} message={{ id: i().id, role: "user", text: i().text }} />
          </div>
        )}
      </Match>
      <Match when={kind(props.item, "assistant")}>{(i) => <Reply app={props.app} id={i().id} text={i().text} />}</Match>
      <Match when={kind(props.item, "thinking")}>
        {(i) => (
          <Fold id={i().id} title={m().thinking}>
            <div class="thinking-body md" innerHTML={renderMarkdown(i().text)} />
          </Fold>
        )}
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
          <Txt t={props.item.line} />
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

/** 模型的一段回复 */
function Reply(props: { app: App; id: string; text: string }) {
  const hasActions = () => slots.messageActions("assistant").length > 0;
  return (
    <Show when={hasActions()} fallback={<div class="msg assistant md" innerHTML={renderMarkdown(props.text)} />}>
      <div class="msg-entry assistant">
        <div class="msg assistant md" innerHTML={renderMarkdown(props.text)} />
        <MessageActions app={props.app} message={{ id: props.id, role: "assistant", text: props.text }} />
      </div>
    </Show>
  );
}

/** 插件注册的消息快捷操作栏（messageAction 插槽）；未注册时不产生多余 DOM */
function MessageActions(props: { app: App; message: WebMessageInfo }) {
  const list = () => slots.messageActions(props.message.role);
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
