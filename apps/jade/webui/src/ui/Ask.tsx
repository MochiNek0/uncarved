// jade 的 ask_user（ui/ask）：问题卡片临时占着输入框的位置，不盖住对话（照 dsh 的 QuestionComposer）。
// 一次显示一个问题：上面是它的短标签（header）和问题，中间是选项（编号、名字、说明，"(Recommended)" 结尾的标"推荐"、
// 开始就选上），最后一行直接写自己的回答；下面是翻页（‹ 1 / 3 ›）、"跳过"（只跳这一个问题）和"下一题"/"提交"。
// 选一个选项就到下一题，最后一题按"提交"。右上角能把卡片收成一条（看上文），× 是整组都不答（jade 按自己的判断继续）。
// 回答之后对话里是用户那一边的问答气泡（Conversation 的 answers 卡片），不在这里

import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { App } from "../app.ts";
import type { AskParams } from "../protocol.ts";
import { messages } from "../i18n.ts";
import { I } from "./icons.tsx";

const m = messages(
  {
    asking: "Jade has a question",
    from: (who: string) => `From ${who}`,
    recommended: "Recommended",
    placeholder: "Type your answer",
    skip: "Skip",
    next: "Next",
    submit: "Submit",
    prev: "Previous question",
    nextQuestion: "Next question",
    minimize: "Collapse the question card",
    maximize: "Expand the question card",
    dismiss: "Dismiss all questions; jade carries on with its best judgment",
    incomplete: "Please complete this question first.",
    unanswered: "Pick an option or type an answer.",
  },
  {
    asking: "Jade 的问题",
    from: (who) => `来自 ${who}`,
    recommended: "推荐",
    placeholder: "输入你的答案",
    skip: "跳过",
    next: "下一题",
    submit: "提交",
    prev: "上一题",
    nextQuestion: "下一题",
    minimize: "收起问题卡片",
    maximize: "展开问题卡片",
    dismiss: "放弃整组问题，jade 会按自己的判断继续",
    incomplete: "请先完成这道问题。",
    unanswered: "请选择一个选项或填写自定义答案。",
  },
);

/** 选项名字末尾的 "(Recommended)"、"（推荐）"：显示成标签，回答里不带 */
export function recommendedLabel(label: string): { label: string; recommended: boolean } {
  const suffix = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i;
  return suffix.test(label) ? { label: label.replace(suffix, ""), recommended: true } : { label, recommended: false };
}

/** 一个问题的草稿：选了第几个选项、自己写的、是不是跳过了 */
interface Draft {
  picked?: number;
  custom: string;
  skipped: boolean;
}

export function Ask(props: { app: App; key: number; p: AskParams }) {
  const qs = () => props.p.questions;
  const [index, setIndex] = createSignal(0);
  // 第一个选项是推荐的：开始就选上（还是草稿，用户可以改）
  const [drafts, setDrafts] = createSignal<Draft[]>(qs().map((q) => ({ ...(q.options[0] && recommendedLabel(q.options[0].label).recommended ? { picked: 0 } : {}), custom: "", skipped: false })));
  const [error, setError] = createSignal<string>();
  const [minimized, setMinimized] = createSignal(false);
  const q = () => qs()[index()]!;
  const draft = () => drafts()[index()]!;

  let body: HTMLDivElement | undefined;
  let field: HTMLTextAreaElement | undefined;

  const answered = (d: Draft) => d.picked !== undefined || d.custom.trim() !== "";
  const completed = (d: Draft) => answered(d) || d.skipped;
  const last = () => index() === qs().length - 1;

  const go = (i: number) => {
    if (i === index()) return;
    setIndex(i);
    setError(undefined);
    if (body) body.scrollTop = 0;
  };

  const update = (fn: (d: Draft) => Draft, next = index()) => {
    setDrafts((all) => all.map((d, i) => (i === index() ? fn(d) : d)));
    setError(undefined);
    go(next);
  };

  /** 一个问题的回答：选项的名字（不带推荐标记），或自己写的；跳过的是空字符串 */
  const answerOf = (d: Draft, i: number): string => {
    if (d.skipped) return "";
    const custom = d.custom.trim();
    if (custom) return custom;
    return recommendedLabel(qs()[i]!.options[d.picked!]!.label).label;
  };

  const submit = (all = drafts()) => {
    const missing = all.findIndex((d) => !completed(d));
    if (missing >= 0) {
      go(missing);
      setError(m().incomplete);
      return;
    }
    props.app.answer(props.key, all.map(answerOf));
  };

  const choose = (k: number) => update(() => ({ picked: k, custom: "", skipped: false }), last() ? index() : index() + 1);

  const proceed = () => {
    if (!answered(draft())) return setError(m().unanswered);
    if (!last()) return go(index() + 1);
    submit();
  };

  const skip = () => {
    const all = drafts().map((d, i) => (i === index() ? { custom: "", skipped: true } : d));
    setDrafts(all);
    setError(undefined);
    if (!last()) go(index() + 1);
    else submit(all);
  };

  const dismiss = () => props.app.answer(props.key);

  const onType = (el: HTMLTextAreaElement) => {
    const v = el.value;
    // 自己写的和选项互斥：写了就不再选着选项
    setDrafts((all) => all.map((d, i) => (i === index() ? { custom: v, skipped: false, ...(v.trim() ? {} : d.picked !== undefined ? { picked: d.picked } : {}) } : d)));
    setError(undefined);
    grow(el);
  };

  const grow = (el: HTMLTextAreaElement) => {
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 144)}px`;
  };

  // 数字键选第几个选项（焦点不在输入框里时）
  const onKey = (e: KeyboardEvent) => {
    if (minimized() || props.app.state.settings || props.app.state.dialogs.some((d) => d.confirm) || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable)) return;
    if (!/^[1-9]$/.test(e.key)) return;
    const k = Number(e.key) - 1;
    if (k < q().options.length) choose(k);
    else if (k === q().options.length) field?.focus();
    else return;
    e.preventDefault();
  };
  onMount(() => window.addEventListener("keydown", onKey));
  onCleanup(() => window.removeEventListener("keydown", onKey));

  const header = createMemo(() => q().header || (props.p.from ? m().from(props.p.from) : m().asking));

  return (
    <section class={`ask ${minimized() ? "minimized" : ""}`} aria-label={q().question}>
      <header class="ask-head">
        <div class="ask-heading">
          <div class="ask-eyebrow">{header()}</div>
          <Show when={minimized()}>
            <h2 class="ask-title clamp">{q().question}</h2>
          </Show>
        </div>
        <div class="ask-head-actions">
          <button class="ask-icon-btn" title={minimized() ? m().maximize : m().minimize} aria-label={minimized() ? m().maximize : m().minimize} aria-expanded={!minimized()} onClick={() => setMinimized(!minimized())}>
            <Show when={minimized()} fallback={<I.expanded size={15} />}>
              <I.up size={15} />
            </Show>
          </button>
          <button class="ask-icon-btn" title={m().dismiss} aria-label={m().dismiss} onClick={dismiss}>
            <I.close size={15} />
          </button>
        </div>
      </header>

      <Show when={!minimized()}>
        <div class="ask-body" ref={body}>
          <h2 class="ask-title">{q().question}</h2>
          <div class="ask-options" role="radiogroup" aria-label={q().question}>
            <For each={q().options}>
              {(o, k) => {
                const shown = () => recommendedLabel(o.label);
                const selected = () => draft().picked === k() && !draft().custom.trim();
                return (
                  <button
                    class={`ask-option ${selected() ? "selected" : ""}`}
                    role="radio"
                    aria-checked={selected()}
                    onClick={() => choose(k())}
                    onKeyDown={(e) => {
                      // 焦点在选项上按 Enter：交整组（同 dsh）
                      if (e.key !== "Enter") return;
                      e.preventDefault();
                      submit();
                    }}
                  >
                    <span class="ask-number">{k() + 1}</span>
                    <span class="ask-copy">
                      <span class="ask-line">
                        <span class="ask-label">{shown().label}</span>
                        <Show when={shown().recommended}>
                          <span class="ask-badge">{m().recommended}</span>
                        </Show>
                      </span>
                      <Show when={o.description?.trim()}>
                        <span class="ask-desc">{o.description}</span>
                      </Show>
                    </span>
                  </button>
                );
              }}
            </For>
            <div class={`ask-custom ${draft().custom.trim() ? "active" : ""} ${draft().picked !== undefined && !draft().custom.trim() ? "yielded" : ""}`} onClick={() => field?.focus()}>
              <span class="ask-number" aria-hidden="true">
                <I.pencil size={12} />
              </span>
              {/* 换题时换一个输入框：内容、高度跟着那一题 */}
              <Show when={index() + 1} keyed>
                {(_: number) => (
                  <textarea
                    ref={(el) => {
                      field = el;
                      queueMicrotask(() => grow(el));
                    }}
                    rows={1}
                    value={draft().custom}
                    placeholder={m().placeholder}
                    onInput={(e) => onType(e.currentTarget)}
                    onKeyDown={(e) => {
                      // 输入法在选字时的 Enter 不算；Shift+Enter 换行
                      if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.keyCode === 229) return;
                      e.preventDefault();
                      proceed();
                    }}
                  />
                )}
              </Show>
            </div>
          </div>
        </div>

        <footer class="ask-foot">
          <div class="ask-pager">
            <Show when={qs().length > 1}>
              <button class="ask-icon-btn" aria-label={m().prev} title={m().prev} disabled={index() === 0} onClick={() => go(index() - 1)}>
                <I.left size={15} />
              </button>
              <span class="ask-progress">
                {index() + 1} / {qs().length}
              </span>
              <button class="ask-icon-btn" aria-label={m().nextQuestion} title={m().nextQuestion} disabled={last()} onClick={() => go(index() + 1)}>
                <I.collapsed size={15} />
              </button>
            </Show>
          </div>
          <div class="ask-feedback" role="status">
            {error()}
          </div>
          <div class="ask-actions">
            <button onClick={skip}>{m().skip}</button>
            <button class="primary" disabled={!answered(draft())} onClick={proceed}>
              {last() ? m().submit : m().next}
            </button>
          </div>
        </footer>
      </Show>
    </section>
  );
}
