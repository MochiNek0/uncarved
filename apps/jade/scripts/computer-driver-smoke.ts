// 在真的桌面上试一遍这台机器的 computer 驱动（Windows、macOS、Linux 的 X11）：起辅助进程、截图、读控件。
// 给 --gtk 时（Linux 的 CI 用）先开一个小的 GTK 窗口，再点它的输入框、打字、点按钮，从控件列表核对结果。
// 给 --textedit 时（macOS 的 CI 用）在 TextEdit 里开一个空的 .txt，点正文、打字、cmd+s 存盘，从控件列表和文件内容核对。
// 给 --no-screen 时（macOS 的 CI 用，没有屏幕录制和辅助功能的权限）只查辅助进程编得出、起得来、答得上 fg 和 title。
// 给 --winforms 时（Windows，在终端里跑，终端在前台）先查不往这个终端打字、点击，再开一个 WinForms 窗口和一个挡住它一个按钮的置顶窗口，
// 查被挡住的按钮不在控件列表里、长文本打得完、打字中途前台窗口换了就停。
//
//   bun apps/jade/scripts/computer-driver-smoke.ts [--gtk] [--textedit] [--no-screen] [--winforms]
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

/** 一个 WinForms 窗口：多行输入框（标题跟着字数变）、两个按钮；打进 # 时弹出另一个窗口抢走前台 */
const FORM = String.raw`
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object Windows.Forms.Form
$f.Text = 'jade smoke'; $f.StartPosition = 'Manual'; $f.Location = New-Object Drawing.Point(100, 100); $f.Size = New-Object Drawing.Size(600, 420)
$t = New-Object Windows.Forms.TextBox; $t.Multiline = $true; $t.AccessibleName = 'Notes'; $t.Location = New-Object Drawing.Point(10, 10); $t.Size = New-Object Drawing.Size(560, 250)
$v = New-Object Windows.Forms.Button; $v.Text = 'Visible'; $v.Location = New-Object Drawing.Point(10, 280); $v.Size = New-Object Drawing.Size(120, 40)
$c = New-Object Windows.Forms.Button; $c.Text = 'Covered'; $c.Location = New-Object Drawing.Point(300, 280); $c.Size = New-Object Drawing.Size(120, 40)
$script:popped = $false
$t.Add_TextChanged({
  $f.Text = 'jade smoke ' + $t.TextLength
  if (-not $script:popped -and $t.Text.Contains('#')) {
    $script:popped = $true
    $p = New-Object Windows.Forms.Form; $p.Text = 'jade popup'; $p.StartPosition = 'Manual'; $p.Location = New-Object Drawing.Point(720, 100); $p.Size = New-Object Drawing.Size(300, 200)
    $p.Show(); $p.Activate()
  }
})
$f.Controls.AddRange(@($t, $v, $c))
$f.Add_Shown({ $f.Activate() })
[Windows.Forms.Application]::Run($f)
`;

/** 另一个进程里的置顶窗口，盖住 FORM 的 Covered 按钮 */
const COVER = String.raw`
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object Windows.Forms.Form
$f.Text = 'jade cover'; $f.FormBorderStyle = 'None'; $f.TopMost = $true; $f.ShowInTaskbar = $false; $f.BackColor = 'DarkRed'
$f.StartPosition = 'Manual'; $f.Location = New-Object Drawing.Point(380, 390); $f.Size = New-Object Drawing.Size(200, 80)
[Windows.Forms.Application]::Run($f)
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
    if (args.has("--winforms")) await winForms(fg, els);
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

/** Windows：不碰跑这个脚本的终端；被挡住的控件不列；长文本打得完；前台换了就停 */
async function winForms(before: number, terminal: Element[]) {
  const refused = async (what: string, run: () => Promise<unknown>) => {
    try {
      await run();
      check(false, `${what} is refused in the terminal running this script`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      check(msg.includes("jade runs in"), `${what} is refused in the terminal running this script (${msg.slice(0, 80)}…)`);
    }
  };
  // 只在终端还在前台时查：换到了别的窗口的话，这几下就打进那个窗口了
  if ((await driver.foreground(signal())) === before) {
    await refused("type", () => driver.type(" ", signal()));
    await refused("key", () => driver.key(["shift"], signal()));
    if (terminal[0]) await refused("a click on the terminal", () => driver.click(...centre(terminal[0]!), "left", 1, signal()));
  } else console.log("skip: the terminal running this script is no longer in front");

  const ps = (script: string) => spawn("powershell.exe", ["-NoProfile", "-Command", script], { stdio: "ignore", windowsHide: true });
  const cover = ps(COVER);
  await driver.settle(1500, 8000, true, signal(), before);
  const form = ps(FORM);
  try {
    await driver.settle(1500, 8000, true, signal(), await driver.foreground(signal()));
    check((await driver.title(signal())) === "jade smoke", "the form is in front");
    const els = await driver.elements(80, signal());
    console.log(`form elements (${els.length}):\n  ${show(els)}`);
    const edit = els.find((e) => e.role === "edit");
    check(!!edit && els.some((e) => e.name === "Visible"), "the text box and the Visible button are listed");
    check(!els.some((e) => e.name === "Covered"), "the button under the topmost window is not listed");
    if (!edit) return;
    await driver.click(...centre(edit), "left", 1, signal());
    const long = Array.from({ length: 24 }, (_, i) => `line ${i + 1}: the quick brown fox jumps over the lazy dog`).join("\n");
    const t0 = Date.now();
    await driver.type(long, signal());
    await driver.settle(300, 1500, false, signal());
    // 多行输入框里回车是 \r\n
    const want = long.length + (long.match(/\n/g)?.length ?? 0);
    check((await driver.title(signal())) === `jade smoke ${want}`, `typed ${long.length} characters in ${Date.now() - t0} ms without timing out`);
    try {
      await driver.type("#" + "x".repeat(200), signal());
      check(false, "typing stops when another window takes the focus");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      check(/active window changed after \d+ of 201/.test(msg), `typing stops when another window takes the focus (${msg.slice(0, 80)}…)`);
    }
  } finally {
    form.kill();
    cover.kill();
  }
}
