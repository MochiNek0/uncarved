import { expect, test } from "bun:test";
import { MAIN_MIN, panel, panelLayout } from "../src/panel.ts";
import { REVIEW_MIN } from "../src/prefs.ts";

test("右栏的 tab 按工作区分开，同一个文件只开一个，关掉选中的就选它旁边的", () => {
  panel.openFiles("a");
  panel.openFile("a", "src/x.ts");
  panel.openFile("a", "src/y.ts");
  panel.openFile("a", "src/x.ts");
  panel.openFiles("b");
  panel.openTerm("a", { id: "pwsh", label: "PowerShell" });
  panel.openTerm("a", { id: "pwsh", label: "PowerShell" });
  const tabs = panel.tabsOf("a");
  expect(tabs.map((t) => (t.kind === "file" ? t.path : t.kind === "term" ? t.label : t.kind))).toEqual(["files", "src/x.ts", "src/y.ts", "PowerShell", "PowerShell 2"]);
  expect(panel.tabsOf("b").length).toBe(1);
  // 又开了已经开着的工作区文件：切过去，不多开
  panel.openFiles("a");
  expect(panel.active("a")).toBe(tabs[0]!.id);
  // 关掉选中的 y.ts：选右边的终端；关掉最后一个：选左边的
  panel.activate("a", tabs[2]!.id);
  panel.close(tabs[2]!.id);
  expect(panel.active("a")).toBe(tabs[3]!.id);
  panel.activate("a", tabs[4]!.id);
  panel.close(tabs[4]!.id);
  expect(panel.active("a")).toBe(tabs[3]!.id);
  for (const t of panel.tabsOf("a")) panel.close(t.id);
  expect(panel.active("a")).toBeUndefined();
  expect(panel.active("b")).toBe(panel.tabsOf("b")[0]!.id);
});

test("侧栏、对话、右栏怎么摆（照 deepseek-harness）：右栏先缩，对话至少留 MAIN_MIN；还放不下侧栏让出来当抽屉；窄窗口右栏盖满", () => {
  const L = (window: number, side: number, open = true) => panelLayout({ window, side, want: 520, open, narrow: false });
  // 够宽：用户拖的多宽就多宽
  expect(L(1600, 260)).toEqual({ mode: "dock", width: 520, sideDrawer: false });
  // 不够：右栏先缩，对话留 MAIN_MIN
  expect(L(1100, 260)).toEqual({ mode: "dock", width: 1100 - 260 - MAIN_MIN, sideDrawer: false });
  expect(L(260 + MAIN_MIN + REVIEW_MIN, 260).sideDrawer).toBe(false);
  // 再窄：侧栏让出来，右栏和对话并排
  expect(L(900, 260)).toEqual({ mode: "dock", width: 900 - MAIN_MIN, sideDrawer: true });
  expect(L(721, 260)).toEqual({ mode: "dock", width: 721 - MAIN_MIN, sideDrawer: true });
  // 右栏关着时侧栏照用户的设置；侧栏本来收着时不算让
  expect(L(900, 260, false).sideDrawer).toBe(false);
  expect(L(900, 0)).toEqual({ mode: "dock", width: 500, sideDrawer: false });
  // 窄窗口：侧栏是抽屉，右栏盖满
  expect(panelLayout({ window: 700, side: 260, want: 520, open: true, narrow: true })).toEqual({ mode: "full", width: 700, sideDrawer: true });
});
