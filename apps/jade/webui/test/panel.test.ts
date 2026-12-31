import { expect, test } from "bun:test";
import { fileExists, linkPath, MAIN_MIN, panel, panelLayout, relPath, resolveRel } from "../src/panel.ts";

test("文件链接只给在的文件：列所在的文件夹看有没有，有盘符的不分大小写；文件夹不在算没有，没列全算有；同一个文件夹 5 s 内只列一次", async () => {
  const asked: string[] = [];
  const host = {
    listDir: async (_cwd: string, dir: string) => {
      asked.push(dir);
      if (dir === "src") return { entries: [{ name: "App.ts", dir: false }, { name: "ui", dir: true }] };
      if (dir === "big") return { entries: [], more: true as const };
      throw new Error("cannot open");
    },
  };
  expect(await fileExists(host, "C:\\r", "src/app.ts", 1000)).toBe(true);
  expect(await fileExists(host, "C:\\r", "src/ui", 1000)).toBe(false);
  expect(await fileExists(host, "C:\\r", "src/none.ts", 1000)).toBe(false);
  expect(await fileExists(host, "/r", "src/app.ts", 1000)).toBe(false);
  expect(await fileExists(host, "C:\\r", "dsh-agent-loop/src/agent.ts", 1000)).toBe(false);
  expect(await fileExists(host, "C:\\r", "big/x.ts", 1000)).toBe(true);
  expect(asked.filter((d) => d === "src")).toHaveLength(2);
  await fileExists(host, "C:\\r", "src/app.ts", 7000);
  expect(asked.filter((d) => d === "src")).toHaveLength(3);
});

test("文件夹过了 5 s 重新列：上回就有的文件马上算有，不等列完；新建的、删掉的列完以后认得出", async () => {
  let names = ["a.ts"];
  let release = () => {};
  let slow = false;
  const host = {
    listDir: async () => {
      if (slow) await new Promise<void>((r) => (release = r));
      return { entries: names.map((name) => ({ name, dir: false })) };
    },
  };
  expect(await fileExists(host, "/swr", "a.ts", 1000)).toBe(true);
  slow = true;
  names = ["b.ts"];
  // 列表还没回来
  expect(await fileExists(host, "/swr", "a.ts", 7000)).toBe(true);
  const added = fileExists(host, "/swr", "b.ts", 7000);
  release();
  expect(await added).toBe(true);
  expect(await fileExists(host, "/swr", "a.ts", 7000)).toBe(false);
});

test("对话里文件链接的路径换成工作区里的相对路径：相对的从工作区算，绝对的要在工作区里（有盘符的不分大小写）", () => {
  expect(relPath("C:\\work\\repo", "src/app.ts")).toBe("src/app.ts");
  expect(relPath("C:\\work\\repo", "./src\\app.ts")).toBe("src/app.ts");
  expect(relPath("C:\\work\\repo\\", "c:/Work/Repo/src/app.ts")).toBe("src/app.ts");
  expect(relPath("C:\\work\\repo", "C:\\work\\repo2\\x.ts")).toBeUndefined();
  expect(relPath("/home/me/repo", "/home/me/repo/a/b.md")).toBe("a/b.md");
  expect(relPath("/home/me/repo", "/home/me/Repo/a.md")).toBeUndefined();
  expect(relPath("/home/me/repo", "../other/a.md")).toBeUndefined();
  expect(relPath("/home/me/repo", "a/../b.md")).toBe("b.md");
  expect(relPath("/home/me/repo", "/home/me/repo")).toBeUndefined();
});

test("打开文件时带行号：已经开着的 tab 换成这一行，每次 jump 加一，同一行再点也再跳", () => {
  panel.openFile("wl", "a.ts", false, 10);
  const tab = () => panel.tabsOf("wl").find((t) => t.kind === "file" && t.path === "a.ts") as { line?: number; jump?: number };
  expect([tab().line, tab().jump]).toEqual([10, 1]);
  panel.openFile("wl", "a.ts", false, 10);
  expect([tab().line, tab().jump]).toEqual([10, 2]);
  panel.openFile("wl", "a.ts");
  expect([tab().line, tab().jump]).toEqual([10, 2]);
  panel.closeWs("wl");
});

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

test("文件链接：工作区里的换成相对路径，工作区外的绝对路径原样给（右栏只读地预览），出了工作区的相对路径不给", async () => {
  expect(linkPath("C:\\work\\repo", "C:/work/repo/src/app.ts")).toBe("src/app.ts");
  expect(linkPath("C:\\work\\repo", "/D:/nvm/node_modules/pkg/src/agent.ts")).toBe("D:/nvm/node_modules/pkg/src/agent.ts");
  expect(linkPath("C:\\work\\repo", "D:\\nvm\\x.ts")).toBe("D:/nvm/x.ts");
  expect(linkPath("/home/me/repo", "/opt/lib/x.ts")).toBe("/opt/lib/x.ts");
  expect(linkPath("/home/me/repo", "../other/x.ts")).toBeUndefined();
  expect(linkPath("/home/me/repo", "/opt/../etc/x")).toBeUndefined();
  // 工作区外的文件在不在：列它的文件夹（绝对路径）
  const asked: string[] = [];
  const host = { listDir: async (_cwd: string, dir: string) => (asked.push(dir), { entries: [{ name: "agent.ts", dir: false }] }) };
  expect(await fileExists(host, "C:\\work\\repo", "D:/nvm/pkg/src/agent.ts", 50_000)).toBe(true);
  expect(await fileExists(host, "C:\\work\\repo", "D:/agent.ts", 50_000)).toBe(true);
  expect(asked).toEqual(["D:/nvm/pkg/src", "D:/"]);
});
