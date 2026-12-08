// 一个会话的对话：Item 一项一项画出来（desktop.md 4.2），最后是正在流式输出的文字。
// 连着的工具调用、思考、插件事件收成一组（steps.ts）：一行摘要，点开一行一步，不带框；正在跑时摘要下面是当前那一步。
// 要人看的工具项不收进组：出错、被拒的是一行红字（点开看问题），等审批、有 diff 的是卡片：标题行是调用和结果，下面是块（4.3）。

import { createEffect, createMemo, createSignal, For, Index, type JSX, Match, on, onMount, Show, Switch } from "solid-js";
import type { App } from "../app.ts";
import { renderMarkdown } from "../markdown.ts";
import type { Item } from "../protocol.ts";
import { type Segment, segments, summary } from "../steps.ts";
import type { SessionState } from "../store.ts";
import { Blocks, Files } from "./Blocks.tsx";
import { I } from "./icons.tsx";
import { Txt } from "./Txt.tsx";

type Of<K extends Item["kind"]> = Extract<Item, { kind: K }>;
const kind = <K extends Item["kind"]>(i: Item, k: K): Of<K> | false => (i.kind === k ? (i as Of<K>) : false);

/** 离底部这么近算"在看最新的"：新内容到了跟着滚 */
const STICK_PX = 80;

export function Conversation(props: { app: App; s: SessionState }) {
  let box!: HTMLDivElement;
  let stick = true;
  const onScroll = () => {
    stick = box.scrollHeight - box.scrollTop - box.clientHeight < STICK_PX;
  };
  const toBottom = () => {
    if (stick) box.scrollTop = box.scrollHeight;
  };
  onMount(toBottom);
  // 新的项、流式输出、进度：在底部时跟着滚
  createEffect(on(() => [props.s.items.length, props.s.delta?.text, Object.keys(props.s.progress).length, props.s.id], () => queueMicrotask(toBottom)));
  createEffect(on(() => props.s.id, () => (stick = true)));

  // 段按 key 画（字符串）：组往后加步、项更新时组件留着，展开的状态不丢
  const segs = createMemo(() => segments(props.s.items, !!props.s.busy));
  const byKey = createMemo(() => new Map(segs().map((g) => [g.key, g])));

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
    <div class="conversation" ref={box} onScroll={onScroll}>
      <div class="column">
        <Show when={props.s.more}>
          <button class="earlier" disabled={loading()} onClick={earlier}>
            {loading() ? "Loading…" : "Show earlier messages"}
          </button>
        </Show>
        <Show when={props.s.loading && props.s.items.length === 0}>
          <div class="conv-loading t-dim">
            <I.busy spin /> Loading the conversation
          </div>
        </Show>
        <For each={segs().map((g) => g.key)}>
          {(key) => <Show when={byKey().get(key)}>{(g) => <SegmentView app={props.app} s={props.s} seg={g()} />}</Show>}
        </For>
        <Show when={props.s.delta}>
          {(d) => (
            <Show when={d().kind === "text"} fallback={<div class="thinking live">{d().text}</div>}>
              <div class="msg assistant md" innerHTML={renderMarkdown(d().text)} />
            </Show>
          )}
        </Show>
        <Show when={props.s.commandProgress !== undefined}>
          <div class="print live">
            <Txt t={props.s.commandProgress} />
          </div>
        </Show>
      </div>
    </div>
  );
}

/** 默认收起、点标题展开的一项：模型的思考、系统提示词 */
function Fold(props: { title: string; children: JSX.Element }) {
  const [open, setOpen] = createSignal(false);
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

/** 发给模型的系统提示词：每段注明哪个插件加的、来自哪个文件 */
function SystemPrompt(props: { item: Extract<Item, { kind: "system" }> }) {
  const chars = () => props.item.sections.reduce((n, s) => n + s.text.length, 0);
  const title = () =>
    `${props.item.changed ? "System prompt changed" : "System prompt"} · ${props.item.sections.length} sections · ${chars().toLocaleString()} chars`;
  return (
    <Fold title={title()}>
      <div class="thinking-body system-body">
        <For each={props.item.sections}>
          {(sec) => (
            <div class="system-section">
              <div class="system-meta">
                {[sec.plugin, sec.source, sec.trusted ? undefined : "untrusted", sec.stable ? undefined : "volatile"].filter(Boolean).join(" · ")}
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
    <Show when={"steps" in props.seg && props.seg} fallback={<ItemView app={props.app} s={props.s} item={(props.seg as { item: Item }).item} row={failed((props.seg as { item: Item }).item)} />}>
      {(g) => <Steps app={props.app} s={props.s} steps={g().steps} live={g().live} />}
    </Show>
  );
}

/** 出错、被拒的一步不在组里，但也不是卡片：和正文一样的一行红字，点开看具体的问题 */
const failed = (i: Item) => i.kind === "tool" && (i.state === "error" || i.state === "denied");

/** 一组过程：平时一行摘要；正在跑时摘要转圈、下面是最后一步；点开是一行一步 */
function Steps(props: { app: App; s: SessionState; steps: Item[]; live: boolean }) {
  const [open, setOpen] = createSignal(false);
  const sum = createMemo(() => summary(props.steps));
  const last = () => props.steps[props.steps.length - 1];
  return (
    <div class={`steps ${open() ? "open" : ""} ${props.live ? "live" : ""}`}>
      <button class="steps-head" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <Show when={props.live} fallback={<I.collapsed size={13} class="chev" />}>
          <I.busy size={13} spin />
        </Show>
        <span class="steps-label">{sum().label}</span>
        <span class="steps-detail">{sum().detail}</span>
      </button>
      <Show
        when={open()}
        fallback={
          <Show when={props.live && last()?.kind === "tool" && last()}>
            {(i) => (
              <div class="steps-body">
                <ItemView app={props.app} s={props.s} item={i()} row />
              </div>
            )}
          </Show>
        }
      >
        <div class="steps-body">
          <Index each={props.steps}>{(i) => <ItemView app={props.app} s={props.s} item={i()} row />}</Index>
        </div>
      </Show>
    </div>
  );
}

/** row：在一组过程里，画成没有框的一行 */
function ItemView(props: { app: App; s: SessionState; item: Item; row?: boolean }) {
  return (
    <Switch>
      <Match when={kind(props.item, "user")}>
        {(i) => (
          <div class="msg user">
            {/* 附件在上、文字气泡在下，都靠右，各自按内容宽：气泡不再被图片撑宽 */}
            <Show when={i().card}>{(card) => <Blocks blocks={card()} onMore={() => props.app.details(props.s.id, i().id)} />}</Show>
            <Show when={i().text}>
              <div class="bubble">{i().text}</div>
            </Show>
          </div>
        )}
      </Match>
      <Match when={kind(props.item, "assistant")}>{(i) => <Reply text={i().text} />}</Match>
      <Match when={kind(props.item, "thinking")}>
        {(i) => (
          <Fold title="Thinking">
            <div class="thinking-body md" innerHTML={renderMarkdown(i().text)} />
          </Fold>
        )}
      </Match>
      <Match when={kind(props.item, "system")}>{(i) => <SystemPrompt item={i()} />}</Match>
      <Match when={kind(props.item, "tool")}>{(i) => <ToolCard app={props.app} s={props.s} item={i()} row={props.row} />}</Match>
      <Match when={kind(props.item, "event")}>{(i) => <EventCard app={props.app} s={props.s} item={i()} row={props.row} />}</Match>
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
        <I.busy spin />
      </Match>
      <Match when={props.state === "awaiting"}>
        <I.awaiting />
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

function ToolCard(props: { app: App; s: SessionState; item: Of<"tool">; row?: boolean }) {
  // 一组里的一行只在点了时展开：正在跑的那一步不把输出摊开
  const opensItself = () => !props.row && (props.item.state === "running" || props.item.state === "awaiting" || props.item.state === "error");
  /** 用户点过就照用户的，否则按状态 */
  const [chosen, setChosen] = createSignal<boolean | undefined>(undefined);
  const open = () => chosen() ?? opensItself();
  const full = () => props.s.details[props.item.id];
  const more = () => props.app.details(props.s.id, props.item.id);
  // 展开了、还有没发的内容：取来
  createEffect(() => {
    if (open() && props.item.more && !full()) void more();
  });
  const card = () => full()?.card ?? props.item.card;
  return (
    <div class={`card tool st-${props.item.state} ${props.row ? "row" : ""}`}>
      <div class="card-head" onClick={() => setChosen(!open())}>
        <span class="icon">
          <StateIcon state={props.item.state} />
        </span>
        <span class="call">
          <Txt t={props.item.call} />
        </span>
        {/* 子 Agent 的对话（session/watch）：只读地看它在做什么 */}
        <Show when={props.item.child}>
          {(child) => (
            <button
              class="link subagent"
              title="Open the sub-agent's conversation"
              onClick={(e) => {
                e.stopPropagation();
                void props.app.watch(props.s.id, child());
              }}
            >
              <I.subagent /> Sub-agent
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
            <pre class="details">
              <Txt t={full()!.details} />
            </pre>
          </Show>
          <Show when={card()}>{(c) => <Blocks blocks={c()} onMore={more} />}</Show>
        </div>
      </Show>
    </div>
  );
}

function EventCard(props: { app: App; s: SessionState; item: Of<"event">; row?: boolean }) {
  const [open, setOpen] = createSignal(false);
  const full = () => props.s.details[props.item.id];
  const card = () => full()?.card ?? props.item.card;
  const expandable = () => props.item.more || (props.item.card?.length ?? 0) > 0;
  const toggle = () => {
    if (!expandable()) return;
    setOpen(!open());
    if (open() && props.item.more) void props.app.details(props.s.id, props.item.id);
  };
  return (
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
          <Show when={card()}>{(c) => <Blocks blocks={c()} onMore={() => props.app.details(props.s.id, props.item.id)} />}</Show>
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
        <div class="turn-end t-error">{props.item.error ?? "The turn failed."}</div>
      </Show>
      <Show when={props.item.reason === "aborted"}>
        <div class="turn-end t-warn">Interrupted</div>
      </Show>
      <Show when={props.item.changes?.length || props.item.untracked}>
        <div class="card changes">
          <div class="card-head">
            <span class="call">
              Changed {props.item.changes?.length ?? 0} file{props.item.changes?.length === 1 ? "" : "s"}
            </span>
          </div>
          <Show when={changes().length}>
            <Files files={shown()} current={reviewing()} onOpen={(f) => void props.app.openReview(props.s.id, props.item.id, f.path)} />
          </Show>
          <Show when={!all() && changes().length > CHANGES_SHOWN}>
            <button class="link more-files" onClick={() => setAll(true)}>
              {changes().length - CHANGES_SHOWN} more
            </button>
          </Show>
          <Show when={props.item.untracked}>
            <div class="note t-dim">This turn also ran shell commands; what they changed is not listed.</div>
          </Show>
        </div>
      </Show>
    </>
  );
}

/** 模型的一段回复：指上去右下角有"复制"（复制写的原文，markdown 原样） */
function Reply(props: { text: string }) {
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const copy = () => {
    void navigator.clipboard?.writeText(props.text).then(() => {
      setCopied(true);
      clearTimeout(timer);
      timer = setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div class="reply">
      <div class="msg assistant md" innerHTML={renderMarkdown(props.text)} />
      <div class="reply-actions">
        <button class="icon-button" title={copied() ? "Copied" : "Copy"} onClick={copy}>
          <Show when={copied()} fallback={<I.copy size={14} />}>
            <I.done size={14} />
          </Show>
        </button>
      </div>
    </div>
  );
}
