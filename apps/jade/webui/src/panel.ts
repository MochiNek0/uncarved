// 右栏的 tab（ui/Panel.tsx）：工作区文件、文件预览、终端，按工作区分开，各自记着选中的是哪个。
// 改动（diff 审阅）也是一个 tab，但它跟着 AppState.review 走，不记在这里（id 是 DIFF）。
// 只关窗口，不关 jade；不存下来，关了窗口就没了

import { createRoot } from "solid-js";
import { createStore, produce } from "solid-js/store";
import { REVIEW_MIN } from "./prefs.ts";

export const DIFF = "diff";

/**
 * file 的 pinned：没固定的是"预览 tab"（斜体），在文件树里点别的文件时被换掉；双击文件或 tab 固定下来。
 * line：对话里点了带行号的文件链接，滚到这一行、闪一下；jump 每点一次加一，同一行再点一次也再跳
 * term 的 dir：在工作区的哪个子文件夹里开的（相对路径），没有就是工作区本身；exited：shell 退出了（tab 调暗，终端里按回车重新起）
 */
export type Tab = { id: string; ws: string } & (
  | { kind: "files" }
  | { kind: "file"; path: string; pinned: boolean; line?: number; jump?: number }
  | { kind: "term"; shell: string; label: string; dir?: string; exited?: boolean; termId?: string }
  | { kind: "plugin"; panelId: string; args?: unknown }
);

/** Tauri 一侧给右栏的（src-tauri/src/panel.rs）；测试里没有 */
export interface PanelHost {
  /**
   * path 是工作区里的相对路径（"/" 分隔，"" 是工作区本身）。checkIgnored 时问 git 哪些被忽略了（ignored），
   * 这个文件夹本身已经被忽略了时不用问
   */
  listDir(cwd: string, path: string, checkIgnored: boolean): Promise<{ entries: { name: string; dir: boolean; ignored?: true }[]; more?: true }>;
  readText(cwd: string, path: string): Promise<{ text?: string; binary?: true; tooLarge?: true }>;
  /** 读一张工作区里的图片，给一个 blob: 网址（用完 revoke） */
  imageUrl(cwd: string, path: string): Promise<string>;
  /** 下载一张网上的图片（Markdown 预览里的 logo、徽章；有缓存，见 plugins/webui/remote-image.ts），给一个 blob: 网址（用完 revoke） */
  remoteImageUrl(url: string): Promise<string>;
  /** 预览一个 HTML 文件的网址（127.0.0.1 上的预览服务，见 jade 的 plugins/webui/preview.ts）：页面里相对路径的资源照常加载；后面加 ?mode=run 时页面带运行脚本的 CSP。远程时没有：那个服务只在电脑本机上 */
  previewUrl?(cwd: string, path: string): Promise<string>;
  /** 能起的 shell，第一个是默认的 */
  shells(): Promise<{ id: string; label: string }[]>;
  startTerm(
    cwd: string,
    shell: string,
    size: { cols: number; rows: number; id?: string; /** 只是连接断了、屏幕还在：只补断着时的输出 */ resume?: boolean },
    on: { data: (d: string) => void; exit: (code: number | null) => void; ready?: (id: string, reattached: boolean) => void; replay?: (data: string) => void; /** 连接断了，shell 还在：可以带着 id 再接上 */ lost?: () => void },
  ): Promise<TermHandle>;
  /** 结束一个 shell，不管它的连接还在不在：连不上时记着，连上以后再说 */
  endTerm(id: string): void;
}

export interface TermHandle {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

/** 右栏开着时对话至少留这么宽（同 deepseek-harness 的 CENTER_MIN） */
export const MAIN_MIN = 400;

/**
 * 侧栏、对话、右栏怎么摆（照 deepseek-harness 的 computeColumns）：右栏从不盖在对话上。
 * - 地方不够时右栏先缩（最窄 REVIEW_MIN），对话至少留 MAIN_MIN；
 * - 右栏开着、三个并排还放不下时，侧栏让出来：变成抽屉（sideDrawer），用户的侧栏设置不动，
 *   右栏关了或窗口宽回来就回到原样；
 * - 窄窗口（narrow）侧栏本来就是抽屉，右栏盖满窗口（full）。
 * @param o.window 窗口宽；o.side 侧栏照用户的设置占多宽（收起时 0）；o.want 用户拖出来的右栏宽；o.open 右栏开没开
 */
export function panelLayout(o: { window: number; side: number; want: number; open: boolean; narrow: boolean }): { mode: "dock" | "full"; width: number; sideDrawer: boolean } {
  if (o.narrow) return { mode: "full", width: o.window, sideDrawer: true };
  const fits = (side: number) => o.window - side - MAIN_MIN >= REVIEW_MIN;
  const sideDrawer = o.open && o.side > 0 && !fits(o.side);
  const room = o.window - (sideDrawer ? 0 : o.side);
  if (!fits(sideDrawer ? 0 : o.side)) return { mode: "full", width: o.window, sideDrawer };
  return { mode: "dock", width: Math.min(o.want, room - MAIN_MIN), sideDrawer };
}

/**
 * Markdown 里一张图片的 src 换成工作区里的相对路径："/" 开头的从工作区算，别的从 md 文件所在的文件夹算。
 * 网址（http:、data: 等）、出了工作区的、空的给 undefined
 * @param from md 文件在工作区里的相对路径
 */
export function resolveRel(from: string, src: string): string | undefined {
  if (!src || /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith("//")) return undefined;
  let path: string;
  try {
    path = decodeURI(src.split(/[?#]/)[0]!);
  } catch {
    return undefined;
  }
  const out = path.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const seg of path.split(/[\\/]/)) {
    if (!seg || seg === ".") continue;
    if (seg !== "..") out.push(seg);
    else if (!out.pop()) return undefined;
  }
  return out.length ? out.join("/") : undefined;
}

/**
 * 对话里文件链接的路径换成工作区里的相对路径（"/" 分隔）：相对路径从工作区算，绝对路径要在工作区里面
 * （有盘符的不分大小写）。出了工作区的、空的给 undefined
 */
export function relPath(cwd: string, path: string): string | undefined {
  const norm = (p: string) => p.replace(/\\/g, "/");
  const root = norm(cwd).replace(/\/+$/, "");
  let p = norm(path.trim());
  if (/^(?:\/|[a-z]:\/)/i.test(p)) {
    const win = /^[a-z]:/i.test(root);
    const same = (x: string) => (win ? x.toLowerCase() : x);
    if (!same(p).startsWith(`${same(root)}/`)) return undefined;
    p = p.slice(root.length + 1);
  }
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg !== "..") out.push(seg);
    else if (!out.pop()) return undefined;
  }
  return out.length ? out.join("/") : undefined;
}

/**
 * 文件链接在右栏打开时用的路径：工作区里的换成相对路径（relPath），工作区外的绝对路径原样给（"/" 分隔，
 * "/D:/x" 这种去掉前面的 "/"）：右栏只读地预览它（Rust 的 panel::resolve）。出了工作区的相对路径给 undefined
 */
export function linkPath(cwd: string, path: string): string | undefined {
  const rel = relPath(cwd, path);
  if (rel) return rel;
  const p = path.trim().replace(/\\/g, "/").replace(/^\/([a-z]:\/)/i, "$1");
  return /^(?:\/|[a-z]:\/)/i.test(p) && !p.split("/").includes("..") ? p : undefined;
}

/** 绝对路径：工作区外的文件 */
export const absolute = (path: string) => /^(?:\/|[a-z]:\/)/i.test(path);

/** fileExists 读过的文件夹：每个文件夹记 5 s，一轮里新建的文件过一会儿也认得出 */
const dirs = new Map<string, { at: number; names: Promise<Set<string> | "unknown">; was?: Set<string> | undefined }>();

/**
 * 工作区里有没有这个文件（rel 是相对路径）：列它所在的文件夹看有没有这个名字（有盘符的不分大小写）。
 * 文件夹不在、读不了算没有；文件夹太大没列全时说不准，算有。
 * 过了 5 s 重新列的时候，上回就有的先算有：等列完再说的话，画着的链接每 5 s 会变回普通的字闪一下
 */
export function fileExists(host: Pick<PanelHost, "listDir">, cwd: string, rel: string, now = Date.now()): Promise<boolean> {
  const win = /^[a-z]:/i.test(cwd);
  const fold = (x: string) => (win ? x.toLowerCase() : x);
  const i = rel.lastIndexOf("/");
  // "/x" 在根目录里
  const dir = i < 0 ? "" : (rel.slice(0, i) || "/").replace(/^[a-z]:$/i, "$&/");
  const key = `${cwd}\n${fold(dir)}`;
  let c = dirs.get(key);
  if (!c || now - c.at > 5000) {
    const mine: NonNullable<typeof c> = {
      at: now,
      was: c?.was,
      names: host.listDir(cwd, dir, false).then(
        (r) => (r.more ? "unknown" : new Set(r.entries.filter((e) => !e.dir).map((e) => fold(e.name)))),
        () => new Set<string>(),
      ),
    };
    // 过期的扔掉：不然看过的文件夹越攒越多
    for (const [k, d] of dirs) if (now - d.at > 5000) dirs.delete(k);
    dirs.set(key, (c = mine));
    void mine.names.then((n) => (mine.was = n === "unknown" ? undefined : n));
  }
  const name = fold(rel.slice(i + 1));
  if (c.was?.has(name)) return Promise.resolve(true);
  return c.names.then((n) => n === "unknown" || n.has(name));
}

let next = 0;
const TERM_STORAGE_KEY = "jade.termTabs";

interface SavedTermTab {
  ws: string;
  shell: string;
  label: string;
  dir?: string;
  termId?: string;
}

function loadSavedTerms(): Tab[] {
  try {
    if (typeof sessionStorage === "undefined") return [];
    const raw = sessionStorage.getItem(TERM_STORAGE_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw) as unknown;
    if (!Array.isArray(list)) return [];
    const out: Tab[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const r = item as Partial<SavedTermTab>;
      if (typeof r.ws !== "string" || typeof r.shell !== "string" || typeof r.label !== "string") continue;
      out.push({
        id: `t${++next}`,
        ws: r.ws,
        kind: "term",
        shell: r.shell,
        label: r.label,
        ...(typeof r.dir === "string" ? { dir: r.dir } : {}),
        ...(typeof r.termId === "string" ? { termId: r.termId } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function saveTerms(tabs: readonly Tab[]): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    const saved: SavedTermTab[] = tabs
      .filter((t): t is Extract<Tab, { kind: "term" }> => t.kind === "term" && !t.exited)
      .map((t) => ({ ws: t.ws, shell: t.shell, label: t.label, ...(t.dir ? { dir: t.dir } : {}), ...(t.termId ? { termId: t.termId } : {}) }));
    if (saved.length) sessionStorage.setItem(TERM_STORAGE_KEY, JSON.stringify(saved));
    else sessionStorage.removeItem(TERM_STORAGE_KEY);
  } catch {}
}

export const panel = createRoot(() => {
  // changed：每个工作区的一轮结束、改了文件时加一，文件树和预览跟着重读
  const initialTabs = loadSavedTerms();
  const initialActive: Record<string, string> = {};
  for (const t of initialTabs) initialActive[t.ws] = t.id;
  const [st, set] = createStore<{ tabs: Tab[]; active: Record<string, string>; changed: Record<string, number> }>({ tabs: initialTabs, active: initialActive, changed: {} });
  const add = (tab: Tab) => {
    set(
      produce((s) => {
        s.tabs.push(tab);
        s.active[tab.ws] = tab.id;
      }),
    );
    if (tab.kind === "term") saveTerms(st.tabs);
  };
  const activate = (ws: string, id: string) => set("active", ws, id);
  const pinTab = (id: string) =>
    set(
      produce((s) => {
        const t = s.tabs.find((t) => t.id === id);
        if (t?.kind === "file") t.pinned = true;
      }),
    );
  return {
    tabsOf: (ws: string | undefined) => (ws ? st.tabs.filter((t) => t.ws === ws) : []),
    /** 全部工作区的 tab：都挂着，只显示现在的工作区选中的那个（终端换 tab 不断） */
    all: () => st.tabs,
    active: (ws: string | undefined) => (ws ? st.active[ws] : undefined),
    activate,
    /** 工作区文件：一个工作区一个，已经开着就切过去 */
    openFiles(ws: string) {
      const had = st.tabs.find((t) => t.ws === ws && t.kind === "files");
      if (had) activate(ws, had.id);
      else add({ id: `t${++next}`, ws, kind: "files" });
    },
    /** 插件注册的右栏 tab（web.md 6.2）：每个工作区、每种 panelId 一个，已经开着就切过去；args 给了时换成新的（tab 重新挂载） */
    openPlugin(ws: string, panelId: string, args?: unknown) {
      const had = st.tabs.find((t) => t.ws === ws && t.kind === "plugin" && t.panelId === panelId);
      if (had) {
        if (args !== undefined)
          set(
            produce((s) => {
              const t = s.tabs.find((x) => x.id === had.id);
              if (t?.kind === "plugin") t.args = args;
            }),
          );
        activate(ws, had.id);
      } else add({ id: `t${++next}`, ws, kind: "plugin", panelId, ...(args !== undefined ? { args } : {}) });
    },
    /**
     * 预览一个文件：同一个文件只开一个 tab。不固定（pin 为 false）时换掉这个工作区没固定的那个预览 tab，在原来的位置；
     * pin 时固定下来（已经开着的也固定）。line：打开后跳到这一行（从 1 数）
     */
    openFile(ws: string, path: string, pin = false, line?: number) {
      const had = st.tabs.find((t) => t.ws === ws && t.kind === "file" && t.path === path);
      if (had) {
        if (pin) pinTab(had.id);
        if (line)
          set(
            produce((s) => {
              const t = s.tabs.find((t) => t.id === had.id);
              if (t?.kind === "file") {
                t.line = line;
                t.jump = (t.jump ?? 0) + 1;
              }
            }),
          );
        activate(ws, had.id);
        return;
      }
      const tab: Tab = { id: `t${++next}`, ws, kind: "file", path, pinned: pin, ...(line ? { line, jump: 1 } : {}) };
      const loose = st.tabs.findIndex((t) => t.ws === ws && t.kind === "file" && !t.pinned);
      if (loose < 0) return add(tab);
      set(
        produce((s) => {
          s.tabs.splice(loose, 1, tab);
          s.active[ws] = tab.id;
        }),
      );
    },
    /** 把预览 tab 固定下来 */
    pin: pinTab,
    /** 新终端：同一种 shell 开了几个时标上序号；dir 是工作区里的子文件夹，标在名字后面 */
    openTerm(ws: string, shell: { id: string; label: string }, dir?: string) {
      const same = st.tabs.filter((t) => t.ws === ws && t.kind === "term" && t.shell === shell.id).length;
      const label = same ? `${shell.label} ${same + 1}` : shell.label;
      add({ id: `t${++next}`, ws, kind: "term", shell: shell.id, ...(dir ? { label: `${label} · ${dir.split("/").at(-1)}`, dir } : { label }) });
    },
    /** 终端的 shell 退出了、又起来了 */
    setExited(id: string, exited: boolean) {
      set(
        produce((s) => {
          const t = s.tabs.find((t) => t.id === id);
          if (t?.kind === "term") {
            t.exited = exited;
            if (exited) t.termId = undefined;
          }
        }),
      );
      saveTerms(st.tabs);
    },
    /** 记录服务端分配的终端 id，刷新页面后经 /ws/term?id=… 重连恢复屏幕 */
    setTermId(id: string, termId: string | undefined) {
      set(
        produce((s) => {
          const t = s.tabs.find((t) => t.id === id);
          if (t?.kind === "term") t.termId = termId;
        }),
      );
      saveTerms(st.tabs);
    },
    /** 一轮结束、改了文件：这个工作区的文件树和预览重读 */
    touch(ws: string) {
      set("changed", ws, (n) => (n ?? 0) + 1);
    },
    changed: (ws: string) => st.changed[ws] ?? 0,
    /** 移除了文件夹：关掉它全部的 tab（终端结束） */
    closeWs(ws: string) {
      set(
        produce((s) => {
          s.tabs = s.tabs.filter((t) => t.ws !== ws);
          delete s.active[ws];
          delete s.changed[ws];
        }),
      );
      saveTerms(st.tabs);
    },
    /** 关掉一个 tab；关的是选中的就选它旁边的 */
    close(id: string) {
      const tab = st.tabs.find((t) => t.id === id);
      if (!tab) return;
      const mine = st.tabs.filter((t) => t.ws === tab.ws);
      const at = mine.indexOf(tab);
      set(
        produce((s) => {
          s.tabs.splice(s.tabs.findIndex((t) => t.id === id), 1);
          if (s.active[tab.ws] !== id) return;
          // 选它右边的，没有就选左边的
          const near = mine[at + 1] ?? mine[at - 1];
          if (near) s.active[tab.ws] = near.id;
          else delete s.active[tab.ws];
        }),
      );
      if (tab.kind === "term") saveTerms(st.tabs);
    },
  };
});
