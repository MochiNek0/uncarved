// 右栏的 tab（ui/Panel.tsx）：工作区文件、文件预览、终端，按工作区分开，各自记着选中的是哪个。
// 改动（diff 审阅）也是一个 tab，但它跟着 AppState.review 走，不记在这里（id 是 DIFF）。
// 只关窗口，不关 jade；不存下来，关了窗口就没了

import { createRoot } from "solid-js";
import { createStore, produce } from "solid-js/store";
import { REVIEW_MIN } from "./prefs.ts";

export const DIFF = "diff";

export type Tab = { id: string; ws: string } & ({ kind: "files" } | { kind: "file"; path: string } | { kind: "term"; shell: string; label: string });

/** Tauri 一侧给右栏的（src-tauri/src/panel.rs）；测试里没有 */
export interface PanelHost {
  /** path 是工作区里的相对路径（"/" 分隔，"" 是工作区本身） */
  listDir(cwd: string, path: string): Promise<{ entries: { name: string; dir: boolean }[]; more?: true }>;
  readText(cwd: string, path: string): Promise<{ text?: string; binary?: true; tooLarge?: true }>;
  /** 读一张工作区里的图片，给一个 blob: 网址（用完 revoke） */
  imageUrl(cwd: string, path: string): Promise<string>;
  /** 能起的 shell，第一个是默认的 */
  shells(): Promise<{ id: string; label: string }[]>;
  startTerm(cwd: string, shell: string, size: { cols: number; rows: number }, on: { data: (d: string) => void; exit: (code: number | null) => void }): Promise<TermHandle>;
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

let next = 0;

export const panel = createRoot(() => {
  const [st, set] = createStore<{ tabs: Tab[]; active: Record<string, string> }>({ tabs: [], active: {} });
  const add = (tab: Tab) =>
    set(
      produce((s) => {
        s.tabs.push(tab);
        s.active[tab.ws] = tab.id;
      }),
    );
  const activate = (ws: string, id: string) => set("active", ws, id);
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
    /** 预览一个文件：同一个文件只开一个 tab */
    openFile(ws: string, path: string) {
      const had = st.tabs.find((t) => t.ws === ws && t.kind === "file" && t.path === path);
      if (had) activate(ws, had.id);
      else add({ id: `t${++next}`, ws, kind: "file", path });
    },
    /** 新终端：同一种 shell 开了几个时标上序号 */
    openTerm(ws: string, shell: { id: string; label: string }) {
      const same = st.tabs.filter((t) => t.ws === ws && t.kind === "term" && t.shell === shell.id).length;
      add({ id: `t${++next}`, ws, kind: "term", shell: shell.id, label: same ? `${shell.label} ${same + 1}` : shell.label });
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
    },
  };
});
