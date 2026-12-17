// macOS 上的截屏和键鼠：一段 Swift，第一次用时用 swiftc 编译（几秒到十几秒），按源码的哈希存在 ~/Library/Caches/jade/computer/，
// 之后直接起这个程序。协议见 driver.ts 的 helperDriver。要装 Xcode 的命令行工具（xcode-select --install）。
//
// 权限：发键鼠事件、读控件要"辅助功能"，截屏要"屏幕录制"，都是给运行 jade 的终端（或 IDE）的，在系统设置 › 隐私与安全性里打开。
// 没给时命令回 ERR，说要去哪里打开；截屏没权限时系统只给桌面和菜单栏，所以先查 CGPreflightScreenCaptureAccess。
//
// 坐标是点（CGEvent、辅助功能 AX 都按点算，原点在主屏左上角），截图从像素缩到 maxSide。
// 截屏：macOS 14 起用 ScreenCaptureKit 的 SCScreenshotManager（异步，用信号量等；等不到就这次会话里不再用）；
// 之前的系统、或者它不行时用 CGWindowListCreateImage（macOS 15 的 SDK 把它标成不可用，运行时还在，用 dlsym 取），
// 再不行退回 /usr/sbin/screencapture。等界面停下来时每 100 ms 要的小图直接让 ScreenCaptureKit 按 96x54 截。
//
// 等用户停手（Swift 的 waitForUser，同 Windows，值和说法在 driver.ts）：键鼠动作之前，用户最近 0.5 s 里动过鼠标或键盘就等，最多 5 s，
// 还在动就不做这一步，回 ERR 说明；type 途中每个字、每次回车、粘贴之前再看，用户动了就停。用户的输入由一个事件监听（CGEventTap，
// 单独的线程和 run loop）记下：硬件来的事件进程号（kCGEventSourceUnixProcessID）是 0、来源是 HID 系统，程序发的（jade 自己的
// CGEventPost、别的程序的）带着发的进程号，不算。监听要辅助功能的权限；装不上、被系统停用后开不回来时退回
// CGEventSourceSecondsSinceLastEventType(.hidSystemState)，去掉 jade 自己刚发过事件之后 150 ms 里的（2026-12-16）。
//
// 急停：鼠标在左上角（STOP），或者用户双击了 Esc（同一个事件监听认，见 driver.ts 的 ESC_TWICE_MS；STOP esc，一直停到 resume）。
// 监听装不上时只有左上角。
//
// 不碰 jade 自己的窗口（终端、编辑器，见 Swift 的 own）：打进去的字会变成用户的消息。type 每个字之前看前台应用还是不是开始时那个。
// 有 ASCII 以外的字（中文）时经剪贴板粘贴，粘完换回用户原来的剪贴板：开着中文输入法时发出去的字会先进输入法。
//
// 控件：读前台应用的焦点窗口的辅助功能树（每个节点的 role、位置、大小、子节点一次问完），AXRole 换成 driver.ts 里 UI Automation 的叫法。Chrome、Electron 的网页内容要先给应用设
// AXManualAccessibility 才有，所以每个应用第一次读两遍（和 Windows 一样）。
//
// 只在单元测试里验证过解析，辅助进程本身没在真机上跑过（开发机是 Windows）。

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { ESC_TWICE_MS, helperDriver, TEST_BUSY_ENV, USER_BUSY, USER_QUIET_MS, USER_TYPED, USER_WAIT_MS, type Driver } from "./driver.ts";

const SWIFT = String.raw`
import Foundation
import CoreGraphics
import ApplicationServices
import AppKit
import ImageIO
import UniformTypeIdentifiers
import ScreenCaptureKit
import Vision
import CoreText

setvbuf(stdout, nil, _IOLBF, 0)

// ---------- 截屏 ----------
typealias WindowListCreateImage = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?
let rtld = UnsafeMutableRawPointer(bitPattern: -2) // RTLD_DEFAULT
let windowListCreateImage: WindowListCreateImage? = dlsym(rtld, "CGWindowListCreateImage").map { unsafeBitCast($0, to: WindowListCreateImage.self) }
let kOnScreenOnly: UInt32 = 1
let kNullWindow: UInt32 = 0
let kBestResolution: UInt32 = 1 << 3
let kNominalResolution: UInt32 = 1 << 4

func screencaptureFallback(_ r: CGRect) -> CGImage? {
  let file = NSTemporaryDirectory() + "jade-shot-\(getpid()).png"
  let p = Process()
  p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  p.arguments = ["-x", "-t", "png", "-R", "\(Int(r.minX)),\(Int(r.minY)),\(Int(r.width)),\(Int(r.height))", file]
  do { try p.run() } catch { return nil }
  // 最多等 5 s（命令的时限是 15 s）：卡住时结束它，不拖到整个辅助进程被杀
  let deadline = Date().addingTimeInterval(5)
  while p.isRunning && Date() < deadline { usleep(20_000) }
  if p.isRunning { p.terminate(); return nil }
  defer { try? FileManager.default.removeItem(atPath: file) }
  guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: file) as CFURL, nil) else { return nil }
  return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

// macOS 14 起用 ScreenCaptureKit 的 SCScreenshotManager。它是异步的：这个程序没有 run loop，回调在 SCK 自己的队列上，
// 用信号量等，最多 SCK_MS；等不到（回调排到了主线程之类）就这次会话里不再用它，免得每次都白等
let SCK_MS = 3000
var sckBroken = false
var sckDisplays: [CGDirectDisplayID: AnyObject] = [:]
// 最近一次截图用的是哪种：sck、cgwindow、screencapture（shot 的回复最后带上，冒烟测试看）
var lastCapturer = ""

func waitSCK<T>(_ start: (@escaping (T?) -> Void) -> Void) -> T? {
  let sem = DispatchSemaphore(value: 0)
  var result: T?
  start { v in result = v; sem.signal() }
  if sem.wait(timeout: .now() + .milliseconds(SCK_MS)) == .timedOut { sckBroken = true; return nil }
  return result
}

// r：点，全局坐标（原点在主屏左上角）；out：要的图的像素大小
@available(macOS 14.0, *)
func sckCapture(_ r: CGRect, _ out: CGSize) -> CGImage? {
  var id: CGDirectDisplayID = 0
  var n: UInt32 = 0
  guard CGGetDisplaysWithPoint(CGPoint(x: r.midX, y: r.midY), 1, &id, &n) == .success, n > 0 else { return nil }
  if sckDisplays[id] == nil {
    let content: SCShareableContent? = waitSCK { done in
      SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { c, _ in done(c) }
    }
    guard let c = content else { return nil }
    sckDisplays = Dictionary(c.displays.map { ($0.displayID, $0 as AnyObject) }, uniquingKeysWith: { a, _ in a })
  }
  guard let display = sckDisplays[id] as? SCDisplay else { return nil }
  let b = CGDisplayBounds(id)
  let config = SCStreamConfiguration()
  config.sourceRect = CGRect(x: r.minX - b.minX, y: r.minY - b.minY, width: r.width, height: r.height)
  config.width = max(1, Int(out.width))
  config.height = max(1, Int(out.height))
  config.showsCursor = false
  let filter = SCContentFilter(display: display, excludingWindows: [])
  return waitSCK { done in
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { img, _ in done(img) }
  }
}

// 一个点是几个像素（Retina 是 2）
func pixelsPerPoint(_ r: CGRect) -> CGFloat {
  var id: CGDirectDisplayID = 0
  var n: UInt32 = 0
  guard CGGetDisplaysWithPoint(CGPoint(x: r.midX, y: r.midY), 1, &id, &n) == .success, n > 0, let mode = CGDisplayCopyDisplayMode(id), mode.width > 0 else { return 1 }
  return CGFloat(mode.pixelWidth) / CGFloat(mode.width)
}

// out：要的图的像素大小，nil 是原来的大小（best：Retina 上是点的两倍）
func capture(_ r: CGRect, best: Bool, out: CGSize? = nil) -> CGImage? {
  if #available(macOS 14.0, *), !sckBroken {
    let scale = best ? pixelsPerPoint(r) : 1
    if let img = sckCapture(r, out ?? CGSize(width: r.width * scale, height: r.height * scale)), img.width > 1 {
      lastCapturer = "sck"
      return img
    }
  }
  if let f = windowListCreateImage, let img = f(r, kOnScreenOnly, kNullWindow, best ? kBestResolution : kNominalResolution)?.takeRetainedValue(), img.width > 1 {
    lastCapturer = "cgwindow"
    return img
  }
  lastCapturer = "screencapture"
  return screencaptureFallback(r)
}

func scaled(_ img: CGImage, _ w: Int, _ h: Int, gray: Bool) -> CGImage? {
  let space = gray ? CGColorSpaceCreateDeviceGray() : CGColorSpaceCreateDeviceRGB()
  let info = gray ? CGImageAlphaInfo.none.rawValue : CGImageAlphaInfo.noneSkipLast.rawValue
  guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: info) else { return nil }
  ctx.interpolationQuality = .high
  ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
  return ctx.makeImage()
}

func encode(_ img: CGImage, quality: Int) -> Data? {
  let data = NSMutableData()
  let type = (quality > 0 ? UTType.jpeg : UTType.png).identifier as CFString
  guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, type, 1, nil) else { return nil }
  let props: [String: Any] = quality > 0 ? [kCGImageDestinationLossyCompressionQuality as String: Double(quality) / 100.0] : [:]
  CGImageDestinationAddImage(dest, img, props as CFDictionary)
  guard CGImageDestinationFinalize(dest) else { return nil }
  return data as Data
}

// ---------- 窗口和显示器 ----------
// 前台应用。不用 NSWorkspace.frontmostApplication：它靠主线程的 run loop 收通知更新，这个命令行程序没有 run loop，
// 一直是启动时的那个（CI 里 open 了 TextEdit，它还说是 Finder）。先问辅助功能哪个应用有焦点，再看窗口列表（从前往后）最前面的普通窗口
// 问焦点在哪个应用：那个应用卡住时默认要等 6 s（type 每个字都问一次）
let systemWide: AXUIElement = {
  let e = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(e, 1.0)
  return e
}()
func frontPid() -> pid_t? {
  if let app = attr(systemWide, kAXFocusedApplicationAttribute) {
    var pid: pid_t = 0
    if AXUIElementGetPid(app as! AXUIElement, &pid) == .success, pid > 0 { return pid }
  }
  if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
    for w in list where (w[kCGWindowLayer as String] as? Int) == 0 {
      if let p = w[kCGWindowOwnerPID as String] as? Int { return pid_t(p) }
    }
  }
  return nil
}

// 前台应用最上面的普通窗口（layer 0）：编号和位置（点，原点在主屏左上角）
func frontWindow() -> (id: UInt32, rect: CGRect)? {
  guard let pid = frontPid(),
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
  for w in list {
    guard (w[kCGWindowOwnerPID as String] as? Int).map({ pid_t($0) }) == pid,
          (w[kCGWindowLayer as String] as? Int) == 0,
          let b = w[kCGWindowBounds as String] as? NSDictionary,
          let r = CGRect(dictionaryRepresentation: b as CFDictionary), r.width > 1, r.height > 1 else { continue }
    return (UInt32((w[kCGWindowNumber as String] as? Int) ?? 0), r)
  }
  return nil
}

func displayAt(_ p: CGPoint) -> CGRect {
  var id: CGDirectDisplayID = 0
  var n: UInt32 = 0
  if CGGetDisplaysWithPoint(p, 1, &id, &n) == .success, n > 0 { return CGDisplayBounds(id) }
  return CGDisplayBounds(CGMainDisplayID())
}

// 前台窗口所在的显示器（没有前台窗口时是主屏）
func activeDisplay() -> CGRect {
  if let w = frontWindow() { return displayAt(CGPoint(x: w.rect.midX, y: w.rect.midY)) }
  return CGDisplayBounds(CGMainDisplayID())
}

// 所有显示器合起来
func desktop() -> CGRect {
  var ids = [CGDirectDisplayID](repeating: 0, count: 16)
  var n: UInt32 = 0
  guard CGGetActiveDisplayList(16, &ids, &n) == .success, n > 0 else { return CGDisplayBounds(CGMainDisplayID()) }
  return ids[0..<Int(n)].map { CGDisplayBounds($0) }.reduce(CGRect.null) { $0.union($1) }
}

// 点这一点会点到哪个应用：先问辅助功能这里的控件是谁的（Dock、系统那些盖着全屏、透明的窗口没有控件，不算），
// 问不到时看窗口列表（从前往后）里这一点上最上面的普通窗口
func ownerAt(_ p: CGPoint) -> pid_t? {
  var hit: AXUIElement?
  var pid: pid_t = 0
  if AXUIElementCopyElementAtPosition(systemWide, Float(p.x), Float(p.y), &hit) == .success, let h = hit, AXUIElementGetPid(h, &pid) == .success, pid > 0 {
    return pid
  }
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
  for w in list where (w[kCGWindowLayer as String] as? Int) == 0 {
    if let a = w[kCGWindowAlpha as String] as? Double, a <= 0 { continue }
    guard let b = w[kCGWindowBounds as String] as? NSDictionary,
          let r = CGRect(dictionaryRepresentation: b as CFDictionary), r.contains(p) else { continue }
    return (w[kCGWindowOwnerPID as String] as? Int).map { pid_t($0) }
  }
  return nil
}

// ---------- jade 自己的窗口 ----------
// jade 和它的上级进程（shell、login、Terminal 或编辑器），再加上系统记的"负责"jade 的进程（隐私权限算在它头上的那个应用：
// iTerm2 这类经自己的服务进程起 shell 的终端，不在上级里）。打进它们窗口的字会变成 jade 收到的用户消息，回车就发出去，
// 所以 type、key 在它们在前台时不做，click、drag 不落在它们上面。tmux 里跑的 jade 找不到外面的终端
func parentPid(_ pid: pid_t) -> pid_t {
  var info = kinfo_proc()
  var size = MemoryLayout<kinfo_proc>.stride
  var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
  guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0 else { return 0 }
  return info.kp_eproc.e_ppid
}
typealias ResponsibleFor = @convention(c) (pid_t) -> pid_t
let responsibleFor: ResponsibleFor? = dlsym(rtld, "responsibility_get_pid_responsible_for_pid").map { unsafeBitCast($0, to: ResponsibleFor.self) }
let own: Set<pid_t> = {
  var s = Set<pid_t>()
  guard let v = ProcessInfo.processInfo.environment["JADE_COMPUTER_PID"], let jade = pid_t(v), jade > 1 else { return s }
  var p = jade
  while p > 1 && s.insert(p).inserted { p = parentPid(p) }
  if let f = responsibleFor { let r = f(jade); if r > 1 { s.insert(r) } }
  return s
}()
func isOwn(_ pid: pid_t?) -> Bool { pid.map { own.contains($0) } ?? false }

// 前台是 jade 的窗口时只让切走：cmd+tab 换应用，cmd+space 开 Spotlight（cmd 加别的键在终端里是它自己的快捷键，cmd+v 是粘贴）
func switchesAway(_ names: [String]) -> Bool {
  names.contains("meta") && (names.contains("tab") || names.contains("space")) && names.allSatisfy { ["meta", "shift", "tab", "space"].contains($0) }
}

let OWN_FOCUS = "ERR the active window is the one jade runs in, so nothing was typed or pressed there: click the window you mean to type into (or switch to it with cmd+tab) first"
let OWN_POINT = "ERR that point is on the window jade runs in, so it was not clicked: the window you mean may be smaller than the screen or behind it"

func b64(_ s: String, _ max: Int = 200) -> String {
  Data(String(s.prefix(max)).utf8).base64EncodedString()
}

func needScreen() throws {
  if !CGPreflightScreenCaptureAccess() {
    _ = CGRequestScreenCaptureAccess()
    throw Fail("screen recording is not allowed: in System Settings > Privacy & Security > Screen Recording, allow the terminal app that runs jade, then restart it")
  }
}

func needAccess() throws {
  if !AXIsProcessTrusted() {
    let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    _ = AXIsProcessTrustedWithOptions(opts)
    throw Fail("accessibility is not allowed: in System Settings > Privacy & Security > Accessibility, allow the terminal app that runs jade, then restart it")
  }
}

struct Fail: Error { let message: String; init(_ m: String) { message = m } }

// 截前台窗口所在的显示器。回复 "OK 宽 高 缩小后的宽 高 左 上 base64"（宽高、左上是点）
func shot(_ maxSide: Int, _ quality: Int) throws -> String {
  try needScreen()
  let m = activeDisplay()
  guard let img = capture(m, best: true) else { throw Fail("could not capture the screen") }
  let w = Int(m.width), h = Int(m.height)
  // 从像素缩：Retina 屏上截到的是两倍大小
  let s = min(1.0, Double(maxSide) / Double(max(w, h)))
  let sw = max(1, Int((Double(w) * s).rounded())), sh = max(1, Int((Double(h) * s).rounded()))
  guard let small = scaled(img, sw, sh, gray: false), let data = encode(small, quality: quality) else { throw Fail("could not encode the screenshot") }
  return "OK \(w) \(h) \(sw) \(sh) \(Int(m.minX)) \(Int(m.minY)) \(data.base64EncodedString()) \(lastCapturer)"
}

// ---------- 等界面停下来 ----------
let FP_W = 96, FP_H = 54
func fingerprint() -> [UInt8] {
  let v = desktop()
  var r = frontWindow()?.rect ?? activeDisplay()
  r = r.intersection(v)
  if r.isNull || r.width < 2 || r.height < 2 { r = activeDisplay() }
  var fp = [UInt8](repeating: 0, count: FP_W * FP_H)
  if let img = capture(r, best: false, out: CGSize(width: FP_W, height: FP_H)), let small = scaled(img, FP_W, FP_H, gray: true),
     let data = small.dataProvider?.data, let p = CFDataGetBytePtr(data) {
    let stride = small.bytesPerRow
    for j in 0..<FP_H { for i in 0..<FP_W { fp[j * FP_W + i] = p[j * stride + i] } }
  }
  for edge in [r.minX, r.minY, r.width, r.height] {
    withUnsafeBytes(of: Int32(edge)) { fp.append(contentsOf: $0) }
  }
  return fp
}
func same(_ a: [UInt8], _ b: [UInt8]) -> Bool {
  if a.count != b.count { return false }
  for k in (FP_W * FP_H)..<a.count where a[k] != b[k] { return false }
  var changed = 0
  for k in 0..<(FP_W * FP_H) where abs(Int(a[k]) - Int(b[k])) > 12 {
    changed += 1
    if changed > 2 { return false }
  }
  return true
}
func settle(_ min: Int, _ max: Int, _ change: Bool, _ avoid: Int64, _ seen: Bool = false) -> String {
  let t0 = Date()
  let first = fingerprint()
  var prev = first
  var changed = seen
  var stable = 0
  while true {
    usleep(100_000)
    let cur = fingerprint()
    stable = same(prev, cur) ? stable + 1 : 0
    if !changed && !same(first, cur) {
      let fg = Int64(frontWindow()?.id ?? 0)
      if !change || (fg != 0 && fg != avoid) { changed = true } else { stable = 0 }
    }
    prev = cur
    let ms = Int(Date().timeIntervalSince(t0) * 1000)
    if ms >= min && (change ? changed && stable >= 5 : stable >= 1) { return "OK \(ms) 1 \(changed ? 1 : 0)" }
    if ms >= max { return "OK \(ms) 0 \(changed ? 1 : 0)" }
  }
}

// ---------- 辅助功能 ----------
func attr(_ e: AXUIElement, _ name: String) -> AnyObject? {
  var v: AnyObject?
  return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}
func str(_ e: AXUIElement, _ name: String) -> String? { attr(e, name) as? String }
func children(_ e: AXUIElement) -> [AXUIElement] { (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }
func frame(_ e: AXUIElement) -> CGRect? {
  guard let pv = attr(e, kAXPositionAttribute), let sv = attr(e, kAXSizeAttribute) else { return nil }
  var p = CGPoint.zero, s = CGSize.zero
  guard AXValueGetValue(pv as! AXValue, .cgPoint, &p), AXValueGetValue(sv as! AXValue, .cgSize, &s) else { return nil }
  return CGRect(origin: p, size: s)
}

// 走树时每个节点要的几样一次问完（一个属性一次跨进程调用，Chrome 这类几千个节点的树上差得多）
struct Node {
  var role = ""
  var sub: String?
  var frame: CGRect?
  var children: [AXUIElement] = []
}
let NODE_ATTRS = [kAXRoleAttribute, kAXSubroleAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXChildrenAttribute] as CFArray
func node(_ e: AXUIElement) -> Node {
  var v: CFArray?
  guard AXUIElementCopyMultipleAttributeValues(e, NODE_ATTRS, AXCopyMultipleAttributeOptions(rawValue: 0), &v) == .success,
        let a = v as? [AnyObject], a.count == 5 else {
    return Node(role: str(e, kAXRoleAttribute) ?? "", sub: str(e, kAXSubroleAttribute), frame: frame(e), children: children(e))
  }
  var nd = Node(role: a[0] as? String ?? "", sub: a[1] as? String)
  // 没有的属性是 .axError 类型的 AXValue
  func axValue(_ o: AnyObject) -> AXValue? { CFGetTypeID(o) == AXValueGetTypeID() ? (o as! AXValue) : nil }
  var p = CGPoint.zero, sz = CGSize.zero
  if let pv = axValue(a[2]), let sv = axValue(a[3]), AXValueGetValue(pv, .cgPoint, &p), AXValueGetValue(sv, .cgSize, &sz) {
    nd.frame = CGRect(origin: p, size: sz)
  }
  nd.children = (a[4] as? [AXUIElement]) ?? []
  return nd
}

func focusedWindow() -> AXUIElement? {
  guard let pid = frontPid() else { return nil }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 1.0)
  if let w = attr(app, kAXFocusedWindowAttribute) { return (w as! AXUIElement) }
  if let w = attr(app, kAXMainWindowAttribute) { return (w as! AXUIElement) }
  return nil
}

// AXRole -> UI Automation 的叫法（driver.ts）。nil：不是能操作的控件
func role(_ r: String, _ sub: String?) -> String? {
  switch r {
  case "AXButton", "AXMenuButton", "AXDisclosureTriangle": return "button"
  case "AXPopUpButton", "AXComboBox": return "combobox"
  case "AXTextField", "AXSearchField", "AXSecureTextField": return "edit"
  case "AXTextArea": return "document"
  case "AXWebArea": return "document"
  case "AXCheckBox": return "checkbox"
  case "AXRadioButton": return sub == "AXTabButton" ? "tabitem" : "radiobutton"
  case "AXLink": return "hyperlink"
  case "AXMenuItem", "AXMenuBarItem": return "menuitem"
  case "AXRow": return sub == "AXOutlineRow" ? "treeitem" : "listitem"
  case "AXCell": return "dataitem"
  case "AXSlider": return "slider"
  case "AXIncrementor": return "spinner"
  default: return nil
  }
}

// 没有标题的行、按钮：拿里面文字的值当名字（Finder 的文件行、网页里包着文字的按钮）
func innerText(_ e: AXUIElement, _ depth: Int) -> String {
  if depth > 3 { return "" }
  var out: [String] = []
  for c in children(e) {
    let r = str(c, kAXRoleAttribute) ?? ""
    if r == "AXStaticText" || r == "AXTextField", let v = str(c, kAXValueAttribute), !v.isEmpty { out.append(v) }
    else { let t = innerText(c, depth + 1); if !t.isEmpty { out.append(t) } }
    if out.joined(separator: " ").count > 100 { break }
  }
  return out.joined(separator: " ")
}

func name(_ e: AXUIElement, _ r: String) -> String {
  for a in [kAXTitleAttribute, kAXDescriptionAttribute] { if let s = str(e, a), !s.isEmpty { return s } }
  if let t = attr(e, kAXTitleUIElementAttribute), let s = str(t as! AXUIElement, kAXValueAttribute), !s.isEmpty { return s }
  if let s = str(e, "AXPlaceholderValue"), !s.isEmpty { return s }
  if r == "AXRow" || r == "AXCell" || r == "AXButton" || r == "AXLink" || r == "AXMenuItem" { return innerText(e, 0) }
  return ""
}

// 能上下滚的区域：滚到的百分比、一屏占全部内容的百分比（读不到是 -1）
func scrollInfo(_ area: AXUIElement, _ r: CGRect) -> String? {
  guard let bar = attr(area, kAXVerticalScrollBarAttribute) else { return nil }
  let b = bar as! AXUIElement
  guard let v = attr(b, kAXValueAttribute) as? NSNumber else { return nil }
  var view = -1.0
  if let content = children(area).first(where: { (str($0, kAXRoleAttribute) ?? "") != "AXScrollBar" }), let cr = frame(content), cr.height > 0 {
    view = min(100, r.height / cr.height * 100)
  }
  return String(format: "%.1f,%.1f", v.doubleValue * 100, view)
}

var seenApps = Set<pid_t>()
let operableLimit = 4000

// 每个控件一段：role|x|y|w|h|flags|名字|内容|滚动（同 Windows）
func elements(_ max: Int) throws -> String {
  try needAccess()
  guard let pid = frontPid() else { return "OK" }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 1.0)
  if !seenApps.contains(pid) {
    // Chrome、Electron：设了这个才有网页的辅助功能树，第一次要等一会儿
    _ = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    seenApps.insert(pid)
    usleep(300_000)
  }
  guard let win = focusedWindow(), let wr = frame(win) else { return "OK" }
  let mon = displayAt(CGPoint(x: wr.midX, y: wr.midY))
  var out = "OK"
  var n = 0, visited = 0
  var rows: [CGRect] = []
  let deadline = Date().addingTimeInterval(3)

  func emit(_ e: AXUIElement, _ r: String, _ ro: String, _ f: CGRect, scroll: String?) {
    let cx = f.midX, cy = f.midY
    if !mon.contains(CGPoint(x: cx, y: cy)) { return }
    if rows.contains(where: { $0.contains(CGPoint(x: cx, y: cy)) }) { return }
    if ro == "listitem" || ro == "treeitem" || ro == "dataitem" { rows.append(f) }
    var flags = "", value = ""
    let nm = name(e, r)
    if r == "AXCheckBox" || r == "AXRadioButton" && ro == "radiobutton" {
      if let v = attr(e, kAXValueAttribute) as? NSNumber { flags += v.intValue == 1 ? "c" : "u" }
    } else if r != "AXSecureTextField" && r != "AXWebArea", let v = attr(e, kAXValueAttribute) {
      if let s = v as? String { value = s; flags += "v" }
      else if let num = v as? NSNumber, ro == "slider" || ro == "spinner" { value = num.stringValue; flags += "v" }
    }
    if (attr(e, kAXSelectedAttribute) as? Bool) == true || (ro == "tabitem" && (attr(e, kAXValueAttribute) as? NSNumber)?.intValue == 1) { flags += "s" }
    if (attr(e, kAXEnabledAttribute) as? Bool) == false { flags += "d" }
    out += " \(ro)|\(Int(f.minX))|\(Int(f.minY))|\(Int(f.width))|\(Int(f.height))|\(flags)|\(b64(nm))|\(b64(value))|\(scroll ?? "")"
    n += 1
  }

  // 按界面上的顺序（树的先序）走；clip 是外面的滚动区域看得见的部分，滚出去的不列
  func walk(_ e: AXUIElement, _ clip: CGRect, _ depth: Int) {
    if n >= max || visited >= operableLimit || depth > 60 || Date() > deadline { return }
    visited += 1
    let nd = node(e)
    let r = nd.role
    let f = nd.frame
    var inner = clip
    if let f = f { inner = clip.intersection(f) }
    if let f = f, f.width >= 2, f.height >= 2, !clip.intersection(f).isNull {
      if r == "AXScrollArea", let s = scrollInfo(e, f) {
        // 滚动区域里是网页、文本区、列表：当成一个带滚动位置的控件；里面的网页、文本区不再单列
        let content = nd.children.first(where: { (str($0, kAXRoleAttribute) ?? "") != "AXScrollBar" })
        let cr = content.flatMap { str($0, kAXRoleAttribute) } ?? ""
        if let c = content, cr == "AXWebArea" || cr == "AXTextArea" {
          emit(c, cr, "document", f, scroll: s)
          for k in children(c) { walk(k, inner, depth + 2) }
          for k in nd.children where !CFEqual(k, c) && (str(k, kAXRoleAttribute) ?? "") != "AXScrollBar" { walk(k, inner, depth + 1) }
          return
        }
        emit(e, r, "list", f, scroll: s)
      } else if let ro = role(r, nd.sub) {
        emit(e, r, ro, f, scroll: nil)
        // 下拉框、按钮、文本框里面的东西不再找
        if ro != "listitem" && ro != "treeitem" && ro != "dataitem" && ro != "document" { return }
      }
    }
    for c in nd.children { walk(c, inner, depth + 1) }
  }
  walk(win, wr, 0)
  return out
}

// 前台窗口里看得见的文字（AXStaticText 的值），按界面上的顺序（树的先序），一段一条（base64），合计最多 maxChars 个字符。
// 滚出可见区的（clip 以外）、不在前台窗口所在显示器上的不要
func texts(_ maxChars: Int) throws -> String {
  try needAccess()
  guard let win = focusedWindow(), let wr = frame(win) else { return "OK" }
  let mon = displayAt(CGPoint(x: wr.midX, y: wr.midY))
  var out = "OK"
  var chars = 0, visited = 0
  let deadline = Date().addingTimeInterval(3)
  func walk(_ e: AXUIElement, _ clip: CGRect, _ depth: Int) {
    if chars >= maxChars || visited >= operableLimit || depth > 60 || Date() > deadline { return }
    visited += 1
    let nd = node(e)
    let r = nd.role
    if r == "AXScrollBar" || r == "AXTextField" || r == "AXTextArea" || r == "AXSecureTextField" || r == "AXSearchField" { return }
    var inner = clip
    if let f = nd.frame, f.width >= 2, f.height >= 2 {
      let seen = clip.intersection(f)
      if seen.isNull || seen.width < 1 || seen.height < 1 { return }
      inner = seen
      if r == "AXStaticText" {
        if mon.contains(CGPoint(x: seen.midX, y: seen.midY)), let v = str(e, kAXValueAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty {
          chars += min(v.count, 200)
          if chars <= maxChars { out += " " + b64(v) }
        }
        return
      }
    }
    for c in nd.children { walk(c, inner, depth + 1) }
  }
  walk(win, wr, 0)
  return out
}

func title() -> String {
  if let w = focusedWindow(), let t = str(w, kAXTitleAttribute), !t.isEmpty { return t }
  return frontPid().flatMap { NSRunningApplication(processIdentifier: $0)?.localizedName } ?? ""
}

// 从这一点的控件往外找第一个能上下滚的区域，把竖滚动条设到 0 或 1。回复 "OK 滚到的百分比"
func scrollTo(_ x: Int, _ y: Int, _ bottom: Bool) throws -> String {
  try needAccess()
  let sys = AXUIElementCreateSystemWide()
  // 卡住的程序不让每次问都等默认的 6 s
  AXUIElementSetMessagingTimeout(sys, 1.0)
  var hit: AXUIElement?
  guard AXUIElementCopyElementAtPosition(sys, Float(x), Float(y), &hit) == .success, var e = hit else { throw Fail("there is nothing that scrolls up and down at that point") }
  for _ in 0..<40 {
    if let bar = attr(e, kAXVerticalScrollBarAttribute) {
      let b = bar as! AXUIElement
      if AXUIElementSetAttributeValue(b, kAXValueAttribute as CFString, NSNumber(value: bottom ? 1.0 : 0.0)) == .success {
        let v = (attr(b, kAXValueAttribute) as? NSNumber)?.doubleValue ?? (bottom ? 1 : 0)
        return String(format: "OK %.1f", v * 100)
      }
    }
    guard let p = attr(e, kAXParentAttribute) else { break }
    e = p as! AXUIElement
  }
  throw Fail("there is nothing that scrolls up and down at that point")
}

// ---------- 等用户停手 ----------
// 用户最后一次动键鼠的时刻（毫秒，开机以来）：事件监听在自己的线程上记，程序发的事件不算。这几个值和两句话在 driver.ts（三个平台一样）
let USER_QUIET_MS: Int64 = ${USER_QUIET_MS}
let USER_WAIT_MS: Int64 = ${USER_WAIT_MS}
let USER_BUSY = "ERR ${USER_BUSY}"
let USER_TYPED = "ERR ${USER_TYPED}"
let ESC_TWICE_MS: Int64 = ${ESC_TWICE_MS}
// kCGAnyInputEventType
let anyInput = CGEventType(rawValue: ~0)!
func nowMs() -> Int64 { Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000) }

// 监听线程和主线程都碰：用 lock。静态成员是全局的，C 的回调里用得了
enum UserInput {
  static let lock = NSLock()
  // 用户最后一次动键鼠；监听最后一次收到事件（发的也算，idle 报出来，看监听真在收）；jade 最后一次发键鼠事件
  static var last: Int64 = Int64.min / 2
  static var seen: Int64 = Int64.min / 2
  static var injected: Int64 = Int64.min / 2
  // 监听装上了是 3（键盘、鼠标一起），装不上时 error 是 1；lost：装上过、后来停用了开不回来（这时按系统记的时间算）
  static var hooked: Int64 = 0
  static var error: Int64 = 0
  static var lost: Int64 = 0
  static var port: CFMachPort?
  static var started = false
  static let me = Int64(getpid())
  // 双击 Esc：用户上一次按下 Esc 的时刻（自动重复的不算），停了没有（resume 清掉）
  static var lastEsc: Int64 = Int64.min / 2
  static var escStop = false
  // 只给冒烟测试：第一次看用户动没动之后这么多毫秒里当用户一直在动
  static let testBusyMs = Int64(ProcessInfo.processInfo.environment["${TEST_BUSY_ENV}"] ?? "") ?? 0
  static var testBusyUntil: Int64 = -1
}
func withInput<T>(_ f: () -> T) -> T {
  UserInput.lock.lock()
  defer { UserInput.lock.unlock() }
  return f()
}

let userTap: CGEventTapCallBack = { _, type, event, _ in
  let now = nowMs()
  if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
    // 系统停用了监听（回调太慢、在输密码）：开回来；停着的时候的输入没看到，当用户刚动过
    let port = withInput { () -> CFMachPort? in
      UserInput.last = now
      UserInput.seen = now
      return UserInput.port
    }
    if let p = port { CGEvent.tapEnable(tap: p, enable: true) }
    return Unmanaged.passUnretained(event)
  }
  let pid = event.getIntegerValueField(.eventSourceUnixProcessID)
  let state = event.getIntegerValueField(.eventSourceStateID)
  withInput {
    UserInput.seen = now
    // 硬件来的：进程号是 0，或者来源是 HID 系统。jade 自己发的一律不算；发的鼠标事件之后 150 ms 里的移动也不算（同 Windows 的 SetCursorPos）
    if pid != UserInput.me && (pid == 0 || state == Int64(CGEventSourceStateID.hidSystemState.rawValue)) {
      if !(type == .mouseMoved && now < UserInput.injected + 150) { UserInput.last = now }
      // 53：kVK_Escape；按住不放的自动重复不算
      if type == .keyDown && event.getIntegerValueField(.keyboardEventKeycode) == 53 && event.getIntegerValueField(.keyboardEventAutorepeat) == 0 {
        if now - UserInput.lastEsc <= ESC_TWICE_MS {
          UserInput.escStop = true
          UserInput.lastEsc = Int64.min / 2
        } else {
          UserInput.lastEsc = now
        }
      }
    }
  }
  return Unmanaged.passUnretained(event)
}

// 装上事件监听（单独的线程，自己的 run loop）。没有辅助功能的权限时先不装（装不上），下一条命令再试
func startWatch() {
  if UserInput.started || !AXIsProcessTrusted() { return }
  UserInput.started = true
  // 监听装上之前的输入：系统记的硬件输入时间
  let secs = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: anyInput)
  if secs.isFinite && secs >= 0 {
    let t = nowMs() - Int64(secs * 1000)
    withInput { UserInput.last = t }
  }
  let ready = DispatchSemaphore(value: 0)
  let thread = Thread {
    var mask: CGEventMask = 0
    let kinds: [CGEventType] = [.keyDown, .keyUp, .flagsChanged, .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp,
                                .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel]
    for k in kinds { mask |= CGEventMask(1) << CGEventMask(k.rawValue) }
    // 只看不改（回调原样返回），但用 defaultTap：只听不改的键盘监听要"输入监控"的权限，没有时装得上却收不到键盘事件
    guard let port = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap, eventsOfInterest: mask, callback: userTap, userInfo: nil) else {
      withInput { UserInput.error = 1 }
      ready.signal()
      return
    }
    CFRunLoopAddSource(CFRunLoopGetCurrent(), CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0), .commonModes)
    CGEvent.tapEnable(tap: port, enable: true)
    let now = nowMs()
    withInput {
      UserInput.port = port
      UserInput.hooked = 3
      UserInput.seen = now
    }
    ready.signal()
    CFRunLoopRun()
    withInput { UserInput.lost = 1 }
  }
  thread.start()
  _ = ready.wait(timeout: .now() + 2)
}

// 用户最后一次动键鼠的时刻。监听在时按它记的；没装上、停用了开不回来时按系统记的硬件输入时间
// （发的事件算不算进去说不准：jade 自己刚发过事件之后 150 ms 里的去掉；jade 正连着发（打字）时看不出用户的输入）
func lastUserMs() -> Int64 {
  let now = nowMs()
  if UserInput.testBusyMs > 0 {
    if UserInput.testBusyUntil < 0 { UserInput.testBusyUntil = now + UserInput.testBusyMs }
    if now < UserInput.testBusyUntil { return now }
  }
  let (user, hooked, lost, injected, port) = withInput { (UserInput.last, UserInput.hooked, UserInput.lost, UserInput.injected, UserInput.port) }
  if hooked == 3 && lost == 0, let p = port {
    if !CGEvent.tapIsEnabled(tap: p) { CGEvent.tapEnable(tap: p, enable: true) }
    if CGEvent.tapIsEnabled(tap: p) { return user }
    withInput { UserInput.lost = 1 }
  }
  let secs = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: anyInput)
  guard secs.isFinite && secs >= 0 else { return user }
  let t = now - Int64(secs * 1000)
  return t > injected + 150 ? max(user, t) : user
}

// 急停：鼠标在它所在显示器的左上角
func atCorner() -> Bool {
  let cur = mouseLoc()
  let cm = displayAt(cur)
  return cur.x <= cm.minX + 2 && cur.y <= cm.minY + 2
}

// 急停：双击过 Esc 回 STOP esc，鼠标在左上角回 STOP，都不是时 nil
func stopped() -> String? {
  if withInput({ UserInput.escStop }) { return "STOP esc" }
  return atCorner() ? "STOP" : nil
}

// 用户最近 USER_QUIET_MS 里没动键鼠才往下做；动着就等（期间照样看急停），最多 USER_WAIT_MS。返回 nil 是可以做
func waitForUser() -> String? {
  let start = nowMs()
  while true {
    let now = nowMs()
    if now - lastUserMs() >= USER_QUIET_MS { return nil }
    if let s = stopped() { return s }
    if now - start >= USER_WAIT_MS { return USER_BUSY }
    usleep(50_000)
  }
}

// 打字途中（since 以后）用户动了键鼠：他打的字会和 jade 的混在一起，回车可能把一半的话发出去
func userSince(_ since: Int64) -> Bool { lastUserMs() > since }

// 用户多久没动键鼠了（毫秒）、监听装上没有（3）、装不上的错误码、停用了没有、按什么算、监听多久没收到事件（-1：没有监听）：只读，查问题用
func idleReply() -> String {
  startWatch()
  let ms = nowMs() - lastUserMs()
  let (hooked, error, lost, seen) = withInput { (UserInput.hooked, UserInput.error, UserInput.lost, UserInput.seen) }
  let on = hooked == 3 && lost == 0
  return "OK \(ms) \(hooked) \(error) \(lost) \(on ? "eventtap" : "hidstate") \(on ? nowMs() - seen : -1)"
}

// ---------- 键鼠 ----------
func post(_ e: CGEvent?) {
  e?.post(tap: .cghidEventTap)
  let now = nowMs()
  withInput { UserInput.injected = now }
}
func mouseLoc() -> CGPoint { CGEvent(source: nil)?.location ?? .zero }
func buttons(_ b: String) -> (CGMouseButton, CGEventType, CGEventType, CGEventType) {
  switch b {
  case "right": return (.right, .rightMouseDown, .rightMouseUp, .rightMouseDragged)
  case "middle": return (.center, .otherMouseDown, .otherMouseUp, .otherMouseDragged)
  default: return (.left, .leftMouseDown, .leftMouseUp, .leftMouseDragged)
  }
}
func mouse(_ type: CGEventType, _ p: CGPoint, _ b: CGMouseButton, clicks: Int = 1) {
  let e = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: b)
  e?.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
  post(e)
}

// 键名（driver.ts）-> 虚拟键码（美式键盘的位置）
let KEYS: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
  "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "plus": 24, "9": 25, "7": 26, "minus": 27, "8": 28, "0": 29,
  "o": 31, "u": 32, "i": 34, "p": 35, "enter": 36, "l": 37, "j": 38, "k": 40, "comma": 43, "slash": 44, "n": 45, "m": 46,
  "period": 47, "tab": 48, "space": 49, "backspace": 51, "esc": 53, "meta": 55, "shift": 56, "alt": 58, "ctrl": 59,
  "multiply": 67, "f17": 64, "f18": 79, "f19": 80, "f20": 90,
  "f5": 96, "f6": 97, "f7": 98, "f3": 99, "f8": 100, "f9": 101, "f11": 103, "f13": 105, "f16": 106, "f14": 107, "f10": 109,
  "f12": 111, "f15": 113, "insert": 114, "home": 115, "pageup": 116, "delete": 117, "f4": 118, "end": 119, "f2": 120,
  "pagedown": 121, "f1": 122, "left": 123, "right": 124, "down": 125, "up": 126,
]
let MODS: [String: CGEventFlags] = ["meta": .maskCommand, "shift": .maskShift, "alt": .maskAlternate, "ctrl": .maskControl]

func key(_ names: [String]) throws {
  var codes: [(CGKeyCode, String)] = []
  for n in names {
    guard let c = KEYS[n] else { throw Fail("unknown key on macOS: \(n)") }
    codes.append((c, n))
  }
  // 修饰键要写进之后每个事件的 flags，光发修饰键本身的事件，有的应用看不到
  var flags: CGEventFlags = []
  for (c, n) in codes {
    if let m = MODS[n] { flags.insert(m) }
    let e = CGEvent(keyboardEventSource: nil, virtualKey: c, keyDown: true)
    e?.flags = flags
    post(e)
  }
  for (c, n) in codes.reversed() {
    let e = CGEvent(keyboardEventSource: nil, virtualKey: c, keyDown: false)
    if let m = MODS[n] { flags.remove(m) }
    e?.flags = flags
    post(e)
  }
}

// 有 ASCII 以外的字（中文）时经剪贴板粘贴：开着中文输入法时，发出去的字会先进输入法（变成拼音候选）。
// 先存下剪贴板里每一项的每种数据，粘完（cmd+v 以后等程序读完）换回去
func paste(_ text: String) -> String {
  let fg = frontPid()
  let pb = NSPasteboard.general
  let saved: [[(NSPasteboard.PasteboardType, Data)]] = (pb.pasteboardItems ?? []).map { item in
    item.types.compactMap { t in item.data(forType: t).map { (t, $0) } }
  }
  pb.clearContents()
  pb.setString(text, forType: .string)
  let same = frontPid() == fg
  if same {
    try? key(["meta", "v"])
    usleep(500_000)
  }
  pb.clearContents()
  let items: [NSPasteboardItem] = saved.map { kinds in
    let item = NSPasteboardItem()
    for (t, d) in kinds { item.setData(d, forType: t) }
    return item
  }
  if !items.isEmpty { pb.writeObjects(items) }
  return same ? "OK" : "ERR the active window changed before typing, so nothing was typed: look at the screen, click the field again and type it"
}

// 键盘输入进的是当时的前台应用：每个字之前看前台还是开始时那个，换了就停
// 有中文的行经剪贴板粘贴；\n 不粘进去，照样按回车（粘贴进去的换行在聊天程序里不发送）
func typeText(_ text: String) -> String {
  let fg = frontPid()
  let all = text.replacingOccurrences(of: "\r\n", with: "\n").filter { $0 != "\r" }
  let total = all.count
  var k = 0
  let changed = { (k: Int) in "ERR the active window changed after \(k) of \(total) characters, so the rest was not typed: look at the screen, click the field again and type what is missing" }
  // 开始前等过用户停手（waitForUser）；之后每个字、每次回车、粘贴之前再看一眼，用户动了就停
  let typeFrom = nowMs()
  // 打字途中双击了 Esc：说是急停，不是"用户在用电脑"
  let typed = { (k: Int) in withInput({ UserInput.escStop }) ? "STOP esc" : USER_TYPED.replacingOccurrences(of: "{0}", with: String(k)).replacingOccurrences(of: "{1}", with: String(total)) }
  for (n, part) in all.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
    if n > 0 {
      if userSince(typeFrom) { return typed(k) }
      if frontPid() != fg { return changed(k) }
      try? key(["enter"])
      usleep(5000)
      k += 1
    }
    if part.unicodeScalars.contains(where: { $0.value > 0x7E }) {
      if userSince(typeFrom) { return typed(k) }
      let r = paste(String(part))
      if r != "OK" { return k == 0 ? r : changed(k) }
      k += part.count
      continue
    }
    for ch in part {
      if userSince(typeFrom) { return typed(k) }
      if frontPid() != fg { return changed(k) }
      let u = Array(String(ch).utf16)
      for down in [true, false] {
        let e = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
        e?.flags = []
        u.withUnsafeBufferPointer { e?.keyboardSetUnicodeString(stringLength: u.count, unicodeString: $0.baseAddress) }
        post(e)
      }
      usleep(5000)
      k += 1
    }
  }
  return "OK"
}

// ---------- OCR（Vision） ----------
// 辅助功能读不到东西的窗口（自己画界面的程序、游戏）里从屏幕上认字。Vision 认得出 Windows 的 OCR 认不出的单独短词（"发送"），
// 所以只认一遍，没有 Windows 驱动的第二遍。截的图留给 crops：认的字交给模型看图核对（tool.ts 的 readText）。
// 坐标都是点；图是像素（Retina 上两倍）
var ocrImage: CGImage?
var ocrRect = CGRect.zero
var ocrLum: [UInt8] = []

// 前台窗口，裁到它所在的显示器
func ocrArea() -> CGRect {
  let m = activeDisplay()
  var r = (frontWindow()?.rect ?? m).intersection(m)
  if r.isNull || r.width < 8 || r.height < 8 { r = m }
  return r
}

func ocrScale() -> CGFloat {
  guard let img = ocrImage, ocrRect.width > 0 else { return 1 }
  return CGFloat(img.width) / ocrRect.width
}

// 一块的指纹（FNV-1a，亮度去掉低 3 位，同 Windows）：画面没变的块不用再请模型读
func regionHash(_ x: Int, _ y: Int, _ w: Int, _ h: Int) -> String {
  guard let img = ocrImage, !ocrLum.isEmpty else { return "0" }
  let s = ocrScale(), iw = img.width, ih = img.height
  let x0 = max(0, Int((CGFloat(x) - ocrRect.minX) * s)), y0 = max(0, Int((CGFloat(y) - ocrRect.minY) * s))
  let x1 = min(iw, Int((CGFloat(x + w) - ocrRect.minX) * s)), y1 = min(ih, Int((CGFloat(y + h) - ocrRect.minY) * s))
  var f: UInt32 = 2166136261
  f = (f ^ UInt32(truncatingIfNeeded: w)) &* 16777619
  f = (f ^ UInt32(truncatingIfNeeded: h)) &* 16777619
  if x0 < x1 && y0 < y1 {
    for yy in y0..<y1 { for xx in x0..<x1 { f = (f ^ UInt32(ocrLum[yy * iw + xx] >> 3)) &* 16777619 } }
  }
  return String(format: "%08x", f)
}

// 回复 "OK x|y|w|h|base64(字)|指纹 ..."，按 Vision 给的顺序；字数到 maxChars 为止
func ocr(_ maxChars: Int) throws -> String {
  try needScreen()
  let r = ocrArea()
  guard let img = capture(r, best: true) else { throw Fail("could not capture the screen") }
  ocrImage = img
  ocrRect = r
  ocrLum = []
  if let g = scaled(img, img.width, img.height, gray: true), let data = g.dataProvider?.data, let p = CFDataGetBytePtr(data) {
    ocrLum = [UInt8](repeating: 0, count: img.width * img.height)
    for yy in 0..<img.height { for xx in 0..<img.width { ocrLum[yy * img.width + xx] = p[yy * g.bytesPerRow + xx] } }
  }
  let req = VNRecognizeTextRequest()
  req.recognitionLevel = .accurate
  // 不按词典改字：界面上的人名、群名不是词典里的词（"蔻依"会被改成常见的写法）
  req.usesLanguageCorrection = false
  let have = (try? req.supportedRecognitionLanguages()) ?? []
  let langs = ["zh-Hans", "en-US"].filter { have.contains($0) }
  if !langs.isEmpty { req.recognitionLanguages = langs }
  try VNImageRequestHandler(cgImage: img, options: [:]).perform([req])
  var out = "OK"
  var n = 0
  for o in req.results ?? [] {
    guard let t = o.topCandidates(1).first?.string.trimmingCharacters(in: .whitespaces), !t.isEmpty else { continue }
    // boundingBox 是 0–1、原点在左下
    let b = o.boundingBox
    let x = Int((r.minX + b.minX * r.width).rounded()), y = Int((r.minY + (1 - b.maxY) * r.height).rounded())
    let w = max(1, Int((b.width * r.width).rounded())), h = max(1, Int((b.height * r.height).rounded()))
    n += t.count
    if n > maxChars { break }
    out += " \(x)|\(y)|\(w)|\(h)|\(b64(t, 400))|\(regionHash(x, y, w, h))"
  }
  return out
}

// crops 的拼图，同 Windows（windows.ts 的 Sheets）：每块一条，左边红底白字写编号，放大到字高约 64 像素（最多 5 倍），
// 一列 SHEET_H 高就换列，SHEET_W 宽就换一张
let SHEET_W = 1400, SHEET_H = 1400, STRIP_W = 1000, LABEL_W = 46, PAD = 3, STRIP_GAP = 8

func rgbContext(_ w: Int, _ h: Int) -> CGContext? {
  CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
}

func strip(_ img: CGImage, _ px: CGRect, _ label: String) -> CGImage? {
  guard let part = img.cropping(to: px) else { return nil }
  var s = max(1.0, min(5.0, 64.0 / px.height))
  if px.width * s > CGFloat(STRIP_W) { s = CGFloat(STRIP_W) / px.width }
  let cw = max(1, Int((px.width * s).rounded())), ch = max(1, Int((px.height * s).rounded()))
  let sh = max(ch, 24) + 2, sw = LABEL_W + cw + 2
  guard let ctx = rgbContext(sw, sh) else { return nil }
  ctx.setFillColor(CGColor(red: 160 / 255, green: 160 / 255, blue: 160 / 255, alpha: 1))
  ctx.fill(CGRect(x: 0, y: 0, width: sw, height: sh))
  ctx.setFillColor(CGColor(red: 180 / 255, green: 20 / 255, blue: 20 / 255, alpha: 1))
  ctx.fill(CGRect(x: 0, y: 0, width: LABEL_W, height: sh))
  let text = NSAttributedString(string: label, attributes: [.font: NSFont.boldSystemFont(ofSize: 16), .foregroundColor: NSColor.white])
  let line = CTLineCreateWithAttributedString(text)
  let tb = CTLineGetBoundsWithOptions(line, .useOpticalBounds)
  ctx.textPosition = CGPoint(x: (CGFloat(LABEL_W) - tb.width) / 2 - tb.minX, y: (CGFloat(sh) - tb.height) / 2 - tb.minY)
  CTLineDraw(line, ctx)
  ctx.interpolationQuality = .high
  ctx.draw(part, in: CGRect(x: LABEL_W + 1, y: 1 + (sh - 2 - ch) / 2, width: cw, height: ch))
  return ctx.makeImage()
}

// spec："x,y,w,h,编号;..."（点，屏幕坐标）。回复 "OK base64(PNG) ..."
func crops(_ spec: String) throws -> String {
  guard let img = ocrImage else { throw Fail("nothing was read from the screen yet") }
  let s = ocrScale()
  let bounds = CGRect(x: 0, y: 0, width: img.width, height: img.height)
  var strips: [CGImage] = []
  for part in spec.split(separator: ";") {
    let n = part.split(separator: ",").map(String.init)
    guard n.count >= 5, let x = Double(n[0]), let y = Double(n[1]), let w = Double(n[2]), let h = Double(n[3]) else { continue }
    let px = CGRect(x: (CGFloat(x) - ocrRect.minX - CGFloat(PAD)) * s, y: (CGFloat(y) - ocrRect.minY - CGFloat(PAD)) * s,
                    width: (CGFloat(w) + CGFloat(2 * PAD)) * s, height: (CGFloat(h) + CGFloat(2 * PAD)) * s).integral.intersection(bounds)
    if px.isNull || px.width < 2 || px.height < 2 { continue }
    if let st = strip(img, px, n[4]) { strips.append(st) }
  }
  var out = "OK"
  var at = 0
  while at < strips.count {
    // 先排好这一张放得下的列
    var cols: [[CGImage]] = []
    var width = 0
    while at < strips.count {
      var col: [CGImage] = []
      var ch = 0, cw = 0, k = at
      while k < strips.count && (col.isEmpty || ch + STRIP_GAP + strips[k].height <= SHEET_H) {
        ch += (col.isEmpty ? 0 : STRIP_GAP) + strips[k].height
        cw = max(cw, strips[k].width)
        col.append(strips[k])
        k += 1
      }
      if !cols.isEmpty && width + STRIP_GAP * 2 + cw > SHEET_W { break }
      width += (cols.isEmpty ? 0 : STRIP_GAP * 2) + cw
      cols.append(col)
      at = k
    }
    let height = cols.map { c in c.reduce(0) { $0 + $1.height + STRIP_GAP } - STRIP_GAP }.max() ?? 1
    guard let ctx = rgbContext(max(1, width), max(1, height)) else { throw Fail("could not draw the crops") }
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
    var x = 0
    for col in cols {
      // 从上往下排；CGContext 的原点在左下
      var y = 0, cw = 0
      for b in col {
        ctx.draw(b, in: CGRect(x: x, y: height - y - b.height, width: b.width, height: b.height))
        y += b.height + STRIP_GAP
        cw = max(cw, b.width)
      }
      x += cw + STRIP_GAP * 2
    }
    guard let sheet = ctx.makeImage(), let data = encode(sheet, quality: 0) else { throw Fail("could not encode the crops") }
    out += " " + data.base64EncodedString()
  }
  return out
}

// ---------- 后台模式（同 Windows 的 press、fill、pick） ----------
// 在列表里那个控件的中心问是什么，往上找类型一样、位置对得上（每边差 6 点以内）的；按钮、链接、菜单项、勾选框、下拉框 AXPress，
// 空的输入框只给焦点。列表项、标签页、单选框只在网页里（往上有 AXWebArea）按，程序自己的窗口照旧真点击（同 Windows）
func axRole(_ e: AXUIElement) -> String? { role(str(e, kAXRoleAttribute) ?? "", str(e, kAXSubroleAttribute)) }
func matchAt(_ x: Int, _ y: Int, _ w: Int, _ h: Int, _ want: String) -> AXUIElement? {
  let c = CGPoint(x: Double(x) + Double(w) / 2, y: Double(y) + Double(h) / 2)
  if isOwn(ownerAt(c)) { return nil }
  let sys = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(sys, 1.0)
  var hit: AXUIElement?
  guard AXUIElementCopyElementAtPosition(sys, Float(c.x), Float(c.y), &hit) == .success, var e = hit else { return nil }
  for _ in 0..<6 {
    if axRole(e) == want, let f = frame(e), abs(f.minX - CGFloat(x)) <= 6, abs(f.minY - CGFloat(y)) <= 6, abs(f.width - CGFloat(w)) <= 6, abs(f.height - CGFloat(h)) <= 6 { return e }
    guard let p = attr(e, kAXParentAttribute) else { return nil }
    e = p as! AXUIElement
  }
  return nil
}
func inWeb(_ e: AXUIElement) -> Bool {
  var cur = e
  for _ in 0..<60 {
    guard let p = attr(cur, kAXParentAttribute) else { return false }
    cur = p as! AXUIElement
    if str(cur, kAXRoleAttribute) == "AXWebArea" { return true }
  }
  return false
}
func actionNames(_ e: AXUIElement) -> [String] {
  var v: CFArray?
  return AXUIElementCopyActionNames(e, &v) == .success ? (v as? [String]) ?? [] : []
}
// 空的、能改的输入框（不是密码框）
func emptyEditable(_ e: AXUIElement) -> Bool {
  let r = str(e, kAXRoleAttribute) ?? ""
  guard ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"].contains(r), str(e, kAXSubroleAttribute) != "AXSecureTextField",
        (attr(e, kAXEnabledAttribute) as? Bool) != false else { return false }
  var settable: DarwinBoolean = false
  guard AXUIElementIsAttributeSettable(e, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue else { return false }
  return (str(e, kAXValueAttribute) ?? "").isEmpty
}
func axPress(_ x: Int, _ y: Int, _ w: Int, _ h: Int, _ want: String, _ web: Bool) -> String {
  guard let e = matchAt(x, y, w, h, want), (attr(e, kAXEnabledAttribute) as? Bool) != false else { return "OK -" }
  let item = ["listitem", "treeitem", "dataitem", "tabitem", "radiobutton"].contains(want)
  if item && !web && !inWeb(e) { return "OK -" }
  if want == "edit" || want == "document" {
    guard emptyEditable(e), AXUIElementSetAttributeValue(e, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success else { return "OK -" }
    return "OK focus"
  }
  guard actionNames(e).contains(kAXPressAction as String) else { return "OK -" }
  AXUIElementSetMessagingTimeout(e, 1.5)
  let r = AXUIElementPerformAction(e, kAXPressAction as CFString)
  // 打开模态窗口的按钮要等它关掉才回，超时是 cannotComplete：已经按了（同 Windows 的 PRESS_MS）
  guard r == .success || r == .cannotComplete else { return "OK -" }
  return "OK " + (want == "checkbox" ? "toggle" : want == "combobox" ? "expand" : item ? "select" : "invoke")
}
// 打字：键盘焦点在前台程序里一个空的、能改的输入框、没有换行和制表符时直接设值
func axFill(_ text: String) -> String {
  if text.contains("\n") || text.contains("\t") { return "OK 0" }
  guard let pid = frontPid(), !isOwn(pid) else { return "OK 0" }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 1.0)
  guard let f = attr(app, kAXFocusedUIElementAttribute) else { return "OK 0" }
  let e = f as! AXUIElement
  guard emptyEditable(e) else { return "OK 0" }
  return AXUIElementSetAttributeValue(e, kAXValueAttribute as CFString, text as CFString) == .success ? "OK 1" : "OK 0"
}

// 网页里的下拉框里名字对得上的一项直接选上（先找一样的，不分大小写，再找名字里含有它、只有一个的），同 Windows 的 Pick。
// 选项是下拉框下面的 AXMenuItem（名字在 AXValue 里），Chrome 收起时只挂着选中的那一项：对不上时先 AXPress 展开再找，没选成再 AXCancel 收起。
// 程序自己的窗口照旧点开再点
func menuItems(_ e: AXUIElement, _ depth: Int = 0) -> [AXUIElement] {
  if depth > 4 { return [] }
  var out: [AXUIElement] = []
  for c in children(e) {
    if str(c, kAXRoleAttribute) == "AXMenuItem" { out.append(c) } else { out += menuItems(c, depth + 1) }
  }
  return out
}
func itemName(_ e: AXUIElement) -> String {
  for a in [kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute] { if let s = str(e, a), !s.isEmpty { return s } }
  return innerText(e, 0)
}
func axPick(_ x: Int, _ y: Int, _ w: Int, _ h: Int, _ want: String, _ web: Bool, _ option: String) -> String {
  guard let e = matchAt(x, y, w, h, want), web || inWeb(e), (attr(e, kAXEnabledAttribute) as? Bool) != false else { return "OK -" }
  AXUIElementSetMessagingTimeout(e, 1.5)
  let target = option.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  func match(_ items: [AXUIElement]) -> AXUIElement? {
    var parts: [AXUIElement] = []
    for i in items {
      let n = itemName(i).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      if n == target { return i }
      if !n.isEmpty && n.contains(target) { parts.append(i) }
    }
    return parts.count == 1 ? parts[0] : nil
  }
  // Chrome 收起时下面只挂着选中的那一项：没有对得上的就 AXPress 展开（选项到了下面的 AXMenu 里）再找
  var best = match(menuItems(e))
  var opened = false
  if best == nil && actionNames(e).contains(kAXPressAction as String) {
    let r = AXUIElementPerformAction(e, kAXPressAction as CFString)
    guard r == .success || r == .cannotComplete else { return "OK -" }
    opened = true
    // 菜单要过一会儿才挂上来（CI 上 200 ms 还没有）：最多等 1.5 s
    for _ in 0..<15 {
      usleep(100_000)
      let items = menuItems(e)
      best = match(items)
      if best != nil || items.count > 1 { break }
    }
  }
  func close() {
    guard opened else { return }
    for m in children(e) where str(m, kAXRoleAttribute) == "AXMenu" { _ = AXUIElementPerformAction(m, kAXCancelAction as CFString) }
  }
  guard let b = best else { close(); return "OK -" }
  AXUIElementSetMessagingTimeout(b, 1.5)
  let r = AXUIElementPerformAction(b, kAXPressAction as CFString)
  if r != .success && r != .cannotComplete && AXUIElementSetAttributeValue(b, kAXSelectedAttribute as CFString, kCFBooleanTrue) != .success { close(); return "OK -" }
  return "OK " + b64(itemName(b).isEmpty ? option : itemName(b))
}

func run(_ line: String) throws -> String {
  let a = line.split(separator: " ", omittingEmptySubsequences: false).map(String.init)
  func i(_ k: Int) -> Int { k < a.count ? Int(a[k]) ?? 0 : 0 }
  switch a[0] {
  case "shot": return try shot(i(1), i(2))
  case "ocr": return try ocr(i(1))
  case "crops": return try crops(a.count > 1 ? a[1] : "")
  case "elements": return try elements(i(1))
  case "texts": return try texts(i(1))
  case "window":
    // 前台窗口的范围（点）：OK 左 上 右 下 [o]（o：是 jade 自己的窗口），没有时只有 OK
    guard let r = frontWindow()?.rect else { return "OK" }
    return "OK \(Int(r.minX)) \(Int(r.minY)) \(Int(r.maxX)) \(Int(r.maxY))\(isOwn(frontPid()) ? " o" : "")"
  case "settle": return settle(i(1), i(2), a.count > 3 && (a[3] == "1" || a[3] == "2"), a.count > 4 ? Int64(a[4]) ?? 0 : 0, a.count > 3 && a[3] == "2")
  case "fg": return "OK \(frontWindow()?.id ?? 0)"
  case "title": return "OK \(b64(title(), 512))"
  case "idle": return idleReply()
  // 交下一个任务时清掉双击 Esc 记下的停
  case "resume":
    withInput { UserInput.escStop = false }
    return "OK"
  default: break
  }
  try needAccess()
  startWatch()
  if let s = stopped() { return s }
  // 后台模式：不动真键鼠，不等用户停手（上面查过急停）
  switch a[0] {
  case "press": return axPress(i(1), i(2), i(3), i(4), a.count > 5 ? a[5] : "", a.count > 6 && a[6] == "1")
  case "fill":
    guard let d = Data(base64Encoded: a.count > 1 ? a[1] : ""), let s = String(data: d, encoding: .utf8) else { throw Fail("bad text") }
    return axFill(s.replacingOccurrences(of: "\r", with: ""))
  case "pick":
    guard a.count > 7, let d = Data(base64Encoded: a[7]), let o = String(data: d, encoding: .utf8) else { throw Fail("bad option") }
    return axPick(i(1), i(2), i(3), i(4), a[5], a[6] == "1", o)
  default: break
  }
  // 键鼠动作：用户正在用电脑时先等他停手（scrollto 不动鼠标，也等：同 Windows）
  if ["click", "move", "drag", "scroll", "scrollto", "type", "key"].contains(a[0]), let busy = waitForUser() { return busy }
  switch a[0] {
  case "click":
    let p = CGPoint(x: i(1), y: i(2))
    if isOwn(ownerAt(p)) { return OWN_POINT }
    let (b, down, up, _) = buttons(a[3])
    mouse(.mouseMoved, p, b)
    usleep(30_000)
    let hold = i(5)
    if hold > 0 {
      mouse(down, p, b)
      usleep(useconds_t(hold * 1000))
      mouse(up, p, b)
      return "OK"
    }
    for k in 1...max(1, i(4)) { mouse(down, p, b, clicks: k); mouse(up, p, b, clicks: k) }
    return "OK"
  case "move":
    mouse(.mouseMoved, CGPoint(x: i(1), y: i(2)), .left)
    return "OK"
  case "drag":
    let p1 = CGPoint(x: i(1), y: i(2)), p2 = CGPoint(x: i(3), y: i(4))
    if isOwn(ownerAt(p1)) || isOwn(ownerAt(p2)) { return OWN_POINT }
    let (b, down, up, dragged) = buttons(a[5])
    mouse(.mouseMoved, p1, b)
    usleep(50_000)
    mouse(down, p1, b)
    usleep(100_000)
    let steps = 20
    for k in 1...steps {
      let t = Double(k) / Double(steps)
      mouse(dragged, CGPoint(x: p1.x + (p2.x - p1.x) * t, y: p1.y + (p2.y - p1.y) * t), b)
      usleep(15_000)
    }
    usleep(150_000)
    mouse(up, p2, b)
    return "OK"
  case "scroll":
    mouse(.mouseMoved, CGPoint(x: i(1), y: i(2)), .left)
    usleep(30_000)
    // 一格按 3 行算（Windows 的默认）；正数往下
    post(CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: Int32(-3 * i(3)), wheel2: 0, wheel3: 0))
    return "OK"
  case "scrollto":
    return try scrollTo(i(1), i(2), a[3] == "bottom")
  case "type":
    guard let d = Data(base64Encoded: a.count > 1 ? a[1] : ""), let s = String(data: d, encoding: .utf8) else { throw Fail("bad text") }
    if isOwn(frontPid()) { return OWN_FOCUS }
    return typeText(s)
  case "key":
    let names = Array(a.dropFirst())
    if isOwn(frontPid()) && !switchesAway(names) { return OWN_FOCUS }
    try key(names)
    return "OK"
  default:
    return "ERR unknown command"
  }
}

print("READY")
while let line = readLine() {
  var r: String
  do { r = try run(line) } catch let f as Fail { r = "ERR " + f.message } catch { r = "ERR \(error)" }
  print(r.replacingOccurrences(of: "\n", with: " "))
}
`;

/** 编译要的时间：第一次几秒到十几秒，慢的机器更久 */
const COMPILE_MS = 120_000;

/** 编译好的程序：按源码的哈希放在缓存目录里，源码改了就重新编译 */
async function compiled(signal: AbortSignal): Promise<string> {
  const hash = createHash("sha256").update(SWIFT).digest("hex").slice(0, 16);
  const dir = path.join(homedir(), "Library", "Caches", "jade", "computer");
  const bin = path.join(dir, `helper-${hash}`);
  if (existsSync(bin)) return bin;
  await mkdir(dir, { recursive: true });
  const src = path.join(dir, `helper-${hash}.swift`);
  await writeFile(src, SWIFT);
  const tmp = `${bin}.${process.pid}.tmp`;
  const out = await new Promise<{ code: number | null; err: string }>((resolve, reject) => {
    const p = spawn("swiftc", ["-O", "-o", tmp, src], { stdio: ["ignore", "ignore", "pipe"], signal: AbortSignal.any([signal, AbortSignal.timeout(COMPILE_MS)]) });
    let err = "";
    p.stderr!.on("data", (d) => (err += d));
    p.on("error", (e) => reject((e as NodeJS.ErrnoException).code === "ENOENT" ? new Error("swiftc was not found: install the Xcode command line tools (xcode-select --install)") : e));
    p.on("close", (code) => resolve({ code, err }));
  });
  if (out.code !== 0) {
    // swiftc 一次报出所有错误，每条后面跟着几行源码和说明：只取末尾会截掉前面的错误，所以先挑出 error: 行
    const errors = [...new Set(out.err.split("\n").filter((l) => /\berror:/.test(l)).map((l) => l.trim()))].join("\n");
    throw new Error(`could not compile the macOS helper: ${(errors || out.err.trim()).slice(-4000)}`);
  }
  await rename(tmp, bin);
  return bin;
}

/** ownPid：从这个进程往上找 jade 自己的窗口（默认 jade 自己；冒烟测试拿一个窗口的进程来试） */
export function macosDriver(ownPid = process.pid): Driver {
  return helperDriver({
    name: "macOS helper",
    readyMs: 30_000,
    texts: true,
    window: true,
    ocr: true,
    idle: true,
    esc: true,
    uia: true,
    async start(signal) {
      const bin = await compiled(signal);
      return spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, JADE_COMPUTER_PID: String(ownPid) } });
    },
  });
}

/** 给测试：源码里有这些命令 */
export const MACOS_SOURCE = SWIFT;
