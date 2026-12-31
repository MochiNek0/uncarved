// Linux 上的截屏和键鼠：一个常驻的 Python 进程，协议见 driver.ts 的 helperDriver。X11 和 Wayland（GNOME、KDE）各一段后端，
// 共用的部分（jade 自己的窗口、AT-SPI 的控件和文字、截图缩小、等界面停下来、命令）在 COMMON 里；启动时按会话类型拼起来。
//
// 不用 pip 装东西，用桌面发行版自带的：控件用 AT-SPI（gir1.2-atspi-2.0），缩图用 GdkPixbuf。缺了的话启动时报出要装哪个包。
//
// X11：截屏用 GDK（gir1.2-gtk-3.0），键鼠用 libXtst（ctypes）。坐标是屏幕的物理像素（GDK_SCALE=1，否则 HiDPI 下 GDK 按逻辑像素算，和 XTest 对不上）。
//
// Wayland：普通程序不能截别的窗口、发键鼠，要开一个远程桌面会话，画面从 PipeWire 来（GStreamer 的 pipewiresrc，gstreamer1.0-pipewire），
// 键鼠、剪贴板经会话发。坐标是合成器的逻辑坐标（缩放 200% 的屏上一个单位两个像素），AT-SPI、KWin 也按它算。
// - GNOME：直接用 mutter 的 org.gnome.Mutter.RemoteDesktop/ScreenCast（GNOME 自己的远程桌面也用它；不弹窗，顶栏有共享屏幕的图标，点停止就是急停）。
//   不在键盘布局上的字（中文）mutter 会丢掉，经剪贴板粘贴。前台窗口在哪、哪个进程的、鼠标在哪：Wayland 不告诉普通程序，
//   要装 jade 写的一个 GNOME Shell 扩展（GNOME_EXTENSION，启动时写进扩展目录，用户启用一次）；没启用时只有截图、键鼠和文字，没有控件的位置。
// - KDE 和别的：xdg-desktop-portal 的 RemoteDesktop（第一次弹窗问用户，Plasma 6 起记住，令牌存在 ~/.local/state/jade）。
//   前台窗口、鼠标位置用 KWin 脚本问（kdotool 的办法）。中文：Plasma 6.4 起经门户的剪贴板粘贴，6.6 起也能直接打。
// - AT-SPI 在 Wayland 上只给窗口里的坐标：按前台窗口在屏幕上的位置换算（见 Python 的 front_accessible）。
//
// 等用户停手（Python 的 wait_for_user，同 Windows，值和说法在 driver.ts）：键鼠动作之前，用户最近 0.5 s 里动过鼠标或键盘就等，最多 5 s，
// 还在动就不做这一步，回 ERR 说明；type 途中再看，用户动了就停（2026-12-16）。
// - X11：单独一条 X 连接、单独的线程收 XInput2 的原始事件（XI_RawKeyPress、XI_RawButtonPress、XI_RawMotion……）。每个事件带着来自哪个设备，
//   XTest 发的（jade 自己的、xdotool 这类别的程序的）来自名字里有 XTEST 的虚拟设备，不算。没有 libXi、X 服务器没有 XInput 2.1、监听线程出错时
//   退回 XScreenSaver 的空闲时间（分不出 XTest 的，去掉 jade 自己刚发过之后 150 ms 里的；libXss 也没有就不等）。
// - Wayland：普通程序看不到键鼠事件。GNOME 上问 mutter 的空闲时间（org.gnome.Mutter.IdleMonitor），jade 经远程桌面发的也算在里面，
//   同样去掉 jade 自己刚发过之后 150 ms 里的：jade 正连着打字时看不出用户的输入。KDE 和别的桌面没有可靠的办法，不等。
//
// 不碰 jade 自己的窗口（终端、编辑器，见 Python 的 ancestry）：打进去的字会变成用户的消息。type 每个字之前看前台窗口还是不是开始时那个。
//
// 控件：读前台窗口所属进程在 AT-SPI 里的窗口，role 换成 driver.ts 里 UI Automation 的叫法。
// GTK、Qt（开了辅助功能）的程序直接有；Chrome 要用 --force-renderer-accessibility 启动才有网页内容，Firefox 默认有。
//
// X11 在 CI（Xvfb + openbox）上跑过；Wayland 的 GNOME 在 CI 的无头 gnome-shell 上跑过，KDE 只检查了 Python 的语法。

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { ESC_TWICE_MS, helperDriver, TEST_BUSY_ENV, USER_BUSY, USER_QUIET_MS, USER_TYPED, USER_WAIT_MS, type Driver } from "./driver.ts";

const HEAD = String.raw`
import base64, ctypes, ctypes.util, json, os, sys, threading, time, zlib

def out(s):
    sys.stdout.write(s.replace("\n", " ") + "\n")
    sys.stdout.flush()

try:
    import gi
    gi.require_version("GdkPixbuf", "2.0")
    gi.require_version("Atspi", "2.0")
    from gi.repository import GdkPixbuf, Atspi
except Exception as e:
    out("ERR missing Python packages (" + str(e) + "): install python3-gi, gir1.2-gtk-3.0 and gir1.2-atspi-2.0 (Debian/Ubuntu) or python3-gobject, gtk3 and at-spi2-core")
    sys.exit(0)

# 等用户停手：后端记下的用户最后一次动键鼠的时刻（time.monotonic）、监听最后一次收到事件的时刻（注入的也算）、jade 最后一次发键鼠的时刻；
# 监听装上了是 hooked 3，装不上的错误码，装上过、后来没了是 lost 1
# 双击 Esc（只有 X11 的监听认得，见 driver.ts 的 ESC_TWICE_MS）：用户上一次按下 Esc 的时刻、Esc 按着没有、停了没有（resume 清掉）
MON = {"user": -1e9, "seen": None, "injected": -1e9, "hooked": 0, "error": 0, "lost": 0, "esc_last": -1e9, "esc_held": False, "esc_stop": False}
# 监听线程在后面的代码定义完之前就可能收到事件：这个值放在这里
ESC_TWICE = ${ESC_TWICE_MS} / 1000.0

def injected():
    MON["injected"] = time.monotonic()
`;

const X11 = String.raw`
# ================= X11 =================
if not os.environ.get("DISPLAY"):
    out("ERR there is no X display (DISPLAY is not set)")
    sys.exit(0)

try:
    gi.require_version("Gdk", "3.0")
    from gi.repository import Gdk
except Exception as e:
    out("ERR missing Python packages (" + str(e) + "): install gir1.2-gtk-3.0 (Debian/Ubuntu) or gtk3")
    sys.exit(0)

def lib(name, so):
    try:
        return ctypes.cdll.LoadLibrary(ctypes.util.find_library(name) or so)
    except OSError:
        out("ERR " + so + " was not found: install libx11-6 and libxtst6 (Debian/Ubuntu) or libX11 and libXtst")
        sys.exit(0)

x11 = lib("X11", "libX11.so.6")
xtst = lib("Xtst", "libXtst.so.6")
c_ulong, c_int, c_uint, c_void_p = ctypes.c_ulong, ctypes.c_int, ctypes.c_uint, ctypes.c_void_p
x11.XOpenDisplay.restype = c_void_p
x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
x11.XDefaultRootWindow.restype = c_ulong
x11.XDefaultRootWindow.argtypes = [c_void_p]
x11.XInternAtom.restype = c_ulong
x11.XInternAtom.argtypes = [c_void_p, ctypes.c_char_p, c_int]
x11.XGetWindowProperty.argtypes = [c_void_p, c_ulong, c_ulong, ctypes.c_long, ctypes.c_long, c_int, c_ulong,
    ctypes.POINTER(c_ulong), ctypes.POINTER(c_int), ctypes.POINTER(c_ulong), ctypes.POINTER(c_ulong), ctypes.POINTER(c_void_p)]
x11.XFree.argtypes = [c_void_p]
x11.XQueryPointer.argtypes = [c_void_p, c_ulong, ctypes.POINTER(c_ulong), ctypes.POINTER(c_ulong),
    ctypes.POINTER(c_int), ctypes.POINTER(c_int), ctypes.POINTER(c_int), ctypes.POINTER(c_int), ctypes.POINTER(c_uint)]
x11.XGetGeometry.argtypes = [c_void_p, c_ulong, ctypes.POINTER(c_ulong), ctypes.POINTER(c_int), ctypes.POINTER(c_int),
    ctypes.POINTER(c_uint), ctypes.POINTER(c_uint), ctypes.POINTER(c_uint), ctypes.POINTER(c_uint)]
x11.XTranslateCoordinates.argtypes = [c_void_p, c_ulong, c_ulong, c_int, c_int, ctypes.POINTER(c_int), ctypes.POINTER(c_int), ctypes.POINTER(c_ulong)]
x11.XStringToKeysym.restype = c_ulong
x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
x11.XKeysymToKeycode.restype = ctypes.c_ubyte
x11.XKeysymToKeycode.argtypes = [c_void_p, c_ulong]
x11.XDisplayKeycodes.argtypes = [c_void_p, ctypes.POINTER(c_int), ctypes.POINTER(c_int)]
x11.XGetKeyboardMapping.restype = ctypes.POINTER(c_ulong)
x11.XGetKeyboardMapping.argtypes = [c_void_p, ctypes.c_ubyte, c_int, ctypes.POINTER(c_int)]
x11.XChangeKeyboardMapping.argtypes = [c_void_p, c_int, c_int, ctypes.POINTER(c_ulong), c_int]
x11.XSync.argtypes = [c_void_p, c_int]
x11.XFlush.argtypes = [c_void_p]
xtst.XTestFakeMotionEvent.argtypes = [c_void_p, c_int, c_int, c_int, c_ulong]
xtst.XTestFakeButtonEvent.argtypes = [c_void_p, c_uint, c_int, c_ulong]
xtst.XTestFakeKeyEvent.argtypes = [c_void_p, c_uint, c_int, c_ulong]

# 等用户停手的监听线程用自己的一条 X 连接：Xlib 要先知道有几个线程
x11.XInitThreads()

# 窗口在问的时候关掉了（BadWindow）：不让 Xlib 结束进程
ERROR_HANDLER = ctypes.CFUNCTYPE(c_int, c_void_p, c_void_p)(lambda d, e: 0)
x11.XSetErrorHandler(ERROR_HANDLER)

dpy = x11.XOpenDisplay(None)
if not dpy:
    out("ERR could not open the X display " + os.environ.get("DISPLAY", ""))
    sys.exit(0)
root = x11.XDefaultRootWindow(dpy)
if Gdk.Display.get_default() is None:
    Gdk.init([])
gdisplay = Gdk.Display.get_default()
groot = Gdk.get_default_root_window()
VIA = "x11"

def atom(name):
    return x11.XInternAtom(dpy, name.encode(), 0)

def prop(win, name, kind=0, length=1024):
    t, f, n, after, data = c_ulong(), c_int(), c_ulong(), c_ulong(), c_void_p()
    if x11.XGetWindowProperty(dpy, win, atom(name), 0, length, 0, kind, ctypes.byref(t), ctypes.byref(f), ctypes.byref(n), ctypes.byref(after), ctypes.byref(data)) != 0 or not data.value:
        return None
    try:
        if f.value == 32:
            return list(ctypes.cast(data, ctypes.POINTER(c_ulong))[:n.value])
        return ctypes.string_at(data, n.value * (f.value // 8))
    finally:
        x11.XFree(data)

def active():
    v = prop(root, "_NET_ACTIVE_WINDOW")
    return v[0] if v else 0

def rect(win):
    r, x, y, w, h, b, d = c_ulong(), c_int(), c_int(), c_uint(), c_uint(), c_uint(), c_uint()
    if not win or not x11.XGetGeometry(dpy, win, ctypes.byref(r), ctypes.byref(x), ctypes.byref(y), ctypes.byref(w), ctypes.byref(h), ctypes.byref(b), ctypes.byref(d)):
        return None
    ax, ay, child = c_int(), c_int(), c_ulong()
    x11.XTranslateCoordinates(dpy, win, root, 0, 0, ctypes.byref(ax), ctypes.byref(ay), ctypes.byref(child))
    return (ax.value, ay.value, w.value, h.value)

# 窗口加上窗口管理器画的边框（标题栏）
def framed(win):
    r = rect(win)
    e = prop(win, "_NET_FRAME_EXTENTS") if r else None
    if not e or len(e) < 4:
        return r
    return (r[0] - e[0], r[1] - e[2], r[2] + e[0] + e[1], r[3] + e[2] + e[3])

# 窗口看得见的范围：GTK 自己画边框的窗口（GNOME 的大多数程序）四周有一圈透明的阴影（_GTK_FRAME_EXTENTS），去掉；
# 窗口管理器画边框的加上边框
def visible(win):
    g = prop(win, "_GTK_FRAME_EXTENTS")
    if g and len(g) >= 4:
        r = rect(win)
        return r and (r[0] + g[0], r[1] + g[2], r[2] - g[0] - g[1], r[3] - g[2] - g[3])
    return framed(win)

# 这一点上最上面的顶层窗口（_NET_CLIENT_LIST_STACKING 从下往上排；别的工作区的、最小化的跳过）。0：没有
def window_at(x, y):
    hidden = atom("_NET_WM_STATE_HIDDEN")
    cur = prop(root, "_NET_CURRENT_DESKTOP")
    for w in reversed(prop(root, "_NET_CLIENT_LIST_STACKING", length=4096) or []):
        d = prop(w, "_NET_WM_DESKTOP")
        if cur and d and d[0] != cur[0] and d[0] != 0xFFFFFFFF:
            continue
        if hidden in (prop(w, "_NET_WM_STATE", length=64) or []):
            continue
        r = framed(w)
        if r and r[0] <= x < r[0] + r[2] and r[1] <= y < r[1] + r[3]:
            return w
    return 0

def pid_of(win):
    p = prop(win, "_NET_WM_PID") if win else None
    return p[0] if p else 0

def active_pid():
    return pid_of(active())

# 这一点上的窗口的进程（0：不知道）
def owner_at(x, y):
    return pid_of(window_at(x, y))

def title():
    w = active()
    if not w:
        return ""
    v = prop(w, "_NET_WM_NAME", atom("UTF8_STRING")) or prop(w, "WM_NAME")
    return v.decode("utf-8", "replace") if v else ""

def frame_rect():
    return rect(active())

def active_rect():
    return visible(active()) if active() else None

def monitor_at(x, y):
    g = gdisplay.get_monitor_at_point(int(x), int(y)).get_geometry()
    return (g.x, g.y, g.width, g.height)

def active_monitor():
    r = rect(active())
    if r:
        return monitor_at(r[0] + r[2] // 2, r[1] + r[3] // 2)
    return monitor_at(0, 0)

def desktop():
    xs = []
    for i in range(gdisplay.get_n_monitors()):
        g = gdisplay.get_monitor(i).get_geometry()
        xs.append((g.x, g.y, g.x + g.width, g.y + g.height))
    if not xs:
        return active_monitor()
    l, t = min(a[0] for a in xs), min(a[1] for a in xs)
    return (l, t, max(a[2] for a in xs) - l, max(a[3] for a in xs) - t)

def grab(r):
    pb = Gdk.pixbuf_get_from_window(groot, r[0], r[1], r[2], r[3])
    if pb is None:
        raise Exception("could not capture the screen")
    return pb

# 前台窗口在 AT-SPI 里的窗口；X11 上 AT-SPI 给屏幕坐标
def front_accessible():
    COORD[:] = [Atspi.CoordType.SCREEN, 0, 0, True, 1]
    w = active()
    pid = pid_of(w)
    acc = window_of(pid, title()) if pid else None
    # GDK_SCALE=2 的 GTK 程序在 AT-SPI 里按逻辑像素给坐标，XTest、截图按物理像素：AT-SPI 的窗口是 X 窗口的一半（三分之一）大时乘回去
    if acc is not None:
        r, e = rect(w), extents(acc)
        if r and e and e[2] > 0 and e[3] > 0:
            for k in (2, 3):
                if abs(e[2] * k - r[2]) <= 0.1 * r[2] and abs(e[3] * k - r[3]) <= 0.1 * r[3]:
                    COORD[4] = k
                    break
    return acc

def stopped():
    px, py = pointer()
    m = monitor_at(px, py)
    return px <= m[0] + 2 and py <= m[1] + 2

def flush():
    x11.XFlush(dpy)

def move(x, y):
    xtst.XTestFakeMotionEvent(dpy, -1, x, y, 0)
    flush()
    injected()

BUTTONS = {"left": 1, "middle": 2, "right": 3}

def button(name, down):
    xtst.XTestFakeButtonEvent(dpy, BUTTONS.get(name, 1), 1 if down else 0, 0)
    flush()
    injected()

def wheel(n):
    for _ in range(abs(n)):
        xtst.XTestFakeButtonEvent(dpy, 5 if n > 0 else 4, 1, 0)
        xtst.XTestFakeButtonEvent(dpy, 5 if n > 0 else 4, 0, 0)
    flush()
    injected()

def keycode_of_name(n):
    ks = x11.XStringToKeysym(keysym_name(n).encode())
    kc = x11.XKeysymToKeycode(dpy, ks) if ks else 0
    if not kc:
        raise Exception("unknown key: " + n)
    return kc

def press(kc, down):
    xtst.XTestFakeKeyEvent(dpy, kc, 1 if down else 0, 0)
    flush()
    injected()

def key(names):
    codes = [keycode_of_name(n) for n in names]
    for kc in codes:
        press(kc, True)
    for kc in reversed(codes):
        press(kc, False)

keymap = None
def load_keymap():
    global keymap
    lo, hi, per = c_int(), c_int(), c_int()
    x11.XDisplayKeycodes(dpy, ctypes.byref(lo), ctypes.byref(hi))
    n = hi.value - lo.value + 1
    syms = x11.XGetKeyboardMapping(dpy, lo.value, n, ctypes.byref(per))
    keymap = {"lo": lo.value, "per": per.value, "find": {}, "free": []}
    for i in range(n):
        row = [syms[i * per.value + j] for j in range(per.value)]
        for level in (1, 0):
            if level < len(row) and row[level]:
                keymap["find"][row[level]] = (lo.value + i, level)
        if not any(row):
            keymap["free"].append(lo.value + i)
    x11.XFree(syms)

def type_text(text):
    if keymap is None:
        load_keymap()
    shift = x11.XKeysymToKeycode(dpy, x11.XStringToKeysym(b"Shift_L"))
    scratch = keymap["free"][-1] if keymap["free"] else 0
    used = False
    # 键盘输入进的是当时的前台窗口：每个字之前看前台还是开始时那个，换了就停（别的窗口弹出来、点击点到了后面的窗口）
    fg = active()
    text = text.replace("\r", "")
    # 开始前等过用户停手（wait_for_user）；之后每个字（回车也是）之前再看一眼，用户动了就停
    since = time.monotonic()
    try:
        for k, ch in enumerate(text):
            if user_since(since):
                return typed(k, len(text))
            if active() != fg:
                return CHANGED % (k, len(text))
            if ch == "\n":
                key(["enter"])
                time.sleep(0.005)
                continue
            ks = keysym_of(ch)
            found = keymap["find"].get(ks)
            if found:
                kc, level = found
            elif scratch:
                # 键盘布局里没有这个字：临时映射到一个空着的键码（xdotool 也这样）
                arr = (c_ulong * keymap["per"])(*([ks, ks] + [0] * (keymap["per"] - 2)))
                x11.XChangeKeyboardMapping(dpy, scratch, keymap["per"], arr, 1)
                x11.XSync(dpy, 0)
                time.sleep(0.02)
                kc, level, used = scratch, 0, True
            else:
                raise Exception("cannot type " + repr(ch) + ": no free key code")
            if level == 1:
                press(shift, True)
            press(kc, True)
            press(kc, False)
            if level == 1:
                press(shift, False)
            # 临时映射的键：程序收到按键、按当时的映射认出字之前不能改映射（改早了会认成下一个字，或者恢复后什么都不是，xdotool 的老问题）
            if kc == scratch and used:
                x11.XSync(dpy, 0)
                time.sleep(0.05)
            else:
                time.sleep(0.005)
        return "OK"
    finally:
        if used:
            arr = (c_ulong * keymap["per"])(*([0] * keymap["per"]))
            x11.XChangeKeyboardMapping(dpy, scratch, keymap["per"], arr, 1)
            x11.XSync(dpy, 0)

def pointer():
    r, c, rx, ry, wx, wy, m = c_ulong(), c_ulong(), c_int(), c_int(), c_int(), c_int(), c_uint()
    x11.XQueryPointer(dpy, root, ctypes.byref(r), ctypes.byref(c), ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(wx), ctypes.byref(wy), ctypes.byref(m))
    return rx.value, ry.value

def new_command():
    pass

# ---------- 等用户停手：XInput2 的原始事件 ----------
class XIEventMask(ctypes.Structure):
    _fields_ = [("deviceid", c_int), ("mask_len", c_int), ("mask", ctypes.POINTER(ctypes.c_ubyte))]

class XGenericEventCookie(ctypes.Structure):
    _fields_ = [("type", c_int), ("serial", c_ulong), ("send_event", c_int), ("display", c_void_p), ("extension", c_int), ("evtype", c_int),
        ("cookie", c_uint), ("data", c_void_p)]

class XEvent(ctypes.Union):
    _fields_ = [("type", c_int), ("cookie", XGenericEventCookie), ("pad", ctypes.c_long * 24)]

class XIRawEvent(ctypes.Structure):
    _fields_ = [("type", c_int), ("serial", c_ulong), ("send_event", c_int), ("display", c_void_p), ("extension", c_int), ("evtype", c_int),
        ("time", c_ulong), ("deviceid", c_int), ("sourceid", c_int), ("detail", c_int)]

class XIDeviceInfo(ctypes.Structure):
    _fields_ = [("deviceid", c_int), ("name", ctypes.c_char_p), ("use", c_int), ("attachment", c_int), ("enabled", c_int), ("num_classes", c_int), ("classes", c_void_p)]

class XScreenSaverInfo(ctypes.Structure):
    _fields_ = [("window", c_ulong), ("state", c_int), ("kind", c_int), ("til_or_since", c_ulong), ("idle", c_ulong), ("event_mask", c_ulong)]

x11.XNextEvent.argtypes = [c_void_p, ctypes.POINTER(XEvent)]
x11.XGetEventData.argtypes = [c_void_p, ctypes.POINTER(XGenericEventCookie)]
x11.XFreeEventData.argtypes = [c_void_p, ctypes.POINTER(XGenericEventCookie)]
x11.XQueryExtension.argtypes = [c_void_p, ctypes.c_char_p, ctypes.POINTER(c_int), ctypes.POINTER(c_int), ctypes.POINTER(c_int)]

# XI_RawKeyPress、XI_RawKeyRelease、XI_RawButtonPress、XI_RawButtonRelease（滚轮也是）、XI_RawMotion；设备增减时 XI_HierarchyChanged
XI_RAW = (13, 14, 15, 16, 17)
XI_HIERARCHY = 11
GENERIC_EVENT = 35

# 收事件（单独的线程、单独的连接）。sourceid 是事件来自的设备：名字里有 XTEST 的是 XTest 发的，不算用户的
def xi_watch(xi, d, opcode, esc):
    names = {}
    def from_xtest(dev):
        if dev not in names:
            names.clear()
            n = c_int()
            info = xi.XIQueryDevice(d, 0, ctypes.byref(n))
            if info:
                arr = ctypes.cast(info, ctypes.POINTER(XIDeviceInfo))
                for k in range(n.value):
                    names[arr[k].deviceid] = (arr[k].name or b"").decode("utf-8", "replace")
                xi.XIFreeDeviceInfo(info)
            names.setdefault(dev, "")
        return "XTEST" in names[dev]
    ev = XEvent()
    try:
        while True:
            x11.XNextEvent(d, ctypes.byref(ev))
            if ev.type != GENERIC_EVENT or ev.cookie.extension != opcode or not x11.XGetEventData(d, ctypes.byref(ev.cookie)):
                continue
            try:
                if ev.cookie.evtype == XI_HIERARCHY:
                    names.clear()
                elif ev.cookie.evtype in XI_RAW:
                    now = time.monotonic()
                    MON["seen"] = now
                    raw = ctypes.cast(ev.cookie.data, ctypes.POINTER(XIRawEvent)).contents
                    if not from_xtest(raw.sourceid):
                        MON["user"] = now
                        # 双击 Esc：13 是 XI_RawKeyPress、14 是 XI_RawKeyRelease，detail 是键码；按住不放时只算第一下
                        if esc and raw.detail == esc:
                            if ev.cookie.evtype == 14:
                                MON["esc_held"] = False
                            elif ev.cookie.evtype == 13 and not MON["esc_held"]:
                                MON["esc_held"] = True
                                if now - MON["esc_last"] <= ESC_TWICE:
                                    MON["esc_stop"] = True
                                    MON["esc_last"] = -1e9
                                else:
                                    MON["esc_last"] = now
            finally:
                x11.XFreeEventData(d, ctypes.byref(ev.cookie))
    except Exception:
        MON["error"] = 3
    MON["lost"] = 1

# 装上监听。错误码：1 没有 libXi，2 X 服务器没有 XInput 2.1，3 监听线程出错（这时 lost 也是 1）
def start_xi():
    try:
        xi = ctypes.cdll.LoadLibrary(ctypes.util.find_library("Xi") or "libXi.so.6")
    except OSError:
        MON["error"] = 1
        return
    xi.XIQueryVersion.argtypes = [c_void_p, ctypes.POINTER(c_int), ctypes.POINTER(c_int)]
    xi.XISelectEvents.argtypes = [c_void_p, c_ulong, ctypes.POINTER(XIEventMask), c_int]
    xi.XIQueryDevice.restype = c_void_p
    xi.XIQueryDevice.argtypes = [c_void_p, c_int, ctypes.POINTER(c_int)]
    xi.XIFreeDeviceInfo.argtypes = [c_void_p]
    d = x11.XOpenDisplay(None)
    op, first_ev, first_err = c_int(), c_int(), c_int()
    major, minor = c_int(2), c_int(2)
    if (not d or not x11.XQueryExtension(d, b"XInputExtension", ctypes.byref(op), ctypes.byref(first_ev), ctypes.byref(first_err))
            or xi.XIQueryVersion(d, ctypes.byref(major), ctypes.byref(minor)) != 0 or (major.value, minor.value) < (2, 1)):
        MON["error"] = 2
        return
    bits = (ctypes.c_ubyte * 4)()
    for t in XI_RAW + (XI_HIERARCHY,):
        bits[t >> 3] |= 1 << (t & 7)
    # 0：XIAllDevices。原始事件发到根窗口
    mask = XIEventMask(0, len(bits), ctypes.cast(bits, ctypes.POINTER(ctypes.c_ubyte)))
    xi.XISelectEvents(d, x11.XDefaultRootWindow(d), ctypes.byref(mask), 1)
    x11.XSync(d, 0)
    MON["seen"] = time.monotonic()
    MON["hooked"] = 3
    # 0xff1b：XK_Escape
    threading.Thread(target=xi_watch, args=(xi, d, op.value, x11.XKeysymToKeycode(d, 0xff1b)), daemon=True).start()

# XScreenSaver 的空闲时间（XTest 发的也算）：监听装不上、没了时用
try:
    xss = ctypes.cdll.LoadLibrary(ctypes.util.find_library("Xss") or "libXss.so.1")
    xss.XScreenSaverAllocInfo.restype = c_void_p
    xss.XScreenSaverQueryExtension.argtypes = [c_void_p, ctypes.POINTER(c_int), ctypes.POINTER(c_int)]
    xss.XScreenSaverQueryInfo.argtypes = [c_void_p, c_ulong, c_void_p]
    xss_info = xss.XScreenSaverAllocInfo()
    _e, _r = c_int(), c_int()
    if not xss_info or not xss.XScreenSaverQueryExtension(dpy, ctypes.byref(_e), ctypes.byref(_r)):
        xss = None
except OSError:
    xss = None

# XScreenSaver 记的最后一次输入（time.monotonic），没有时 None
def xss_last():
    if not xss or not xss.XScreenSaverQueryInfo(dpy, root, xss_info):
        return None
    return time.monotonic() - ctypes.cast(xss_info, ctypes.POINTER(XScreenSaverInfo)).contents.idle / 1000.0

# 监听装上之前的输入：XScreenSaver 记的（这时 jade 还没发过键鼠）
if xss_last() is not None:
    MON["user"] = xss_last()
start_xi()

def monitor():
    if MON["hooked"] == 3 and not MON["lost"]:
        return "xinput2"
    return "xscreensaver" if xss else "none"

# 用户最后一次动键鼠的时刻。监听在时按它记的；没有时按 XScreenSaver 的，去掉 jade 自己刚发过之后 150 ms 里的
# （jade 正连着发（打字）时看不出用户的输入）；都没有时当用户没动过
def last_user():
    if monitor() == "xinput2":
        return MON["user"]
    t = xss_last()
    if t is None:
        return MON["user"]
    return max(MON["user"], t) if t > MON["injected"] + 0.15 else MON["user"]
`;

const WAYLAND = String.raw`
# ================= Wayland =================
try:
    gi.require_version("Gst", "1.0")
    from gi.repository import Gio, GLib, Gst
    Gst.init(None)
except Exception as e:
    out("ERR missing Python packages for Wayland (" + str(e) + "): install gir1.2-gstreamer-1.0 and gstreamer1.0-pipewire (Debian/Ubuntu) or gstreamer1 and pipewire-gstreamer (Fedora)")
    sys.exit(0)
if Gst.ElementFactory.find("pipewiresrc") is None:
    out("ERR GStreamer has no pipewiresrc, which Wayland screenshots need: install gstreamer1.0-pipewire (Debian/Ubuntu) or pipewire-gstreamer (Fedora)")
    sys.exit(0)

bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
DESKTOP = os.environ.get("XDG_CURRENT_DESKTOP", "").upper().split(":")
# 信号、KWin 脚本的回话、剪贴板的请求在自己的线程里处理（别的程序随时会来要剪贴板里的字，不能等下一条命令）。
# AT-SPI 用默认的 context，不在这个线程里
def wait_for(done, secs):
    end = time.monotonic() + secs
    while not done() and time.monotonic() < end:
        time.sleep(0.01)
    return done()

loop_ctx = GLib.MainContext.new()

def loop_main():
    loop_ctx.push_thread_default()
    GLib.MainLoop.new(loop_ctx, False).run()

threading.Thread(target=loop_main, daemon=True).start()

# 在那个线程里做（订阅信号、登记对象：回调在订阅时线程的默认 context 里跑）
def on_loop(fn):
    box = []
    def cb(*a):
        try:
            box.append((True, fn()))
        except Exception as e:
            box.append((False, e))
        return False
    src = GLib.idle_source_new()
    src.set_callback(cb)
    src.attach(loop_ctx)
    if not wait_for(lambda: box, 5):
        raise Exception("the D-Bus thread did not answer")
    if not box[0][0]:
        raise box[0][1]
    return box[0][1]

def call(name, path, iface, method, args=None, reply=None, timeout=5000, fds=False):
    t = GLib.VariantType(reply) if reply else None
    if fds:
        r, fl = bus.call_with_unix_fd_list_sync(name, path, iface, method, args, t, Gio.DBusCallFlags.NONE, timeout, None, None)
        return r.unpack(), fl
    r = bus.call_sync(name, path, iface, method, args, t, Gio.DBusCallFlags.NONE, timeout, None)
    return r.unpack() if r is not None else None

def get_prop(name, path, iface, p):
    return call(name, path, "org.freedesktop.DBus.Properties", "Get", GLib.Variant("(ss)", (iface, p)), "(v)")[0]

def subscribe(path, iface, signal, fn):
    on_loop(lambda: bus.signal_subscribe(None, iface, signal, path, None, Gio.DBusSignalFlags.NONE, lambda c, s, p, i, n, params: fn(*params.unpack())))

def v(t, x):
    return GLib.Variant(t, x)

closed = []
# data：我们放进剪贴板的，按 MIME 类型；offered：剪贴板现在有的类型（别的程序放的，SelectionOwnerChanged 告诉的）
clip = {"on": False, "data": {}, "transfers": [], "offered": None}
MIMES = ["text/plain;charset=utf-8", "text/plain", "UTF8_STRING", "STRING", "TEXT"]
streams = []

# ---------- GNOME：mutter 自己的远程桌面接口 ----------
MRD, MSC = "org.gnome.Mutter.RemoteDesktop", "org.gnome.Mutter.ScreenCast"

def mutter_session():
    rd = call(MRD, "/org/gnome/Mutter/RemoteDesktop", MRD, "CreateSession", None, "(o)")[0]
    sid = get_prop(MRD, rd, MRD + ".Session", "SessionId")
    sc = call(MSC, "/org/gnome/Mutter/ScreenCast", MSC, "CreateSession", v("(a{sv})", ({"remote-desktop-session-id": v("s", sid)},)), "(o)")[0]
    state = call("org.gnome.Mutter.DisplayConfig", "/org/gnome/Mutter/DisplayConfig", "org.gnome.Mutter.DisplayConfig", "GetCurrentState")
    connectors = [m[0] for lm in state[2] for m in lm[5]]
    for c in connectors:
        sp = call(MSC, sc, MSC + ".Session", "RecordMonitor", v("(sa{sv})", (c, {"cursor-mode": v("u", 0)})), "(o)")[0]
        st = {"path": sp, "node": None}
        subscribe(sp, MSC + ".Stream", "PipeWireStreamAdded", lambda node, st=st: st.__setitem__("node", node))
        streams.append(st)
    subscribe(rd, MRD + ".Session", "Closed", lambda: closed.append(1))
    subscribe(rd, MRD + ".Session", "SelectionTransfer", lambda mime, serial: transfer(mime, serial))
    subscribe(rd, MRD + ".Session", "SelectionOwnerChanged", lambda o: owner_changed(o, "mime-types", "session-is-owner"))
    call(MRD, rd, MRD + ".Session", "Start")
    if not wait_for(lambda: all(s["node"] is not None for s in streams), 5):
        raise Exception("mutter did not start the screen streams")
    for st in streams:
        p = get_prop(MSC, st["path"], MSC + ".Stream", "Parameters")
        x, y = p.get("position", (0, 0))
        st["rect"] = (x, y) + tuple(p["size"])
        st["fd"] = None
    try:
        call(MRD, rd, MRD + ".Session", "EnableClipboard", v("(a{sv})", ({},)))
        clip["on"] = True
    except Exception:
        pass
    S = MRD + ".Session"
    api = {
        "motion": lambda st, x, y: call(MRD, rd, S, "NotifyPointerMotionAbsolute", v("(sdd)", (st["path"], x, y))),
        "button": lambda code, down: call(MRD, rd, S, "NotifyPointerButton", v("(ib)", (code, down))),
        "axis": lambda steps: call(MRD, rd, S, "NotifyPointerAxisDiscrete", v("(ui)", (0, steps))),
        "keysym": lambda ks, down: call(MRD, rd, S, "NotifyKeyboardKeysym", v("(ub)", (ks, down))),
        "set": lambda mimes: call(MRD, rd, S, "SetSelection", v("(a{sv})", ({"mime-types": v("as", mimes)},))),
        "write": lambda serial: call(MRD, rd, S, "SelectionWrite", v("(u)", (serial,)), "(h)", fds=True),
        "done": lambda serial, ok: call(MRD, rd, S, "SelectionWriteDone", v("(ub)", (serial, ok))),
        "read": lambda mime: call(MRD, rd, S, "SelectionRead", v("(s)", (mime,)), "(h)", fds=True),
        # mutter 的流按像素算：缩放 200% 的屏上逻辑坐标乘 2
        "scale": True,
    }
    return api, "pipewire-mutter"

# ---------- KDE 和别的：xdg-desktop-portal ----------
PORTAL, PPATH = "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop"
PRD, PSC, PCB = "org.freedesktop.portal.RemoteDesktop", "org.freedesktop.portal.ScreenCast", "org.freedesktop.portal.Clipboard"
TOKEN = os.path.join(os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state"), "jade", "computer-remote-desktop-token")
counter = [0]

# 门户的请求：先订阅 Response 再调用，等用户在对话框里选（最多两分钟）
def request(iface, method, before, options, after=()):
    counter[0] += 1
    token = "jade%d_%d" % (os.getpid(), counter[0])
    sender = bus.get_unique_name()[1:].replace(".", "_")
    got = []
    sid = on_loop(lambda: bus.signal_subscribe(PORTAL, "org.freedesktop.portal.Request", "Response", "/org/freedesktop/portal/desktop/request/%s/%s" % (sender, token), None,
        Gio.DBusSignalFlags.NONE, lambda c, s, p, i, n, params: got.append(params.unpack())))
    try:
        opts = dict(options, handle_token=v("s", token))
        sig = "(" + "".join(t for t, _ in before) + "a{sv}" + "".join(t for t, _ in after) + ")"
        args = tuple(x for _, x in before) + (opts,) + tuple(x for _, x in after)
        call(PORTAL, PPATH, iface, method, GLib.Variant(sig, args), "(o)")
        if not wait_for(lambda: got, 120):
            raise Exception("the screen sharing dialog was not answered")
        code, results = got[0]
        if code != 0:
            raise Exception("screen sharing and remote control were not allowed (the dialog was cancelled)")
        return results
    finally:
        bus.signal_unsubscribe(sid)

def portal_session():
    version = get_prop(PORTAL, PPATH, PRD, "version")
    session = request(PRD, "CreateSession", [], {"session_handle_token": v("s", "jade%d" % os.getpid())})["session_handle"]
    opts = {"types": v("u", 3)}
    if version >= 2:
        opts["persist_mode"] = v("u", 2)
        try:
            with open(TOKEN) as f:
                opts["restore_token"] = v("s", f.read().strip())
        except OSError:
            pass
    request(PRD, "SelectDevices", [("o", session)], opts)
    request(PSC, "SelectSources", [("o", session)], {"types": v("u", 1), "multiple": v("b", True), "cursor_mode": v("u", 1)})
    try:
        call(PORTAL, PPATH, PCB, "RequestClipboard", v("(oa{sv})", (session, {})))
        can_clip = True
    except Exception:
        can_clip = False
    subscribe(session, "org.freedesktop.portal.Session", "Closed", lambda *a: closed.append(1))
    subscribe(PPATH, PCB, "SelectionTransfer", lambda s, mime, serial: transfer(mime, serial) if s == session else None)
    subscribe(PPATH, PCB, "SelectionOwnerChanged", lambda s, o: owner_changed(o, "mime_types", "session_is_owner") if s == session else None)
    res = request(PRD, "Start", [("o", session), ("s", "")], {})
    if res.get("restore_token"):
        try:
            os.makedirs(os.path.dirname(TOKEN), exist_ok=True)
            with open(TOKEN, "w") as f:
                f.write(res["restore_token"])
        except OSError:
            pass
    clip["on"] = can_clip and bool(res.get("clipboard_enabled"))
    (idx,), fl = call(PORTAL, PPATH, PSC, "OpenPipeWireRemote", v("(oa{sv})", (session, {})), "(h)", fds=True)
    fd = fl.get(idx)
    # 每个 pipewiresrc 拿走交给它的 fd：几个显示器各给一份
    for node, props in res.get("streams", []):
        x, y = props.get("position", (0, 0))
        w, h = props.get("size", (0, 0))
        streams.append({"node": node, "rect": (x, y, w, h), "fd": os.dup(fd) if fd is not None else None})
    if fd is not None:
        os.close(fd)
    if not streams:
        raise Exception("no screen was shared")
    api = {
        "motion": lambda st, x, y: call(PORTAL, PPATH, PRD, "NotifyPointerMotionAbsolute", GLib.Variant("(oa{sv}udd)", (session, {}, st["node"], x, y))),
        "button": lambda code, down: call(PORTAL, PPATH, PRD, "NotifyPointerButton", GLib.Variant("(oa{sv}iu)", (session, {}, code, 1 if down else 0))),
        "axis": lambda steps: call(PORTAL, PPATH, PRD, "NotifyPointerAxisDiscrete", GLib.Variant("(oa{sv}ui)", (session, {}, 0, steps))),
        "keysym": lambda ks, down: call(PORTAL, PPATH, PRD, "NotifyKeyboardKeysym", GLib.Variant("(oa{sv}iu)", (session, {}, ks, 1 if down else 0))),
        "set": lambda mimes: call(PORTAL, PPATH, PCB, "SetSelection", GLib.Variant("(oa{sv})", (session, {"mime_types": v("as", mimes)}))),
        "write": lambda serial: call(PORTAL, PPATH, PCB, "SelectionWrite", GLib.Variant("(ou)", (session, serial)), "(h)", fds=True),
        "done": lambda serial, ok: call(PORTAL, PPATH, PCB, "SelectionWriteDone", GLib.Variant("(oub)", (session, serial, ok))),
        "read": lambda mime: call(PORTAL, PPATH, PCB, "SelectionRead", GLib.Variant("(os)", (session, mime)), "(h)", fds=True),
        "scale": False,
    }
    return api, "pipewire-portal"

# ---------- 剪贴板：别的程序来要我们放进去的字 ----------
def owner_changed(opts, mimes_key, ours_key):
    clip["ours"] = bool(opts.get(ours_key))
    if not clip["ours"]:
        clip["offered"] = list(opts.get(mimes_key) or [])

def transfer(mime, serial):
    ok = False
    try:
        (idx,), fl = API["write"](serial)
        fd = fl.get(idx)
        try:
            data = clip["data"].get(mime)
            if data is None:
                data = next(iter(clip["data"].values()), b"")
            view = memoryview(data)
            while view:
                view = view[os.write(fd, view):]
            ok = True
        finally:
            os.close(fd)
    except Exception:
        pass
    try:
        API["done"](serial, ok)
    except Exception:
        pass
    clip["transfers"].append(serial)

# 剪贴板现在的内容，按 MIME 类型（图、文件列表也留着，粘完放回去）；读不到时 None
CLIP_MAX = 64 << 20

def clip_read():
    # 剪贴板是我们自己放的（上次粘完放回去的）：不用经合成器绕回来问自己
    if clip.get("ours") and clip["data"]:
        return dict(clip["data"])
    mimes = clip["offered"] if clip["offered"] is not None else [MIMES[0]]
    got, total = {}, 0
    for mime in mimes[:16]:
        data = clip_read_one(mime)
        if data is None:
            continue
        total += len(data)
        if total > CLIP_MAX:
            break
        got[mime] = data
    return got or None

def clip_read_one(mime):
    try:
        (idx,), fl = API["read"](mime)
    except Exception:
        return None
    fd = fl.get(idx)
    import select
    data, end = b"", time.monotonic() + 1
    try:
        while time.monotonic() < end:
            r, _, _ = select.select([fd], [], [], max(0, end - time.monotonic()))
            if not r:
                return None
            chunk = os.read(fd, 65536)
            if not chunk:
                return data
            data += chunk
        return None
    finally:
        os.close(fd)

def clip_set(data):
    clip["data"] = data
    API["set"](list(data.keys()))

# ---------- 会话 ----------
GNOME = "GNOME" in DESKTOP
KDE = "KDE" in DESKTOP
API, VIA, why = None, "", ""
if GNOME:
    try:
        API, VIA = mutter_session()
    except Exception as e:
        streams.clear()
        why = "mutter: " + (str(e) or type(e).__name__) + "; "
if API is None:
    try:
        API, VIA = portal_session()
    except Exception as e:
        out("ERR could not start a remote desktop session on Wayland: " + why + "portal: " + (str(e) or type(e).__name__))
        sys.exit(0)

# ---------- 画面：每个显示器一条 PipeWire 流，留着最新的一帧 ----------
def on_sample(sink, st):
    st["sample"] = sink.emit("pull-sample")
    return Gst.FlowReturn.OK

for st in streams:
    src = "pipewiresrc path=%d do-timestamp=true" % st["node"] + (" fd=%d" % st["fd"] if st["fd"] is not None else "")
    p = Gst.parse_launch(src + " ! videoconvert ! video/x-raw,format=RGB ! appsink name=sink emit-signals=true max-buffers=1 drop=true sync=false")
    st["sample"] = None
    p.get_by_name("sink").connect("new-sample", on_sample, st)
    p.set_state(Gst.State.PLAYING)
    st["pipe"] = p
if not wait_for(lambda: all(s["sample"] is not None for s in streams), 8):
    out("ERR no picture came from the screen stream (PipeWire)")
    sys.exit(0)

def monitors():
    return [s["rect"] for s in streams]

def stream_at(x, y):
    for s in streams:
        r = s["rect"]
        if r[0] <= x < r[0] + r[2] and r[1] <= y < r[1] + r[3]:
            return s
    return None

def monitor_at(x, y):
    s = stream_at(x, y) or min(streams, key=lambda s: abs(s["rect"][0] + s["rect"][2] / 2 - x) + abs(s["rect"][1] + s["rect"][3] / 2 - y))
    return s["rect"]

def desktop():
    xs = monitors()
    l, t = min(a[0] for a in xs), min(a[1] for a in xs)
    return (l, t, max(a[0] + a[2] for a in xs) - l, max(a[1] + a[3] for a in xs) - t)

def frame_of(st):
    s = st["sample"]
    caps = s.get_caps().get_structure(0)
    w, h = caps.get_value("width"), caps.get_value("height")
    buf = s.get_buffer()
    ok, mi = buf.map(Gst.MapFlags.READ)
    if not ok:
        raise Exception("could not read the screen frame")
    try:
        data = bytes(mi.data)
    finally:
        buf.unmap(mi)
    return GdkPixbuf.Pixbuf.new_from_bytes(GLib.Bytes.new(data), GdkPixbuf.Colorspace.RGB, False, 8, w, h, len(data) // h)

# 截一块（逻辑坐标，在一个显示器里）：帧是像素，按显示器的逻辑大小缩放
def grab(r):
    st = stream_at(r[0] + r[2] // 2, r[1] + r[3] // 2) or streams[0]
    m = st["rect"]
    pb = frame_of(st)
    sx, sy = pb.get_width() / m[2], pb.get_height() / m[3]
    x0, y0 = max(0, int((r[0] - m[0]) * sx)), max(0, int((r[1] - m[1]) * sy))
    w, h = min(pb.get_width() - x0, int(r[2] * sx)), min(pb.get_height() - y0, int(r[3] * sy))
    if w < 1 or h < 1:
        raise Exception("could not capture the screen")
    pb = pb.new_subpixbuf(x0, y0, w, h)
    return pb if (w, h) == (r[2], r[3]) else pb.scale_simple(r[2], r[3], GdkPixbuf.InterpType.BILINEAR)

# ---------- 前台窗口：KWin 脚本、jade 的 GNOME Shell 扩展，都没有时问 AT-SPI（没有位置） ----------
KWIN_JS = """
const X = %d, Y = %d;
const w = workspace.activeWindow || workspace.activeClient;
const g = function (r) { return r ? [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] : null; };
const list = workspace.stackingOrder || (workspace.clientList ? workspace.clientList() : []);
const cur = workspace.currentDesktop;
let at = 0;
for (let i = list.length - 1; i >= 0; i--) {
  const c = list[i];
  if (c.minimized || c.dock || c.desktopWindow) continue;
  const on = c.onAllDesktops || (c.desktops ? c.desktops.some(function (d) { return d.id === cur.id; }) : c.desktop === cur || c.desktop === -1);
  if (!on) continue;
  const f = c.frameGeometry;
  if (X >= f.x && X < f.x + f.width && Y >= f.y && Y < f.y + f.height) { at = c.pid; break; }
}
const p = workspace.cursorPos;
callDBus("%s", "/jade", "org.jade.Reply", "Reply", JSON.stringify({ id: w ? String(w.internalId) : "", pid: w ? w.pid : 0, title: w ? w.caption : "",
  frame: g(w && w.frameGeometry), buffer: g(w && w.bufferGeometry), client: g(w && w.clientGeometry), at: at, pointer: [p.x, p.y] }));
"""
replies = []
SCRIPT = os.path.join(GLib.get_user_runtime_dir() or "/tmp", "jade-kwin-%d.js" % os.getpid())

def on_reply(conn, sender, path, iface, method, params, invocation):
    replies.append(params.unpack()[0])
    invocation.return_value(None)

if KDE:
    node = Gio.DBusNodeInfo.new_for_xml("<node><interface name='org.jade.Reply'><method name='Reply'><arg type='s' direction='in'/></method></interface></node>")
    on_loop(lambda: bus.register_object("/jade", node.interfaces[0], on_reply, None, None))

def kwin(x, y):
    with open(SCRIPT, "w") as f:
        f.write(KWIN_JS % (x, y, bus.get_unique_name()))
    counter[0] += 1
    name = "jade%d_%d" % (os.getpid(), counter[0])
    replies.clear()
    sid = call("org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting", "loadScript", v("(ss)", (SCRIPT, name)), "(i)")[0]
    try:
        for p in ("/Scripting/Script%d" % sid, "/%d" % sid):
            try:
                call("org.kde.KWin", p, "org.kde.kwin.Script", "run")
                break
            except Exception:
                continue
        wait_for(lambda: replies, 2)
    finally:
        try:
            call("org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting", "unloadScript", v("(s)", (name,)))
        except Exception:
            pass
    return json.loads(replies[0]) if replies else None

def gnome_ext(x, y):
    return json.loads(call("org.gnome.Shell", "/org/jade/Computer", "org.jade.Computer", "State", v("(ii)", (x, y)), "(s)", timeout=2000)[0])

# ---------- 等用户停手：GNOME 的空闲时间 ----------
# Wayland 不让普通程序看键鼠事件。mutter 报多久没有输入，jade 经远程桌面发的也算在里面：去掉 jade 自己刚发过之后 150 ms 里的。
# 问不到（不是 GNOME、mutter 没答）时不等。错误码 1：mutter 没答
def mutter_idle():
    if not GNOME or MON["error"]:
        return None
    try:
        return call("org.gnome.Mutter.IdleMonitor", "/org/gnome/Mutter/IdleMonitor/Core", "org.gnome.Mutter.IdleMonitor", "GetIdletime", None, "(t)", timeout=1000)[0]
    except Exception:
        MON["error"] = 1
        return None

def monitor():
    return "mutter" if GNOME and not MON["error"] else "none"

# 启动前的输入：mutter 记的（这时 jade 还没发过键鼠），和 X11 用 XScreenSaver、Windows 用 GetLastInputInfo 一样
_ms = mutter_idle()
if _ms is not None:
    MON["user"] = time.monotonic() - _ms / 1000.0

def last_user():
    ms = mutter_idle()
    if ms is None:
        return MON["user"]
    t = time.monotonic() - ms / 1000.0
    return max(MON["user"], t) if t > MON["injected"] + 0.15 else MON["user"]

# AT-SPI 里有 ACTIVE 状态的窗口：知道是哪个进程、标题，不知道在哪
def atspi_state():
    desk = Atspi.get_desktop(0)
    for app in children(desk):
        for k, w in enumerate(children(app)):
            try:
                if w.get_state_set().contains(S.ACTIVE):
                    pid = app.get_process_id()
                    return {"id": "%d:%d" % (pid, k), "pid": pid, "title": w.get_name() or "", "acc": w}
            except Exception:
                pass
    return {"id": "", "pid": 0, "title": ""}

cache = {}

def new_command():
    cache.clear()

def state(x=0, y=0):
    if (x, y) in cache:
        return cache[(x, y)]
    s = None
    if KDE or GNOME:
        try:
            s = kwin(x, y) if KDE else gnome_ext(x, y)
        except Exception:
            s = None
    if s is None:
        s = atspi_state()
    cache[(x, y)] = s
    return s

def active():
    i = state().get("id") or ""
    return zlib.crc32(i.encode()) & 0x7FFFFFFF if i else 0

def title():
    return state().get("title") or ""

def active_pid():
    return state().get("pid") or 0

def frame_rect():
    f = state().get("frame")
    return tuple(f) if f and f[2] > 0 and f[3] > 0 else None

def active_rect():
    return frame_rect()

def owner_at(x, y):
    return state(x, y).get("at") or 0

LAST = [None]

def pointer():
    return state().get("pointer") or LAST[0]

def active_monitor():
    r = frame_rect()
    if r:
        return monitor_at(r[0] + r[2] // 2, r[1] + r[3] // 2)
    p = pointer()
    return monitor_at(p[0], p[1]) if p else streams[0]["rect"]

def stopped():
    if closed:
        return True
    p = state().get("pointer")
    if not p:
        return False
    m = monitor_at(p[0], p[1])
    return p[0] <= m[0] + 2 and p[1] <= m[1] + 2

# AT-SPI 在 Wayland 上给的是窗口里的坐标：窗口在屏幕上的位置取大小对得上的那个框（GTK 的含阴影、Qt 的不含标题栏），
# 都对不上时当它贴着窗口框的底边、左右居中（标题栏在上面）。不知道窗口在哪（GNOME 没有扩展）时 COORD 的最后一项是 False
def front_accessible():
    s = state()
    acc = s.get("acc")
    if acc is None and s.get("pid"):
        acc = window_of(s["pid"], s.get("title") or "")
    COORD[:] = [Atspi.CoordType.WINDOW, 0, 0, False, 1]
    f = frame_rect()
    if acc is None or not f:
        return acc
    try:
        e = acc.get_extents(Atspi.CoordType.WINDOW)
        ax, ay, aw, ah = e.x, e.y, e.width, e.height
    except Exception:
        return acc
    origin = None
    for r in (s.get("client"), s.get("buffer"), f):
        if r and abs(r[2] - aw) <= 2 and abs(r[3] - ah) <= 2:
            origin = (r[0], r[1])
            break
    if origin is None:
        origin = (f[0] + max(0, (f[2] - aw) // 2), f[1] + max(0, f[3] - ah))
    COORD[:] = [Atspi.CoordType.WINDOW, origin[0] - ax, origin[1] - ay, True, 1]
    return acc

# ---------- 键鼠 ----------
BUTTONS = {"left": 0x110, "right": 0x111, "middle": 0x112}

def move(x, y):
    st = stream_at(x, y) or min(streams, key=lambda s: abs(s["rect"][0] - x) + abs(s["rect"][1] - y))
    r = st["rect"]
    lx, ly = min(max(x - r[0], 0), r[2] - 1), min(max(y - r[1], 0), r[3] - 1)
    if API["scale"]:
        pb = st["sample"].get_caps().get_structure(0)
        lx, ly = lx * pb.get_value("width") / r[2], ly * pb.get_value("height") / r[3]
    API["motion"](st, float(lx), float(ly))
    injected()
    LAST[0] = (x, y)

def button(name, down):
    API["button"](BUTTONS.get(name, 0x110), down)
    injected()

def wheel(n):
    if n:
        API["axis"](n)
        injected()

# 键名对应的 X keysym（KEYSYMS 的名字）
NAMED = {"Control_L": 0xffe3, "Shift_L": 0xffe1, "Alt_L": 0xffe9, "Super_L": 0xffeb, "Return": 0xff0d, "Tab": 0xff09, "Escape": 0xff1b,
    "BackSpace": 0xff08, "Delete": 0xffff, "space": 0x20, "Up": 0xff52, "Down": 0xff54, "Left": 0xff51, "Right": 0xff53, "Home": 0xff50,
    "End": 0xff57, "Prior": 0xff55, "Next": 0xff56, "Insert": 0xff63, "equal": 0x3d, "minus": 0x2d, "comma": 0x2c, "period": 0x2e,
    "slash": 0x2f, "KP_Multiply": 0xffaa}

def keysym_of_name(n):
    name = keysym_name(n)
    if name in NAMED:
        return NAMED[name]
    if name[0] == "F" and name[1:].isdigit() and 1 <= int(name[1:]) <= 35:
        return 0xffbe + int(name[1:]) - 1
    if len(name) == 1 and 0x20 < ord(name) < 0x7f:
        return ord(name.lower())
    raise Exception("unknown key: " + n)

def key(names):
    syms = [keysym_of_name(n) for n in names]
    for ks in syms:
        API["keysym"](ks, True)
    for ks in reversed(syms):
        API["keysym"](ks, False)
    injected()

# 键盘布局上没有的字（中文）mutter、Plasma 6.6 以前的 KWin 会丢掉：剪贴板能用时粘贴，粘完把原来的字放回去
def paste(text):
    fg = active()
    old = clip_read()
    data = text.encode("utf-8")
    clip_set({m: data for m in MIMES})
    clip["transfers"].clear()
    key(["ctrl", "v"])
    wait_for(lambda: clip["transfers"], 1)
    time.sleep(0.3)
    if old:
        clip_set(old)
    new_command()
    if active() != fg:
        return "ERR the active window changed while pasting, so the text may not have arrived: look at the screen"
    return "OK"

def type_text(text):
    text = text.replace("\r", "")
    wide = lambda s: any(ord(c) > 0x7e for c in s)
    # 没有剪贴板时（GNOME 不给、Plasma 6.4 以前）中文按 keysym 发出去会被丢掉，却看不出来：一个字都不打，说清楚
    if not clip["on"] and wide(text):
        return "ERR this desktop did not share its clipboard with jade, and text outside the keyboard layout (such as Chinese) cannot be typed without it, so nothing was typed"
    fg, checked = active(), time.monotonic()
    k = 0
    # 开始前等过用户停手（wait_for_user）；之后每次回车、粘贴之前，打字时和看前台窗口一起每 0.2 s 再看一眼，用户动了就停
    # （问 mutter 要一次 D-Bus；jade 连着发键时 mutter 的空闲时间里分不出用户的，只有停顿处看得出）
    since = checked
    # 有中文的行经剪贴板粘贴；\n 不粘进去，照样按回车（粘贴进去的换行在聊天程序里不发送）
    for n, part in enumerate(text.split("\n")):
        if n:
            if user_since(since):
                return typed(k, len(text))
            new_command()
            if active() != fg:
                return CHANGED % (k, len(text))
            key(["enter"])
            time.sleep(0.005)
            k += 1
            checked = time.monotonic()
        if wide(part):
            if user_since(since):
                return typed(k, len(text))
            r = paste(part)
            if r != "OK":
                return r if k == 0 else CHANGED % (k, len(text))
            k += len(part)
            checked = time.monotonic()
            continue
        for ch in part:
            # 问前台窗口要一次 D-Bus（KDE 还要跑一次 KWin 脚本），不每个字都问
            if time.monotonic() - checked > 0.2:
                if user_since(since):
                    return typed(k, len(text))
                new_command()
                if active() != fg:
                    return CHANGED % (k, len(text))
                checked = time.monotonic()
            ks = keysym_of(ch)
            API["keysym"](ks, True)
            API["keysym"](ks, False)
            injected()
            time.sleep(0.005)
            k += 1
    return "OK"
`;

const COMMON = String.raw`
# ================= 共用 =================
# ---------- jade 自己的窗口 ----------
# jade 和它的上级进程（shell、终端、编辑器）：打进它们窗口的字会变成 jade 收到的用户消息，回车就发出去，
# 所以 type、key 在它们在前台时不做，click、drag 不落在它们上面。往上找到会话、桌面的进程为止（面板、桌面是它们的，要能点）。
# tmux、screen 里跑的 jade 找不到外面的终端（终端不是它的上级）
STOP_AT = ("systemd", "init", "sshd", "login", "xinit", "lightdm", "gdm", "sddm", "gnome-shell", "plasmashell", "kwin_x11", "kwin_wayland",
    "xfce4-panel", "xfdesktop", "xfwm4", "openbox", "dbus-run-sessio", "dbus-daemon")

def ancestry(pid):
    own = set()
    while pid > 1 and pid not in own:
        try:
            with open("/proc/%d/stat" % pid) as f:
                s = f.read()
        except OSError:
            break
        comm = s[s.index("(") + 1:s.rindex(")")]
        if comm in STOP_AT or comm.startswith("gdm-") or comm.endswith("session"):
            break
        own.add(pid)
        pid = int(s[s.rindex(")") + 2:].split()[1])
    return own

OWN = ancestry(int(os.environ.get("JADE_COMPUTER_PID") or 0))

def own(pid):
    return bool(pid) and pid in OWN

# 前台是 jade 的窗口时只让切走：带 super 的组合由桌面处理，alt+tab、alt+esc 切窗口
def switches_away(names):
    if "meta" in names:
        return True
    return "alt" in names and len(names) > 1 and all(n in ("alt", "shift", "tab", "esc") for n in names)

OWN_FOCUS = "ERR the active window is the one jade runs in, so nothing was typed or pressed there: click the window you mean to type into (or switch to it with alt+tab) first"
OWN_POINT = "ERR that point is on the window jade runs in, so it was not clicked: the window you mean may be smaller than the screen or behind it"
CHANGED = "ERR the active window changed after %d of %d characters, so the rest was not typed: look at the screen, click the field again and type what is missing"

def b64(s, n=200):
    return base64.b64encode((s or "")[:n].encode("utf-8")).decode()

# ---------- 等用户停手（同 Windows 的 WaitForUser；后端给 last_user、monitor） ----------
# 这几个值和两句话在 driver.ts（三个平台一样）
USER_QUIET = ${USER_QUIET_MS} / 1000.0
USER_WAIT = ${USER_WAIT_MS} / 1000.0
USER_BUSY = "ERR ${USER_BUSY}"
USER_TYPED = "ERR ${USER_TYPED}"

# 急停：双击过 Esc 回 STOP esc，鼠标在左上角（Wayland：用户停止了共享屏幕）回 STOP，都不是时 None
def stop_reason():
    if MON["esc_stop"]:
        return "STOP esc"
    return "STOP" if stopped() else None

# 打字途中用户动了键鼠：双击了 Esc 时说是急停，不是"用户在用电脑"
def typed(k, n):
    return "STOP esc" if MON["esc_stop"] else USER_TYPED.format(k, n)
# 只给冒烟测试：第一次看用户动没动之后这么多秒里当用户一直在动
TEST_BUSY = [int(os.environ.get("${TEST_BUSY_ENV}") or 0) / 1000.0, None]

def user_last():
    now = time.monotonic()
    if TEST_BUSY[0] > 0:
        if TEST_BUSY[1] is None:
            TEST_BUSY[1] = now + TEST_BUSY[0]
        if now < TEST_BUSY[1]:
            return now
    return last_user()

# 用户最近 USER_QUIET 秒里没动键鼠才往下做；动着就等（期间照样看急停），最多 USER_WAIT 秒。返回 None 是可以做
def wait_for_user():
    start = time.monotonic()
    while True:
        now = time.monotonic()
        if now - user_last() >= USER_QUIET:
            return None
        new_command()
        stop = stop_reason()
        if stop:
            return stop
        if now - start >= USER_WAIT:
            return USER_BUSY
        time.sleep(0.05)

# 打字途中（since 以后）用户动了键鼠：他打的字会和 jade 的混在一起，回车可能把一半的话发出去
def user_since(since):
    return user_last() > since

# 用户多久没动键鼠了（毫秒，-1：看不到）、监听装上没有（3）、错误码、没了没有、按什么算、监听多久没收到事件（-1：没有监听）：只读，查问题用
def idle():
    now, via = time.monotonic(), monitor()
    u = user_last()
    seen = MON["seen"] if via == "xinput2" else None
    return "OK %d %d %d %d %s %d" % (-1 if u < -1e8 else int((now - u) * 1000), MON["hooked"], MON["error"], MON["lost"], via,
        -1 if seen is None else int((now - seen) * 1000))

# 截前台窗口所在的显示器。回复 "OK 宽 高 缩小后的宽 高 左 上 base64 截图用的方法"
def shot(max_side, quality):
    m = active_monitor()
    pb = grab(m)
    w, h = m[2], m[3]
    s = min(1.0, max_side / max(w, h))
    sw, sh = max(1, round(w * s)), max(1, round(h * s))
    small = pb.scale_simple(sw, sh, GdkPixbuf.InterpType.BILINEAR) if (sw, sh) != (w, h) else pb
    if quality > 0:
        ok, data = small.save_to_bufferv("jpeg", ["quality"], [str(quality)])
    else:
        ok, data = small.save_to_bufferv("png", [], [])
    return "OK %d %d %d %d %d %d %s %s" % (w, h, sw, sh, m[0], m[1], base64.b64encode(data).decode(), VIA)

# ---------- 等界面停下来 ----------
FP_W, FP_H = 96, 54
def fingerprint():
    new_command()
    v = desktop()
    r = frame_rect() or active_monitor()
    x, y = max(v[0], r[0]), max(v[1], r[1])
    w, h = min(v[0] + v[2], r[0] + r[2]) - x, min(v[1] + v[3], r[1] + r[3]) - y
    if w < 2 or h < 2:
        x, y, w, h = active_monitor()
    try:
        small = grab((x, y, w, h)).scale_simple(FP_W, FP_H, GdkPixbuf.InterpType.BILINEAR)
        px, stride, nc = small.get_pixels(), small.get_rowstride(), small.get_n_channels()
        fp = bytes((px[j * stride + i * nc] + 2 * px[j * stride + i * nc + 1] + px[j * stride + i * nc + 2]) // 4 for j in range(FP_H) for i in range(FP_W))
    except Exception:
        fp = bytes(FP_W * FP_H)
    return (fp, (x, y, w, h))

def same(a, b):
    if a[1] != b[1]:
        return False
    changed = 0
    for p, q in zip(a[0], b[0]):
        if abs(p - q) > 12:
            changed += 1
            if changed > 2:
                return False
    return True

def settle(lo, hi, change, avoid, seen=False):
    t0 = time.monotonic()
    first = fingerprint()
    prev, changed, stable = first, seen, 0
    while True:
        time.sleep(0.1)
        cur = fingerprint()
        stable = stable + 1 if same(prev, cur) else 0
        if not changed and not same(first, cur):
            fg = active()
            if not change or (fg != 0 and fg != avoid):
                changed = True
            else:
                stable = 0
        prev = cur
        ms = int((time.monotonic() - t0) * 1000)
        if ms >= lo and ((changed and stable >= 5) if change else stable >= 1):
            return "OK %d 1 %d" % (ms, 1 if changed else 0)
        if ms >= hi:
            return "OK %d 0 %d" % (ms, 1 if changed else 0)

# ---------- 控件（AT-SPI） ----------
R = Atspi.Role
S = Atspi.StateType
ROLES = {
    R.PUSH_BUTTON: "button", R.TOGGLE_BUTTON: "button", R.CHECK_BOX: "checkbox", R.RADIO_BUTTON: "radiobutton",
    R.ENTRY: "edit", R.PASSWORD_TEXT: "edit", R.COMBO_BOX: "combobox", R.LIST_ITEM: "listitem",
    R.MENU_ITEM: "menuitem", R.CHECK_MENU_ITEM: "menuitem", R.RADIO_MENU_ITEM: "menuitem", R.LINK: "hyperlink",
    R.PAGE_TAB: "tabitem", R.TREE_ITEM: "treeitem", R.TABLE_ROW: "dataitem", R.SLIDER: "slider", R.SPIN_BUTTON: "spinner",
    R.DOCUMENT_TEXT: "document", R.DOCUMENT_WEB: "document", R.DOCUMENT_FRAME: "document",
}
for extra in ("PUSH_BUTTON_MENU",):
    if hasattr(R, extra):
        ROLES[getattr(R, extra)] = "button"
ROWS = ("listitem", "treeitem", "dataitem")
TEXTUAL = tuple(getattr(R, n) for n in ("LABEL", "STATIC", "TEXT") if hasattr(R, n))

# extents 用的坐标：AT-SPI 的坐标类型、加上的偏移、知不知道窗口在屏幕上的哪里（front_accessible 设）
# 坐标类型、加上的偏移、知不知道窗口在哪、乘的倍数（X11 上 HiDPI 的 GTK 程序，见 front_accessible）
COORD = [Atspi.CoordType.SCREEN, 0, 0, True, 1]

def children(a):
    try:
        return [c for c in (a.get_child_at_index(i) for i in range(min(a.get_child_count(), 500))) if c is not None]
    except Exception:
        return []

def extents(a):
    try:
        e = a.get_extents(COORD[0])
        k = COORD[4]
        return (e.x * k + COORD[1], e.y * k + COORD[2], e.width * k, e.height * k)
    except Exception:
        return None

def inter(a, b):
    x, y = max(a[0], b[0]), max(a[1], b[1])
    w, h = min(a[0] + a[2], b[0] + b[2]) - x, min(a[1] + a[3], b[1] + b[3]) - y
    return (x, y, w, h) if w > 0 and h > 0 else None

def inside(r, x, y):
    return r[0] <= x < r[0] + r[2] and r[1] <= y < r[1] + r[3]

def text_of(a, n=200):
    try:
        return Atspi.Text.get_text(a, 0, min(Atspi.Text.get_character_count(a), n))
    except Exception:
        return None

def inner_text(a, depth=0):
    if depth > 3:
        return ""
    parts = []
    for c in children(a):
        try:
            r = c.get_role()
        except Exception:
            continue
        t = c.get_name() if r in TEXTUAL + (R.TABLE_CELL,) else ""
        if not t and r in TEXTUAL:
            t = text_of(c, 100) or ""
        if not t:
            t = inner_text(c, depth + 1)
        if t:
            parts.append(t)
        if len(" ".join(parts)) > 100:
            break
    return " ".join(parts)

def vertical_bar(a):
    for c in children(a):
        try:
            if c.get_role() == R.SCROLL_BAR and c.get_state_set().contains(S.VERTICAL):
                return c
        except Exception:
            pass
    return None

def scroll_info(a):
    bar = vertical_bar(a)
    if bar is None:
        return None
    try:
        lo, hi, cur = Atspi.Value.get_minimum_value(bar), Atspi.Value.get_maximum_value(bar), Atspi.Value.get_current_value(bar)
    except Exception:
        return None
    if hi <= lo:
        return None
    return "%.1f,-1" % ((cur - lo) / (hi - lo) * 100)

def window_of(pid, name):
    desk = Atspi.get_desktop(0)
    for app in children(desk):
        try:
            if app.get_process_id() != pid:
                continue
        except Exception:
            continue
        wins = children(app)
        for w in wins:
            try:
                if w.get_state_set().contains(S.ACTIVE):
                    return w
            except Exception:
                pass
        for w in wins:
            if w.get_name() == name:
                return w
        if wins:
            return wins[0]
    return None

# 每个控件一段：role|x|y|w|h|flags|名字|内容|滚动（同 Windows）。不知道窗口在屏幕上的哪里时没有控件（位置点不中）
def elements(limit):
    win = front_accessible()
    if win is None or not COORD[3]:
        return "OK"
    wr = extents(win) or frame_rect()
    if not wr:
        return "OK"
    mon = monitor_at(wr[0] + wr[2] // 2, wr[1] + wr[3] // 2)
    parts, rows = [], []
    budget = {"nodes": 0, "until": time.monotonic() + 3}

    def emit(a, role, f, scroll, states):
        cx, cy = f[0] + f[2] / 2, f[1] + f[3] / 2
        if not inside(mon, cx, cy) or any(inside(r, cx, cy) for r in rows):
            return
        if role in ROWS:
            rows.append(f)
        flags, value = "", ""
        name = a.get_name() or a.get_description() or ""
        r = a.get_role()
        if not name and role in ROWS + ("button", "hyperlink", "menuitem"):
            name = inner_text(a)
        if states.contains(S.CHECKABLE) or r in (R.CHECK_BOX, R.RADIO_BUTTON):
            flags += "c" if states.contains(S.CHECKED) else "u"
        if (role in ("edit", "spinner") and r != R.PASSWORD_TEXT) or (role == "document" and r not in (R.DOCUMENT_WEB, R.DOCUMENT_FRAME)):
            t = text_of(a)
            if t is not None:
                value, flags = t, flags + "v"
        elif r == R.SLIDER:
            try:
                value, flags = "%g" % Atspi.Value.get_current_value(a), flags + "v"
            except Exception:
                pass
        if states.contains(S.SELECTED):
            flags += "s"
        if not states.contains(S.ENABLED) and not states.contains(S.SENSITIVE):
            flags += "d"
        parts.append("%s|%d|%d|%d|%d|%s|%s|%s|%s" % (role, f[0], f[1], f[2], f[3], flags, b64(name), b64(value), scroll or ""))

    def walk(a, clip, depth):
        if len(parts) >= limit or depth > 60 or budget["nodes"] > 4000 or time.monotonic() > budget["until"]:
            return
        budget["nodes"] += 1
        try:
            states = a.get_state_set()
            if not states.contains(S.SHOWING):
                return
            r = a.get_role()
        except Exception:
            return
        f = extents(a)
        inner = clip
        if f and f[2] >= 2 and f[3] >= 2:
            inner = inter(clip, f) or clip
            if inter(clip, f):
                role = ROLES.get(r)
                if r == R.TEXT:
                    role = "document" if states.contains(S.MULTI_LINE) else "edit"
                if r == R.SCROLL_PANE:
                    s = scroll_info(a)
                    if s:
                        emit(a, "list", f, s, states)
                elif role:
                    emit(a, role, f, None, states)
                    if role not in ROWS and role != "document":
                        return
        for c in children(a):
            walk(c, inner, depth + 1)

    walk(win, wr, 0)
    return " ".join(["OK"] + parts[:limit])

# 前台窗口里看得见的文字，按界面上的顺序，一段一条（base64），合计最多 max_chars 个字符。
# 有自己的字的节点（段落、标题、标签）整段取，里面的链接这类子节点在文字里是 U+FFFC，换回它们的字，不再往里找；
# 输入框（内容在控件列表里）、滚出可见区的不要
EMBED = "￼"

def flat(a, depth=0):
    t = text_of(a, 2000)
    if t is None:
        return a.get_name() or ""
    if EMBED in t and depth < 4:
        kids = iter(children(a))
        out = []
        for c in t:
            if c == EMBED:
                k = next(kids, None)
                out.append(flat(k, depth + 1) if k is not None else "")
            else:
                out.append(c)
        t = "".join(out)
    return t.replace(EMBED, "")

def texts(max_chars):
    win = front_accessible()
    if win is None:
        return "OK"
    wr = extents(win) or (frame_rect() if COORD[3] else None)
    if not wr:
        return "OK"
    # 不知道窗口在哪时不按显示器筛（坐标是窗口里的）
    mon = monitor_at(wr[0] + wr[2] // 2, wr[1] + wr[3] // 2) if COORD[3] else None
    parts = []
    st = {"chars": 0, "nodes": 0, "until": time.monotonic() + 3}

    def walk(a, clip, depth):
        if st["chars"] >= max_chars or depth > 60 or st["nodes"] > 4000 or time.monotonic() > st["until"]:
            return
        st["nodes"] += 1
        try:
            states = a.get_state_set()
            if not states.contains(S.SHOWING):
                return
            r = a.get_role()
        except Exception:
            return
        f = extents(a)
        inner = clip
        if f and f[2] >= 2 and f[3] >= 2:
            seen = inter(clip, f)
            if not seen:
                return
            inner = seen
            if r in (R.PASSWORD_TEXT, R.ENTRY) or states.contains(S.EDITABLE):
                return
            if r == R.SCROLL_BAR:
                return
            own = text_of(a, 2000)
            if own is None and r in TEXTUAL:
                own = a.get_name() or ""
            if own and own.replace(EMBED, "").strip():
                cx, cy = seen[0] + seen[2] / 2, seen[1] + seen[3] / 2
                if mon is None or inside(mon, cx, cy):
                    t = flat(a).strip()
                    if t:
                        st["chars"] += min(len(t), 200)
                        if st["chars"] <= max_chars:
                            parts.append(b64(t))
                return
        for c in children(a):
            walk(c, inner, depth + 1)

    walk(win, wr, 0)
    return " ".join(["OK"] + parts)

# 从这一点上的控件往外找第一个带竖滚动条的区域，把滚动条设到最小或最大。回复 "OK 滚到的百分比"
def scroll_to(x, y, bottom):
    a = front_accessible()
    if a is not None and not COORD[3]:
        raise Exception("the position of the active window is not known, so nothing can be found at that point")
    while a is not None:
        try:
            c = Atspi.Component.get_accessible_at_point(a, (x - COORD[1]) // COORD[4], (y - COORD[2]) // COORD[4], COORD[0])
        except Exception:
            c = None
        if c is None or c == a:
            break
        a = c
    for _ in range(40):
        if a is None:
            break
        bar = vertical_bar(a)
        if bar is not None:
            lo, hi = Atspi.Value.get_minimum_value(bar), Atspi.Value.get_maximum_value(bar)
            Atspi.Value.set_current_value(bar, hi if bottom else lo)
            cur = Atspi.Value.get_current_value(bar)
            return "OK %.1f" % ((cur - lo) / (hi - lo) * 100 if hi > lo else 0)
        try:
            a = a.get_parent()
        except Exception:
            break
    raise Exception("there is nothing that scrolls up and down at that point")

# ---------- 键名 ----------
KEYSYMS = {
    "ctrl": "Control_L", "shift": "Shift_L", "alt": "Alt_L", "meta": "Super_L", "enter": "Return", "tab": "Tab", "esc": "Escape",
    "backspace": "BackSpace", "delete": "Delete", "space": "space", "up": "Up", "down": "Down", "left": "Left", "right": "Right",
    "home": "Home", "end": "End", "pageup": "Prior", "pagedown": "Next", "insert": "Insert", "plus": "equal", "minus": "minus",
    "comma": "comma", "period": "period", "slash": "slash", "multiply": "KP_Multiply",
}

def keysym_name(n):
    return KEYSYMS.get(n) or (n.upper() if n.startswith("f") and n[1:].isdigit() else n)

def keysym_of(ch):
    cp = ord(ch)
    return cp if 0x20 <= cp <= 0x7e or 0xa0 <= cp <= 0xff else 0x01000000 | cp

# ---------- 后台模式（同 Windows 的 press、fill、pick） ----------
# 在前台窗口的树里找类型一样、位置对得上（每边差 6 像素以内）的控件（AT-SPI 没有可靠的"这一点上是什么"：坐标要经 COORD 换算）。
# 按钮、链接、菜单项、勾选框、下拉框做它的动作（click、press、activate……），空的输入框只给焦点；
# 列表项、标签页、单选框只在网页里（往上有 DOCUMENT_WEB）做，程序自己的窗口照旧真点击（同 Windows）
ITEMS = ("listitem", "treeitem", "dataitem", "tabitem", "radiobutton")

def node_role(a, st):
    r = a.get_role()
    if r == R.TEXT:
        return "document" if st.contains(S.MULTI_LINE) else "edit"
    return ROLES.get(r)

def find_node(test):
    win = front_accessible()
    if win is None or not COORD[3]:
        return None
    budget = {"nodes": 0, "until": time.monotonic() + 2}

    def walk(a, depth, web):
        if depth > 60 or budget["nodes"] > 4000 or time.monotonic() > budget["until"]:
            return None
        budget["nodes"] += 1
        try:
            st = a.get_state_set()
            if not st.contains(S.SHOWING):
                return None
            r = a.get_role()
            if test(a, st):
                return (a, st, web)
        except Exception:
            return None
        web = web or r == R.DOCUMENT_WEB
        for c in children(a):
            got = walk(c, depth + 1, web)
            if got:
                return got
        return None

    return walk(win, 0, False)

def empty_editable(a, st):
    try:
        return st.contains(S.EDITABLE) and (st.contains(S.ENABLED) or st.contains(S.SENSITIVE)) and a.get_role() != R.PASSWORD_TEXT and text_of(a, 1) == ""
    except Exception:
        return False

def do_named(a, prefer):
    try:
        names = [(Atspi.Action.get_action_name(a, k) or "").lower() for k in range(Atspi.Action.get_n_actions(a))]
    except Exception:
        return False
    for p in prefer:
        if p in names:
            try:
                return bool(Atspi.Action.do_action(a, names.index(p)))
            except Exception:
                return False
    return False

def ui_press(x, y, w, h, want, web):
    if own(active_pid()):
        return "OK -"

    def same(a, st):
        if node_role(a, st) != want:
            return False
        f = extents(a)
        return bool(f) and all(abs(p - q) <= 6 for p, q in zip(f, (x, y, w, h)))

    got = find_node(same)
    if not got:
        return "OK -"
    a, st, inweb = got
    if not st.contains(S.ENABLED) and not st.contains(S.SENSITIVE):
        return "OK -"
    if want in ITEMS and not (web or inweb):
        return "OK -"
    if want in ("edit", "document"):
        if not empty_editable(a, st):
            return "OK -"
        try:
            return "OK focus" if Atspi.Component.grab_focus(a) else "OK -"
        except Exception:
            return "OK -"
    prefer = {"checkbox": ("toggle", "click", "press", "activate"), "combobox": ("press", "click", "activate")}.get(want, ("click", "press", "activate", "jump"))
    if not do_named(a, prefer):
        return "OK -"
    return "OK " + {"checkbox": "toggle", "combobox": "expand"}.get(want, "select" if want in ITEMS else "invoke")

# 网页里的下拉框里名字对得上的一项直接选上（先找一样的，不分大小写，再找名字里含有它、只有一个的），同 Windows 的 Pick。
# 选项是下拉框下面的菜单项、列表项（Chrome 收起时也挂着），读不到时先做下拉框的动作展开；做选项的动作，不行再用父节点的 Selection 选它；
# 没选成、选完还展开着就再做一次下拉框的动作收起。程序自己的窗口照旧点开再点
OPTION_ROLES = (R.MENU_ITEM, R.LIST_ITEM, R.CHECK_MENU_ITEM, R.RADIO_MENU_ITEM)
TOGGLE = ("press", "click", "activate", "expand or contract")

def option_nodes(a, depth=0):
    if depth > 4:
        return []
    out = []
    for c in children(a):
        try:
            r = c.get_role()
        except Exception:
            continue
        out += [(c, a)] if r in OPTION_ROLES else option_nodes(c, depth + 1)
    return out

def ui_pick(x, y, w, h, want, web, option):
    if own(active_pid()):
        return "OK -"

    def same(a, st):
        if node_role(a, st) != want:
            return False
        f = extents(a)
        return bool(f) and all(abs(p - q) <= 6 for p, q in zip(f, (x, y, w, h)))

    got = find_node(same)
    if not got:
        return "OK -"
    a, st, inweb = got
    if not (web or inweb) or (not st.contains(S.ENABLED) and not st.contains(S.SENSITIVE)):
        return "OK -"
    items = option_nodes(a)
    opened = False
    if not items and do_named(a, TOGGLE):
        opened = True
        time.sleep(0.2)
        items = option_nodes(a)

    def expanded():
        try:
            return a.get_state_set().contains(S.EXPANDED)
        except Exception:
            return False

    want_name = option.strip().lower()
    best, parts = None, []
    for it in items:
        try:
            n = (it[0].get_name() or "").strip().lower()
        except Exception:
            continue
        if n == want_name:
            best = it
            break
        if n and want_name in n:
            parts.append(it)
    if best is None and len(parts) == 1:
        best = parts[0]
    done = False
    if best:
        node, parent = best
        done = do_named(node, ("click", "press", "activate", "select"))
        if not done:
            try:
                done = bool(Atspi.Selection.select_child(parent, node.get_index_in_parent()))
            except Exception:
                done = False
    if (opened and not done) or (done and expanded()):
        do_named(a, TOGGLE)
    if not done:
        return "OK -"
    try:
        name = best[0].get_name() or option
    except Exception:
        name = option
    return "OK " + b64(name)

def ui_fill(text):
    if "\n" in text or "\t" in text or own(active_pid()):
        return "OK 0"
    got = find_node(lambda a, st: st.contains(S.FOCUSED) and st.contains(S.EDITABLE))
    if not got or not empty_editable(got[0], got[1]):
        return "OK 0"
    try:
        return "OK 1" if Atspi.EditableText.set_text_contents(got[0], text) else "OK 0"
    except Exception:
        return "OK 0"

def run(line):
    new_command()
    a = line.split(" ")
    i = lambda k: int(a[k]) if k < len(a) and a[k] else 0
    if a[0] == "shot":
        return shot(i(1), i(2))
    if a[0] == "elements":
        return elements(i(1))
    if a[0] == "texts":
        return texts(i(1))
    if a[0] == "window":
        r = active_rect()
        return "OK %d %d %d %d" % (r[0], r[1], r[0] + r[2], r[1] + r[3]) if r else "OK"
    if a[0] == "settle":
        return settle(i(1), i(2), len(a) > 3 and a[3] in ("1", "2"), i(4), len(a) > 3 and a[3] == "2")
    if a[0] == "fg":
        return "OK %d" % active()
    if a[0] == "title":
        return "OK " + b64(title(), 512)
    if a[0] == "idle":
        return idle()
    # 交下一个任务时清掉双击 Esc 记下的停
    if a[0] == "resume":
        MON["esc_stop"] = False
        return "OK"
    # 急停：双击过 Esc，或者鼠标在它所在显示器的左上角（Wayland 上还有：用户在桌面的共享屏幕图标里停止了共享）
    stop = stop_reason()
    if stop:
        return stop
    # 后台模式：不动真键鼠，不等用户停手（上面查过急停）
    if a[0] == "press":
        return ui_press(i(1), i(2), i(3), i(4), a[5] if len(a) > 5 else "", len(a) > 6 and a[6] == "1")
    if a[0] == "fill":
        return ui_fill(base64.b64decode(a[1]).decode("utf-8").replace("\r", ""))
    if a[0] == "pick":
        return ui_pick(i(1), i(2), i(3), i(4), a[5], a[6] == "1", base64.b64decode(a[7]).decode("utf-8"))
    # 键鼠动作：用户正在用电脑时先等他停手（scrollto 不动鼠标，也等：同 Windows）
    if a[0] in ("click", "move", "drag", "scroll", "scrollto", "type", "key"):
        busy = wait_for_user()
        if busy:
            return busy
    if a[0] == "click":
        if own(owner_at(i(1), i(2))):
            return OWN_POINT
        move(i(1), i(2))
        time.sleep(0.03)
        if i(5) > 0:
            button(a[3], True)
            try:
                time.sleep(i(5) / 1000)
            finally:
                button(a[3], False)
            return "OK"
        for _ in range(max(1, i(4))):
            button(a[3], True)
            button(a[3], False)
        return "OK"
    if a[0] == "move":
        move(i(1), i(2))
        return "OK"
    if a[0] == "drag":
        x1, y1, x2, y2 = i(1), i(2), i(3), i(4)
        if own(owner_at(x1, y1)) or own(owner_at(x2, y2)):
            return OWN_POINT
        move(x1, y1)
        time.sleep(0.05)
        button(a[5], True)
        try:
            time.sleep(0.1)
            for k in range(1, 21):
                move(x1 + (x2 - x1) * k // 20, y1 + (y2 - y1) * k // 20)
                time.sleep(0.015)
            time.sleep(0.15)
        finally:
            button(a[5], False)
        return "OK"
    if a[0] == "scroll":
        move(i(1), i(2))
        time.sleep(0.03)
        wheel(i(3))
        return "OK"
    if a[0] == "scrollto":
        return scroll_to(i(1), i(2), a[3] == "bottom")
    if a[0] == "type":
        if own(active_pid()):
            return OWN_FOCUS
        return type_text(base64.b64decode(a[1]).decode("utf-8"))
    if a[0] == "key":
        if own(active_pid()) and not switches_away(a[1:]):
            return OWN_FOCUS
        key(a[1:])
        return "OK"
    return "ERR unknown command"

out("READY")
for line in sys.stdin:
    line = line.rstrip("\n")
    if not line:
        continue
    try:
        r = run(line)
    except Exception as e:
        r = "ERR " + (str(e) or type(e).__name__)
    out(r)
    # Wayland：用户停止了共享，会话没了；退出，下次用时重新开。鼠标放到角落的急停不用：会话还在，重开要好几秒，门户还可能再弹窗
    if r == "STOP" and VIA.startswith("pipewire") and closed:
        sys.exit(0)
`;

/**
 * GNOME Shell 扩展：在会话总线上的 org.gnome.Shell /org/jade/Computer 回答前台窗口（编号、进程、标题、框、含阴影的框）、
 * 一点上最上面的窗口的进程、鼠标在哪（Wayland 不告诉普通程序）。BODY 是 GNOME 45 起的 ES 模块和以前的写法共用的部分
 */
const GNOME_EXTENSION_BODY = String.raw`
const XML = '<node><interface name="org.jade.Computer"><method name="State"><arg type="i" direction="in"/><arg type="i" direction="in"/><arg type="s" direction="out"/></method></interface></node>';
function box(r) { return [r.x, r.y, r.width, r.height]; }
function state(x, y) {
  const w = global.display.focus_window;
  const ws = global.workspace_manager.get_active_workspace();
  const actors = global.get_window_actors();
  let at = 0;
  for (let i = actors.length - 1; i >= 0; i--) {
    const m = actors[i].get_meta_window();
    if (!m || m.minimized || !(m.is_on_all_workspaces() || m.get_workspace() === ws)) continue;
    const f = m.get_frame_rect();
    if (x >= f.x && x < f.x + f.width && y >= f.y && y < f.y + f.height) { at = m.get_pid(); break; }
  }
  const [px, py] = global.get_pointer();
  return JSON.stringify({ id: w ? String(w.get_id()) : "", pid: w ? w.get_pid() : 0, title: w ? w.get_title() || "" : "",
    frame: w ? box(w.get_frame_rect()) : null, buffer: w ? box(w.get_buffer_rect()) : null, at: at, pointer: [px, py] });
}
class Computer {
  enable() { this._o = Gio.DBusExportedObject.wrapJSObject(XML, { State: state }); this._o.export(Gio.DBus.session, "/org/jade/Computer"); }
  disable() { if (this._o) this._o.unexport(); this._o = null; }
}
`;

export const GNOME_EXTENSION_UUID = "computer@jade";

/** 这个 GNOME Shell 版本用的扩展文件（45 起是 ES 模块） */
export function gnomeExtension(major: number): Record<string, string> {
  const js =
    major >= 45
      ? `import Gio from "gi://Gio";\nimport { Extension } from "resource:///org/gnome/shell/extensions/extension.js";\n${GNOME_EXTENSION_BODY}\nexport default class JadeComputer extends Extension {\n  enable() { this._c = new Computer(); this._c.enable(); }\n  disable() { this._c.disable(); this._c = null; }\n}\n`
      : `const { Gio } = imports.gi;\n${GNOME_EXTENSION_BODY}\nfunction init() { return new Computer(); }\n`;
  const metadata = {
    uuid: GNOME_EXTENSION_UUID,
    name: "jade computer",
    description: "Tells jade's computer tool which window is in front, where it is and where the pointer is (Wayland does not tell other programs).",
    "shell-version": [String(major)],
  };
  return { "extension.js": js, "metadata.json": `${JSON.stringify(metadata, null, 2)}\n` };
}

// XDG_SESSION_TYPE 没有时（tmux、ssh、有的 IDE 开的 shell）有 WAYLAND_DISPLAY 就是 Wayland：DISPLAY 那时是 XWayland，XTest 只到得了 X 程序
const wayland = () => process.env.XDG_SESSION_TYPE === "wayland" || (!!process.env.WAYLAND_DISPLAY && process.env.XDG_SESSION_TYPE !== "x11");
const gnome = () => (process.env.XDG_CURRENT_DESKTOP ?? "").toUpperCase().split(":").includes("GNOME");

/**
 * GNOME 的 Wayland 会话：把扩展写进用户的扩展目录（内容变了才写），返回扩展目录；不是 GNOME 或问不到版本时 undefined。
 * 写进去不会自己启用：用户启用一次（新装的扩展要重新登录后 GNOME 才认得），见 linuxNotes
 */
export function installGnomeExtension(): string | undefined {
  if (!wayland() || !gnome()) return undefined;
  const major = Number(/(\d+)/.exec(spawnSync("gnome-shell", ["--version"], { encoding: "utf8" }).stdout ?? "")?.[1]);
  if (!major) return undefined;
  const dir = path.join(process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"), "gnome-shell", "extensions", GNOME_EXTENSION_UUID);
  try {
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(gnomeExtension(major))) {
      const file = path.join(dir, name);
      if (!existsSync(file) || readFileSync(file, "utf8") !== text) writeFileSync(file, text);
    }
  } catch {
    return undefined;
  }
  return dir;
}

/** /computer 里给 Linux 用户看的说明：GNOME 的 Wayland 会话里扩展没启用时怎么启用 */
export function linuxNotes(): string {
  if (!wayland() || !gnome()) return "";
  // LC_ALL：下面按英文认，中文等系统上它会翻译（"状态：活动"）
  const enabled = spawnSync("gnome-extensions", ["info", GNOME_EXTENSION_UUID], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).stdout ?? "";
  if (/State:\s*(ENABLED|ACTIVE)/i.test(enabled)) return "";
  return (
    `On GNOME (Wayland) the model can only click controls by position once jade's GNOME Shell extension is on; ` +
    `until then the pointer-in-the-corner emergency stop and the guard against clicks on jade's own window do not work (stop it with the screen-sharing Stop in the top bar): ` +
    `after jade has used the computer once (which installs it), log out and back in, then run: gnome-extensions enable ${GNOME_EXTENSION_UUID}\n`
  );
}

/** ownPid：从这个进程往上找 jade 自己的窗口（默认 jade 自己；冒烟测试拿一个窗口的进程来试） */
export function linuxDriver(ownPid = process.pid): Driver {
  const onWayland = wayland();
  return helperDriver({
    name: "Linux helper",
    // Wayland 的门户第一次要等用户在对话框里答应
    readyMs: onWayland ? 150_000 : 30_000,
    texts: true,
    window: true,
    idle: true,
    esc: true,
    uia: true,
    async start() {
      if (onWayland) installGnomeExtension();
      return spawn("python3", ["-u", "-c", onWayland ? WAYLAND_SOURCE : LINUX_SOURCE], {
        stdio: ["pipe", "pipe", "pipe"],
        // GDK 按物理像素算，和 XTest、AT-SPI 的屏幕坐标一致
        env: { ...process.env, GDK_SCALE: "1", GDK_DPI_SCALE: "1", NO_AT_BRIDGE: "1", JADE_COMPUTER_PID: String(ownPid) },
      });
    },
  });
}

/** 给测试：X11 和 Wayland 的 Python 源码（检查语法） */
export const LINUX_SOURCE = HEAD + X11 + COMMON;
export const WAYLAND_SOURCE = HEAD + WAYLAND + COMMON;
