// 输入框：回车发送（和终端里一样：命令、简写、模型工作时并进这一轮、否则排队，都在 jade 那边），Shift+回车换行，
// Esc 中止（session/abort）。插件改输入框（draft/set、draft/insert）时照着改；变了就告诉 jade（draft/changed）。
// "/" 开头时列命令，打了补全的触发字符（例如 "@"）时列候选（desktop.md 5.2、5.3）；图片可以粘贴、选、拖进来，
// 桌面版选的、拖进来的别的文件插入 "@路径"（由 jade/mentions 处理）。
// 没发出去的字和图片按会话记着：换到别的会话再回来还在。平时三行，右上角的按钮把它放大，写长的要求时看得全

import { createPathRanker, mentionAt, mentionDir, mentionText } from "../mentions.ts";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import type { App, Attachment } from "../app.ts";
import { appendDraft, composing, type Draft, drafts, giveBack, type Taker, takers } from "../drafts.ts";
import { hostText } from "../host-text.ts";
import { locale, messages } from "../i18n.ts";
import { sendableImage } from "../images.ts";
import { savedDraft, saveDraft } from "../resume.ts";
import { recall, sentTexts } from "../recall.ts";
import { sizeText, splitFiles, startUpload, withFiles, type SendFile, type Upload } from "../uploads.ts";
import { touch } from "../prefs.ts";
import { resolveText, slots } from "../slots.ts";
import { reuse } from "../steps.ts";
import { overlayDialog, type SessionState } from "../store.ts";
import { I } from "./icons.tsx";
import { createWebContext, SlotIcon, SlotMount } from "./Slots.tsx";
import { viewing } from "./Viewer.tsx";
import { Txt } from "./Txt.tsx";
import { viewImage } from "./Viewer.tsx";

const m = messages(
  {
    placeholderShort: "Ask jade to do something",
    placeholder: (extra: string) => `Ask jade to do something. / for commands${extra ? `, ${extra}` : ""}`,
    triggerFor: (trigger: string, label: string) => `${trigger} for ${label}`,
    sep: ", ",
    takeBack: "Take back",
    remove: "Remove",
    toAccept: "to accept",
    useHint: "Use this",
    attachFiles: "Attach images or files",
    uploading: (percent: number) => `Uploading ${percent}%`,
    uploadFailed: "Upload failed",
    notUploaded: "Wait for the files to finish uploading, or remove those that failed",
    grow: "Expand the input box",
    shrink: "Shrink the input box",
    stop: "Stop (Esc)",
    sendBusy: "Send (given to jade while it works, or queued)",
    send: "Send (Enter)",
  },
  {
    placeholderShort: "让 jade 做点什么",
    placeholder: (extra) => `让 jade 做点什么。输入 / 列出命令${extra ? `，${extra}` : ""}`,
    triggerFor: (trigger, label) => `${trigger} 选 ${label}`,
    sep: "，",
    takeBack: "撤回",
    remove: "移除",
    toAccept: "接受",
    useHint: "用这条",
    attachFiles: "附加图片或文件",
    uploading: (percent) => `正在上传 ${percent}%`,
    uploadFailed: "上传失败",
    notUploaded: "等文件传完再发，传失败的先去掉",
    grow: "放大输入框",
    shrink: "缩小输入框",
    stop: "停止 (Esc)",
    sendBusy: "发送（jade 正在工作时交给它，或排队）",
    send: "发送 (Enter)",
  },
);

/** 列表最多显示这么多行 */
const SHOWN = 12;

/** 外壳给的：桌面版选文件（给路径）、按路径读图片、听拖进窗口的文件；浏览器选任何文件，图片以外的传到 jade 这台电脑上 */
export interface Files {
  pick(): Promise<(string | File)[]>;
  upload?: SendFile;
  readImage?(path: string): Promise<Attachment>;
  onDrop?(handler: (paths: string[]) => void): () => void;
}

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

/** 会话删掉了：它的草稿不会再用 */
export function dropDraft(key: string): void {
  const d = drafts.get(key);
  for (const i of d?.images ?? []) URL.revokeObjectURL(i.url);
  for (const f of d?.files ?? []) f.cancel();
  drafts.delete(key);
  saveDraft(key, "");
}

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
/** 每打一个字列表都重新算：还在的行留着，不整列重画 */
const samePicks = (prev: Pick[], next: Pick[]) => reuse(prev, next, (p) => p.label, (a, b) => a.hint === b.hint && a.insert === b.insert && a.run === b.run && a.more === b.more);

export function Composer(props: { app: App; s?: SessionState; files?: Files }) {
  const [text, setText] = createSignal("");
  const [cursor, setCursor] = createSignal(0);
  const [images, setImages] = createSignal<Attachment[]>([]);
  const [files, setFiles] = createSignal<Upload[]>([]);
  const empty = () => !text().trim() && !images().length && !files().length;
  const allSent = () => files().every((f) => f.path() !== undefined);
  const [at, setAt] = createSignal(0);
  /** Esc 收起了列表：输入变了再显示 */
  const [hidden, setHidden] = createSignal(false);
  /** 放大了：写长的要求时看得全；发出去后还原 */
  const [big, setBig] = createSignal(false);
  /** 触屏上字多了才有放大的按钮：平时输入框一行，跟着内容长高 */
  const growable = () => !touch() || big() || text().length > 80 || text().split("\n").length > 3;
  let area!: HTMLTextAreaElement;

  const ws = () => (props.s ? props.s.ws : props.app.currentWs());
  const w = () => (ws() ? props.app.state.workspaces[ws()!] : undefined);
  /** 草稿记在哪：会话，没开会话时是工作区 */
  const draftKey = () => (props.s ? props.s.id : `ws:${ws() ?? ""}`);

  /** 正在翻的那条；list 是开始翻的时候的，翻到一半来了新消息不错位。输入框的内容一变（set）就不算在翻了 */
  let browsing: { key: string; list: string[]; at: number; text: string } | undefined;

  const set = (value: string, caret = value.length) => {
    browsing = undefined;
    setText(value);
    setCursor(caret);
    setHidden(false);
    saveDraft(draftKey(), value);
    if (props.s) props.app.draftChanged(props.s.id, value);
  };

  /** 记下 key 的草稿；空的不记 */
  const save = (key: string) => {
    if (text() || images().length || files().length) drafts.set(key, { text: text(), images: images(), files: files() });
    else drafts.delete(key);
  };
  /** 换成 key 的草稿（没有就是空的） */
  const load = (key: string) => {
    const from = props.s?.draftFrom;
    if (from !== undefined) {
      // 点了新会话、等 jade 的时候在空白页上写的
      const d = drafts.get(from);
      drafts.delete(from);
      saveDraft(from, "");
      props.app.tookDraft(key);
      if (d) drafts.set(key, d);
    }
    const was = props.s?.was;
    const d = drafts.get(key) ?? (was === undefined ? undefined : drafts.get(was));
    if (was !== undefined) {
      drafts.delete(was);
      saveDraft(was, "");
    }
    // 页面重新加载过：上次没发出的字
    const kept = d ? undefined : savedDraft(key);
    // 两边都是空的：什么都不用做（也不用告诉 jade）
    if (!d && !kept && !text() && !images().length && !files().length) return;
    set(d?.text ?? kept ?? "");
    setImages(d?.images ?? []);
    setFiles(d?.files ?? []);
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
      // 触屏上不自己弹出键盘，盖住对话
      if (!touch()) queueMicrotask(() => area?.focus({ preventScroll: true }));
    }),
  );
  // 没发出去的还回来（giveBack）
  const take: Taker = (key, add) => {
    if (key !== currentKey) return false;
    const d: Draft = add({ text: text(), images: images(), files: files() });
    set(d.text);
    setImages(d.images);
    setFiles(d.files);
    return true;
  };
  takers.add(take);
  // 输入框换了位置（空会话的中间 → 下面）、整个卸掉时：草稿留着
  onCleanup(() => {
    takers.delete(take);
    composing(false);
    if (currentKey !== undefined) save(currentKey);
    currentKey = undefined;
  });

  // ---------- "/" 命令 ----------
  const commandQuery = () => /^\/(\S*)$/.exec(text())?.[1];
  const commandPicks = createMemo<Pick[]>((prev) => {
    const q = commandQuery()?.toLowerCase();
    if (q === undefined) return [];
    const hidden = slots.hiddenCommands();
    const all = (w()?.commands ?? []).filter((c) => !hidden.has(c.name));
    const starts = all.filter((c) => c.name.toLowerCase().startsWith(q));
    const contains = all.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q));
    return samePicks(
      prev,
      [...starts, ...contains].slice(0, SHOWN).map((c) => ({
        label: `/${c.name}${c.args ? ` ${c.args}` : ""}`,
        hint: c.description && hostText(c.description),
        insert: `/${c.name}${c.args ? " " : ""}`,
        run: !c.args,
      })),
    );
  }, []);

  // ---------- 补全（"@" 文件等） ----------
  const triggers = () => (w()?.completions ?? []).map((c) => c.trigger);
  const mention = () => (commandQuery() === undefined ? mentionAt(text(), cursor(), triggers()) : undefined);
  const rank = createPathRanker();
  /** 取过的候选：按 工作区 + 触发字符 + 目录 记着，输入框换了一段补全再取。换会话时输入框不重建，所以要带上工作区 */
  const [cands, setCands] = createSignal<{ key: string; list: string[] }>();
  const mentionKey = createMemo(() => {
    const m = mention();
    return m && ws() ? `${ws()}\u0000${m.trigger}\u0000${mentionDir(m.query) ?? ""}` : undefined;
  });
  createEffect(
    on(mentionKey, (key) => {
      if (key === undefined || cands()?.key === key) return;
      const [from, trigger, dir] = key.split("\u0000") as [string, string, string];
      void props.app.candidates(from, trigger, dir || undefined).then((list) => {
        // 等的时候换了目录、换了工作区：这一份晚到了，不要
        if (mentionKey() === key) setCands({ key, list });
      });
    }),
  );
  const mentionPicks = createMemo<Pick[]>((prev) => {
    const m = mention();
    const c = cands();
    if (!m || !c || !c.key.startsWith(`${ws()}\u0000${m.trigger}\u0000`)) return [];
    return samePicks(prev, rank(c.list, m.query.replaceAll("\\", "/"), SHOWN).map((p) => ({ label: p, insert: p, more: p.endsWith("/") })));
  }, []);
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
  /** 读图片、缩小都要一会儿，这期间可能换了会话：先记住加给哪个，返回的函数把东西加到那里 */
  const adder = () => {
    const key = draftKey();
    const ws0 = ws();
    const { app } = props;
    return (add: { images?: Attachment[]; files?: Upload[] }) => {
      const { images: imgs = [], files: ups = [] } = add;
      if (!imgs.length && !ups.length) return;
      if (key !== currentKey) return giveBack(app.draftHome(key, ws0), { text: "", images: imgs, files: ups });
      setImages([...images(), ...imgs]);
      setFiles([...files(), ...ups]);
    };
  };
  const removeImage = (i: number) => {
    const img = images()[i];
    if (img) URL.revokeObjectURL(img.url);
    setImages(images().filter((_, n) => n !== i));
  };
  /** 图片以外的文件在这台电脑上：在光标处插入 "@路径"。先记住加给哪个，同 adder */
  const mentioner = () => {
    const key = draftKey();
    const ws0 = ws();
    const cwd = w()?.cwd;
    const { app } = props;
    return (paths: string[]) => {
      if (!paths.length) return;
      const add = paths.map((p) => mentionText("@", relative(p, cwd))).join(" ");
      if (key !== currentKey) return appendDraft(app.draftHome(key, ws0), `${add} `);
      const c = cursor();
      const before = text().slice(0, c);
      const lead = before && !/\s$/.test(before) ? " " : "";
      set(`${before}${lead}${add} ${text().slice(c)}`, c + lead.length + add.length + 1);
      // 改了内容以后浏览器把光标放到最后：放回插进去的后面
      queueMicrotask(() => area.setSelectionRange(cursor(), cursor()));
    };
  };
  const readPaths = async (paths: (string | File)[], add = adder()) => {
    const host = props.files;
    const { app } = props;
    if (!host) return;
    const out: Attachment[] = [];
    for (const p of paths) {
      try {
        if (typeof p === "string") {
          if (host.readImage) out.push(await host.readImage(p));
          continue;
        }
        const image = await sendableImage(p);
        if (image) out.push(await attachmentOf(image, p.name || "image"));
        else if (host.upload) add({ files: [startUpload(p, host.upload)] });
      } catch (e) {
        app.toast(e instanceof Error ? e.message : String(e));
      }
    }
    add({ images: out });
  };
  const attach = async () => {
    const add = adder();
    const refer = mentioner();
    const picked = (await props.files?.pick()) ?? [];
    const isOther = (p: string | File): p is string => typeof p === "string" && !IMAGE.test(p);
    refer(picked.filter(isOther));
    await readPaths(picked.filter((p) => !isOther(p)), add);
    // 手机上不弹键盘：看得见刚加的图片
    if (!touch()) area.focus();
  };
  const onPaste = (e: ClipboardEvent) => {
    const files = [...(e.clipboardData?.files ?? [])].filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
    if (!files.length) return;
    e.preventDefault();
    const add = adder();
    const { app } = props;
    // 和选来的一样先缩小：高分屏的截图原样有十几 MB
    void Promise.all(files.map(async (f, i) => attachmentOf((await sendableImage(f)) ?? f, f.name || `pasted-${i + 1}.${f.type.slice(6)}`))).then((images) => add({ images }), (e: unknown) =>
      app.toast(e instanceof Error ? e.message : String(e)),
    );
  };
  // 拖进窗口：图片当附件，别的文件插入 "@路径"
  if (props.files?.onDrop) {
    const off = props.files.onDrop((paths) => {
      // 设置、插件的页、对话框、看图盖着：看不见这个输入框，不往里塞
      if (props.app.state.settings || props.app.state.page || overlayDialog(props.app.state) || viewing()) return;
      void readPaths(paths.filter((p) => IMAGE.test(p)));
      const others = paths.filter((p) => !IMAGE.test(p));
      if (!others.length) return;
      mentioner()(others);
      area.focus();
    });
    onCleanup(off);
  }

  const send = () => {
    const t = text();
    const imgs = images();
    const ups = files();
    if (empty()) return;
    if (!allSent()) return void props.app.toast(m().notUploaded);
    const ws0 = ws();
    set("");
    setImages([]);
    setFiles([]);
    setBig(false);
    let key = draftKey();
    drafts.delete(key);
    const { app } = props;
    // 等的时候可能换到别的会话、这个输入框可能卸掉了：记住发给哪个会话（没开会话时发送会先开一个）
    void app.submit(withFiles(t, ups.map((f) => ({ name: f.name, size: f.size, path: f.path()! }))), imgs, (session) => (key = session)).then((ok) => {
      if (ok) for (const i of imgs) URL.revokeObjectURL(i.url);
      // 没发出去（例如模型看不了图）：放回来
      else giveBack(app.draftHome(key, ws0), { text: t, images: imgs, files: ups });
    });
  };

  /** 插件给的建议（jade/suggest 的 draft/hint）：输入框空着、没在跑时显示，Tab 或 → 接受（和终端里一样） */
  const hinting = () => !!props.s?.hint && !props.s.busy && text() === "" && !images().length && !files().length;

  /** ↑ ↓ 翻发过的消息：输入框空着，或者翻出来的还没改、光标在两头时。别的时候是平常的移动光标 */
  const browse = (up: boolean): boolean => {
    const s = props.s;
    if (!s) return false;
    const now = browsing?.key === s.id && browsing.text === text() ? browsing : undefined;
    const caret = area.selectionStart;
    if (caret !== area.selectionEnd || (now ? caret !== 0 && caret !== text().length : text() !== "")) return false;
    // 几行的，光标走到了最前面：↓ 照常往下走
    if (!up && text().includes("\n") && caret !== text().length) return false;
    const list = now?.list ?? sentTexts(s.items.flatMap((i) => (i.kind === "user" ? [splitFiles(i.text).text] : [])));
    const next = recall(list, now?.at, up);
    // 没有更早的了：几行的让光标照常往上走，好改前面的行
    if (!next) return !!now && !text().includes("\n");
    set(next.text);
    browsing = next.at === undefined ? undefined : { key: s.id, list, at: next.at, text: next.text };
    // 翻出来的命令不弹出列表，那样 ↑ ↓ 就成了选命令
    setHidden(true);
    queueMicrotask(() => area.setSelectionRange(cursor(), cursor()));
    return true;
  };

  const onKey = (e: KeyboardEvent) => {
    // 229：Safari 里选字的那一下回车，isComposing 已经是 false
    if (e.isComposing || e.keyCode === 229) return;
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
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && browse(e.key === "ArrowUp")) {
      e.preventDefault();
      return;
    }
    // 屏幕上的键盘没有 Shift+Enter：回车换行，发送用按钮
    if (e.key === "Enter" && !e.shiftKey && !touch()) {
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
    // 手机上一行放不下怎么列命令、选文件
    if (touch()) return m().placeholderShort;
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
      <div class="composer-top">
        <ComposerSlots app={props.app} align="top" />
      </div>
      <div class={`input-box ${big() ? "big" : ""}`}>
        <Show when={growable()}>
          <button class="icon-button grow" title={big() ? m().shrink : m().grow} aria-label={big() ? m().shrink : m().grow} aria-pressed={big()} onClick={() => (setBig(!big()), area.focus())}>
            <Show when={big()} fallback={<I.grow size={13} />}>
              <I.shrink size={13} />
            </Show>
          </button>
        </Show>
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
        <Show when={images().length || files().length}>
          <div class="attachments">
            <For each={files()}>
              {(f) => (
                <div class={`attached-file ${f.failed() ? "failed" : ""}`} title={f.failed() ?? f.name}>
                  <I.file size={18} />
                  <span class="attached-text">
                    <span class="attached-name">{f.name}</span>
                    <span class="attached-size">{f.failed() ? m().uploadFailed : f.path() !== undefined ? sizeText(f.size) : m().uploading(Math.floor(f.sent() * 100))}</span>
                  </span>
                  <button class="icon-button" title={m().remove} onClick={() => (f.cancel(), setFiles(files().filter((x) => x !== f)))}>
                    <I.close size={13} />
                  </button>
                </div>
              )}
            </For>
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
          <Show
            when={touch()}
            fallback={
              <span class="hint-keys t-dim">
                <kbd>Tab</kbd> {m().toAccept}
              </span>
            }
          >
            <button class="small hint-use" onClick={() => set(props.s!.hint!)}>
              {m().useHint}
            </button>
          </Show>
        </Show>
        <textarea ref={area} rows={3} value={text()} placeholder={placeholder()} onInput={(e) => (set(e.currentTarget.value, e.currentTarget.selectionStart ?? 0), track(e))} onKeyDown={onKey} onKeyUp={track} onCompositionStart={() => composing(true)} onCompositionEnd={() => composing(false)} onClick={track} onPaste={onPaste} />
        <ComposerSlots app={props.app} align="above" />
        <div class="input-actions">
          <Show when={props.files}>
            <button class="icon-button" title={m().attachFiles} onClick={() => void attach()}>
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
          {/* 在运行、又没写东西时只有停止，占着发送的位置：发送反正按不了；一轮开始、结束时左边的模型、麦克风不挪 */}
          <Show when={!(props.s?.busy && empty())}>
            <button class="round send" disabled={empty() || !allSent()} onClick={send} title={props.s?.busy ? m().sendBusy : m().send}>
              <I.send />
            </button>
          </Show>
        </div>
      </div>
    </div>
  );
}

/** 插件注册在输入框操作栏左侧/右侧的按钮或自定义控件，操作栏上面的一行，输入框外面的上方（composer 插槽） */
function ComposerSlots(props: { app: App; align: "left" | "right" | "above" | "top" }) {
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
