import { expect, test } from "bun:test";
import { MAIN_MIN, panel, panelLayout, resolveRel } from "../src/panel.ts";

test("Markdown 里图片的相对路径换成工作区里的：从 md 所在的文件夹算，/ 开头的从工作区算，出了工作区和网址不算", () => {
  expect(resolveRel("docs/a.md", "img/x.png")).toBe("docs/img/x.png");
  expect(resolveRel("docs/a.md", "./img/x.png?raw=1#top")).toBe("docs/img/x.png");
  expect(resolveRel("docs/a.md", "../logo%20big.png")).toBe("logo big.png");
  expect(resolveRel("docs/a.md", "/assets/x.png")).toBe("assets/x.png");
  expect(resolveRel("README.md", "shot.png")).toBe("shot.png");
  expect(resolveRel("README.md", "../outside.png")).toBeUndefined();
  expect(resolveRel("docs/a.md", "https://example.com/x.png")).toBeUndefined();
  expect(resolveRel("docs/a.md", "data:image/png;base64,AAAA")).toBeUndefined();
  expect(resolveRel("docs/a.md", "//cdn.example.com/x.png")).toBeUndefined();
  expect(resolveRel("docs/a.md", "")).toBeUndefined();
});
import { REVIEW_MIN } from "../src/prefs.ts";

test("没固定的预览 tab 在原位被下一个文件换掉，双击（pin）固定；固定的不换", () => {
  panel.openFiles("p");
  panel.openFile("p", "a.ts");
  panel.openTerm("p", { id: "pwsh", label: "PowerShell" }, "src/sub");
  panel.openFile("p", "b.ts");
  const names = () => panel.tabsOf("p").map((t) => (t.kind === "file" ? `${t.path}${t.pinned ? "" : "*"}` : t.kind === "term" ? t.label : t.kind));
  expect(names()).toEqual(["files", "b.ts*", "PowerShell · sub"]);
  expect(panel.active("p")).toBe(panel.tabsOf("p")[1]!.id);
  panel.openFile("p", "b.ts", true);
  panel.openFile("p", "c.ts");
  expect(names()).toEqual(["files", "b.ts", "PowerShell · sub", "c.ts*"]);
  panel.pin(panel.tabsOf("p")[3]!.id);
  panel.openFile("p", "d.ts");
  expect(names()).toEqual(["files", "b.ts", "PowerShell · sub", "c.ts", "d.ts*"]);
});

test("移除文件夹关掉它全部的 tab；一轮改了文件时 changed 加一", () => {
  panel.openFiles("q");
  panel.openTerm("q", { id: "pwsh", label: "PowerShell" });
  panel.openFiles("r");
  expect(panel.changed("q")).toBe(0);
  panel.touch("q");
  expect(panel.changed("q")).toBe(1);
  // 终端的 shell 退出了、又起来了
  const term = panel.tabsOf("q")[1]!;
  panel.setExited(term.id, true);
  expect(panel.tabsOf("q")[1]).toMatchObject({ kind: "term", exited: true });
  panel.setExited(term.id, false);
  expect(panel.tabsOf("q")[1]).toMatchObject({ kind: "term", exited: false });
  panel.closeWs("q");
  expect(panel.tabsOf("q")).toEqual([]);
  expect(panel.active("q")).toBeUndefined();
  expect(panel.changed("q")).toBe(0);
  expect(panel.tabsOf("r").length).toBe(1);
});

test("右栏的 tab 按工作区分开，同一个文件只开一个，关掉选中的就选它旁边的", () => {
  panel.openFiles("a");
  panel.openFile("a", "src/x.ts", true);
  panel.openFile("a", "src/y.ts", true);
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
