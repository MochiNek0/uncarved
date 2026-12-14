import { expect, test } from "bun:test";
import { panel } from "../src/panel.ts";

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
