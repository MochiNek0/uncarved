// Linux 上的截屏和键鼠：一个常驻的 Python 进程，协议见 driver.ts 的 helperDriver。只支持 X11：
// Wayland 不让普通程序截别的窗口、发键鼠（要走 xdg-desktop-portal，每次都弹窗问用户），在 Wayland 会话里启动时直接报错。
//
// 不用 pip 装东西，用桌面发行版自带的：截屏用 GDK（PyGObject，python3-gi、gir1.2-gtk-3.0），键鼠用 libXtst（ctypes），
// 控件用 AT-SPI（gir1.2-atspi-2.0）。GNOME、KDE 的桌面版一般都装好了；缺了的话启动时报出要装哪个包。
// 坐标是屏幕的物理像素（GDK_SCALE=1，否则 HiDPI 下 GDK 按逻辑像素算，和 XTest 对不上）。
//
// 不碰 jade 自己的窗口（终端、编辑器，见 Python 的 ancestry）：打进去的字会变成用户的消息。type 每个字之前看前台窗口还是不是开始时那个。
//
// 控件：读前台窗口所属进程（_NET_WM_PID）在 AT-SPI 里的窗口，role 换成 driver.ts 里 UI Automation 的叫法。
// GTK、Qt（开了辅助功能）的程序直接有；Chrome 要用 --force-renderer-accessibility 启动才有网页内容，Firefox 默认有。
//
// 只在单元测试里验证过解析和 Python 的语法，辅助进程本身没在真机上跑过（开发机是 Windows）。

import { spawn } from "node:child_process";
import { helperDriver, type Driver } from "./driver.ts";

const PYTHON = String.raw`
import base64, ctypes, ctypes.util, os, sys, time

def out(s):
    sys.stdout.write(s.replace("\n", " ") + "\n")
    sys.stdout.flush()

if os.environ.get("XDG_SESSION_TYPE") == "wayland" or not os.environ.get("DISPLAY"):
    out("ERR the computer tool needs an X11 session: Wayland does not let programs capture the screen or send input (log in with \"GNOME on Xorg\" or similar)")
    sys.exit(0)

try:
    import gi
    gi.require_version("Gdk", "3.0")
    gi.require_version("GdkPixbuf", "2.0")
    gi.require_version("Atspi", "2.0")
    from gi.repository import Gdk, GdkPixbuf, Atspi
except Exception as e:
    out("ERR missing Python packages (" + str(e) + "): install python3-gi, gir1.2-gtk-3.0 and gir1.2-atspi-2.0 (Debian/Ubuntu) or python3-gobject, gtk3 and at-spi2-core")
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

def own(win):
    p = prop(win, "_NET_WM_PID") if win else None
    return bool(p) and p[0] in OWN

# 前台是 jade 的窗口时只让切走：带 super 的组合由桌面处理，alt+tab、alt+esc 切窗口
def switches_away(names):
    if "meta" in names:
        return True
    return "alt" in names and len(names) > 1 and all(n in ("alt", "shift", "tab", "esc") for n in names)

OWN_FOCUS = "ERR the active window is the one jade runs in, so nothing was typed or pressed there: click the window you mean to type into (or switch to it with alt+tab) first"
OWN_POINT = "ERR that point is on the window jade runs in, so it was not clicked: the window you mean may be smaller than the screen or behind it"

def title():
    w = active()
    if not w:
        return ""
    v = prop(w, "_NET_WM_NAME", atom("UTF8_STRING")) or prop(w, "WM_NAME")
    return v.decode("utf-8", "replace") if v else ""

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

def b64(s, n=200):
    return base64.b64encode((s or "")[:n].encode("utf-8")).decode()

# 截前台窗口所在的显示器。回复 "OK 宽 高 缩小后的宽 高 左 上 base64"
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
    return "OK %d %d %d %d %d %d %s" % (w, h, sw, sh, m[0], m[1], base64.b64encode(data).decode())

# ---------- 等界面停下来 ----------
FP_W, FP_H = 96, 54
def fingerprint():
    v = desktop()
    r = rect(active()) or active_monitor()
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

def settle(lo, hi, change, avoid):
    t0 = time.monotonic()
    first = fingerprint()
    prev, changed, stable = first, False, 0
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

def children(a):
    try:
        return [c for c in (a.get_child_at_index(i) for i in range(min(a.get_child_count(), 500))) if c is not None]
    except Exception:
        return []

def extents(a):
    try:
        e = a.get_extents(Atspi.CoordType.SCREEN)
        return (e.x, e.y, e.width, e.height)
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

def front_accessible():
    w = active()
    if not w:
        return None
    p = prop(w, "_NET_WM_PID")
    return window_of(p[0], title()) if p else None

# 每个控件一段：role|x|y|w|h|flags|名字|内容|滚动（同 Windows）
def elements(limit):
    win = front_accessible()
    if win is None:
        return "OK"
    wr = extents(win) or rect(active())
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
    wr = extents(win) or rect(active())
    if not wr:
        return "OK"
    mon = monitor_at(wr[0] + wr[2] // 2, wr[1] + wr[3] // 2)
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
                if inside(mon, cx, cy):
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
    while a is not None:
        try:
            c = Atspi.Component.get_accessible_at_point(a, x, y, Atspi.CoordType.SCREEN)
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

# ---------- 键鼠 ----------
def flush():
    x11.XFlush(dpy)

def move(x, y):
    xtst.XTestFakeMotionEvent(dpy, -1, x, y, 0)
    flush()

BUTTONS = {"left": 1, "middle": 2, "right": 3}

def button(b, down):
    xtst.XTestFakeButtonEvent(dpy, b, 1 if down else 0, 0)
    flush()

KEYSYMS = {
    "ctrl": "Control_L", "shift": "Shift_L", "alt": "Alt_L", "meta": "Super_L", "enter": "Return", "tab": "Tab", "esc": "Escape",
    "backspace": "BackSpace", "delete": "Delete", "space": "space", "up": "Up", "down": "Down", "left": "Left", "right": "Right",
    "home": "Home", "end": "End", "pageup": "Prior", "pagedown": "Next", "insert": "Insert", "plus": "equal", "minus": "minus",
    "comma": "comma", "period": "period", "slash": "slash", "multiply": "KP_Multiply",
}

def keycode_of_name(n):
    name = KEYSYMS.get(n) or (n.upper() if n.startswith("f") and n[1:].isdigit() else n)
    ks = x11.XStringToKeysym(name.encode())
    kc = x11.XKeysymToKeycode(dpy, ks) if ks else 0
    if not kc:
        raise Exception("unknown key: " + n)
    return kc

def press(kc, down):
    xtst.XTestFakeKeyEvent(dpy, kc, 1 if down else 0, 0)
    flush()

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

def keysym_of(ch):
    cp = ord(ch)
    return cp if 0x20 <= cp <= 0x7e or 0xa0 <= cp <= 0xff else 0x01000000 | cp

def type_text(text):
    if keymap is None:
        load_keymap()
    shift = x11.XKeysymToKeycode(dpy, x11.XStringToKeysym(b"Shift_L"))
    scratch = keymap["free"][-1] if keymap["free"] else 0
    used = False
    # 键盘输入进的是当时的前台窗口：每个字之前看前台还是开始时那个，换了就停（别的窗口弹出来、点击点到了后面的窗口）
    fg = active()
    text = text.replace("\r", "")
    try:
        for k, ch in enumerate(text):
            if active() != fg:
                return "ERR the active window changed after %d of %d characters, so the rest was not typed: look at the screen, click the field again and type what is missing" % (k, len(text))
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

def run(line):
    a = line.split(" ")
    i = lambda k: int(a[k]) if k < len(a) and a[k] else 0
    if a[0] == "shot":
        return shot(i(1), i(2))
    if a[0] == "elements":
        return elements(i(1))
    if a[0] == "texts":
        return texts(i(1))
    if a[0] == "window":
        r = visible(active()) if active() else None
        return "OK %d %d %d %d" % (r[0], r[1], r[0] + r[2], r[1] + r[3]) if r else "OK"
    if a[0] == "settle":
        return settle(i(1), i(2), len(a) > 3 and a[3] == "1", i(4))
    if a[0] == "fg":
        return "OK %d" % active()
    if a[0] == "title":
        return "OK " + b64(title(), 512)
    # 急停：鼠标在它所在显示器的左上角
    px, py = pointer()
    m = monitor_at(px, py)
    if px <= m[0] + 2 and py <= m[1] + 2:
        return "STOP"
    if a[0] == "click":
        if own(window_at(i(1), i(2))):
            return OWN_POINT
        b = BUTTONS.get(a[3], 1)
        move(i(1), i(2))
        time.sleep(0.03)
        if i(5) > 0:
            button(b, True)
            try:
                time.sleep(i(5) / 1000)
            finally:
                button(b, False)
            return "OK"
        for _ in range(max(1, i(4))):
            button(b, True)
            button(b, False)
        return "OK"
    if a[0] == "move":
        move(i(1), i(2))
        return "OK"
    if a[0] == "drag":
        x1, y1, x2, y2, b = i(1), i(2), i(3), i(4), BUTTONS.get(a[5], 1)
        if own(window_at(x1, y1)) or own(window_at(x2, y2)):
            return OWN_POINT
        move(x1, y1)
        time.sleep(0.05)
        button(b, True)
        try:
            time.sleep(0.1)
            for k in range(1, 21):
                move(x1 + (x2 - x1) * k // 20, y1 + (y2 - y1) * k // 20)
                time.sleep(0.015)
            time.sleep(0.15)
        finally:
            button(b, False)
        return "OK"
    if a[0] == "scroll":
        move(i(1), i(2))
        time.sleep(0.03)
        n = i(3)
        for _ in range(abs(n)):
            button(5 if n > 0 else 4, True)
            button(5 if n > 0 else 4, False)
        return "OK"
    if a[0] == "scrollto":
        return scroll_to(i(1), i(2), a[3] == "bottom")
    if a[0] == "type":
        if own(active()):
            return OWN_FOCUS
        return type_text(base64.b64decode(a[1]).decode("utf-8"))
    if a[0] == "key":
        if own(active()) and not switches_away(a[1:]):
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
`;

/** ownPid：从这个进程往上找 jade 自己的窗口（默认 jade 自己；冒烟测试拿一个窗口的进程来试） */
export function linuxDriver(ownPid = process.pid): Driver {
  return helperDriver({
    name: "Linux helper",
    readyMs: 30_000,
    texts: true,
    window: true,
    async start() {
      return spawn("python3", ["-u", "-c", PYTHON], {
        stdio: ["pipe", "pipe", "pipe"],
        // GDK 按物理像素算，和 XTest、AT-SPI 的屏幕坐标一致
        env: { ...process.env, GDK_SCALE: "1", GDK_DPI_SCALE: "1", NO_AT_BRIDGE: "1", JADE_COMPUTER_PID: String(ownPid) },
      });
    },
  });
}

/** 给测试：Python 源码（检查语法） */
export const LINUX_SOURCE = PYTHON;
