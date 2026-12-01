// 在真的桌面上试一遍这台机器的 computer 驱动（Windows、macOS、Linux 的 X11）：起辅助进程、截图、读控件。
// 给 --gtk 时（Linux 的 CI 用）先开一个小的 GTK 窗口，再点它的输入框、打字、点按钮，从控件列表核对结果。
// 给 --textedit 时（macOS 的 CI 用）在 TextEdit 里开一个空的 .txt，点正文、打字、cmd+s 存盘，从控件列表和文件内容核对。
// 给 --no-screen 时（macOS 的 CI 用，没有屏幕录制和辅助功能的权限）只查辅助进程编得出、起得来、答得上 fg 和 title。
//
//   bun apps/jade/scripts/computer-driver-smoke.ts [--gtk] [--textedit] [--no-screen]
//
// 会操作键鼠：别在自己用着的桌面上跑。

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Driver, Element } from "../plugins/computer/driver.ts";
import { linuxDriver } from "../plugins/computer/linux.ts";
import { macosDriver } from "../plugins/computer/macos.ts";
import { currentPlatform } from "../plugins/computer/platform.ts";
import { windowsDriver } from "../plugins/computer/windows.ts";

const args = new Set(process.argv.slice(2));
const platform = currentPlatform();
if (!platform) throw new Error(`no computer driver for ${process.platform}`);
const driver: Driver = { windows: windowsDriver, macos: macosDriver, linux: linuxDriver }[platform]();
const signal = () => AbortSignal.timeout(180_000);

const GTK_APP = String.raw`
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk
w = Gtk.Window(title="jade smoke")
w.set_default_size(400, 200)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
entry = Gtk.Entry()
entry.set_placeholder_text("Name")
button = Gtk.Button(label="Greet")
button.connect("clicked", lambda b: b.set_label("Hi " + entry.get_text()))
box.pack_start(entry, False, False, 0)
box.pack_start(button, False, False, 0)
w.add(box)
w.connect("destroy", Gtk.main_quit)
w.show_all()
w.present()
Gtk.main()
`;

const show = (els: Element[]) => els.map((e) => `${e.role} ${JSON.stringify(e.name)}${e.value !== undefined ? ` = ${JSON.stringify(e.value)}` : ""} at ${e.x},${e.y} ${e.width}x${e.height}`).join("\n  ");
const centre = (e: Element) => [Math.round(e.x + e.width / 2), Math.round(e.y + e.height / 2)] as const;
function check(ok: boolean, what: string) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) process.exitCode = 1;
}

try {
  const t0 = Date.now();
  const fg = await driver.foreground(signal());
  console.log(`helper started in ${Date.now() - t0} ms; foreground window ${fg}, title ${JSON.stringify(await driver.title(signal()))}`);
  if (args.has("--no-screen")) {
    // 没有权限时截图、读控件要报出去哪里打开
    for (const [what, run] of [["screenshot", () => driver.screenshot(1280, signal(), 80)], ["elements", () => driver.elements(80, signal())]] as const) {
      try {
        await run();
        console.log(`${what}: worked`);
      } catch (err) {
        console.log(`${what}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else {
    let app: ReturnType<typeof spawn> | undefined;
    if (args.has("--gtk")) {
      app = spawn("python3", ["-c", GTK_APP], { stdio: "inherit" });
      await driver.settle(1500, 5000, true, signal(), fg);
    }
    const shot = await driver.screenshot(1280, signal(), 80);
    check(shot.data.length > 1000 && shot.shotWidth > 0, `screenshot ${shot.width}x${shot.height} -> ${shot.shotWidth}x${shot.shotHeight}, ${shot.data.length} bytes`);
    const els = await driver.elements(80, signal());
    console.log(`elements (${els.length}):\n  ${show(els)}`);
    console.log("settle", await driver.settle(300, 1500, false, signal()));
    if (app) {
      check((await driver.title(signal())) === "jade smoke", "the GTK window is in front");
      const edit = els.find((e) => e.role === "edit");
      const button = els.find((e) => e.role === "button" && e.name === "Greet");
      check(!!edit && !!button, "the entry and the Greet button are in the element list");
      if (edit && button) {
        await driver.click(...centre(edit), "left", 1, signal());
        await driver.type("Ada é", signal());
        await driver.key(["ctrl", "a"], signal());
        await driver.key(["ctrl", "c"], signal());
        await driver.key(["end"], signal());
        await driver.click(...centre(button), "left", 1, signal());
        await driver.settle(300, 1500, false, signal());
        const after = await driver.elements(80, signal());
        console.log(`elements after:\n  ${show(after)}`);
        check(after.some((e) => e.role === "edit" && e.value === "Ada é"), "typing reached the entry");
        check(after.some((e) => e.role === "button" && e.name === "Hi Ada é"), "the click reached the button");
        const s2 = await driver.screenshot(1280, signal(), 0);
        check(s2.mediaType === "image/png" && s2.data.subarray(1, 4).toString() === "PNG", "a PNG screenshot");
      }
      app.kill();
    }
    if (args.has("--textedit")) await textEdit(fg);
  }
} finally {
  driver.close();
}

/** TextEdit：点正文、打字（含换行和不在键盘上的字）、cmd+s 存盘 */
async function textEdit(before: number) {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "jade-smoke-")), "note.txt");
  writeFileSync(file, "");
  spawnSync("open", ["-e", file]);
  console.log("TextEdit settle", await driver.settle(1500, 8000, true, signal(), before));
  // 系统自己说的前台应用，对不上时分得清是 TextEdit 没出来还是驱动看错了
  const front = spawnSync("lsappinfo", ["front"], { encoding: "utf8" }).stdout.trim();
  console.log("lsappinfo front:", spawnSync("lsappinfo", ["info", "-only", "name", front], { encoding: "utf8" }).stdout.trim());
  const title = await driver.title(signal());
  check(title.includes("note"), `TextEdit is in front (${JSON.stringify(title)})`);
  const els = await driver.elements(80, signal());
  console.log(`elements (${els.length}):\n  ${show(els)}`);
  const doc = els.find((e) => e.role === "document");
  check(!!doc, "the text area is in the element list as a document");
  if (!doc) return;
  // 第二行用数字开头：TextEdit 会把行首的小写字母自动改成大写（line 2 -> Line 2）
  const want = "Ada é\n2 lines";
  const lines = (t: string) => t.replace(/\r\n?/g, "\n");
  await driver.click(...centre(doc), "left", 1, signal());
  await driver.type(want, signal());
  await driver.key(["meta", "s"], signal());
  await driver.settle(500, 3000, false, signal());
  const text = (await driver.elements(80, signal())).find((e) => e.role === "document")?.value ?? "";
  console.log(`document after: ${JSON.stringify(text)}`);
  check(lines(text) === want, "typing reached the text area, with the line break");
  const saved = readFileSync(file, "utf8");
  check(lines(saved) === want, `cmd+s saved the file (${JSON.stringify(saved)})`);
  spawnSync("osascript", ["-e", 'tell application "TextEdit" to quit saving no']);
}
