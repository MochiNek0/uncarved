// 输入框：回车发送（和终端里一样：命令、简写、模型工作时并进这一轮、否则排队，都在 jade 那边），Shift+回车换行，
// Esc 中止（session/abort）。插件改输入框（draft/set、draft/insert）时照着改；变了就告诉 jade（draft/changed）。
// "/" 开头时列命令，打了补全的触发字符（例如 "@"）时列候选（desktop.md 5.2、5.3）；图片可以粘贴、选、拖进来，
// 拖进来的别的文件插入 "@路径"（由 jade/mentions 处理）。
// 没发出去的字和图片按会话记着：换到别的会话再回来还在。平时三行，右上角的按钮把它放大，写长的要求时看得全

import { createPathRanker, mentionAt, mentionDir, mentionText } from "../mentions.ts";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import type { App, Attachment } from "../app.ts";
import { hostText } from "../host-text.ts";
import { locale, messages } from "../i18n.ts";
import { resolveText, slots } from "../slots.ts";
import type { SessionState } from "../store.ts";
import { I } from "./icons.tsx";
import { createWebContext, SlotIcon, SlotMount } from "./Slots.tsx";
import { Txt } from "./Txt.tsx";
import { viewImage } from "./Viewer.tsx";

const m = messages(
  {
    placeholder: (extra: string) => `Ask jade to do something. / for commands${extra ? `, ${extra}` : ""}`,
    triggerFor: (trigger: string, label: string) => `${trigger} for ${label}`,
    sep: ", ",
    takeBack: "Take back",
    remove: "Remove",
    toAccept: "to accept",
    attach: "Attach images",
    grow: "Expand the input box",
    shrink: "Shrink the input box",
    stop: "Stop (Esc)",
    sendBusy: "Send (given to jade while it works, or queued)",
    send: "Send (Enter)",
  },
  {
    placeholder: (extra) => `让 jade 做点什么。输入 / 列出命令${extra ? `，${extra}` : ""}`,
    triggerFor: (trigger, label) => `${trigger} 选 ${label}`,
    sep: "，",
    takeBack: "撤回",
    remove: "移除",
    toAccept: "接受",
    attach: "附加图片",
    grow: "放大输入框",
    shrink: "缩小输入框",
    stop: "停止 (Esc)",
    sendBusy: "发送（jade 正在工作时交给它，或排队）",
    send: "发送 (Enter)",
  },
);

/** 列表最多显示这么多行 */
const SHOWN = 12;

/** 外壳给的：选图片、读图片、听拖进窗口的文件（Tauri 一侧） */
export interface Files {
  pickImages(): Promise<string[]>;
  readImage(path: string): Promise<Attachment>;
  onDrop(handler: (paths: string[]) => void): () => void;
}

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

/** 每个会话没发出去的字和图片（没开会话时按工作区记）：换会话、输入框换了位置（空会话在中间）都还在 */
const drafts = new Map<string, { text: string; images: Attachment[] }>();

/** 浏览器里的图片（粘贴的）转成附件 */
export async function attachmentOf(file: Blob, name: string): Promise<Attachment> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return { data: base64(bytes), mediaType: file.type, name, url: URL.createObjectURL(file) };
}

export function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** 拖进来的文件在工作区里时写成相对路径（和 "@" 的候选一样），用正斜杠 */
export function relative(path: string, cwd: string | undefined): string {
  const p = path.replaceAll("\\", "/");
  if (!cwd) return p;
  const dir = `${cwd.replaceAll("\\", "/").replace(/\/+$/, "")}/`;
  // Windows 的路径不分大小写
  const same = /^[A-Za-z]:/.test(dir) ? p.toLowerCase().startsWith(dir.toLowerCase()) : p.startsWith(dir);
  return same ? p.slice(dir.length) : p;
}

type Pick ={ label: string; hint?: string; insert: string; run?: boolean; more?: boolean };

export function Composer(props: { app: App; s?: SessionState; files?: Files }) {
  const [text, setText] = createSignal("");
  const [cursor, setCursor] = createSignal(0);
  const [images, setImages] = createSignal<Attachment[]>([]);
  const [at, setAt] = createSignal(0);
  /** Esc 收起了列表：输入变了再显示 */
  const [hidden, setHidden] = createSignal(false);
  /** 放大了：写长的要求时看得全；发出去后还原 */
  const [big, setBig] = createSignal(false);
  let area!: HTMLTextAreaElement;

  const ws = () => (props.s ? props.s.ws : props.app.currentWs());
  const w = () => (ws() ? props.app.state.workspaces[ws()!] : undefined);
  /** 草稿记在哪：会话，没开会话时是工作区 */
  const draftKey = () => (props.s ? props.s.id : `ws:${ws() ?? ""}`);

  const set = (value: string, caret = value.length) => {
    setText(value);
    setCursor(caret);
    setHidden(false);
    if (props.s) props.app.draftChanged(props.s.id, value);
  };

  /** 记下 key 的草稿；空的不记 */
  const save = (key: string) => {
    if (text() || images().length) drafts.set(key, { text: text(), images: images() });
    else drafts.delete(key);
  };
  /** 换成 key 的草稿（没有就是空的） */
  const load = (key: string) => {
    const was = props.s?.was;
    const d = drafts.get(key) ?? (was === undefined ? undefined : drafts.get(was));
    if (was !== undefined) drafts.delete(was);
    // 两边都是空的：什么都不用做（也不用告诉 jade）
    if (!d && !text() && !images().length) return;
    set(d?.text ?? "");
    setImages(d?.images ?? []);
  };

  /** 在光标处插入 */
  const insert = (more: string) => {
    const c = area.selectionStart ?? text().length;
    set(text().slice(0, c) + more + text().slice(c), c + more.length);
    // 改了内容以后浏览器把光标放到最后：放回插进去的字后面，接着说的才接在那里
    queueMicrotask(() => area.setSelectionRange(cursor(), cursor()));
  };
  // jade 改输入框
  createEffect(
    on(
      () => props.s?.draft.version,
      () => {
        const d = props.s?.draft;
        if (!d || d.version === 0) return;
        if (!d.insert) set(d.text);
        else insert(d.text);
        area.focus();
      },
      { defer: true },
    ),
  );
  // 插件的浏览器一半要插字（WebContext.insertDraft）
  createEffect(
    on(
      () => props.app.draftInsert(),
      (d) => {
        if (!d) return;
        insert(d.text);
        area.focus();
      },
      { defer: true },
    ),
  );
  /** 现在的草稿键：卸掉时用它，不再读 props.s（会话关掉时外面 <Show> 的 s() 已经读不得，读了抛 "Stale read"，整次更新中断） */
  let currentKey: string | undefined;
  // 换了会话：先记下原来那个的草稿，再换成这个的；打开会话就能直接打字
  createEffect(
    on(draftKey, (key, prev) => {
      if (prev !== undefined) save(prev);
      currentKey = key;
      load(key);
      queueMicrotask(() => area?.focus({ preventScroll: true }));
    }),
  );
  // 输入框换了位置（空会话的中间 → 下面）、整个卸掉时：草稿留着
  onCleanup(() => {
    if (currentKey !== undefined) save(currentKey);
  });

  // ---------- "/" 命令 ----------
  const commandQuery = () => /^\/(\S*)$/.exec(text())?.[1];
  const commandPicks = createMemo<Pick[]>(() => {
    const q = commandQuery()?.toLowerCase();
    if (q === undefined) return [];
    const hidden = slots.hiddenCommands();
    const all = (w()?.commands ?? []).filter((c) => !hidden.has(c.name));
    const starts = all.filter((c) => c.name.toLowerCase().startsWith(q));
    const contains = all.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q));
    return [...starts, ...contains].slice(0, SHOWN).map((c) => ({
      label: `/${c.name}${c.args ? ` ${c.args}` : ""}`,
      hint: c.description && hostText(c.description),
      insert: `/${c.name}${c.args ? " " : ""}`,
      run: !c.args,
    }));
  });

  // ---------- 补全（"@" 文件等） ----------
  const triggers = () => (w()?.completions ?? []).map((c) => c.trigger);
  const mention = () => (commandQuery() === undefined ? mentionAt(text(), cursor(), triggers()) : undefined);
  const rank = createPathRanker();
  /** 取过的候选：按 触发字符 + 目录 记着，输入框换了一段补全再取 */
  const [cands, setCands] = createSignal<{ key: string; list: string[] }>();
  createEffect(
    on(
      () => {
        const m = mention();
        return m ? `${m.trigger}\u0000${mentionDir(m.query) ?? ""}` : undefined;
      },
      (key) => {
        if (key === undefined || cands()?.key === key || !ws()) return;
        const [trigger, dir] = key.split("\u0000") as [string, string];
        void props.app.candidates(ws()!, trigger, dir || undefined).then((list) => {
          if (mention()) setCands({ key, list });
        });
      },
    ),
  );
  const mentionPicks = createMemo<Pick[]>(() => {
    const m = mention();
    const c = cands();
    if (!m || !c || !c.key.startsWith(`${m.trigger}\u0000`)) return [];
    return rank(c.list, m.query.replaceAll("\\", "/"), SHOWN).map((p) => ({ label: p, insert: p, more: p.endsWith("/") }));
  });
  const completionHint = () => {
    const m = mention();
    const hint = m && w()?.completions?.find((c) => c.trigger === m.trigger)?.hint;
    return hint ? hostText(hint) : undefined;
  };

  const picks = () => (hidden() ? [] : commandPicks().length ? commandPicks() : mentionPicks());
  createEffect(on(picks, () => setAt(0)));

  const choose = (p: Pick, enter: boolean) => {
    const m = mention();
    if (m) {
      // 目录：接着补全它下面的
      const inserted = mentionText(m.trigger, p.insert) + (p.more ? "" : " ");
      const before = text().slice(0, m.start) + inserted;
      set(before + text().slice(cursor()), before.length);
    } else if (enter && p.run) {
      set(p.insert);
      send();
      return;
    } else set(p.insert);
    queueMicrotask(() => {
      area.focus();
      area.setSelectionRange(cursor(), cursor());
    });
  };

  // ---------- 图片 ----------
  const addImages = (list: Attachment[]) => setImages([...images(), ...list]);
  const removeImage = (i: number) => {
    const img = images()[i];
    if (img) URL.revokeObjectURL(img.url);
    setImages(images().filter((_, n) => n !== i));
  };
  const readPaths = async (paths: string[]) => {
    const files = props.files;
    if (!files) return;
    const out: Attachment[] = [];
    for (const p of paths) {
      try {
        out.push(await files.readImage(p));
      } catch (e) {
        props.app.toast(e instanceof Error ? e.message : String(e));
      }
    }
    addImages(out);
  };
  const attach = async () => {
    const paths = (await props.files?.pickImages()) ?? [];
    await readPaths(paths);
    area.focus();
  };
  const onPaste = (e: ClipboardEvent) => {
    const files = [...(e.clipboardData?.files ?? [])].filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
    if (!files.length) return;
    e.preventDefault();
    void Promise.all(files.map((f, i) => attachmentOf(f, f.name || `pasted-${i + 1}.${f.type.slice(6)}`))).then(addImages);
  };
  // 拖进窗口：图片当附件，别的文件插入 "@路径"
  if (props.files) {
    const off = props.files.onDrop((paths) => {
      void readPaths(paths.filter((p) => IMAGE.test(p)));
      const others = paths.filter((p) => !IMAGE.test(p));
      if (!others.length) return;
      const c = cursor();
      const add = others.map((p) => mentionText("@", relative(p, w()?.cwd))).join(" ");
      const before = text().slice(0, c);
      const lead = before && !/\s$/.test(before) ? " " : "";
      set(`${before}${lead}${add} ${text().slice(c)}`, c + lead.length + add.length + 1);
      area.focus();
    });
    onCleanup(off);
  }

  const send = () => {
    const t = text();
    const imgs = images();
    if (!t.trim() && !imgs.length) return;
    set("");
    setImages([]);
    setBig(false);
    drafts.delete(draftKey());
    void props.app.submit(t, imgs).then((ok) => {
      if (ok) for (const i of imgs) URL.revokeObjectURL(i.url);
      // 没发出去（例如模型看不了图）：放回来
      else if (!text() && !images().length) {
        set(t);
        setImages(imgs);
      }
    });
  };

  /** 插件给的建议（jade/suggest 的 draft/hint）：输入框空着、没在跑时显示，Tab 或 → 接受（和终端里一样） */
  const hinting = () => !!props.s?.hint && !props.s.busy && text() === "" && !images().length;

  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (((e.key === "Tab" && !e.shiftKey) || e.key === "ArrowRight") && hinting()) {
      e.preventDefault();
      set(props.s!.hint!);
      return;
    }
    const list = picks();
    if (list.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setAt((at() + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        choose(list[at()]!, e.key === "Enter");
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setHidden(true);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    } else if (e.key === "Escape" && props.s) {
      e.preventDefault();
      props.app.abort(props.s.id);
    }
  };
  const track = (e: { currentTarget: HTMLTextAreaElement }) => setCursor(e.currentTarget.selectionStart ?? 0);

  const placeholder = () => {
    if (hinting()) return props.s!.hint!;
    const extra = (w()?.completions ?? []).map((c) => m().triggerFor(c.trigger, hostText(c.label))).join(m().sep);
    return m().placeholder(extra);
  };

  return (
    <div class="composer">
      <Show when={props.s && Object.keys(props.s.panels).length > 0}>
        <div class="panels">
          <For each={Object.entries(props.s!.panels)}>
            {([, t]) => (
              <div class="panel">
                <Txt t={t} />
              </div>
            )}
          </For>
        </div>
      </Show>
      <Show when={props.s?.queued.length}>
        <div class="queued">
          <For each={props.s!.queued}>{(q) => <div class="queued-msg">{q}</div>}</For>
          <button class="link" onClick={() => props.app.unqueue(props.s!.id)}>
            {m().takeBack}
          </button>
        </div>
      </Show>
      <div class={`input-box ${big() ? "big" : ""}`}>
        <button class="icon-button grow" title={big() ? m().shrink : m().grow} aria-label={big() ? m().shrink : m().grow} aria-pressed={big()} onClick={() => (setBig(!big()), area.focus())}>
          <Show when={big()} fallback={<I.grow size={13} />}>
            <I.shrink size={13} />
          </Show>
        </button>
        <Show when={picks().length}>
          <div class="picks" role="listbox">
            <For each={picks()}>
              {(p, i) => (
                <div class={`pick ${i() === at() ? "selected" : ""}`} role="option" onMouseEnter={() => setAt(i())} onMouseDown={(e) => (e.preventDefault(), choose(p, false))}>
                  <span class="pick-label">{p.label}</span>
                  <Show when={p.hint}>
                    <span class="hint">{p.hint}</span>
                  </Show>
                </div>
              )}
            </For>
            <Show when={!commandPicks().length && completionHint()}>
              <div class="picks-foot t-dim">{completionHint()}</div>
            </Show>
          </div>
        </Show>
        <Show when={images().length}>
          <div class="attachments">
            <For each={images()}>
              {(img, i) => (
                <div class="attachment" title={img.name}>
                  <img src={img.url} alt={img.name} onClick={() => viewImage(img.url, img.name)} />
                  <button class="icon-button remove" title={m().remove} onClick={() => removeImage(i())}>
                    <I.close size={13} />
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>
        <Show when={hinting()}>
          <span class="hint-keys t-dim">
            <kbd>Tab</kbd> {m().toAccept}
          </span>
        </Show>
        <textarea ref={area} rows={3} value={text()} placeholder={placeholder()} onInput={(e) => (set(e.currentTarget.value, e.currentTarget.selectionStart ?? 0), track(e))} onKeyDown={onKey} onKeyUp={track} onClick={track} onPaste={onPaste} />
        <ComposerSlots app={props.app} align="above" />
        <div class="input-actions">
          <Show when={props.files}>
            <button class="icon-button" title={m().attach} onClick={() => void attach()}>
              <I.attach />
            </button>
          </Show>
          <ComposerSlots app={props.app} align="left" />
          <span class="spacer" />
          <ComposerSlots app={props.app} align="right" />
          <Show when={props.s?.busy}>
            <button class="round stop" onClick={() => props.app.abort(props.s!.id)} title={m().stop}>
              <I.stop size={13} />
            </button>
          </Show>
          <button class="round send" disabled={!text().trim() && !images().length} onClick={send} title={props.s?.busy ? m().sendBusy : m().send}>
            <I.send />
          </button>
        </div>
      </div>
    </div>
  );
}

/** 插件注册在输入框操作栏左侧/右侧的按钮或自定义控件，操作栏上面的一行（composer 插槽） */
function ComposerSlots(props: { app: App; align: "left" | "right" | "above" }) {
  return (
    <For each={slots.composer(props.align)}>
      {(act) => {
        const ctx = createWebContext(props.app, act.plugin);
        onCleanup(() => ctx.disposeAll());
        const visible = () => {
          if (!act.when) return true;
          try {
            return act.when(ctx) !== false;
          } catch (e) {
            console.warn(`plugin ${act.plugin} composer.when failed:`, e);
            return false;
          }
        };
        const run = () => {
          if (!act.run) return;
          Promise.resolve()
            .then(() => act.run!(ctx))
            .catch((e: unknown) => props.app.toast(e instanceof Error ? e.message : String(e)));
        };
        return (
          <Show when={visible()}>
            <Show
              when={act.render}
              fallback={
                <button class="icon-button" title={resolveText(act.title, locale())} aria-label={resolveText(act.title, locale())} onClick={run}>
                  <SlotIcon name={act.icon} size={15} />
                </button>
              }
            >
              {(render) => (
                <SlotMount
                  class={props.align === "above" ? "composer-row-slot" : "composer-action-slot"}
                  plugin={act.plugin}
                  key={`${act.plugin}:${act.id}`}
                  context={() => createWebContext(props.app, act.plugin)}
                  render={(el, c) => render()(el, c)}
                />
              )}
            </Show>
          </Show>
        );
      }}
    </For>
  );
}
