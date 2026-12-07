// 卡片的块（desktop.md 4.3）：外壳只认这几种，每种有固定的画法；不认识的有 text 就当 text 画。
// omitted 的块太大没发：只有标题字段，点开时由卡片去取完整的（item/details）

import { createMemo, For, Match, Show, Switch } from "solid-js";
import { type DiffRow, parsePatch, splitRows } from "../diff.ts";
import { highlight, langOf, renderMarkdown } from "../markdown.ts";
import type { CardBlock, FileChange, Text } from "../protocol.ts";
import { Txt } from "./Txt.tsx";

/** 超过这么多行的 diff 不高亮（desktop.md 第 9 节） */
const MAX_DIFF_HIGHLIGHT = 5000;

type B<T extends CardBlock["type"]> = Extract<CardBlock, { type: T }>;
const is = <T extends CardBlock["type"]>(b: CardBlock, type: T): B<T> | false => (b.type === type && !(b as { omitted?: boolean }).omitted ? (b as B<T>) : false);

export function Blocks(props: { blocks: readonly CardBlock[]; onMore?: () => void }) {
  return (
    <div class="blocks">
      <For each={props.blocks}>{(b) => <Block b={b} onMore={props.onMore} />}</For>
    </div>
  );
}

function Block(props: { b: CardBlock; onMore?: () => void }) {
  return (
    <Switch fallback={<Show when={(props.b as { text?: Text }).text !== undefined}><div class="b-text"><Txt t={(props.b as { text?: Text }).text} /></div></Show>}>
      <Match when={(props.b as { omitted?: boolean }).omitted}>
        <button class="b-omitted" onClick={() => props.onMore?.()}>
          {omittedTitle(props.b)} · too large to show here, click to load
        </button>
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
            onClick={() => props.onMore?.()}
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

/** diff：卡片里是 unified；审阅里可以并排（split）、换行（wrap），标题由审阅自己画（head: false） */
export function Diff(props: { path: string; added: number; removed: number; patch: string; split?: boolean; wrap?: boolean; head?: boolean }) {
  const rows = createMemo(() => parsePatch(props.patch));
  const lang = () => (rows().length <= MAX_DIFF_HIGHLIGHT ? langOf(props.path) : undefined);
  const src = (r: DiffRow) => <code innerHTML={highlight(r.text, lang())} />;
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
        <table class="diff split">
          {/* table-layout: fixed 按第一行定列宽，第一行常是占整行的段头：列宽在这里给 */}
          <colgroup>
            <col class="ln-col" />
            <col />
            <col class="ln-col" />
            <col />
          </colgroup>
          <tbody>
            <For each={splitRows(rows())}>
              {(r) =>
                r.kind === "pair" ? (
                  <tr>
                    <td class={`ln ${r.left ? `d-${r.left.kind}` : "d-empty"}`}>{r.left?.old ?? ""}</td>
                    <td class={`src ${r.left ? `d-${r.left.kind}` : "d-empty"}`}>{r.left && src(r.left)}</td>
                    <td class={`ln ${r.right ? `d-${r.right.kind}` : "d-empty"}`}>{r.right?.new ?? ""}</td>
                    <td class={`src ${r.right ? `d-${r.right.kind}` : "d-empty"}`}>{r.right && src(r.right)}</td>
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
      </Show>
    </div>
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
        <div class="exit t-error">exit code {props.exitCode}</div>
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
    <table class="b-table">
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
    </table>
  );
}
