// 卡片的块（desktop.md 4.3）：外壳只认这几种，每种有固定的画法；不认识的有 text 就当 text 画。
// omitted 的块太大没发：只有标题字段，点开时由卡片去取完整的（item/details）

import { createEffect, createMemo, createSignal, For, type JSX, Match, on, onCleanup, onMount, Show, Switch } from "solid-js";
import type { App } from "../app.ts";
import { type DiffRow, parsePatch, splitRows } from "../diff.ts";
import { messages } from "../i18n.ts";
import { highlight, langOf, renderMarkdown } from "../markdown.ts";
import type { CardBlock, FileChange, Text } from "../protocol.ts";
import { slots } from "../slots.ts";
import { createWebContext, SlotMount } from "./Slots.tsx";
import { Txt } from "./Txt.tsx";
import { viewImage } from "./Viewer.tsx";

const m = messages(
  {
    omitted: "too large to show here, click to load",
    exitCode: (n: number) => `exit code ${n}`,
  },
  {
    omitted: "太大，这里不显示，点击加载",
    exitCode: (n) => `退出码 ${n}`,
  },
);

/** 超过这么多行的 diff 不高亮（desktop.md 第 9 节） */
const MAX_DIFF_HIGHLIGHT = 5000;

type B<T extends CardBlock["type"]> = Extract<CardBlock, { type: T }>;
const is = <T extends CardBlock["type"]>(b: CardBlock, type: T): B<T> | false => (b.type === type && !(b as { omitted?: boolean }).omitted ? (b as B<T>) : false);

/**
 * full：item/details 取到的完整块（图片是原图）。点图片时先用缩略图打开看图，onMore 去取，取到了换成原图
 */
export function Blocks(props: { app?: App; blocks: readonly CardBlock[]; onMore?: () => void; full?: () => readonly CardBlock[] | undefined }) {
  const view = (b: B<"image">) => {
    // 第几张图：完整的块里同一位置的那张就是它的原图
    const k = props.blocks.filter((x) => x.type === "image").indexOf(b);
    const original = () => {
      const img = props.full?.()?.filter((x) => is(x, "image"))[k] as B<"image"> | undefined;
      return img?.ref ?? b.ref;
    };
    viewImage(original, b.alt ?? "");
    if (!props.full?.()) props.onMore?.();
  };
  return (
    <div class="blocks">
      <For each={props.blocks}>{(b) => <Block {...(props.app ? { app: props.app } : {})} b={b} onMore={props.onMore} onImage={view} />}</For>
    </div>
  );
}

function Block(props: { app?: App; b: CardBlock; onMore?: () => void; onImage: (b: B<"image">) => void }) {
  const custom = () => (props.app && !(props.b as { omitted?: boolean }).omitted ? slots.block(props.b.type) : undefined);
  return (
    <Switch fallback={<Show when={(props.b as { text?: Text }).text !== undefined}><div class="b-text"><Txt t={(props.b as { text?: Text }).text} /></div></Show>}>
      <Match when={(props.b as { omitted?: boolean }).omitted}>
        <button class="b-omitted" onClick={() => props.onMore?.()}>
          {omittedTitle(props.b)} · {m().omitted}
        </button>
      </Match>
      {/* 插件通过 block 插槽注册的渲染器优先于内置画法，既可扩展新块类型，也可覆盖内置块（code/diff/markdown 等） */}
      <Match when={custom()}>
        {(r) => (
          <SlotMount
            class="b-plugin"
            plugin={r().plugin}
            key={`${r().plugin}:${JSON.stringify(props.b)}`}
            context={() => createWebContext(props.app!, r().plugin)}
            render={(el, ctx) => r().render(el, props.b as unknown as Record<string, unknown>, ctx)}
          />
        )}
      </Match>
      <Match when={is(props.b, "text")}>{(b) => <div class="b-text"><Txt t={b().text} /></div>}</Match>
      <Match when={is(props.b, "markdown")}>{(b) => <div class="b-markdown md" innerHTML={renderMarkdown(b().text)} />}</Match>
      <Match when={is(props.b, "code")}>{(b) => <Code path={b().path} lang={b().lang} text={b().text} startLine={b().startLine} />}</Match>
      <Match when={is(props.b, "diff")}>{(b) => <Diff path={b().path} added={b().added} removed={b().removed} patch={b().patch} />}</Match>
      <Match when={is(props.b, "terminal")}>{(b) => <Terminal command={b().command} output={b().output} exitCode={b().exitCode} />}</Match>
      <Match when={is(props.b, "image")}>
        {(b) => (
          <img
            class="b-image"
            src={b().ref}
            alt={b().alt ?? ""}
            // 知道宽高就先占好位置：图片载入后对话不再往下跳
            style={b().width && b().height ? { "aspect-ratio": `${b().width} / ${b().height}` } : undefined}
            onClick={() => props.onImage(b())}
          />
        )}
      </Match>
      <Match when={is(props.b, "files")}>{(b) => <Files files={b().files} />}</Match>
      <Match when={is(props.b, "table")}>{(b) => <Table columns={b().columns} rows={b().rows} />}</Match>
    </Switch>
  );
}

function omittedTitle(b: CardBlock): string {
  const r = b as { path?: string; command?: string };
  return r.path ?? (r.command ? `$ ${r.command}` : b.type);
}

export function Code(props: { path?: string; lang?: string; text: string; startLine?: number }) {
  const lines = () => props.text.split("\n").length;
  const first = () => props.startLine ?? 1;
  return (
    <div class="b-code">
      <Show when={props.path}>
        <div class="b-head">{props.path}</div>
      </Show>
      <div class="code-grid">
        <pre class="gutter">{Array.from({ length: lines() }, (_, i) => first() + i).join("\n")}</pre>
        <pre class="code">
          <code innerHTML={highlight(props.text, props.lang ?? langOf(props.path))} />
        </pre>
      </div>
    </div>
  );
}

/** 最近几个 diff 高亮过的行：审阅里切并排、换行时整块重新挂载，不重新高亮 */
const LIT_KEPT = 4;
const litKept = new Map<string, Map<string, string>>();
function litLines(patch: string, lang: string | undefined): Map<string, string> {
  const key = `${lang ?? ""}\n${patch}`;
  const lines = litKept.get(key) ?? new Map<string, string>();
  litKept.delete(key);
  litKept.set(key, lines);
  if (litKept.size > LIT_KEPT) litKept.delete(litKept.keys().next().value!);
  return lines;
}

/** diff：卡片里是 unified；审阅里可以并排（split）、换行（wrap），标题由审阅自己画（head: false） */
export function Diff(props: { path: string; added: number; removed: number; patch: string; split?: boolean; wrap?: boolean; head?: boolean }) {
  const rows = createMemo(() => parsePatch(props.patch));
  const lang = () => (rows().length <= MAX_DIFF_HIGHLIGHT ? langOf(props.path) : undefined);
  /** 每行高亮过的：并排时上下文两边各画一次、单栏和并排之间切换时，都不重新高亮 */
  const lit = createMemo(() => {
    const l = lang();
    const done = litLines(props.patch, l);
    return (r: DiffRow) => {
      const html = done.get(r.text) ?? highlight(r.text, l);
      done.set(r.text, html);
      return html;
    };
  });
  const src = (r: DiffRow) => <code innerHTML={lit()(r)} />;
  return (
    <div class={`b-diff ${props.wrap ? "wrap" : ""}`}>
      <Show when={props.head !== false}>
        <div class="b-head">
          <span>{props.path}</span>
          <span class="t-added">+{props.added}</span>
          <span class="t-removed">-{props.removed}</span>
        </div>
      </Show>
      <Show
        when={props.split}
        fallback={
          <table class="diff">
            <tbody>
              <For each={rows()}>
                {(r) => (
                  <tr class={`d-${r.kind}`}>
                    <td class="ln">{r.old ?? ""}</td>
                    <td class="ln">{r.new ?? ""}</td>
                    <td class="sign">{r.kind === "add" ? "+" : r.kind === "del" ? "-" : ""}</td>
                    <td class="src">{r.kind === "hunk" || r.kind === "note" ? r.text : src(r)}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        }
      >
        <SplitDiff rows={rows()} src={src} wrap={props.wrap} />
      </Show>
    </div>
  );
}

/**
 * 并排的 diff：左右各占一半。不换行时长的行在自己那一栏里被遮住，横着滚时两栏移同样的距离
 * （一个偏移量 --sx），下面贴着一条共用的滚动条
 */
function SplitDiff(props: { rows: DiffRow[]; src: (r: DiffRow) => JSX.Element; wrap?: boolean }) {
  let table!: HTMLTableElement;
  let bar: HTMLDivElement | undefined;
  /** 最长的一行比一栏宽出多少（px）；0 时不用滚 */
  const [over, setOver] = createSignal(0);
  /** 最长的一行多宽。量它要看每一行，不换行时它不随栏宽变：高度没变（只是拖宽窄）就用上次的 */
  let widest = 0;
  let height = -1;
  const measure = (again: boolean) => {
    const cell = props.wrap ? null : table.querySelector<HTMLElement>("td.src.half");
    if (!cell) {
      height = -1;
      return setOver(0);
    }
    const s = getComputedStyle(cell);
    const room = cell.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    if (again || table.offsetHeight !== height) {
      height = table.offsetHeight;
      widest = 0;
      for (const c of table.querySelectorAll<HTMLElement>("td.src.half > code")) widest = Math.max(widest, c.offsetWidth);
    }
    setOver(Math.max(0, Math.ceil(widest - room)));
  };
  const shift = (x: number) => table.style.setProperty("--sx", `${x}px`);
  createEffect(on([() => props.rows, () => props.wrap], () => requestAnimationFrame(() => measure(true))));
  createEffect(() => over() === 0 && shift(0));
  onMount(() => {
    const ro = new ResizeObserver(() => measure(false));
    ro.observe(table);
    // 横着的滚轮（触控板左右划、Shift+滚轮）交给下面的滚动条，两栏一起移
    const wheel = (e: WheelEvent) => {
      if (!over() || !bar) return;
      const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY : 0;
      if (!dx) return;
      e.preventDefault();
      e.stopPropagation();
      bar.scrollLeft += dx;
    };
    table.addEventListener("wheel", wheel, { passive: false });
    onCleanup(() => {
      ro.disconnect();
      table.removeEventListener("wheel", wheel);
    });
  });
  return (
    <>
      <table class="diff split" ref={table}>
        {/* table-layout: fixed 按第一行定列宽，第一行常是占整行的段头：列宽在这里给 */}
        <colgroup>
          <col class="ln-col" />
          <col />
          <col class="ln-col" />
          <col />
        </colgroup>
        <tbody>
          <For each={splitRows(props.rows)}>
            {(r) =>
              r.kind === "pair" ? (
                <tr>
                  <td class={`ln ${r.left ? `d-${r.left.kind}` : "d-empty"}`}>{r.left?.old ?? ""}</td>
                  <td class={`src half ${r.left ? `d-${r.left.kind}` : "d-empty"}`}>{r.left && props.src(r.left)}</td>
                  <td class={`ln ${r.right ? `d-${r.right.kind}` : "d-empty"}`}>{r.right?.new ?? ""}</td>
                  <td class={`src half ${r.right ? `d-${r.right.kind}` : "d-empty"}`}>{r.right && props.src(r.right)}</td>
                </tr>
              ) : (
                <tr class={`d-${r.kind}`}>
                  <td colSpan={4} class="src">
                    {r.text}
                  </td>
                </tr>
              )
            }
          </For>
        </tbody>
      </table>
      <Show when={over() > 0}>
        <div class="split-bar" ref={bar} onScroll={(e) => shift(e.currentTarget.scrollLeft)}>
          <div style={{ width: `calc(100% + ${over()}px)` }} />
        </div>
      </Show>
    </>
  );
}

function Terminal(props: { command?: string; output: string; exitCode?: number }) {
  return (
    <div class="b-terminal">
      <Show when={props.command}>
        <div class="cmd">$ {props.command}</div>
      </Show>
      <Show when={props.output}>
        <pre>{props.output}</pre>
      </Show>
      <Show when={props.exitCode !== undefined && props.exitCode !== 0}>
        <div class="exit t-error">{m().exitCode(props.exitCode!)}</div>
      </Show>
    </div>
  );
}

export function Files(props: { files: readonly FileChange[]; onOpen?: (f: FileChange) => void; current?: string }) {
  return (
    <div class={`b-files ${props.onOpen ? "openable" : ""}`}>
      <For each={props.files}>
        {(f) => (
          <div class={`file ${props.current === f.path ? "current" : ""}`} onClick={() => props.onOpen?.(f)}>
            <span class={`status s-${f.status}`}>{f.status === "added" ? "A" : f.status === "deleted" ? "D" : "M"}</span>
            <span class="path">{f.path}</span>
            <span class="t-added">+{f.added}</span>
            <span class="t-removed">-{f.removed}</span>
          </div>
        )}
      </For>
    </div>
  );
}

function Table(props: { columns: readonly string[]; rows: readonly (readonly Text[])[] }) {
  return (
    <div class="table-scroll"><div><table class="b-table">
      <thead>
        <tr>
          <For each={props.columns}>{(c) => <th>{c}</th>}</For>
        </tr>
      </thead>
      <tbody>
        <For each={props.rows}>
          {(row) => (
            <tr>
              <For each={row}>
                {(cell) => (
                  <td>
                    <Txt t={cell} />
                  </td>
                )}
              </For>
            </tr>
          )}
        </For>
      </tbody>
    </table></div></div>
  );
}
