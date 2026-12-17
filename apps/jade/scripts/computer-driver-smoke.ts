// 在真的桌面上试一遍这台机器的 computer 驱动（Windows、macOS、Linux 的 X11 和 Wayland）：起辅助进程、截图、读控件。
// 给 --gtk 时（Linux 的 CI 用，Xvfb 上的 X11 和无头 gnome-shell 上的 Wayland）先开一个小的 GTK 窗口，再点它的输入框、打字、点按钮，从控件列表核对结果，查 window、texts，再查把它当成 jade 的窗口时不往里打字、点击。
// 给 --textedit 时（macOS 的 CI 用）在 TextEdit 里开一个空的 .txt，点正文、打字（中文经剪贴板粘贴，剪贴板换得回来）、cmd+s 存盘，查截图用的是 ScreenCaptureKit，从控件列表和文件内容核对，查 Vision 的 OCR 认得出打的字、拼图是 PNG，查 window、osascript 对话框里的 texts，再查把它当成 jade 的应用时不往里打字、点击。
// 给 --gtk、--textedit 时最后再查等用户停手：idle 有监听、jade 自己（X11 上还有别的程序）发的键鼠不算，假装用户在动时（JADE_COMPUTER_TEST_BUSY_MS）等他停手、一直动就拒绝。
// 给 --no-screen 时（macOS 的 CI 用，没有屏幕录制和辅助功能的权限）只查辅助进程编得出、起得来、答得上 fg 和 title。
// 给 --winforms 时（Windows，在终端里跑，终端在前台）先查不往这个终端打字、点击，再开一个 WinForms 窗口和一个挡住它一个按钮的置顶窗口，
// 查被挡住的按钮不在控件列表里、露了一半的输入框（中心在窗口外面）按列出的位置点得中、窗口没最大化时点到后面露出来的终端会被拒、
// 长文本打得完、中文经剪贴板粘得进去且剪贴板换得回来、打字中途前台窗口换了就停。
// 给 --browser 时（Windows，同样在终端里跑）用临时的用户目录开一个没最大化的 Chrome（没有时用 Edge），网页里一个输入框下半截在可见区外、一个上半截被滚上去，
// 查列出的中心在网页可见区里、点下去打得进去，点后面露出来的终端被拒。
// 给 --chrome 时（macOS 和 Linux X11 的 CI 用）用临时的用户目录开 Chrome，网页里一个 <select>，查后台模式的 pick 不点开就选上了 Large、网页收到了 change。
//
//   bun apps/jade/scripts/computer-driver-smoke.ts [--gtk] [--textedit] [--no-screen] [--winforms] [--browser] [--chrome]
//
// 会操作键鼠：别在自己用着的桌面上跑。

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { TEST_BUSY_ENV, USER_BUSY, USER_WAIT_MS, type Driver, type Element } from "../plugins/computer/driver.ts";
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
box.pack_start(Gtk.Label(label="Hello from jade"), False, False, 0)
box.pack_start(entry, False, False, 0)
box.pack_start(button, False, False, 0)
w.add(box)
w.connect("destroy", Gtk.main_quit)
w.show_all()
w.present()
Gtk.main()
`;

/** 另一个程序用 XTest 挪鼠标（xdotool 那样）：不算用户的 */
const XTEST_MOVES = String.raw`
import ctypes, time
x = ctypes.cdll.LoadLibrary("libX11.so.6")
t = ctypes.cdll.LoadLibrary("libXtst.so.6")
x.XOpenDisplay.restype = ctypes.c_void_p
x.XOpenDisplay.argtypes = [ctypes.c_char_p]
x.XFlush.argtypes = [ctypes.c_void_p]
t.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
d = x.XOpenDisplay(None)
for k in range(20):
    t.XTestFakeMotionEvent(d, -1, 200 + k * 5, 200, 0)
    x.XFlush(d)
    time.sleep(0.02)
`;

/**
 * 一个 WinForms 窗口：多行输入框（标题跟着字数变）、两个按钮；打进 # 时弹出另一个窗口抢走前台。
 * 还有一个只露出上面一截的输入框 Details（大半在窗口下边以外，中心在窗口外面，像没最大化的浏览器里露了一半的描述框），打字时标题是 jade details 字数
 */
const FORM = String.raw`
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object Windows.Forms.Form
$f.Text = 'jade smoke'; $f.StartPosition = 'Manual'; $f.Location = New-Object Drawing.Point(100, 100); $f.Size = New-Object Drawing.Size(600, 420)
$t = New-Object Windows.Forms.TextBox; $t.Multiline = $true; $t.AccessibleName = 'Notes'; $t.Location = New-Object Drawing.Point(10, 10); $t.Size = New-Object Drawing.Size(560, 250)
$v = New-Object Windows.Forms.Button; $v.Text = 'Visible'; $v.Location = New-Object Drawing.Point(10, 280); $v.Size = New-Object Drawing.Size(120, 40)
$c = New-Object Windows.Forms.Button; $c.Text = 'Covered'; $c.Location = New-Object Drawing.Point(300, 280); $c.Size = New-Object Drawing.Size(120, 40)
$d = New-Object Windows.Forms.TextBox; $d.Multiline = $true; $d.AccessibleName = 'Details'; $d.Location = New-Object Drawing.Point(10, 340); $d.Size = New-Object Drawing.Size(250, 200)
$d.Add_TextChanged({ $f.Text = 'jade details ' + $d.TextLength })
$script:popped = $false
$t.Add_TextChanged({
  $f.Text = 'jade smoke ' + $t.TextLength
  if (-not $script:popped -and $t.Text.Contains('#')) {
    $script:popped = $true
    $p = New-Object Windows.Forms.Form; $p.Text = 'jade popup'; $p.StartPosition = 'Manual'; $p.Location = New-Object Drawing.Point(720, 100); $p.Size = New-Object Drawing.Size(300, 200)
    $p.Show(); $p.Activate()
  }
})
$f.Controls.AddRange(@($t, $v, $c, $d))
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

/** 网页：Top 上半截滚到了可见区上面（只露 60px），Details 下半截在可见区下面；打字时标题是 jade page 输入框 字数 */
const PAGE = String.raw`<!doctype html><html><head><meta charset="utf-8"><title>jade page</title>
<style>body{margin:0;font:16px sans-serif}textarea{position:absolute;width:260px;height:240px}</style></head>
<body><div style="height:4000px"></div>
<textarea id="top" aria-label="Top" style="left:20px;top:600px"></textarea>
<textarea id="details" aria-label="Details" style="left:320px"></textarea>
<script>
for (const t of document.querySelectorAll("textarea")) t.addEventListener("input", () => { document.title = "jade page " + t.id + " " + t.value.length; });
const s = 600 + 180;
document.getElementById("details").style.top = s + innerHeight - 60 + "px";
scrollTo(0, s);
</script></body></html>`;

/** 顶层窗口（按标题，或驱动给的窗口编号）在虚拟桌面上的物理像素范围（和驱动的坐标一样），找不到时 undefined */
function windowRect(title: string | number): { left: number; top: number; right: number; bottom: number } | undefined {
  const script = String.raw`
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices;
public static class W { public struct R { public int L, T, Rt, B; }
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string t);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r); }'
[void][W]::SetProcessDpiAwarenessContext([IntPtr]-4)
$h = if ($env:JADE_SMOKE_HWND) { [IntPtr][long]$env:JADE_SMOKE_HWND } else { [W]::FindWindow([NullString]::Value, $env:JADE_SMOKE_TITLE) }; $r = New-Object W+R
if ($h -ne [IntPtr]::Zero -and [W]::GetWindowRect($h, [ref]$r)) { "$($r.L) $($r.T) $($r.Rt) $($r.B)" }
`;
  const out = spawnSync("powershell.exe", ["-NoProfile", "-Command", script], { encoding: "utf8", windowsHide: true, env: { ...process.env, ...(typeof title === "number" ? { JADE_SMOKE_HWND: String(title) } : { JADE_SMOKE_TITLE: title }) } });
  const n = out.stdout.trim().split(" ").map(Number);
  return n.length === 4 && n.every(Number.isFinite) ? { left: n[0]!, top: n[1]!, right: n[2]!, bottom: n[3]! } : undefined;
}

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
      // GNOME 启动时在概览里：先退出来
      if (process.env.XDG_SESSION_TYPE === "wayland") await driver.key(["esc"], signal());
      app = spawn("python3", ["-c", GTK_APP], { stdio: "inherit" });
      // 中途哪一步抛错也关掉 GTK 窗口，不然 CI 的这一步等它到超时
      const gtk = app;
      process.on("exit", () => gtk.kill());
      await driver.settle(1500, 5000, true, signal(), fg);
    }
    const shot = await driver.screenshot(1280, signal(), 80);
    check(shot.data.length > 1000 && shot.shotWidth > 0, `screenshot ${shot.width}x${shot.height} -> ${shot.shotWidth}x${shot.shotHeight}, ${shot.data.length} bytes${shot.via ? `, via ${shot.via}` : ""}`);
    if (process.env.XDG_SESSION_TYPE === "wayland" && args.has("--gtk")) check(shot.via === "pipewire-mutter", "screenshots come from mutter's screen cast over PipeWire");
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
        await windowAndTexts(edit, "Hello from jade");
        // 把 GTK 窗口的进程当成 jade：它的窗口在前台时不打字、不按键，点它被拒
        await refusedIn(linuxDriver(app.pid), centre(edit), "Hi Ada é");
        // 后台模式：清空输入框（真键鼠），再给它焦点、设值、按按钮，都不动真鼠标
        await driver.click(...centre(edit), "left", 1, signal());
        await driver.key(["ctrl", "a"], signal());
        await driver.key(["backspace"], signal());
        await background(edit, "Hi Ada é");
        const done = await driver.elements(80, signal());
        check(done.some((e) => e.role === "edit" && e.value === "Bo"), "background: fill set the entry");
        check(done.some((e) => e.role === "button" && e.name === "Hi Bo"), "background: press clicked the button");
      }
      app.kill();
    }
    if (args.has("--textedit")) await textEdit(fg);
    if (args.has("--gtk") || args.has("--textedit")) {
      const make = platform === "macos" ? () => macosDriver() : () => linuxDriver();
      const mid = [Math.round((shot.left ?? 0) + shot.width / 2), Math.round((shot.top ?? 0) + shot.height / 2)] as const;
      await escGuard(mid);
      await userGuard(make, mid);
    }
    if (args.has("--winforms")) await winForms(fg, els);
    if (args.has("--browser")) await browserPage(fg, els);
    if (args.has("--chrome")) await chromePick();
  }
} finally {
  driver.close();
}

/** 后台模式的 pick（macOS、Linux）：Chrome 网页里的 <select> 不点开就选上 Large，网页收到 change（标题变成 picked Large） */
async function chromePick() {
  const exe = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"].find((f) => existsSync(f));
  if (!exe) return console.log("skip: Chrome is not installed");
  if (!driver.pick) return check(false, "pick: the driver has pick");
  const dir = mkdtempSync(path.join(tmpdir(), "jade-smoke-chrome-"));
  const page = path.join(dir, "pick.html");
  writeFileSync(page, `<!doctype html><title>jade pick</title><body style="font:20px sans-serif">
<select id="s" style="font-size:20px" onchange="document.title='picked ' + this.value"><option>Small</option><option>Medium</option><option>Large</option></select></body>`);
  const before = await driver.foreground(signal());
  // 无障碍树要 Chrome 自己打开（--force-renderer-accessibility；Linux 上还要 AT-SPI 说开着：ACCESSIBILITY_ENABLED、org.a11y.Status）；Linux 的 CI 里没有沙盒要的权限
  if (platform === "linux") spawnSync("busctl", ["--user", "set-property", "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Status", "IsEnabled", "b", "true"], { stdio: "inherit" });
  const browser = spawn(exe, [`--user-data-dir=${path.join(dir, "profile")}`, "--no-first-run", "--no-default-browser-check", "--new-window",
    "--force-renderer-accessibility", "--window-position=80,80", "--window-size=700,500", ...(platform === "linux" ? ["--no-sandbox"] : []), pathToFileURL(page).href], { stdio: "ignore", env: { ...process.env, ACCESSIBILITY_ENABLED: "1" } });
  try {
    await driver.settle(3000, 20000, true, signal(), before);
    let title = "";
    for (let k = 0; k < 20 && !(title = await driver.title(signal())).startsWith("jade pick"); k++) await driver.settle(500, 1000, false, signal());
    check(title.startsWith("jade pick"), `Chrome is in front with the page (${JSON.stringify(title)})`);
    let box: Element | undefined;
    for (let k = 0; k < 10 && !box; k++) {
      const els = await driver.elements(80, signal());
      // Chrome 自己的工具栏里也有下拉框：要网页里那个（值是 Small；Linux 不列下拉框的值，就要网页的 document 里面的）
      const doc = els.find((e) => e.role === "document" && e.name.startsWith("jade pick"));
      const inDoc = (e: Element) => !!doc && e.x >= doc.x && e.y >= doc.y && e.x + e.width <= doc.x + doc.width && e.y + e.height <= doc.y + doc.height;
      box = els.find((e) => e.role === "combobox" && (e.value === "Small" || e.name === "Small" || inDoc(e)));
      if (!box && k === 9) console.log(`elements (${els.length}):\n  ${show(els)}`);
      if (!box) await driver.settle(500, 1000, false, signal());
    }
    check(!!box, "the <select> is a combobox in the element list (value Small, or inside the page)");
    if (!box) return;
    const got = await driver.pick(box, "large", signal());
    check(got === "Large", `pick chose Large (${JSON.stringify(got)})`);
    if (got !== "Large" && platform === "macos") {
      await driver.key(["esc"], signal());
      axDump(browser.pid!, box);
    }
    for (let k = 0; k < 10 && !(title = await driver.title(signal())).startsWith("picked Large"); k++) await driver.settle(300, 1000, false, signal());
    check(title.startsWith("picked Large"), `the page got the change (${JSON.stringify(title)})`);
    check((await driver.pick(box, "Huge", signal())) === undefined, "pick leaves the dropdown alone when no option matches");
  } finally {
    browser.kill();
  }
}

/** 诊断（macOS 上 pick 没成时）：照 pick 的步骤一步步做，打印每一步的结果码；菜单开着时在整个应用里找名字是 Large 的菜单项 */
function axDump(pid: number, box: Element) {
  const script = String.raw`
import ApplicationServices
import Foundation
let app = AXUIElementCreateApplication(${pid})
AXUIElementSetMessagingTimeout(app, 2)
func attr(_ e: AXUIElement, _ n: String) -> AnyObject? { var v: AnyObject?; return AXUIElementCopyAttributeValue(e, n as CFString, &v) == .success ? v : nil }
func kids(_ e: AXUIElement) -> [AXUIElement] { (attr(e, "AXChildren") as? [AXUIElement]) ?? [] }
func s(_ e: AXUIElement, _ n: String) -> String { attr(e, n).map { String(describing: $0) } ?? "-" }
func acts(_ e: AXUIElement) -> [String] { var v: CFArray?; AXUIElementCopyActionNames(e, &v); return (v as? [String]) ?? [] }
func all(_ e: AXUIElement, _ d: Int, _ f: (AXUIElement) -> Bool, _ out: inout [AXUIElement]) { if d > 30 { return }; if f(e) { out.append(e) }; for c in kids(e) { all(c, d + 1, f, &out) } }
// 同 matchAt：列出的控件的中心问是什么，往上走 6 层，打印每层的 role、subrole、frame；再同 inWeb 往上找 AXWebArea
let bx = ${box.x}.0, by = ${box.y}.0, bw = ${box.width}.0, bh = ${box.height}.0
print("listed combobox \(bx),\(by) \(bw)x\(bh)")
let sys = AXUIElementCreateSystemWide()
AXUIElementSetMessagingTimeout(sys, 1.0)
var hit: AXUIElement?
let hr = AXUIElementCopyElementAtPosition(sys, Float(bx + bw / 2), Float(by + bh / 2), &hit)
print("element at centre: \(hr.rawValue)")
if var e = hit {
  for k in 0..<8 {
    var pos: AnyObject?, size: AnyObject?
    var pt = CGPoint.zero, sz = CGSize.zero
    if AXUIElementCopyAttributeValue(e, "AXPosition" as CFString, &pos) == .success { AXValueGetValue(pos as! AXValue, .cgPoint, &pt) }
    if AXUIElementCopyAttributeValue(e, "AXSize" as CFString, &size) == .success { AXValueGetValue(size as! AXValue, .cgSize, &sz) }
    print("  up \(k): \(s(e, "AXRole")) \(s(e, "AXSubrole")) enabled=\(s(e, "AXEnabled")) frame \(pt.x),\(pt.y) \(sz.width)x\(sz.height)")
    guard let p = attr(e, "AXParent") else { break }
    e = p as! AXUIElement
  }
}
var pops: [AXUIElement] = []
all(app, 0, { s($0, "AXRole") == "AXPopUpButton" && s($0, "AXValue") == "Small" }, &pops)
if let p0 = pops.first {
  var cur = p0, web = false
  for _ in 0..<60 { guard let p = attr(cur, "AXParent") else { break }; cur = p as! AXUIElement; if s(cur, "AXRole") == "AXWebArea" { web = true; break } }
  print("popup under AXWebArea: \(web)")
}
print("web popups: \(pops.count)")
guard let p = pops.first else { exit(0) }
AXUIElementSetMessagingTimeout(p, 1.5)
print("popup actions \(acts(p)) children \(kids(p).map { s($0, "AXRole") + ":" + s($0, "AXValue") })")
var settable: DarwinBoolean = false
AXUIElementIsAttributeSettable(p, "AXValue" as CFString, &settable)
print("popup AXValue settable \(settable.boolValue)")
let t0 = Date()
print("press popup: \(AXUIElementPerformAction(p, "AXPress" as CFString).rawValue) in \(Int(Date().timeIntervalSince(t0) * 1000)) ms")
for k in 0..<15 {
  usleep(100_000)
  var items: [AXUIElement] = []
  all(p, 0, { s($0, "AXRole") == "AXMenuItem" }, &items)
  if items.count > 1 || k == 14 { print("after \((k + 1) * 100) ms items under popup: \(items.map { s($0, "AXValue") + "/" + s($0, "AXTitle") })"); break }
}
print("app children: \(kids(app).map { s($0, "AXRole") + ":" + s($0, "AXTitle") })")
var large: [AXUIElement] = []
all(app, 0, { s($0, "AXRole") == "AXMenuItem" && (s($0, "AXValue") == "Large" || s($0, "AXTitle") == "Large") }, &large)
print("Large items in the app: \(large.count)")
for (k, l) in large.enumerated() {
  var sel: DarwinBoolean = false
  AXUIElementIsAttributeSettable(l, "AXSelected" as CFString, &sel)
  print("  #\(k) parent \(attr(l, "AXParent").map { s($0 as! AXUIElement, "AXRole") } ?? "-") actions \(acts(l)) selected settable \(sel.boolValue)")
}
if let l = large.first {
  AXUIElementSetMessagingTimeout(l, 1.5)
  print("press Large: \(AXUIElementPerformAction(l, "AXPress" as CFString).rawValue)")
  usleep(500_000)
  print("popup value now \(s(p, "AXValue"))")
}
`;
  const file = path.join(mkdtempSync(path.join(tmpdir(), "jade-axdump-")), "dump.swift");
  writeFileSync(file, script);
  spawnSync("swift", [file], { stdio: "inherit", timeout: 120_000 });
}

/** 后台模式（press、fill）：空的输入框 field 给焦点、设成 Bo，再按名字是 button 的按钮 */
async function background(field: Element, button: string) {
  if (!driver.press || !driver.fill) return check(false, "background: the driver has press and fill");
  check((await driver.press(field, signal())) === "focus", "background: press gives the empty field the focus");
  check(await driver.fill("Bo", signal()), "background: fill sets the empty field");
  check(!(await driver.fill("more", signal())), "background: fill leaves a field that has text alone");
  await driver.settle(300, 1500, false, signal());
  const b = (await driver.elements(80, signal())).find((e) => e.role === "button" && e.name === button);
  check(!!b, `the ${button} button is in the element list`);
  if (b) check((await driver.press(b, signal())) === "invoke", `background: press invokes ${button}`);
  await driver.settle(300, 1500, false, signal());
}

/** window 是前台窗口（含 inside 的中心、比屏幕小），texts 里有 text */
async function windowAndTexts(inside: Element | undefined, text: string) {
  const win = await driver.window?.(signal());
  const shot = await driver.screenshot(640, signal());
  console.log(`window ${JSON.stringify(win)}`);
  check(!!win && win.width < shot.width && win.height < shot.height, "the window is smaller than the screen");
  if (win && inside) {
    const [x, y] = centre(inside);
    check(x >= win.x && x < win.x + win.width && y >= win.y && y < win.y + win.height, `the window contains ${inside.role} ${JSON.stringify(inside.name)}`);
  }
  const texts = (await driver.texts?.(2000, signal())) ?? [];
  console.log(`texts: ${JSON.stringify(texts)}`);
  check(texts.some((t) => t.includes(text)), `texts has ${JSON.stringify(text)}`);
}

/**
 * 另一个驱动把前台窗口的进程当成 jade：type、key、点它都被拒，前台窗口的控件没变（point 是窗口里的一点，button 是之后还在的按钮名字）
 */
async function refusedIn(own: Driver, point: readonly [number, number], button?: string) {
  try {
    const before = JSON.stringify(await own.elements(80, signal()));
    for (const [what, run] of [
      ["type", () => own.type("x", signal())],
      ["key", () => own.key(["ctrl", "a"], signal())],
      ["a click", () => own.click(point[0], point[1], "left", 1, signal())],
    ] as const) {
      try {
        await run();
        check(false, `${what} is refused in a window of jade's own process`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        check(msg.includes("jade runs in"), `${what} is refused in a window of jade's own process (${msg.slice(0, 80)}…)`);
      }
    }
    const after = await own.elements(80, signal());
    check(JSON.stringify(after) === before, "the window did not change");
    if (button) check(after.some((e) => e.name === button), `${JSON.stringify(button)} is still there`);
  } finally {
    own.close();
  }
}

/**
 * 双击 Esc 只认用户亲手按的（driver.ts 的 ESC_TWICE_MS）：jade 自己连按两次 Esc 之后照样能动（Windows 用 check 查急停，
 * 别的平台挪一下鼠标到 at），resume 有回答。真的用户按键 CI 上没有，没测
 */
async function escGuard(at?: readonly [number, number]) {
  if (!driver.resume) {
    check(false, "the driver has a resume command");
    return;
  }
  await driver.key(["esc"], signal());
  await driver.key(["esc"], signal());
  try {
    if (driver.check) await driver.check(signal());
    else if (at) await driver.move(at[0], at[1], signal());
    check(true, "Esc pressed twice by jade itself does not stop it");
  } catch (err) {
    check(false, `Esc pressed twice by jade itself does not stop it (${err instanceof Error ? err.message : String(err)})`);
  }
  await driver.resume(signal());
  check(true, "resume answers");
}

/**
 * 等用户停手（driver.ts 的 USER_QUIET_MS）：idle 报出监听（macOS 的 eventtap、X11 的 xinput2、GNOME 的 mutter），jade 自己发的键鼠不算
 * （连着挪几次鼠标不等，idle 还从挪之前算起，监听却收到了），X11 上别的程序用 XTest 发的也不算。
 * CI 上没有真的键鼠：用 TEST_BUSY_ENV 让新起的辅助进程当用户在动，动 1.5 s 时 move 等他停了再做，一直动时 5 s 后拒绝、说用户在用电脑
 */
async function userGuard(make: () => Driver, at: readonly [number, number]) {
  if (!driver.idle) {
    check(false, "the driver has an idle command");
    return;
  }
  const first = await driver.idle(signal());
  console.log(`idle ${JSON.stringify(first)}`);
  const want = platform === "macos" ? "eventtap" : process.env.XDG_SESSION_TYPE === "wayland" ? "mutter" : "xinput2";
  check(first.via === want && (want === "mutter" || first.hooked === 3), `the user's input is watched with ${want}`);
  const t0 = Date.now();
  for (let k = 0; k < 4; k++) await driver.move(at[0] + k * 10, at[1], signal());
  const took = Date.now() - t0;
  check(took < 400, `four moves in a row did not wait for the user (${took} ms): jade's own input does not count`);
  const t1 = Date.now();
  const after = await driver.idle(signal());
  console.log(`idle after the moves ${JSON.stringify(after)}`);
  check(after.ms >= t1 - t0, `idle still counts from before jade's moves (${after.ms} ms)`);
  if (want !== "mutter") check(after.seen !== undefined && after.seen < Date.now() - t0, `the monitor saw jade's moves (last event ${after.seen} ms ago)`);
  if (want === "xinput2") {
    const t2 = Date.now();
    const r = spawnSync("python3", ["-c", XTEST_MOVES], { stdio: "inherit" });
    const t3 = Date.now();
    const other = await driver.idle(signal());
    console.log(`idle after another program's XTest moves ${JSON.stringify(other)}`);
    check(r.status === 0 && other.seen !== undefined && other.seen < Date.now() - t2, "the monitor saw another program's XTest moves");
    check(other.ms >= t3 - t0, `another program's XTest moves do not count as the user's (${other.ms} ms)`);
  }
  // 假装用户在动：辅助进程第一次看用户动没动之后 ms 毫秒里（先起好辅助进程，等的时间从 move 开始算）
  for (const [ms, refused] of [
    [1500, false],
    [60_000, true],
  ] as const) {
    process.env[TEST_BUSY_ENV] = String(ms);
    const busy = make();
    try {
      await busy.foreground(signal());
      delete process.env[TEST_BUSY_ENV];
      const t = Date.now();
      try {
        await busy.move(at[0], at[1], signal());
        const waited = Date.now() - t;
        check(!refused && waited >= ms - 100 && waited < USER_WAIT_MS, `with the user moving for ${ms} ms the move waited ${waited} ms, then was done`);
      } catch (err) {
        const waited = Date.now() - t;
        const msg = err instanceof Error ? err.message : String(err);
        check(refused && msg === USER_BUSY && waited >= USER_WAIT_MS - 100, `with the user moving all the time the move is refused after ${waited} ms (${msg.slice(0, 80)}…)`);
      }
    } finally {
      delete process.env[TEST_BUSY_ENV];
      busy.close();
    }
  }
}

/** 截几张图，看每张多久、用的什么方法；macOS 14 起应该是 ScreenCaptureKit */
async function capturer() {
  const used: string[] = [];
  for (let k = 0; k < 3; k++) {
    const t0 = Date.now();
    const shot = await driver.screenshot(1280, signal(), 80);
    console.log(`  screenshot ${k + 1}: ${Date.now() - t0} ms, via ${shot.via}`);
    used.push(shot.via ?? "");
  }
  const t0 = Date.now();
  console.log(`  settle ${JSON.stringify(await driver.settle(300, 1500, false, signal()))} in ${Date.now() - t0} ms`);
  const major = Number(spawnSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).stdout.split(".")[0]);
  if (major >= 14) check(used.every((u) => u === "sck"), `screenshots use ScreenCaptureKit on macOS ${major}`);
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
  const t0 = Date.now();
  const els = await driver.elements(80, signal());
  console.log(`elements in ${Date.now() - t0} ms (${els.length}):\n  ${show(els)}`);
  await capturer();
  const doc = els.find((e) => e.role === "document");
  check(!!doc, "the text area is in the element list as a document");
  if (!doc) return;
  // 第二行用数字开头：TextEdit 会把行首的小写字母自动改成大写（line 2 -> Line 2）
  // "Ada " 一个键一个键地打；后面有 ASCII 以外的字，经剪贴板粘贴，粘完剪贴板换回原来的
  const want = "Ada é 出来，临近了\n2 lines";
  const lines = (t: string) => t.replace(/\r\n?/g, "\n");
  spawnSync("pbcopy", { input: "jade smoke clipboard" });
  await driver.click(...centre(doc), "left", 1, signal());
  await driver.type("Ada ", signal());
  await driver.type(want.slice(4), signal());
  const clip = spawnSync("pbpaste", { encoding: "utf8" }).stdout;
  check(clip === "jade smoke clipboard", `the clipboard is back to what it was after pasting (${JSON.stringify(clip)})`);
  await driver.key(["meta", "s"], signal());
  await driver.settle(500, 3000, false, signal());
  const text = (await driver.elements(80, signal())).find((e) => e.role === "document")?.value ?? "";
  console.log(`document after: ${JSON.stringify(text)}`);
  check(lines(text) === want, "typing reached the text area, with the line break");
  const saved = readFileSync(file, "utf8");
  check(lines(saved) === want, `cmd+s saved the file (${JSON.stringify(saved)})`);
  // OCR（Vision）：前台的 TextEdit 里认得出刚打的字，位置在窗口里；拼图是 PNG
  if (driver.ocr && driver.crops) {
    const t1 = Date.now();
    const read = await driver.ocr(1500, signal());
    console.log(`ocr in ${Date.now() - t1} ms: ${JSON.stringify(read.map((l) => `${l.text} @${l.x},${l.y} ${l.width}x${l.height} ${l.hash}`))}`);
    const ada = read.find((l) => l.text.includes("Ada"));
    check(!!ada && !!ada.hash, "OCR reads the typed text, with a fingerprint");
    check(read.some((l) => l.text.includes("出来")), "OCR reads the Chinese text");
    if (ada) {
      const sheets = await driver.crops(read.slice(0, 3).map((l, i) => ({ x: l.x, y: l.y, width: l.width, height: l.height, label: i + 1 })), signal());
      console.log(`crops: ${sheets.map((b) => b.length).join(", ")} bytes`);
      check(sheets.length === 1 && sheets[0]!.subarray(1, 4).toString() === "PNG", "crops gives one PNG sheet");
    }
  }
  const win = await driver.window?.(signal());
  console.log(`window ${JSON.stringify(win)}`);
  const [dx, dy] = centre(doc);
  check(!!win && dx >= win.x && dx < win.x + win.width && dy >= win.y && dy < win.y + win.height, "the window contains the text area");
  // osascript 自己的对话框：它的字是 AXStaticText。不让 TextEdit 开（tell application 要"自动化"的权限，CI 上弹出权限框挡在前面）
  const dialog = spawn("osascript", ["-e", "activate", "-e", 'display dialog "Hello from jade"'], { stdio: "ignore" });
  try {
    console.log("dialog settle", await driver.settle(500, 5000, true, signal(), await driver.foreground(signal())));
    const texts = (await driver.texts?.(2000, signal())) ?? [];
    console.log(`texts: ${JSON.stringify(texts)}`);
    check(texts.some((t) => t.includes("Hello from jade")), "texts has the dialog's text");
    await driver.key(["esc"], signal());
    await driver.settle(300, 2000, false, signal());
  } finally {
    dialog.kill();
  }
  // 后台模式：对话框的输入框给焦点、设值，按 OK，都不动真鼠标；对话框回的是填进去的字
  const ask = spawn("osascript", ["-e", "activate", "-e", 'display dialog "Your name?" default answer "" buttons {"Cancel", "OK"}'], { stdio: ["ignore", "pipe", "ignore"] });
  let answer = "";
  ask.stdout!.on("data", (b) => (answer += b));
  const asked = new Promise((r) => ask.on("close", r));
  try {
    await driver.settle(500, 5000, true, signal(), await driver.foreground(signal()));
    const els = await driver.elements(80, signal());
    console.log(`dialog elements:\n  ${show(els)}`);
    const field = els.find((e) => e.role === "edit");
    check(!!field, "the dialog's text field is in the element list");
    if (field) await background(field, "OK");
    await Promise.race([asked, new Promise((r) => setTimeout(r, 5000))]);
    check(answer.includes("text returned:Bo"), `background: the dialog returned what fill set (${JSON.stringify(answer.trim())})`);
  } finally {
    ask.kill();
  }
  spawnSync("open", ["-a", "TextEdit"]);
  await driver.settle(500, 3000, false, signal());
  check((await driver.title(signal())).includes("note"), "TextEdit is in front again");
  // 把 TextEdit 当成 jade 所在的应用：不往里打字、按键，点正文被拒
  const pid = Number(spawnSync("pgrep", ["-x", "TextEdit"], { encoding: "utf8" }).stdout.trim().split("\n")[0]);
  check(pid > 0, `TextEdit's pid is ${pid}`);
  if (pid > 0) await refusedIn(macosDriver(pid), centre(doc));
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

  // 不能 windowsHide：进程启动时带的 SW_HIDE 会用在它第一次 ShowWindow 上，那就是窗体自己，窗体一直是隐藏的（能在前台，但没有控件）。
  // 让 PowerShell 自己用 -WindowStyle Hidden 藏控制台，用掉那一次
  const ps = (script: string) => spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", script], { stdio: "ignore" });
  const cover = ps(COVER);
  await driver.settle(1500, 8000, true, signal(), before);
  const form = ps(FORM);
  try {
    await driver.settle(1500, 8000, true, signal(), await driver.foreground(signal()));
    check((await driver.title(signal())) === "jade smoke", "the form is in front");
    await escGuard();
    const els = await driver.elements(80, signal());
    console.log(`form elements (${els.length}):\n  ${show(els)}`);
    // 多行的 TextBox 在 UI Automation 里是 document
    const field = (name: string) => els.find((e) => (e.role === "edit" || e.role === "document") && e.name === name);
    const edit = field("Notes");
    check(!!edit && els.some((e) => e.name === "Visible"), "the text box and the Visible button are listed");
    check(!els.some((e) => e.name === "Covered"), "the button under the topmost window is not listed");
    const rect = windowRect("jade smoke");
    console.log(`form window ${JSON.stringify(rect)}`);

    // 今天的事故：浏览器没最大化，描述框露了一半，按 UI Automation 给的范围的中心点下去点到了后面的终端，正文打进了 jade。
    // 现在列出来的范围裁到窗口以内，中心在窗口里，点得中，字打进 Details
    const details = field("Details");
    check(!!details, "the half-visible Details box is listed");
    if (details) {
      const [cx, cy] = centre(details);
      if (rect) check(cx >= rect.left && cx < rect.right && cy >= rect.top && cy < rect.bottom, `the centre of Details (${cx},${cy}) is inside the form, not on the window behind it`);
      await driver.click(cx, cy, "left", 1, signal());
      await driver.type("half visible", signal());
      await driver.settle(300, 1500, false, signal());
      check((await driver.title(signal())) === "jade details 12", "clicking the listed centre of Details and typing reached Details");
    }

    // 窗口没最大化，后面露出来的终端：按坐标点到它上面要被拒（原来点 Continue 点到了终端）。只点终端露在窗口和置顶窗口外面的控件
    const coverRect = windowRect("jade cover");
    const outside = (x: number, y: number, r?: { left: number; top: number; right: number; bottom: number }) => !r || x < r.left || x >= r.right || y < r.top || y >= r.bottom;
    const behind = rect && coverRect ? terminal.find((e) => { const [x, y] = centre(e); return outside(x, y, rect) && outside(x, y, coverRect); }) : undefined;
    if (behind) {
      const front = await driver.foreground(signal());
      await refused(`a click on the terminal behind the form (${JSON.stringify(behind.name)} at ${centre(behind).join(",")})`, () => driver.click(...centre(behind), "left", 1, signal()));
      check((await driver.foreground(signal())) === front, "the form is still in front after the refused click");
    } else console.log("skip: no control of the terminal shows outside the form");

    if (!edit) return;
    await driver.click(...centre(edit), "left", 1, signal());
    const long = Array.from({ length: 24 }, (_, i) => `line ${i + 1}: the quick brown fox jumps over the lazy dog`).join("\n");
    const t0 = Date.now();
    await driver.type(long, signal());
    await driver.settle(300, 1500, false, signal());
    // 多行输入框里回车是 \r\n
    const want = long.length + (long.match(/\n/g)?.length ?? 0);
    check((await driver.title(signal())) === `jade smoke ${want}`, `typed ${long.length} characters in ${Date.now() - t0} ms without timing out`);
    // 有中文时经剪贴板粘贴，粘完换回原来的剪贴板
    const clip = (set?: string) => spawnSync("powershell.exe", ["-NoProfile", "-Command", set === undefined ? "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Clipboard -Raw" : "Set-Clipboard -Value $env:JADE_SMOKE_CLIP"], { encoding: "utf8", windowsHide: true, env: { ...process.env, JADE_SMOKE_CLIP: set ?? "" } }).stdout.trimEnd();
    const users = clip();
    clip("jade smoke 剪贴板");
    await driver.key(["ctrl", "a"], signal());
    const cjk = "出来，临近了。跨年！好";
    await driver.type(cjk, signal());
    await driver.settle(300, 1500, false, signal());
    const box = (await driver.elements(200, signal())).find((e) => e.role === "edit");
    check(box?.value === cjk, `pasted ${JSON.stringify(cjk)} (the box has ${JSON.stringify(box?.value)})`);
    check(clip() === "jade smoke 剪贴板", "the clipboard is back to what it was after pasting");
    clip(users);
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

/** Windows：没最大化的浏览器里露了一半的网页输入框（上下两种），和后面露出来的终端 */
async function browserPage(before: number, terminal: Element[]) {
  // 先用 Chrome：Edge 用新的用户目录也会拿 Windows 账号登录，弹出同步的确认框抢走前台
  const local = process.env.LOCALAPPDATA ?? "";
  const exe = [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    path.join(local, "Google/Chrome/Application/chrome.exe"),
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  ].find((f) => existsSync(f));
  if (!exe) return console.log("skip: neither Chrome nor Edge is installed");
  console.log(`browser: ${exe}`);
  const dir = mkdtempSync(path.join(tmpdir(), "jade-smoke-browser-"));
  const page = path.join(dir, "page.html");
  writeFileSync(page, PAGE);
  // 临时的用户目录：不碰用户自己的浏览器，也不会并进已经开着的浏览器进程
  const browser = spawn(exe, [`--user-data-dir=${path.join(dir, "profile")}`, "--no-first-run", "--no-default-browser-check", "--new-window",
    "--window-position=100,100", "--window-size=700,500", pathToFileURL(page).href], { stdio: "ignore" });
  try {
    await driver.settle(3000, 15000, true, signal(), before);
    await driver.settle(1000, 3000, false, signal());
    const title = await driver.title(signal());
    check(title.startsWith("jade page"), `the browser is in front (${JSON.stringify(title)})`);
    const hwnd = await driver.foreground(signal());
    const rect = windowRect(hwnd);
    const els = await driver.elements(80, signal());
    console.log(`browser window ${JSON.stringify(rect)}, elements (${els.length}):\n  ${show(els)}`);
    // 网页可见区：网页的 document（地址栏、标签栏不在里面）
    const view = els.filter((e) => e.role === "document").sort((a, b) => b.width * b.height - a.width * a.height)[0];
    console.log(`page viewport ${view ? `${view.x},${view.y} ${view.width}x${view.height}` : "not listed"}`);
    for (const [id, name] of [["details", "Details"], ["top", "Top"]] as const) {
      const box = els.find((e) => (e.role === "edit" || e.role === "document") && e.name === name);
      check(!!box, `the half-visible ${name} box is listed`);
      if (!box) continue;
      const [cx, cy] = centre(box);
      if (rect) check(cx >= rect.left && cx < rect.right && cy >= rect.top && cy < rect.bottom, `the centre of ${name} (${cx},${cy}) is inside the browser window`);
      if (view) check(cx >= view.x && cx < view.x + view.width && cy >= view.y && cy < view.y + view.height, `the centre of ${name} (${cx},${cy}) is inside the page, not on the toolbar`);
      try {
        await driver.click(cx, cy, "left", 1, signal());
        await driver.type("half visible", signal());
      } catch (err) {
        check(false, `clicking ${name} and typing (${err instanceof Error ? err.message : String(err)})`);
        continue;
      }
      await driver.settle(300, 1500, false, signal());
      const now = await driver.title(signal());
      check(now.startsWith(`jade page ${id} 12`), `clicking the listed centre of ${name} and typing reached it (${JSON.stringify(now)})`);
      // 点错了地方（地址栏）时字打进了地址栏：esc 掉，别让后面的检查在地址栏里进行
      if (!now.startsWith(`jade page ${id}`)) await driver.key(["esc"], signal());
    }
    const outside = (x: number, y: number) => !rect || x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom;
    const behind = rect ? terminal.find((e) => outside(...centre(e))) : undefined;
    if (behind) {
      try {
        await driver.click(...centre(behind), "left", 1, signal());
        check(false, "a click on the terminal behind the browser is refused");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        check(msg.includes("jade runs in"), `a click on the terminal behind the browser is refused (${msg.slice(0, 80)}…)`);
      }
      check((await driver.foreground(signal())) === hwnd, "the browser is still in front after the refused click");
    } else console.log("skip: no control of the terminal shows outside the browser");
  } finally {
    spawnSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore" });
  }
}
