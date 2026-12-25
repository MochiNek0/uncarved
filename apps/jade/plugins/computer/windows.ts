// Windows 上的截屏和键鼠：一个常驻的 PowerShell 进程，用 Add-Type 编译一段 C#，协议见 driver.ts 的 helperDriver。
// 不需要装任何东西。
//
// DPI：进程先声明 per-monitor DPI aware，截屏和 SetCursorPos 都按物理像素算；不声明的话在缩放 125%/150% 的屏幕上
// 截到的图和点击的位置对不上。多显示器时截前台窗口所在的那块（C# 的 ActiveMonitor），坐标按整个虚拟桌面算。
//
// 急停：每个键鼠动作之前看鼠标是不是在（它所在显示器的）左上角，是的话不执行，回 STOP（用户把鼠标甩到角上就能让它停）。
// 用户双击了 Esc（低级键盘钩子认，见 driver.ts 的 ESC_TWICE_MS）也停，回 STOP esc，一直停到 resume。
//
// 等用户停手（C# 的 WaitForUser）：键鼠动作之前，用户最近 0.5 s 里动过鼠标或键盘就等，最多 5 s，还在动就不做这一步，
// 回 ERR 说明。用户的输入由一个低级键鼠钩子（WH_KEYBOARD_LL、WH_MOUSE_LL，单独的线程）记下，程序注入的（jade 自己的
// SendInput 也是）不算。借鉴 deepseek-harness 的 USER_ACTIVE（2026-12-15）：以前只有急停，用户正在用电脑时 jade 照样点、照样打字。
// 钩子没装上或被 Windows 摘掉（回调超时）时退回 GetLastInputInfo，去掉 jade 自己刚注入的。scrollto 和 reveal 退回滚轮时也等；
// type 途中每个字、每行之前再看，用户动了就停下说明（不然他打的字混进来，回车把半句话发出去）。
//
// 不碰 jade 自己的窗口（终端、编辑器，见 C# 的 FindOwn）：打进去的字会变成用户的消息。type 每个字之前看前台窗口还是不是开始时那个。
//
// 打字：只有 ASCII 时一个字一个 KEYEVENTF_UNICODE；有别的字（中文）时经剪贴板粘贴，粘完换回用户原来的剪贴板。
// 微信 4.x 开着中文输入法时，全角标点后面那个字会被换成又一个那个标点（"出来，临近" 成了 "出来，，近"），慢打也一样，粘贴不会。
//
// 元素：用 UI Automation 读前台窗口里能操作的控件（按钮、输入框、勾选框……）的名字、状态和位置，模型可以按编号点，
// 不用从截图里估坐标。Chrome 和 Edge 的网页内容也在里面；它们第一次被问时才打开网页的无障碍树，所以每个窗口第一次读两遍。

import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ESC_TWICE_MS, helperDriver, HOLD_MS, HOLD_QUIET_MS, USER_BUSY, USER_QUIET_MS, USER_TYPED, USER_WAIT_MS, type Driver } from "./driver.ts";

/** 辅助进程的 C#：导出给测试 */
export const CSHARP = String.raw`
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Collections.Generic;
using System.Windows.Automation;

public static class JadeComputer {
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int max);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(POINT p, uint flags);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFO info);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode)] static extern bool Process32First(IntPtr s, ref PROCESSENTRY32 e);
  [DllImport("kernel32.dll", EntryPoint = "Process32NextW", CharSet = CharSet.Unicode)] static extern bool Process32Next(IntPtr s, ref PROCESSENTRY32 e);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool FreeConsole();
  [DllImport("kernel32.dll")] static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowEx(uint ex, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
  [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
  [DllImport("user32.dll")] static extern bool CloseClipboard();
  [DllImport("user32.dll")] static extern bool EmptyClipboard();
  [DllImport("user32.dll")] static extern uint EnumClipboardFormats(uint f);
  [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint f);
  [DllImport("user32.dll")] static extern IntPtr SetClipboardData(uint f, IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalAlloc(uint flags, UIntPtr size);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr h);
  [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr h);
  delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr p);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern bool GetLayeredWindowAttributes(IntPtr h, out uint key, out byte alpha, out uint flags);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int max);
  [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] static extern int DwmGetCloaked(IntPtr h, int attr, out int v, int size);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

  struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct GUITHREADINFO {
    public int cbSize; public uint flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT rcCaret;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct PROCESSENTRY32 {
    public uint dwSize, cntUsage, th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID, cntThreads, th32ParentProcessID;
    public int pcPriClassBase; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
  }
  [StructLayout(LayoutKind.Sequential)] struct MONITORINFO { public int cbSize; public RECT rcMonitor, rcWork; public uint dwFlags; }

  // 多显示器：截图、控件列表都按前台窗口所在的显示器（没有前台窗口时是主屏）。坐标仍是整个虚拟桌面的物理像素，
  // 主屏左边、上边的显示器是负数
  static RECT MonitorRect(IntPtr m) {
    var info = new MONITORINFO { cbSize = Marshal.SizeOf(typeof(MONITORINFO)) };
    if (m == IntPtr.Zero || !GetMonitorInfo(m, ref info)) {
      info.rcMonitor.Left = 0; info.rcMonitor.Top = 0; info.rcMonitor.Right = GetSystemMetrics(0); info.rcMonitor.Bottom = GetSystemMetrics(1);
    }
    return info.rcMonitor;
  }
  static RECT ActiveMonitor() { return MonitorRect(MonitorFromWindow(GetForegroundWindow(), 1)); }
  // 虚拟桌面（所有显示器合起来）
  static RECT Desktop() {
    RECT r; r.Left = GetSystemMetrics(76); r.Top = GetSystemMetrics(77);
    r.Right = r.Left + GetSystemMetrics(78); r.Bottom = r.Top + GetSystemMetrics(79);
    if (r.Right <= r.Left || r.Bottom <= r.Top) { r.Left = 0; r.Top = 0; r.Right = GetSystemMetrics(0); r.Bottom = GetSystemMetrics(1); }
    return r;
  }

  struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }

  public static void Init(uint jade) {
    FindOwn(jade);
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (EntryPointNotFoundException) {}
    SetProcessDPIAware();
  }

  // jade 自己的窗口：jade 和它的上级进程（shell、终端、编辑器）的窗口，到 explorer 为止（任务栏、桌面是它的），
  // 再加上它们开的 conhost（老式控制台的窗口归它）。打进这些窗口的字会变成 jade 收到的用户消息，回车就发出去，
  // 所以 type、key 在它们在前台时不做，click、drag 不落在它们上面（右键点控制台是粘贴）
  static readonly HashSet<uint> own = new HashSet<uint>();
  // 往上找到这些就停：它们是系统的（服务宿主、会话），不是开 jade 的程序。从开始菜单开的 Windows Terminal 上级是 svchost
  static readonly HashSet<string> systemProcs = new HashSet<string> { "explorer.exe", "svchost.exe", "services.exe", "wininit.exe", "winlogon.exe", "sihost.exe", "runtimebroker.exe", "smss.exe", "system" };
  // jade 所在控制台显示在的窗口：Windows Terminal 接管控制台时（默认终端设成 Windows Terminal，从开始菜单、Win+R 开的 cmd）
  // 它不是 jade 的上级进程，按进程找不到，只能问控制台
  static IntPtr ownConsole;
  static void FindOwn(uint jade) {
    try {
      FreeConsole();
      if (AttachConsole(jade)) {
        IntPtr c = GetConsoleWindow();
        // 伪控制台窗口的所有者是 Windows Terminal 的窗口；老式控制台就是 conhost 的窗口自己
        if (c != IntPtr.Zero) ownConsole = GetAncestor(c, 3);
        FreeConsole();
      }
    } catch (EntryPointNotFoundException) {}
    var parent = new Dictionary<uint, uint>();
    var name = new Dictionary<uint, string>();
    IntPtr snap = CreateToolhelp32Snapshot(2, 0);
    if (snap == new IntPtr(-1)) return;
    try {
      var e = new PROCESSENTRY32 { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32)) };
      for (bool ok = Process32First(snap, ref e); ok; ok = Process32Next(snap, ref e)) {
        parent[e.th32ProcessID] = e.th32ParentProcessID;
        name[e.th32ProcessID] = e.szExeFile.ToLowerInvariant();
      }
    } finally { CloseHandle(snap); }
    for (uint p = jade; p != 0 && name.ContainsKey(p) && !systemProcs.Contains(name[p]) && own.Add(p); p = parent[p]) {}
    foreach (var kv in name)
      if ((kv.Value == "conhost.exe" || kv.Value == "openconsole.exe") && own.Contains(parent[kv.Key])) own.Add(kv.Key);
  }
  static uint PidOf(IntPtr h) { uint pid; GetWindowThreadProcessId(h, out pid); return pid; }
  static IntPtr RootAt(int x, int y) { return GetAncestor(WindowFromPoint(new POINT { X = x, Y = y }), 2); }
  static bool Own(IntPtr h) {
    if (h == IntPtr.Zero) return false;
    IntPtr root = GetAncestor(h, 2);
    return own.Contains(PidOf(root)) || (ownConsole != IntPtr.Zero && (root == ownConsole || GetAncestor(h, 3) == ownConsole));
  }

  // 剪贴板：拿着它的窗口（只收消息的隐藏窗口；没有窗口时 SetClipboardData 会失败），别的程序正占着时等一会儿
  static IntPtr clipOwner;
  static bool OpenClip() {
    if (clipOwner == IntPtr.Zero) clipOwner = CreateWindowEx(0, "STATIC", "jade", 0, 0, 0, 0, 0, new IntPtr(-3), IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    for (int i = 0; i < 20; i++) { if (OpenClipboard(clipOwner)) return true; Thread.Sleep(25); }
    return false;
  }
  static IntPtr ToGlobal(byte[] b) {
    IntPtr h = GlobalAlloc(2, (UIntPtr)b.Length);
    IntPtr p = GlobalLock(h);
    Marshal.Copy(b, 0, p, b.Length);
    GlobalUnlock(h);
    return h;
  }
  static void SetClip(uint f, byte[] b) { IntPtr h = ToGlobal(b); if (SetClipboardData(f, h) == IntPtr.Zero) GlobalFree(h); }
  // 剪贴板里内存块形式的内容（文字、CF_DIB 的图、文件列表……）。位图句柄、图元文件这些 GDI 对象读不出字节，不留（图有 CF_DIB 带回来）
  static List<KeyValuePair<uint, byte[]>> SaveClip() {
    var saved = new List<KeyValuePair<uint, byte[]>>();
    for (uint f = EnumClipboardFormats(0); f != 0; f = EnumClipboardFormats(f)) {
      if (f == 2 || f == 3 || f == 9 || f == 14 || (f >= 0x80 && f <= 0x8E) || (f >= 0x300 && f <= 0x3FF)) continue;
      IntPtr h = GetClipboardData(f);
      if (h == IntPtr.Zero) continue;
      int n = (int)GlobalSize(h);
      IntPtr p = n > 0 ? GlobalLock(h) : IntPtr.Zero;
      if (p == IntPtr.Zero) continue;
      var b = new byte[n];
      Marshal.Copy(p, b, 0, n);
      GlobalUnlock(h);
      saved.Add(new KeyValuePair<uint, byte[]>(f, b));
    }
    return saved;
  }
  // 经剪贴板把 text 粘进 fg（前台换了就不粘），再放回原来的剪贴板
  static string Paste(string text, IntPtr fg) {
    if (!OpenClip()) return "ERR the clipboard is held by another program, so nothing was typed: try again";
    List<KeyValuePair<uint, byte[]>> saved;
    try {
      saved = SaveClip();
      EmptyClipboard();
      SetClip(13, Encoding.Unicode.GetBytes(text.Replace("\n", "\r\n") + "\0"));
    } finally { CloseClipboard(); }
    bool same = GetForegroundWindow() == fg;
    if (same) {
      Send(Key(0x11, 0, 0), Key(0x56, 0, 0), Key(0x56, 0, 2), Key(0x11, 0, 2));
      // 程序收到 ctrl+v 以后才去读剪贴板，有的（Electron、远程桌面）还要过一会儿：等它读完再换回去
      Thread.Sleep(1000);
    }
    // 别的程序（刚粘贴的那个）正占着剪贴板时多等几次，不然用户原来的剪贴板就丢了
    for (int tries = 0; tries < 5; tries++) {
      if (!OpenClip()) continue;
      try {
        EmptyClipboard();
        foreach (var kv in saved) SetClip(kv.Key, kv.Value);
      } finally { CloseClipboard(); }
      break;
    }
    return same ? "OK" : "ERR the active window changed before typing, so nothing was typed: look at the screen, click the field again and type it";
  }
  // 前台是 jade 的窗口时只让切走：带 win 键的组合由系统处理（开始菜单、win+r），alt+tab、alt+esc 切窗口
  static ushort[] Vks(string[] a) {
    var vks = new ushort[a.Length - 1];
    for (int k = 1; k < a.Length; k++) vks[k - 1] = ushort.Parse(a[k]);
    return vks;
  }
  // 带上扫描码：有的游戏（DirectInput、按扫描码读键盘的）只认扫描码，只有虚拟键码时收不到
  static INPUT KeyEvent(ushort vk, bool up) {
    return Key(vk, (ushort)MapVirtualKey(vk, 0), (Extended(vk) ? 1u : 0u) | (up ? 2u : 0u));
  }
  static bool SwitchesAway(ushort[] vks) {
    if (Array.IndexOf(vks, (ushort)0x5B) >= 0) return true;
    foreach (var vk in vks) if (vk != 0x12 && vk != 0x10 && vk != 0x09 && vk != 0x1B) return false;
    return Array.IndexOf(vks, (ushort)0x12) >= 0 && vks.Length > 1;
  }
  const string OWN_FOCUS = "ERR the active window is the one jade runs in, so nothing was typed or pressed there: click the window you mean to type into (or switch to it with alt+tab) first";
  const string OWN_POINT = "ERR that point is on the window jade runs in, so it was not clicked: the window you mean may be smaller than the screen or behind it";

  static INPUT Mouse(uint flags, uint data) {
    var i = new INPUT { type = 0 };
    i.u.mi.dwFlags = flags; i.u.mi.mouseData = data;
    return i;
  }
  static INPUT Key(ushort vk, ushort scan, uint flags) {
    var i = new INPUT { type = 1 };
    i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags;
    return i;
  }
  static void Send(params INPUT[] inputs) {
    try {
      if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))) != inputs.Length)
        throw new Exception("SendInput was blocked (error " + Marshal.GetLastWin32Error() + "); a window running as administrator may have focus");
    } finally { Interlocked.Exchange(ref lastInjected, userClock.ElapsedMilliseconds); }
  }
  static uint Down(string button) {
    return button == "right" ? 0x8u : button == "middle" ? 0x20u : 0x2u;
  }
  // 用 SendInput 的绝对移动，不只是 SetCursorPos：程序收到的是一次真的鼠标移动（悬停菜单、拖动都靠它）。
  // 绝对坐标是整个虚拟桌面上 0–65535 的比例（MOUSEEVENTF_VIRTUALDESK），别的显示器上也对
  static void MoveTo(int x, int y) {
    var v = Desktop();
    int w = v.Right - v.Left, h = v.Bottom - v.Top;
    var i = Mouse(0xC001, 0);
    i.u.mi.dx = (int)Math.Round((x - v.Left) * 65535.0 / Math.Max(1, w - 1));
    i.u.mi.dy = (int)Math.Round((y - v.Top) * 65535.0 / Math.Max(1, h - 1));
    Send(i);
  }
  // 拖动分这么多步移过去：网页的 HTML5 拖放要先看到按住后移动了几个像素才开始拖，放下前还要在目标上收到移动
  const int DRAG_STEPS = 20;
  static bool Extended(int vk) {
    return (vk >= 0x21 && vk <= 0x2E) || vk == 0x5B || vk == 0x5C;
  }

  static ImageCodecInfo jpeg;
  // 截前台窗口所在的显示器。回复 "OK 宽 高 缩小后的宽 高 左 上 base64"，左、上是这块显示器在虚拟桌面里的位置
  // mx、my（虚拟桌面的物理像素）给了时在缩小后的图上画一个红圈（外面一圈白边，深色、浅色的底上都看得见），圈里空着，不挡住点到的东西
  static string Shot(int maxSide, int quality, int mx = int.MinValue, int my = int.MinValue) {
    var m = ActiveMonitor();
    int w = m.Right - m.Left, h = m.Bottom - m.Top;
    using (var full = new Bitmap(w, h, PixelFormat.Format24bppRgb)) {
      using (var g = Graphics.FromImage(full)) g.CopyFromScreen(m.Left, m.Top, 0, 0, new Size(w, h));
      double s = Math.Min(1.0, (double)maxSide / Math.Max(w, h));
      int sw = Math.Max(1, (int)Math.Round(w * s)), sh = Math.Max(1, (int)Math.Round(h * s));
      using (var small = new Bitmap(sw, sh, PixelFormat.Format24bppRgb)) {
        using (var g = Graphics.FromImage(small)) {
          g.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g.DrawImage(full, 0, 0, sw, sh);
          if (mx != int.MinValue && mx >= m.Left && mx < m.Right && my >= m.Top && my < m.Bottom) {
            float cx = (float)((mx - m.Left) * s), cy = (float)((my - m.Top) * s), r = 11f;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using (var white = new Pen(Color.White, 4f))
            using (var red = new Pen(Color.FromArgb(255, 0, 48), 2f)) {
              foreach (var pen in new[] { white, red }) {
                g.DrawEllipse(pen, cx - r, cy - r, 2 * r, 2 * r);
                g.DrawLine(pen, cx - r - 6, cy, cx - r - 1, cy); g.DrawLine(pen, cx + r + 1, cy, cx + r + 6, cy);
                g.DrawLine(pen, cx, cy - r - 6, cx, cy - r - 1); g.DrawLine(pen, cx, cy + r + 1, cx, cy + r + 6);
              }
            }
          }
        }
        // 留一份给 labels：读完控件以后在同一张图上画编号，不用再截一次（再截时画面可能已经变了）
        if (lastShot != null) lastShot.Dispose();
        lastShot = (Bitmap)small.Clone();
        lastScale = s; lastLeft = m.Left; lastTop = m.Top;
        return "OK " + w + " " + h + " " + sw + " " + sh + " " + m.Left + " " + m.Top + " " + Encode(small, quality);
      }
    }
  }

  static Bitmap lastShot;
  static double lastScale;
  static int lastLeft, lastTop;

  static string Encode(Bitmap b, int quality) {
    using (var ms = new MemoryStream()) {
      if (quality <= 0) b.Save(ms, ImageFormat.Png);
      else {
        if (jpeg == null) foreach (var c in ImageCodecInfo.GetImageEncoders()) if (c.FormatID == ImageFormat.Jpeg.Guid) jpeg = c;
        var ps = new EncoderParameters(1);
        ps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
        b.Save(ms, jpeg, ps);
      }
      return Convert.ToBase64String(ms.ToArray());
    }
  }

  // 控件编号画在图上（Set-of-Mark）：模型看着图挑框，不用把列表里的坐标和图上的东西对起来（点 [12] "资讯" 点到了旁边的表情按钮，2026-12-05）。
  // spec："x,y,w,h,编号;..."，虚拟桌面的物理像素；图上的位置 = (物理 - o) * k。每个框描一圈细边，编号写在左上角外面的小牌子上，
  // 放不下、和已经放的牌子叠在一起时换个角。占了图四分之一以上的大框（网页、文档区）只写编号不描边，免得满图都是线
  static readonly Color[] TAG = { Color.FromArgb(214, 0, 108), Color.FromArgb(0, 96, 214), Color.FromArgb(0, 138, 62), Color.FromArgb(196, 84, 0) };
  static void DrawLabels(Graphics g, string spec, double k, double ox, double oy, int iw, int ih) {
    if (string.IsNullOrEmpty(spec)) return;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
    var placed = new List<RectangleF>();
    using (var font = new Font("Arial", 11f, FontStyle.Bold, GraphicsUnit.Pixel)) {
      foreach (var part in spec.Split(';')) {
        var n = part.Split(',');
        if (n.Length < 5) continue;
        float x = (float)((int.Parse(n[0]) - ox) * k), y = (float)((int.Parse(n[1]) - oy) * k);
        float w = (float)(int.Parse(n[2]) * k), h = (float)(int.Parse(n[3]) * k);
        if (x + w < 0 || y + h < 0 || x >= iw || y >= ih) continue;
        int num = int.Parse(n[4]);
        var color = TAG[num % TAG.Length];
        if (w * h < 0.25 * iw * ih)
          using (var pen = new Pen(Color.FromArgb(200, color), 1.5f)) g.DrawRectangle(pen, x, y, Math.Max(1f, w), Math.Max(1f, h));
        var text = num.ToString();
        var size = g.MeasureString(text, font, PointF.Empty, StringFormat.GenericTypographic);
        float tw = size.Width + 4, th = size.Height + 2;
        var spots = new[] { new PointF(x, y - th), new PointF(x, y), new PointF(x + w - tw, y - th), new PointF(x, y + h), new PointF(x - tw, y) };
        RectangleF tag = RectangleF.Empty;
        foreach (var p in spots) {
          var r = new RectangleF(Math.Max(0, Math.Min(iw - tw, p.X)), Math.Max(0, Math.Min(ih - th, p.Y)), tw, th);
          bool clash = false;
          foreach (var q in placed) if (q.IntersectsWith(r)) { clash = true; break; }
          if (tag == RectangleF.Empty) tag = r;
          if (!clash) { tag = r; break; }
        }
        placed.Add(tag);
        using (var bg = new SolidBrush(color)) g.FillRectangle(bg, tag);
        g.DrawString(text, font, Brushes.White, tag.X + 2, tag.Y + 1, StringFormat.GenericTypographic);
      }
    }
  }

  // 上一次 shot 的图上画编号。回复 "OK base64"
  static string Labels(int quality, string spec) {
    if (lastShot == null) return "ERR no screenshot to label";
    using (var b = (Bitmap)lastShot.Clone()) {
      using (var g = Graphics.FromImage(b)) DrawLabels(g, spec, lastScale, lastLeft, lastTop, b.Width, b.Height);
      return "OK " + Encode(b, quality);
    }
  }

  // 放大看一块（现截的）：x y w h 是物理像素，放大到长边 outMax（最多 ZOOM_MAX 倍）。网格线和边上的数字是截图坐标
  // （截图坐标 = (物理 - o) * k），模型读出来就能按 x、y 点；spec 是要画的控件编号（同 DrawLabels）。回复 "OK 宽 高 倍数 base64"
  const double ZOOM_MAX = 4.0;
  static string Zoom(int x, int y, int w, int h, int outMax, int quality, double k, double ox, double oy, string spec) {
    double z = Math.Min(ZOOM_MAX, (double)outMax / Math.Max(w, h));
    int zw = Math.Max(1, (int)Math.Round(w * z)), zh = Math.Max(1, (int)Math.Round(h * z));
    using (var full = new Bitmap(w, h, PixelFormat.Format24bppRgb))
    using (var big = new Bitmap(zw, zh, PixelFormat.Format24bppRgb)) {
      using (var g = Graphics.FromImage(full)) g.CopyFromScreen(x, y, 0, 0, new Size(w, h));
      using (var g = Graphics.FromImage(big)) {
        g.InterpolationMode = z >= 1 ? InterpolationMode.NearestNeighbor : InterpolationMode.HighQualityBicubic;
        g.PixelOffsetMode = PixelOffsetMode.Half;
        g.DrawImage(full, 0, 0, zw, zh);
        g.PixelOffsetMode = PixelOffsetMode.Default;
        // 物理 p 在放大图上的位置：(p - x) * z；截图坐标 v 的物理位置：v / k + o
        double sx1 = (x - ox) * k, sx2 = (x + w - ox) * k, sy1 = (y - oy) * k, sy2 = (y + h - oy) * k;
        double span = Math.Max(sx2 - sx1, sy2 - sy1);
        int step = 200;
        foreach (int c in new[] { 1, 2, 5, 10, 20, 25, 50, 100, 200 }) if (span / c <= 10) { step = c; break; }
        g.SmoothingMode = SmoothingMode.None;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
        using (var line = new Pen(Color.FromArgb(120, 255, 0, 64), 1f))
        using (var font = new Font("Arial", 11f, FontStyle.Bold, GraphicsUnit.Pixel))
        using (var bg = new SolidBrush(Color.FromArgb(230, 255, 255, 255)))
        using (var ink = new SolidBrush(Color.FromArgb(255, 200, 0, 50))) {
          for (int v = (int)Math.Ceiling(sx1 / step) * step; v < sx2; v += step) {
            float px = (float)((v / k + ox - x) * z);
            g.DrawLine(line, px, 0, px, zh);
            var t = v.ToString(); var sz = g.MeasureString(t, font);
            g.FillRectangle(bg, px + 1, 0, sz.Width, sz.Height); g.DrawString(t, font, ink, px + 1, 0);
          }
          for (int v = (int)Math.Ceiling(sy1 / step) * step; v < sy2; v += step) {
            float py = (float)((v / k + oy - y) * z);
            g.DrawLine(line, 0, py, zw, py);
            var t = v.ToString(); var sz = g.MeasureString(t, font);
            g.FillRectangle(bg, 0, py + 1, sz.Width, sz.Height); g.DrawString(t, font, ink, 0, py + 1);
          }
        }
        DrawLabels(g, spec, z, x, y, zw, zh);
      }
      return "OK " + zw + " " + zh + " " + z.ToString("0.##", System.Globalization.CultureInfo.InvariantCulture) + " " + Encode(big, quality);
    }
  }

  // 看一段（watch）：每隔 interval 毫秒现截一次这一块（x y w h，物理像素），一共 n 张，按截的顺序从左到右、从上到下拼成一张故事板，
  // 每格左上角写着第几张和离开始几秒。行列数挑让每格最大的那种（竖屏视频排成一行多列，横屏的排成几行），整张的长边不超过 outMax。
  // 时间按真正截下来的那一刻算（截一张要几十毫秒，晚了就晚了，不补）。
  // wav 不是 "-" 时（URL 编码的路径），同时录声音，存成 16 kHz 单声道的 wav（见 Loopback），时间零点和第一张图相同。
  // who 是 "fg" 时只录前台窗口那个程序（连同它的子进程）的声音，"all" 时录整台电脑的。
  // 回复 "OK 宽 高 列 行 毫秒,毫秒,... 声音 base64"；声音是 "-"（没录）、"秒数,峰值,录的是谁"（峰值 0..1，谁是 "all" 或
  // "p:进程号:程序名"，程序名 URL 编码；按程序录不了退回录整台电脑时是 "all:原因"）或 "!原因"（URL 编码）
  static string Frames(int x, int y, int w, int h, int n, int interval, int outMax, int quality, string wav, string who) {
    if (w < 8 || h < 8 || n < 1) return "ERR nothing to watch";
    Loopback sound = null;
    if (wav != null && wav != "-") {
      uint pid = who == "all" ? 0 : PidOf(GetForegroundWindow());
      sound = new Loopback(pid == (uint)System.Diagnostics.Process.GetCurrentProcess().Id ? 0 : pid);
      sound.Start();
    }
    // 截图出错（UAC 的安全桌面、锁屏时 CopyFromScreen 抛"句柄无效"）也要停掉录音：辅助进程常驻，不停的话录音线程一直录下去
    try {
    const int GAP = 2;
    int cols = 1, rows = n; double best = 0;
    for (int c = 1; c <= n; c++) {
      int r = (n + c - 1) / c;
      double s = Math.Min(1.0, Math.Min((double)(outMax - (c - 1) * GAP) / (c * w), (double)(outMax - (r - 1) * GAP) / (r * h)));
      // 一样大时要空格少的
      if (s > best * 1.0001 || (Math.Abs(s - best) <= best * 0.0001 && c * r < cols * rows)) { best = s; cols = c; rows = r; }
    }
    int cw = Math.Max(1, (int)Math.Floor(w * best)), ch = Math.Max(1, (int)Math.Floor(h * best));
    int sw = cols * cw + (cols - 1) * GAP, sh = rows * ch + (rows - 1) * GAP;
    var times = new List<string>();
    var clock = System.Diagnostics.Stopwatch.StartNew();
    using (var full = new Bitmap(w, h, PixelFormat.Format24bppRgb))
    using (var sheet = new Bitmap(sw, sh, PixelFormat.Format24bppRgb))
    using (var gs = Graphics.FromImage(sheet))
    using (var font = new Font("Arial", 12f, FontStyle.Bold, GraphicsUnit.Pixel))
    using (var bg = new SolidBrush(Color.FromArgb(200, 0, 0, 0))) {
      gs.Clear(Color.FromArgb(40, 40, 40));
      gs.InterpolationMode = InterpolationMode.HighQualityBicubic;
      gs.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
      for (int i = 0; i < n; i++) {
        long wait = (long)i * interval - clock.ElapsedMilliseconds;
        if (wait > 0) Thread.Sleep((int)wait);
        long at = clock.ElapsedMilliseconds;
        using (var g = Graphics.FromImage(full)) g.CopyFromScreen(x, y, 0, 0, new Size(w, h));
        int cx = (i % cols) * (cw + GAP), cy = (i / cols) * (ch + GAP);
        gs.DrawImage(full, cx, cy, cw, ch);
        var label = (i + 1) + "  +" + (at / 1000.0).ToString("0.0", System.Globalization.CultureInfo.InvariantCulture) + "s";
        var size = gs.MeasureString(label, font, PointF.Empty, StringFormat.GenericTypographic);
        gs.FillRectangle(bg, cx, cy, size.Width + 6, size.Height + 4);
        gs.DrawString(label, font, Brushes.White, cx + 3, cy + 2, StringFormat.GenericTypographic);
        times.Add(at.ToString());
      }
      string audio = sound == null ? "-" : sound.Finish(Uri.UnescapeDataString(wav));
      return "OK " + sw + " " + sh + " " + cols + " " + rows + " " + string.Join(",", times) + " " + audio + " " + Encode(sheet, quality);
    }
    } finally {
      if (sound != null) sound.Stop();
    }
  }

  // jade 的窗口里看视频（jade-browser.ts 的 frames）：截图经 DevTools 拿到、交给这里只拼。每张裁出 (x, y, w, h)（图的像素），
  // 排法、每格的标签同 Frames；times 是每张离开始的毫秒数（逗号隔开；负数是不写标签，只缩一张截图时用），images 是 base64 的图（逗号隔开）
  static string Board(int x, int y, int w, int h, int outMax, int quality, string timesCsv, string images) {
    var parts = images.Split(',');
    var times = timesCsv.Split(',');
    int n = parts.Length;
    if (w < 8 || h < 8 || n < 1 || times.Length != n) return "ERR nothing to put together";
    const int GAP = 2;
    int cols = 1, rows = n; double best = 0;
    for (int c = 1; c <= n; c++) {
      int r = (n + c - 1) / c;
      double s = Math.Min(1.0, Math.Min((double)(outMax - (c - 1) * GAP) / (c * w), (double)(outMax - (r - 1) * GAP) / (r * h)));
      if (s > best * 1.0001 || (Math.Abs(s - best) <= best * 0.0001 && c * r < cols * rows)) { best = s; cols = c; rows = r; }
    }
    int cw = Math.Max(1, (int)Math.Floor(w * best)), ch = Math.Max(1, (int)Math.Floor(h * best));
    int sw = cols * cw + (cols - 1) * GAP, sh = rows * ch + (rows - 1) * GAP;
    using (var sheet = new Bitmap(sw, sh, PixelFormat.Format24bppRgb))
    using (var gs = Graphics.FromImage(sheet))
    using (var font = new Font("Arial", 12f, FontStyle.Bold, GraphicsUnit.Pixel))
    using (var bg = new SolidBrush(Color.FromArgb(200, 0, 0, 0))) {
      gs.Clear(Color.FromArgb(40, 40, 40));
      gs.InterpolationMode = InterpolationMode.HighQualityBicubic;
      gs.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
      for (int i = 0; i < n; i++) {
        int cx = (i % cols) * (cw + GAP), cy = (i / cols) * (ch + GAP);
        using (var ms = new MemoryStream(Convert.FromBase64String(parts[i])))
        using (var img = Image.FromStream(ms))
          gs.DrawImage(img, new Rectangle(cx, cy, cw, ch), new Rectangle(x, y, w, h), GraphicsUnit.Pixel);
        long at = long.Parse(times[i]);
        if (at < 0) continue;
        var label = (i + 1) + "  +" + (at / 1000.0).ToString("0.0", System.Globalization.CultureInfo.InvariantCulture) + "s";
        var size = gs.MeasureString(label, font, PointF.Empty, StringFormat.GenericTypographic);
        gs.FillRectangle(bg, cx, cy, size.Width + 6, size.Height + 4);
        gs.DrawString(label, font, Brushes.White, cx + 3, cy + 2, StringFormat.GenericTypographic);
      }
      return "OK " + sw + " " + sh + " " + cols + " " + rows + " " + Encode(sheet, quality);
    }
  }

  // ---------- 录电脑正在放的声音：WASAPI loopback（默认播放设备，所有程序混在一起的那一路） ----------
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCo {}
  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
  }
  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice {
    int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
  }
  [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioClient {
    int Initialize(int shareMode, int streamFlags, long bufferDuration, long periodicity, IntPtr format, IntPtr sessionGuid);
    int GetBufferSize(out uint frames);
    int GetStreamLatency(out long latency);
    int GetCurrentPadding(out uint padding);
    int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closest);
    int GetMixFormat(out IntPtr format);
    int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
    int Start();
    int Stop();
    int Reset();
    int SetEventHandle(IntPtr handle);
    int GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
  }
  [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioCaptureClient {
    int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong devicePosition, out ulong qpcPosition);
    int ReleaseBuffer(uint frames);
    int GetNextPacketSize(out uint frames);
  }
  // 只录一个程序（连同子进程）的声音：Windows 10 2004（build 19041）起的 process loopback
  [DllImport("Mmdevapi.dll", ExactSpelling = true)]
  static extern int ActivateAudioInterfaceAsync([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid riid, IntPtr activationParams,
    IActivateAudioInterfaceCompletionHandler handler, out IActivateAudioInterfaceAsyncOperation op);
  [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IActivateAudioInterfaceAsyncOperation {
    int GetActivateResult(out int hr, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
  }
  [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IActivateAudioInterfaceCompletionHandler {
    int ActivateCompleted(IActivateAudioInterfaceAsyncOperation op);
  }
  // 回调在系统的工作线程里来：标成 agile，免得 COM 要把它封送回创建它的线程
  [ComImport, Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAgileObject {}
  class Activated : IActivateAudioInterfaceCompletionHandler, IAgileObject {
    public readonly ManualResetEvent Done = new ManualResetEvent(false);
    public int ActivateCompleted(IActivateAudioInterfaceAsyncOperation op) { Done.Set(); return 0; }
  }

  // 在自己的（MTA）线程里录：混成单声道存在内存里，Finish 时停下、重采样到 16 kHz、写成 16 位 wav。
  // 没有程序在放声音时系统不给数据，按经过的时间补静音，时间轴才和截图对得上
  class Loopback {
    const int OUT_RATE = 16000;
    Thread thread;
    volatile bool stop;
    readonly ManualResetEvent ready = new ManualResetEvent(false);
    readonly List<float> mono = new List<float>();
    string error;
    int rate;
    // 要录的进程（0 时录整台电脑）和实际录的是谁（Finish 的回复里那一项）
    readonly uint pid;
    string scope = "all";

    public Loopback(uint pid) { this.pid = pid; }

    public void Start() {
      thread = new Thread(Record);
      thread.IsBackground = true;
      thread.SetApartmentState(ApartmentState.MTA);
      thread.Start();
      // 按程序录的激活最多等 3 s，失败了再退回录整台电脑：等够这两步，录音的零点才和第一张图对得上
      ready.WaitOne(8000);
    }

    // 停下录音线程（可以多次调用）；停不下来时返回 false
    public bool Stop() {
      stop = true;
      return thread == null || thread.Join(3000);
    }

    static void Check(int hr, string what) { if (hr != 0) throw new Exception(what + " failed (0x" + hr.ToString("X8") + ")"); }

    // 按进程录：激活 "VAD\\Process_Loopback" 虚拟设备，参数是 AUDIOCLIENT_ACTIVATION_PARAMS（类型 1 = 进程，模式 0 = 连同子进程），
    // 装在 VT_BLOB 的 PROPVARIANT 里。格式由我们定（48 kHz 立体声 16 位），系统负责转换
    IAudioClient ProcessClient(out IntPtr fmt) {
      fmt = IntPtr.Zero;
      IntPtr blob = Marshal.AllocHGlobal(12), pv = Marshal.AllocHGlobal(24);
      try {
        Marshal.WriteInt32(blob, 0, 1); Marshal.WriteInt32(blob, 4, (int)pid); Marshal.WriteInt32(blob, 8, 0);
        for (int i = 0; i < 24; i += 4) Marshal.WriteInt32(pv, i, 0);
        Marshal.WriteInt16(pv, 0, 65); Marshal.WriteInt32(pv, 8, 12); Marshal.WriteIntPtr(pv, 16, blob);
        Guid iid = typeof(IAudioClient).GUID;
        var done = new Activated();
        IActivateAudioInterfaceAsyncOperation op;
        Check(ActivateAudioInterfaceAsync("VAD\\Process_Loopback", ref iid, pv, done, out op), "opening the program's sound");
        if (!done.Done.WaitOne(3000)) throw new Exception("opening the program's sound timed out");
        int hr; object o;
        Check(op.GetActivateResult(out hr, out o), "opening the program's sound");
        Check(hr, "opening the program's sound");
        fmt = Marshal.AllocCoTaskMem(20);
        Marshal.WriteInt16(fmt, 0, 1); Marshal.WriteInt16(fmt, 2, 2); Marshal.WriteInt32(fmt, 4, 48000); Marshal.WriteInt32(fmt, 8, 48000 * 4);
        Marshal.WriteInt16(fmt, 12, 4); Marshal.WriteInt16(fmt, 14, 16); Marshal.WriteInt16(fmt, 16, 0);
        return (IAudioClient)o;
      } finally {
        Marshal.FreeHGlobal(blob); Marshal.FreeHGlobal(pv);
      }
    }

    static string ProcessName(uint id) {
      try { return System.Diagnostics.Process.GetProcessById((int)id).ProcessName; } catch { return "?"; }
    }

    void Record() {
      IntPtr fmt = IntPtr.Zero;
      IAudioClient client = null;
      // COM 对象用完马上放掉（辅助进程常驻，不等 GC）
      var com = new List<object>();
      try {
        bool perProcess = false;
        if (pid != 0) {
          try {
            client = ProcessClient(out fmt);
            // AUTOCONVERTPCM | SRC_DEFAULT_QUALITY | LOOPBACK：缓冲 200 ms
            Check(client.Initialize(0, unchecked((int)0x88020000), 2000000, 0, fmt, IntPtr.Zero), "starting the program's recording");
            perProcess = true;
            scope = "p:" + pid + ":" + Uri.EscapeDataString(ProcessName(pid));
          } catch (Exception e) {
            if (fmt != IntPtr.Zero) { Marshal.FreeCoTaskMem(fmt); fmt = IntPtr.Zero; }
            if (client != null) com.Add(client);
            client = null;
            scope = "all:" + Uri.EscapeDataString(e.Message);
          }
        }
        if (!perProcess) {
          var en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCo();
          com.Add(en);
          IMMDevice dev;
          Check(en.GetDefaultAudioEndpoint(0, 0, out dev), "finding the speakers");
          com.Add(dev);
          Guid did = typeof(IAudioClient).GUID;
          object d;
          Check(dev.Activate(ref did, 23, IntPtr.Zero, out d), "opening the speakers");
          client = (IAudioClient)d;
          Check(client.GetMixFormat(out fmt), "reading the sound format");
          Check(client.Initialize(0, 0x00020000, 10000000, 0, fmt, IntPtr.Zero), "starting the recording");
        }
        int tag = Marshal.ReadInt16(fmt, 0) & 0xFFFF, channels = Marshal.ReadInt16(fmt, 2), align = Marshal.ReadInt16(fmt, 12), bits = Marshal.ReadInt16(fmt, 14);
        rate = Marshal.ReadInt32(fmt, 4);
        // WAVE_FORMAT_EXTENSIBLE：子格式 GUID 的第一个 DWORD 在 24（1 是 PCM，3 是 float）
        bool isFloat = tag == 3 || (tag == 0xFFFE && Marshal.ReadInt32(fmt, 24) == 3);
        Guid iid = typeof(IAudioCaptureClient).GUID;
        object o;
        Check(client.GetService(ref iid, out o), "starting the recording");
        var cap = (IAudioCaptureClient)o;
        com.Add(cap);
        Check(client.Start(), "starting the recording");
        var clock = System.Diagnostics.Stopwatch.StartNew();
        ready.Set();
        byte[] buf = new byte[0];
        int bytes = bits / 8;
        while (!stop) {
          Thread.Sleep(10);
          uint packet;
          while (cap.GetNextPacketSize(out packet) == 0 && packet > 0) {
            IntPtr data; uint frames, flags; ulong p1, p2;
            if (cap.GetBuffer(out data, out frames, out flags, out p1, out p2) != 0) break;
            int len = (int)frames * align;
            bool silent = (flags & 2) != 0;
            if (!silent) { if (buf.Length < len) buf = new byte[len]; Marshal.Copy(data, buf, 0, len); }
            for (int f = 0; f < frames; f++) {
              float sum = 0;
              if (!silent)
                for (int c = 0; c < channels; c++) {
                  int off = f * align + c * bytes;
                  if (isFloat && bits == 32) sum += BitConverter.ToSingle(buf, off);
                  else if (bits == 16) sum += BitConverter.ToInt16(buf, off) / 32768f;
                  else if (bits == 24) sum += ((buf[off] | (buf[off + 1] << 8) | ((sbyte)buf[off + 2] << 16))) / 8388608f;
                  else if (bits == 32) sum += BitConverter.ToInt32(buf, off) / 2147483648f;
                }
              mono.Add(channels > 0 ? sum / channels : 0);
            }
            cap.ReleaseBuffer(frames);
          }
          long want = (long)(clock.Elapsed.TotalSeconds * rate) - rate / 10;
          while (mono.Count < want) mono.Add(0);
        }
        client.Stop();
      } catch (Exception e) {
        error = e.Message;
      } finally {
        if (fmt != IntPtr.Zero) Marshal.FreeCoTaskMem(fmt);
        if (client != null) com.Add(client);
        foreach (var c in com) { try { Marshal.ReleaseComObject(c); } catch { } }
        ready.Set();
      }
    }

    // 停下并存成 wav：回 "秒数,峰值" 或 "!原因"
    public string Finish(string path) {
      // 线程没停下时不读 mono：它还在往里加（List 不是线程安全的）
      if (!Stop()) return "!" + Uri.EscapeDataString("the recording did not stop");
      var ic = System.Globalization.CultureInfo.InvariantCulture;
      if (error != null) return "!" + Uri.EscapeDataString(error);
      if (rate <= 0 || mono.Count == 0) return "!" + Uri.EscapeDataString("no sound data came from the speakers");
      int n = (int)((long)mono.Count * OUT_RATE / rate);
      float peak = 0;
      try {
        using (var w = new BinaryWriter(File.Create(path))) {
          w.Write(Encoding.ASCII.GetBytes("RIFF")); w.Write(36 + n * 2); w.Write(Encoding.ASCII.GetBytes("WAVEfmt "));
          w.Write(16); w.Write((short)1); w.Write((short)1); w.Write(OUT_RATE); w.Write(OUT_RATE * 2); w.Write((short)2); w.Write((short)16);
          w.Write(Encoding.ASCII.GetBytes("data")); w.Write(n * 2);
          // 降到 16 kHz：每个输出点取它覆盖的那段输入的平均（盒式低通），不是只在两点间插值，
          // 否则 8 kHz 以上的声音（镲、齿音）折回到语音的频段里
          var sum = new double[mono.Count + 1];
          for (int i = 0; i < mono.Count; i++) sum[i + 1] = sum[i] + mono[i];
          double ratio = (double)rate / OUT_RATE;
          for (int i = 0; i < n; i++) {
            int lo = Math.Max(0, (int)Math.Floor((i - 0.5) * ratio + 0.5)), hi = Math.Min(mono.Count, Math.Max(lo + 1, (int)Math.Floor((i + 0.5) * ratio + 0.5)));
            float v = hi > lo ? (float)((sum[hi] - sum[lo]) / (hi - lo)) : 0f;
            if (v > 1) v = 1; else if (v < -1) v = -1;
            if (Math.Abs(v) > peak) peak = Math.Abs(v);
            w.Write((short)(v * 32767));
          }
        }
      } catch (Exception e) {
        return "!" + Uri.EscapeDataString("could not save the sound: " + e.Message);
      }
      return ((double)n / OUT_RATE).ToString("0.00", ic) + "," + peak.ToString("0.000", ic) + "," + scope;
    }
  }

  // 前台窗口（裁到屏幕内）缩成 FP_W x FP_H 的灰度，再加上窗口的位置：比较两次就知道界面还在不在变。
  // 只看前台窗口：别处一直在动的东西（jade 自己终端里的转圈、视频）不该让它等满
  const int FP_W = 96, FP_H = 54;
  static byte[] Fingerprint() {
    var v = Desktop();
    RECT r;
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero || !GetWindowRect(h, out r)) r = ActiveMonitor();
    int x = Math.Max(v.Left, r.Left), y = Math.Max(v.Top, r.Top), w = Math.Min(v.Right, r.Right) - x, hh = Math.Min(v.Bottom, r.Bottom) - y;
    if (w < 2 || hh < 2) { var m = ActiveMonitor(); x = m.Left; y = m.Top; w = m.Right - m.Left; hh = m.Bottom - m.Top; }
    var fp = new byte[FP_W * FP_H + 16];
    using (var full = new Bitmap(w, hh, PixelFormat.Format24bppRgb))
    using (var small = new Bitmap(FP_W, FP_H, PixelFormat.Format24bppRgb)) {
      using (var g = Graphics.FromImage(full)) g.CopyFromScreen(x, y, 0, 0, new Size(w, hh));
      using (var g = Graphics.FromImage(small)) { g.InterpolationMode = InterpolationMode.Bilinear; g.DrawImage(full, 0, 0, FP_W, FP_H); }
      var d = small.LockBits(new Rectangle(0, 0, FP_W, FP_H), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
      var row = new byte[d.Stride];
      for (int j = 0; j < FP_H; j++) {
        Marshal.Copy(d.Scan0 + j * d.Stride, row, 0, d.Stride);
        for (int i = 0; i < FP_W; i++) fp[j * FP_W + i] = (byte)((row[i * 3] + 2 * row[i * 3 + 1] + row[i * 3 + 2]) / 4);
      }
      small.UnlockBits(d);
    }
    BitConverter.GetBytes(x).CopyTo(fp, FP_W * FP_H); BitConverter.GetBytes(y).CopyTo(fp, FP_W * FP_H + 4);
    BitConverter.GetBytes(w).CopyTo(fp, FP_W * FP_H + 8); BitConverter.GetBytes(hh).CopyTo(fp, FP_W * FP_H + 12);
    return fp;
  }
  /** 两次一样：窗口没动，缩小后最多 2 个点变了（闪烁的光标） */
  static bool Same(byte[] a, byte[] b) {
    for (int k = FP_W * FP_H; k < a.Length; k++) if (a[k] != b[k]) return false;
    int changed = 0;
    for (int k = 0; k < FP_W * FP_H; k++) if (Math.Abs(a[k] - b[k]) > 12 && ++changed > 2) return false;
    return true;
  }

  // 一步之后屏幕变没变（baseline 命令记下，settle 回复里比）：要灵敏，不能把变了的说成没变（模型会以为没点中，再点一次）。
  // Fingerprint 是缩小的图，缩小只取几个像素，一个勾选框、一行字变了也可能看不出，所以这里前台窗口按 EX_W x EX_H 格
  // 求每格所有像素的平均灰度，差 EX_DIFF 以上算变了。一直在动的地方（游戏里飘的气球、视频、转圈）不算：
  // 记的时候隔 NOISE_MS 看两次，两次就不一样的格是 noise，之后不看；动的地方太多（全屏视频）时不比，settle 不回这一项
  const int EX_W = 128, EX_H = 72, EX_DIFF = 6, NOISE_MS = 120;
  const double NOISE_MAX = 0.3;
  static byte[] Exact() {
    var v = Desktop();
    RECT r;
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero || !GetWindowRect(h, out r)) r = ActiveMonitor();
    int x = Math.Max(v.Left, r.Left), y = Math.Max(v.Top, r.Top), w = Math.Min(v.Right, r.Right) - x, hh = Math.Min(v.Bottom, r.Bottom) - y;
    if (w < 2 || hh < 2) { var m = ActiveMonitor(); x = m.Left; y = m.Top; w = m.Right - m.Left; hh = m.Bottom - m.Top; }
    var sum = new long[EX_W * EX_H];
    var cnt = new int[EX_W * EX_H];
    using (var full = new Bitmap(w, hh, PixelFormat.Format24bppRgb)) {
      using (var g = Graphics.FromImage(full)) g.CopyFromScreen(x, y, 0, 0, new Size(w, hh));
      var d = full.LockBits(new Rectangle(0, 0, w, hh), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
      var row = new byte[d.Stride];
      var cx = new int[w];
      for (int i = 0; i < w; i++) cx[i] = (int)((long)i * EX_W / w);
      for (int j = 0; j < hh; j++) {
        Marshal.Copy(d.Scan0 + j * d.Stride, row, 0, d.Stride);
        int cy = (int)((long)j * EX_H / hh) * EX_W;
        for (int i = 0; i < w; i++) { int k = cy + cx[i]; sum[k] += row[i * 3] + 2 * row[i * 3 + 1] + row[i * 3 + 2]; cnt[k]++; }
      }
      full.UnlockBits(d);
    }
    var fp = new byte[EX_W * EX_H + 16];
    for (int k = 0; k < EX_W * EX_H; k++) fp[k] = cnt[k] == 0 ? (byte)0 : (byte)(sum[k] / (4L * cnt[k]));
    BitConverter.GetBytes(x).CopyTo(fp, EX_W * EX_H); BitConverter.GetBytes(y).CopyTo(fp, EX_W * EX_H + 4);
    BitConverter.GetBytes(w).CopyTo(fp, EX_W * EX_H + 8); BitConverter.GetBytes(hh).CopyTo(fp, EX_W * EX_H + 12);
    return fp;
  }
  static bool Differs(byte[] a, byte[] b, bool[] noise) {
    for (int k = EX_W * EX_H; k < a.Length; k++) if (a[k] != b[k]) return true;
    for (int k = 0; k < EX_W * EX_H; k++) if (!noise[k] && Math.Abs(a[k] - b[k]) >= EX_DIFF) return true;
    return false;
  }
  static byte[] baseFp;
  static bool[] baseNoise;
  static string baseCaret;
  // 前台窗口的光标在哪（屏幕坐标）；没有时是空的。点进输入框、按方向键，画面上只是光标挪了（光标那几格算 noise），
  // 不能说成"没变"：光标换了地方就算变了
  static string Caret() {
    uint pid;
    var gi = new GUITHREADINFO { cbSize = Marshal.SizeOf(typeof(GUITHREADINFO)) };
    if (!GetGUIThreadInfo(GetWindowThreadProcessId(GetForegroundWindow(), out pid), ref gi) || gi.hwndCaret == IntPtr.Zero) return "";
    var p = new POINT { X = gi.rcCaret.Left, Y = gi.rcCaret.Top };
    ClientToScreen(gi.hwndCaret, ref p);
    return gi.hwndCaret.ToInt64() + "," + p.X + "," + p.Y + "," + (gi.rcCaret.Bottom - gi.rcCaret.Top);
  }
  // off：不再比（这一步看完了），settle 不用每次多截一张
  // 同一个窗口（句柄和位置大小都没变）NOISE_REUSE_MS 以内再记 baseline 时，自己会动的格子用上次算的，只看一次、不再等 NOISE_MS：
  // 每次点、按键、打字之前原来都要两次 Exact 加 120 ms，约 200 ms（2026-12-16 的计时：merge 一次运行约 30 s）。
  // 用旧的不会把变了的说成没变以外的错：新出现的动画会被当成"变了"，只是少等一会儿、少一句"没变"；光标的格子每次现算
  const int NOISE_REUSE_MS = 10000;
  static long noiseHwnd;
  static byte[] noiseRect;
  static bool[] noiseCache;
  static long noiseAt = long.MinValue / 2;
  static bool SameBytes(byte[] a, byte[] b) {
    if (a == null || b == null || a.Length != b.Length) return false;
    for (int k = 0; k < a.Length; k++) if (a[k] != b[k]) return false;
    return true;
  }
  static string Baseline(bool off) {
    baseFp = null;
    if (off) return "OK";
    long h0 = GetForegroundWindow().ToInt64();
    var a = Exact();
    var rect = new byte[16];
    Array.Copy(a, EX_W * EX_H, rect, 0, 16);
    long now0 = userClock.ElapsedMilliseconds;
    bool[] noise;
    int n = 0;
    var b = a;
    if (h0 != 0 && h0 == noiseHwnd && now0 - noiseAt < NOISE_REUSE_MS && SameBytes(rect, noiseRect)) {
      // 上次太吵（全屏视频）没记 baseline：这次也不记
      if (noiseCache == null) return "OK";
      noise = (bool[])noiseCache.Clone();
    } else {
      Thread.Sleep(NOISE_MS);
      b = Exact();
      for (int k = EX_W * EX_H; k < a.Length; k++) if (a[k] != b[k]) return "OK";
      noise = new bool[EX_W * EX_H];
      for (int k = 0; k < EX_W * EX_H; k++) if (noise[k] = Math.Abs(a[k] - b[k]) >= EX_DIFF) n++;
      noiseHwnd = h0; noiseRect = rect; noiseAt = now0;
      noiseCache = n > NOISE_MAX * EX_W * EX_H ? null : (bool[])noise.Clone();
    }
    // 闪烁的光标：两次看可能正好都亮着，不算 noise，之后一灭就成了"变了"（编辑器、输入框里永远说变了）。系统知道光标在哪就把那几格也算 noise
    uint pid;
    var gi = new GUITHREADINFO { cbSize = Marshal.SizeOf(typeof(GUITHREADINFO)) };
    if (GetGUIThreadInfo(GetWindowThreadProcessId(GetForegroundWindow(), out pid), ref gi) && gi.hwndCaret != IntPtr.Zero) {
      var p1 = new POINT { X = gi.rcCaret.Left, Y = gi.rcCaret.Top };
      var p2 = new POINT { X = gi.rcCaret.Right, Y = gi.rcCaret.Bottom };
      ClientToScreen(gi.hwndCaret, ref p1); ClientToScreen(gi.hwndCaret, ref p2);
      int bx = BitConverter.ToInt32(b, EX_W * EX_H), by = BitConverter.ToInt32(b, EX_W * EX_H + 4), bw = BitConverter.ToInt32(b, EX_W * EX_H + 8), bh = BitConverter.ToInt32(b, EX_W * EX_H + 12);
      if (bw > 0 && bh > 0) {
        int i1 = Math.Max(0, (int)((long)(p1.X - bx) * EX_W / bw) - 1), i2 = Math.Min(EX_W - 1, (int)((long)(p2.X - bx) * EX_W / bw) + 1);
        int j1 = Math.Max(0, (int)((long)(p1.Y - by) * EX_H / bh) - 1), j2 = Math.Min(EX_H - 1, (int)((long)(p2.Y - by) * EX_H / bh) + 1);
        for (int j = j1; j <= j2; j++) for (int i = i1; i <= i2; i++) noise[j * EX_W + i] = true;
      }
    }
    if (n > NOISE_MAX * EX_W * EX_H) return "OK";
    baseFp = b; baseNoise = noise; baseCaret = Caret();
    return "OK";
  }

  // 窗口在屏幕上看不看得见：可见、没最小化、没被 DWM 藏起来、不是全透明、有一块在显示器里。
  // covered 时还要它身上的五个点里至少有一个点到的是它自己（或它的弹出窗口）：程序把自己藏到托盘时，有的窗口还在、还是前台，
  // 只是画面上没有了（F-Box 按 esc 以后，2026-12-05）。点上是 jade 自己的终端时说不准，不算；五个点都说不准时当看得见
  static bool Showing(IntPtr h, bool covered) {
    if (h == IntPtr.Zero || !IsWindowVisible(h) || IsIconic(h)) return false;
    int cloaked;
    if (DwmGetCloaked(h, 14, out cloaked, 4) == 0 && cloaked != 0) return false;
    int ex = GetWindowLong(h, -20);
    if ((ex & 0x80000) != 0) {
      uint key, flags; byte alpha;
      if (GetLayeredWindowAttributes(h, out key, out alpha, out flags) && (flags & 2) != 0 && alpha == 0) return false;
    }
    RECT r;
    if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0 && !GetWindowRect(h, out r)) return true;
    var v = Desktop();
    int x1 = Math.Max(r.Left, v.Left), y1 = Math.Max(r.Top, v.Top), x2 = Math.Min(r.Right, v.Right), y2 = Math.Min(r.Bottom, v.Bottom);
    if (x2 - x1 < 4 || y2 - y1 < 4) return false;
    // 点不中的窗口（鼠标穿透的浮层、被模态对话框禁用的）WindowFromPoint 本来就找不到，不查
    if (!covered || (ex & 0x20) != 0 || !IsWindowEnabled(h)) return true;
    double[] fx = { 0.5, 0.25, 0.75, 0.25, 0.75 }, fy = { 0.5, 0.25, 0.25, 0.75, 0.75 };
    bool unsure = true;
    for (int i = 0; i < fx.Length; i++) {
      IntPtr at = WindowFromPoint(new POINT { X = x1 + (int)((x2 - x1) * fx[i]), Y = y1 + (int)((y2 - y1) * fy[i]) });
      if (at == IntPtr.Zero) continue;
      IntPtr root = GetAncestor(at, 2);
      if (Own(root)) continue;
      unsure = false;
      if (root == h || GetAncestor(at, 3) == h) return true;
    }
    return unsure;
  }

  // 这一点在哪个窗口、哪个控件上。回复 "OK 标记 base64(程序) base64(标题) 类型 base64(名字)"，标记 a：是前台窗口（不是时 -）；
  // 没名字的面板、窗口本身不算控件，类型写 -
  static string At(int x, int y) {
    IntPtr w = WindowFromPoint(new POINT { X = x, Y = y });
    IntPtr root = w == IntPtr.Zero ? IntPtr.Zero : GetAncestor(w, 2);
    IntPtr fg = GetForegroundWindow();
    bool active = root != IntPtr.Zero && fg != IntPtr.Zero && (root == fg || root == GetAncestor(fg, 2));
    string app = "", title = "";
    if (root != IntPtr.Zero) {
      try { app = System.Diagnostics.Process.GetProcessById((int)PidOf(root)).ProcessName + ".exe"; } catch (Exception) {}
      var t = new StringBuilder(512);
      GetWindowText(root, t, t.Capacity);
      title = t.ToString();
    }
    string role = "-", name = "";
    try {
      var e = AutomationElement.FromPoint(new System.Windows.Point(x, y));
      if (e != null) {
        string r = e.Current.ControlType.ProgrammaticName.Replace("ControlType.", "").ToLowerInvariant();
        string n = (e.Current.Name ?? "").Trim();
        bool bare = r == "pane" || r == "window" || r == "titlebar" || (n.Length == 0 && (r == "group" || r == "custom" || r == "document" || r == "text" || r == "image"));
        if (!bare) { role = r; name = n.Length > 200 ? n.Substring(0, 200) : n; }
      }
    } catch (Exception) {}
    return "OK " + (active ? "a" : "-") + " " + B64(app) + " " + B64(title) + " " + role + " " + B64(name);
  }
  // 后台模式（tool.ts 的 background）：按编号的一步改调控件自己的接口，不挪真鼠标、不等用户停手。
  // 在列表里那个控件的中心往上找类型一样、位置对得上（每边差 MATCH_PX 以内）的控件；对不上、没有合适的接口时回 "OK -"，tool.ts 照旧真点击
  const int MATCH_PX = 6;
  // Invoke 打开模态对话框的 Win32 按钮要等对话框关掉才返回：最多等这么久就当做了
  const int PRESS_MS = 1500;
  static AutomationElement Match(int x, int y, int w, int h, string role) {
    if (Own(RootAt(x + w / 2, y + h / 2))) return null;
    AutomationElement e;
    try { e = AutomationElement.FromPoint(new System.Windows.Point(x + w / 2.0, y + h / 2.0)); } catch (Exception) { return null; }
    var walker = TreeWalker.ControlViewWalker;
    for (int k = 0; e != null && k < 6; k++) {
      try {
        string r = e.Current.ControlType.ProgrammaticName.Substring(12).ToLowerInvariant();
        var b = e.Current.BoundingRectangle;
        if (r == role && !b.IsEmpty && Math.Abs(b.X - x) <= MATCH_PX && Math.Abs(b.Y - y) <= MATCH_PX && Math.Abs(b.Width - w) <= MATCH_PX && Math.Abs(b.Height - h) <= MATCH_PX) return e;
        e = walker.GetParent(e);
      } catch (Exception) { return null; }
    }
    return null;
  }
  // 在另一个线程上做，最多等 PRESS_MS：回 null 是做完了（或者还在等对话框），否则是出错的说法
  static string Within(Action f) {
    string err = null;
    var t = new Thread(() => { try { f(); } catch (Exception ex) { err = ex.GetType().Name + ": " + ex.Message; } });
    t.IsBackground = true;
    t.Start();
    if (!t.Join(PRESS_MS)) return null;
    return err;
  }
  // 在网页里：往上有网址是 http、file 的 document（Chrome、Edge 的网页）。列表里没标 web（没接上扩展）时自己查
  static bool InWeb(AutomationElement e) {
    var walker = TreeWalker.ControlViewWalker;
    try {
      for (var p = walker.GetParent(e); p != null; p = walker.GetParent(p)) {
        if (p.Current.ControlType != ControlType.Document) continue;
        var v = PatternOf(p, ValuePattern.Pattern) as ValuePattern;
        string u = v == null ? null : v.Current.Value;
        if (u != null && (u.StartsWith("http") || u.StartsWith("file:"))) return true;
      }
    } catch (Exception) {}
    return false;
  }
  static object PatternOf(AutomationElement e, AutomationPattern p) {
    object o;
    return e.TryGetCurrentPattern(p, out o) ? o : null;
  }
  // 空的、能改的输入框（不是密码框）
  static bool EmptyEditable(AutomationElement e) {
    try {
      if (e.Current.IsPassword || !e.Current.IsEnabled) return false;
      var v = PatternOf(e, ValuePattern.Pattern) as ValuePattern;
      return v != null && !v.Current.IsReadOnly && string.IsNullOrEmpty(v.Current.Value);
    } catch (Exception) { return false; }
  }
  // 点一下：勾选框切换；下拉框展开；空输入框只给键盘焦点（有字的照旧真点击：光标要落在点的地方）；按钮、链接、菜单项 Invoke。
  // 列表项、标签页、单选框：网页里（web）用 SelectionItem 选中（Chrome 当成点击），没有 SelectionItem 的（带 onclick 的列表项）Invoke；
  // 程序自己的窗口里照旧真点击：Win32 的列表框、标签页被这样选中时不发通知，看着选中了程序却不知道（WinForms 的 ListBox 实测如此），
  // 资源管理器的文件行 Invoke 是打开
  static string Press(int x, int y, int w, int h, string role, bool web) {
    var e = Match(x, y, w, h, role);
    if (e == null) return "OK -";
    string how = null;
    Action act = null;
    object p;
    bool item = role == "listitem" || role == "treeitem" || role == "dataitem" || role == "tabitem" || role == "radiobutton";
    try {
      if (!e.Current.IsEnabled) return "OK -";
      if (item && (p = PatternOf(e, SelectionItemPattern.Pattern)) != null) {
        if (!web && !InWeb(e)) return "OK -";
        var s = (SelectionItemPattern)p; how = "select"; act = () => s.Select();
      }
      else if (role == "checkbox" && (p = PatternOf(e, TogglePattern.Pattern)) != null) { var s = (TogglePattern)p; how = "toggle"; act = () => s.Toggle(); }
      else if (role == "combobox" && (p = PatternOf(e, ExpandCollapsePattern.Pattern)) != null) { var s = (ExpandCollapsePattern)p; how = "expand"; act = () => s.Expand(); }
      else if (role == "edit" || role == "document") { if (EmptyEditable(e) && e.Current.IsKeyboardFocusable) { var s = e; how = "focus"; act = () => s.SetFocus(); } }
      else if ((role == "button" || role == "splitbutton" || role == "hyperlink" || role == "menuitem" || item) && (p = PatternOf(e, InvokePattern.Pattern)) != null) { var s = (InvokePattern)p; how = "invoke"; act = () => s.Invoke(); }
      else if (role == "button" && (p = PatternOf(e, TogglePattern.Pattern)) != null) { var s = (TogglePattern)p; how = "toggle"; act = () => s.Toggle(); }
      else if (role == "menuitem" && (p = PatternOf(e, ExpandCollapsePattern.Pattern)) != null) { var s = (ExpandCollapsePattern)p; how = "expand"; act = () => s.Expand(); }
    } catch (Exception) { return "OK -"; }
    if (act == null) return "OK -";
    return Within(act) == null ? "OK " + how : "OK -";
  }
  // 打字：键盘焦点在前台窗口里一个空的、能改的输入框时直接设值。有换行、制表符的照旧真键盘（回车要发送、跳到下一格）
  static string Fill(string text) {
    if (text.IndexOf('\n') >= 0 || text.IndexOf('\t') >= 0) return "OK 0";
    IntPtr fg = GetForegroundWindow();
    if (fg == IntPtr.Zero || Own(fg)) return "OK 0";
    try {
      var e = AutomationElement.FocusedElement;
      if (e == null || e.Current.ProcessId != (int)PidOf(fg) || !EmptyEditable(e)) return "OK 0";
      var v = (ValuePattern)PatternOf(e, ValuePattern.Pattern);
      return Within(() => v.SetValue(text)) == null ? "OK 1" : "OK 0";
    } catch (Exception) { return "OK 0"; }
  }
  // 网页里的下拉框里名字对得上的一项直接选上（先找一样的，不分大小写，再找名字里含有它、只有一个的）；收起时读不到选项就先展开，没选成再收起。
  // 程序自己的窗口照旧点开再点：Win32 的下拉框被这样选中时不发通知
  static string Pick(int x, int y, int w, int h, string role, bool web, string option) {
    var e = Match(x, y, w, h, role);
    if (e == null || !(web || InWeb(e))) return "OK -";
    try {
      var ec = PatternOf(e, ExpandCollapsePattern.Pattern) as ExpandCollapsePattern;
      var cond = new OrCondition(new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem),
        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem), new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.DataItem));
      var items = e.FindAll(TreeScope.Descendants, cond);
      bool opened = false;
      if (items.Count == 0 && ec != null) {
        Within(() => ec.Expand());
        opened = true;
        Thread.Sleep(200);
        items = e.FindAll(TreeScope.Descendants, cond);
      }
      string want = option.Trim().ToLowerInvariant();
      AutomationElement best = null, part = null;
      int parts = 0;
      foreach (AutomationElement i in items) {
        string n = (i.Current.Name ?? "").Trim().ToLowerInvariant();
        if (n == want) { best = i; break; }
        if (n.Length > 0 && n.Contains(want)) { part = i; parts++; }
      }
      if (best == null && parts == 1) best = part;
      var sel = best == null ? null : PatternOf(best, SelectionItemPattern.Pattern) as SelectionItemPattern;
      if (sel == null || Within(() => sel.Select()) != null) {
        if (opened) Within(() => ec.Collapse());
        return "OK -";
      }
      if (ec != null) Within(() => { if (ec.Current.ExpandCollapseState == ExpandCollapseState.Expanded) ec.Collapse(); });
      return "OK " + B64(best.Current.Name ?? option);
    } catch (Exception) { return "OK -"; }
  }

  // 至少等 min 毫秒，之后每 STEP 毫秒看一次前台窗口，连续两次一样就返回；最多等 max。
  // change 为 1 时要先看到和开始时不一样，再停下来才算：等的东西（新窗口、网页）还没出现时屏幕也是静止的。
  // 回复 "OK 用了多少毫秒 停下来了(1|0) 变过(1|0)"
  const int STEP = 100;
  // change 时只认新出现的窗口：前台换成 avoid（这次调用开始时的前台窗口）以外的窗口、画面和开始时不一样，
  // 而且连续 CHANGE_STABLE 次一样才算。原来只看画面：按 enter 打开应用时，开始菜单一关、回到原来的窗口，
  // 画面就"变过又停下"，应用还没出来就往下走，后面打的字进了原来的窗口（VS Code）；资源管理器画出来以后还要一会儿才接得住键盘
  const int CHANGE_STABLE = 5;
  // seen（settle 的第三项是 2）：等的变化已经有了（新窗口在步骤里就出来了、画面已经变过），只等它连续 CHANGE_STABLE 次一样
  static string Settle(int min, int max, bool change, long avoid, bool seen) {
    var t = System.Diagnostics.Stopwatch.StartNew();
    // baseline 留着，直到下一次 baseline 命令：一步之后可能等两回（第一回没变时再多等一会儿），两回都和它比
    byte[] bse = baseFp;
    bool[] bn = baseNoise;
    string bc = baseCaret;
    bool since = bse != null && (Differs(bse, Exact(), bn) || Caret() != bc);
    byte[] first = Fingerprint(), prev = first;
    bool changed = seen;
    int same = 0;
    while (true) {
      Thread.Sleep(STEP);
      if (bse != null && !since && (Differs(bse, Exact(), bn) || Caret() != bc)) since = true;
      string tail = bse == null ? "" : since ? " 1" : " 0";
      byte[] cur = Fingerprint();
      same = Same(prev, cur) ? same + 1 : 0;
      if (!changed && !Same(first, cur)) {
        long fg = GetForegroundWindow().ToInt64();
        if (!change || (fg != 0 && fg != avoid)) changed = true;
        else same = 0;
      }
      prev = cur;
      long ms = t.ElapsedMilliseconds;
      if (ms >= min && (change ? changed && same >= CHANGE_STABLE : same >= 1)) return "OK " + ms + " 1 " + (changed ? 1 : 0) + tail;
      if (ms >= max) return "OK " + ms + " 0 " + (changed ? 1 : 0) + tail;
    }
  }

  static readonly ControlType[] Operable = {
    ControlType.Button, ControlType.SplitButton, ControlType.Edit, ControlType.CheckBox, ControlType.RadioButton, ControlType.ComboBox,
    ControlType.ListItem, ControlType.MenuItem, ControlType.Hyperlink, ControlType.TabItem, ControlType.TreeItem, ControlType.DataItem,
    ControlType.Slider, ControlType.Spinner,
    // 文档区域（记事本的正文、富文本框）：带上开头的文字，模型看得到打进去的字，不用另想办法核对
    ControlType.Document
  };
  static Condition operable;
  static CacheRequest cache;
  static readonly HashSet<long> seen = new HashSet<long>();

  static AutomationElementCollection Find(AutomationElement root) {
    if (operable == null) {
      var types = new List<Condition>();
      foreach (var t in Operable) types.Add(new PropertyCondition(AutomationElement.ControlTypeProperty, t));
      // 能上下滚的区域也列出来（网页、列表）：模型从截图上看不出滚到了哪里，滚到底了还在往下滚
      types.Add(new PropertyCondition(ScrollPattern.VerticallyScrollableProperty, true));
      operable = new AndCondition(new OrCondition(types.ToArray()), new PropertyCondition(AutomationElement.IsOffscreenProperty, false));
      cache = new CacheRequest();
      foreach (var p in new AutomationProperty[] {
        AutomationElement.NameProperty, AutomationElement.ControlTypeProperty, AutomationElement.BoundingRectangleProperty,
        AutomationElement.IsEnabledProperty, AutomationElement.IsPasswordProperty, ValuePattern.ValueProperty,
        TogglePattern.ToggleStateProperty, SelectionItemPattern.IsSelectedProperty,
        ScrollPattern.VerticallyScrollableProperty, ScrollPattern.VerticalScrollPercentProperty, ScrollPattern.VerticalViewSizeProperty,
        AutomationElement.RuntimeIdProperty }) cache.Add(p);
    }
    using (cache.Activate()) return root.FindAll(TreeScope.Descendants, operable);
  }

  // 网页里的控件还要裁到它所在的网页（document，iframe 的也算，一层一层裁）：浏览器窗口上面是标签栏和地址栏，
  // 被滚上去一半的输入框只裁到窗口的话，剩下的一截盖着工具栏，中心点下去点到的是工具栏。
  // 只有跨在网页边上的控件才往上找：盖到网页边上的工具栏按钮（收藏夹栏）不在网页里，不裁
  static System.Windows.Rect ClipToDocuments(AutomationElement e, AutomationElement root, System.Windows.Rect r) {
    try {
      int depth = 0;
      for (var p = TreeWalker.ControlViewWalker.GetParent(e); p != null && depth < 60 && !Automation.Compare(p, root); p = TreeWalker.ControlViewWalker.GetParent(p), depth++)
        if (p.Current.ControlType == ControlType.Document) r.Intersect(p.Current.BoundingRectangle);
    } catch (ElementNotAvailableException) {}
    return r;
  }

  // 文档读开头这么多个字符；名字、内容交给 TS 时也截到这么长（TS 那边再截到 60）
  const int DOC_CHARS = 200;
  static string B64(string s) {
    if (s == null) s = "";
    if (s.Length > DOC_CHARS) s = s.Substring(0, DOC_CHARS);
    return Convert.ToBase64String(Encoding.UTF8.GetBytes(s));
  }

  static string RuntimeKey(AutomationElement e) {
    var id = e.GetCachedPropertyValue(AutomationElement.RuntimeIdProperty, true) as int[];
    return id == null ? "" : string.Join(".", id);
  }

  // 每个控件一段：role|x|y|w|h|flags|名字|内容|滚动，名字和内容是 base64 的 UTF-8。flags：c 勾上、u 没勾、s 选中、d 不可用、v 有内容，
  // w 在网页里（web 时才标：网址是 http、file 的 document 的后代）。浏览器扩展接上时 browser.ts 把网页里的换成 DOM 读到的，
  // 留下标签栏、地址栏和 Chrome 自己的气泡、菜单；按位置分不开（气泡盖在网页上），所以按控件树找。
  // 滚动是能上下滚的区域的 "滚到的百分比,一屏占的百分比"，别的是空的
  static string Elements(int max, bool web) {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return "OK";
    var root = AutomationElement.FromHandle(h);
    var found = Find(root);
    if (seen.Add(h.ToInt64())) { Thread.Sleep(300); found = Find(root); }
    var mon = MonitorRect(MonitorFromWindow(h, 1));
    // 控件的范围裁到窗口和它所在的显示器以内：窗口没最大化时，网页里露了一半的输入框的中心可能在窗口外面，
    // 按中心点下去点到的是后面的窗口（jade 的终端），接着打的字就进了那里
    RECT win;
    if (!GetWindowRect(h, out win)) win = mon;
    uint pid = PidOf(h);
    int n = 0;
    var sb = new StringBuilder("OK");
    // 列表的一行（资源管理器的文件）里还有每一列的单元格：行本身就代表这一项，里面的不再单列，免得名额被单元格占满
    var rows = new List<System.Windows.Rect>();
    var docs = new List<System.Windows.Rect>();
    // 网页的列表项（论坛的一行帖子）里有链接时，行本身不列，列里面的链接：行的中心常常在标题和作者那行之间的空白上，点下去什么都不打开
    var links = new List<System.Windows.Point>();
    foreach (AutomationElement e in found) {
      var ct = (ControlType)e.GetCachedPropertyValue(AutomationElement.ControlTypeProperty);
      if (ct != ControlType.Document && ct != ControlType.Hyperlink) continue;
      var d = (System.Windows.Rect)e.GetCachedPropertyValue(AutomationElement.BoundingRectangleProperty);
      if (d.IsEmpty) continue;
      if (ct == ControlType.Document) docs.Add(d);
      else links.Add(new System.Windows.Point(d.X + d.Width / 2, d.Y + d.Height / 2));
    }
    var inWeb = new HashSet<string>();
    if (web) {
      foreach (AutomationElement e in found) {
        if ((ControlType)e.GetCachedPropertyValue(AutomationElement.ControlTypeProperty) != ControlType.Document) continue;
        var u = e.GetCachedPropertyValue(ValuePattern.ValueProperty, true) as string;
        if (u == null || !(u.StartsWith("http") || u.StartsWith("file:")) || inWeb.Contains(RuntimeKey(e))) continue;
        try {
          AutomationElementCollection inner;
          using (cache.Activate()) inner = e.FindAll(TreeScope.Descendants, operable);
          foreach (AutomationElement i in inner) inWeb.Add(RuntimeKey(i));
        } catch (ElementNotAvailableException) {}
      }
      inWeb.Remove("");
    }
    foreach (AutomationElement e in found) {
      if (n >= max) break;
      var r = (System.Windows.Rect)e.GetCachedPropertyValue(AutomationElement.BoundingRectangleProperty);
      if (r.IsEmpty) continue;
      r.Intersect(new System.Windows.Rect(Math.Max(mon.Left, win.Left), Math.Max(mon.Top, win.Top),
        Math.Max(0, Math.Min(mon.Right, win.Right) - Math.Max(mon.Left, win.Left)), Math.Max(0, Math.Min(mon.Bottom, win.Bottom) - Math.Max(mon.Top, win.Top))));
      if (!r.IsEmpty && (ControlType)e.GetCachedPropertyValue(AutomationElement.ControlTypeProperty) != ControlType.Document)
        foreach (var d in docs)
          if (d.IntersectsWith(r) && !d.Contains(r)) { r = ClipToDocuments(e, root, r); break; }
      if (r.IsEmpty || r.Width < 2 || r.Height < 2) continue;
      double cx = r.X + r.Width / 2, cy = r.Y + r.Height / 2;
      // 中心被别的窗口（置顶的窗口）挡住的不列：点下去点到的是挡住它的。同一个进程的弹出窗口（下拉列表）不算挡住
      IntPtr top = RootAt((int)cx, (int)cy);
      if (top != h && PidOf(top) != pid) continue;
      bool inRow = false;
      foreach (var row in rows) if (row.Contains(cx, cy)) { inRow = true; break; }
      if (inRow) continue;
      var type = (ControlType)e.GetCachedPropertyValue(AutomationElement.ControlTypeProperty);
      if (type == ControlType.ListItem || type == ControlType.DataItem) {
        bool hasLink = false;
        foreach (var l in links) if (r.Contains(l)) { hasLink = true; break; }
        if (hasLink) continue;
        rows.Add(r);
      }
      string flags = "", value = "";
      var v = e.GetCachedPropertyValue(ValuePattern.ValueProperty, true) as string;
      if (v != null && !(bool)e.GetCachedPropertyValue(AutomationElement.IsPasswordProperty)) { value = v; flags += "v"; }
      // 文档没有 ValuePattern 时（记事本、Word）从 TextPattern 读开头；网页的 document 有 ValuePattern（网址），不读整页文字
      if (v == null && type == ControlType.Document) {
        object tp;
        try {
          if (e.TryGetCurrentPattern(TextPattern.Pattern, out tp)) { value = ((TextPattern)tp).DocumentRange.GetText(DOC_CHARS); flags += "v"; }
        } catch (Exception) {}
      }
      var t = e.GetCachedPropertyValue(TogglePattern.ToggleStateProperty, true);
      if (t is ToggleState) flags += (ToggleState)t == ToggleState.On ? "c" : "u";
      var sel = e.GetCachedPropertyValue(SelectionItemPattern.IsSelectedProperty, true);
      if (sel is bool && (bool)sel) flags += "s";
      if (!(bool)e.GetCachedPropertyValue(AutomationElement.IsEnabledProperty)) flags += "d";
      if (web && inWeb.Contains(RuntimeKey(e))) flags += "w";
      string scroll = "";
      var vs = e.GetCachedPropertyValue(ScrollPattern.VerticallyScrollableProperty, true);
      if (vs is bool && (bool)vs) {
        var pct = e.GetCachedPropertyValue(ScrollPattern.VerticalScrollPercentProperty, true);
        var view = e.GetCachedPropertyValue(ScrollPattern.VerticalViewSizeProperty, true);
        if (pct is double && view is double && (double)pct >= 0)
          scroll = ((double)pct).ToString("0.#", System.Globalization.CultureInfo.InvariantCulture) + "," + ((double)view).ToString("0.#", System.Globalization.CultureInfo.InvariantCulture);
      }
      string role = type.ProgrammaticName.Substring(12).ToLowerInvariant();
      sb.Append(' ').Append(role).Append('|').Append((int)r.X).Append('|').Append((int)r.Y).Append('|').Append((int)r.Width).Append('|').Append((int)r.Height)
        .Append('|').Append(flags).Append('|').Append(B64((string)e.GetCachedPropertyValue(AutomationElement.NameProperty))).Append('|').Append(B64(value)).Append('|').Append(scroll);
      n++;
    }
    return sb.ToString();
  }

  // 前台窗口里看得见的文字（Text 控件：网页的段落、聊天记录、标签），按控件树的顺序，合计最多 maxChars 个字符。
  // 回复 "OK 文字 文字 ..."，每段是 base64 的 UTF-8（截到 DOC_CHARS）。和控件名重复的由 TS 那边去掉
  static Condition textCond;
  static CacheRequest textCache;
  static string Texts(int maxChars) {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return "OK";
    if (textCond == null) {
      textCond = new AndCondition(new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text), new PropertyCondition(AutomationElement.IsOffscreenProperty, false));
      textCache = new CacheRequest();
      textCache.Add(AutomationElement.NameProperty);
      textCache.Add(AutomationElement.BoundingRectangleProperty);
    }
    var root = AutomationElement.FromHandle(h);
    if (seen.Add(h.ToInt64())) Thread.Sleep(300);
    AutomationElementCollection found;
    using (textCache.Activate()) found = root.FindAll(TreeScope.Descendants, textCond);
    var mon = MonitorRect(MonitorFromWindow(h, 1));
    var sb = new StringBuilder("OK");
    int total = 0;
    foreach (AutomationElement e in found) {
      var r = (System.Windows.Rect)e.GetCachedPropertyValue(AutomationElement.BoundingRectangleProperty);
      if (r.IsEmpty || r.Width < 2 || r.Height < 2) continue;
      double cx = r.X + r.Width / 2, cy = r.Y + r.Height / 2;
      if (cx < mon.Left || cy < mon.Top || cx >= mon.Right || cy >= mon.Bottom) continue;
      var name = ((string)e.GetCachedPropertyValue(AutomationElement.NameProperty) ?? "").Trim();
      if (name.Length == 0) continue;
      total += Math.Min(name.Length, DOC_CHARS);
      if (total > maxChars) break;
      sb.Append(' ').Append(B64(name));
    }
    return sb.ToString();
  }

  // 前台窗口里整篇的文字（网页、记事本），包括滚出屏幕的部分：最大的那个有 TextPattern 的 document 读全文；
  // 没有的话把所有文字控件（不管在不在屏幕上）连起来。回复 "OK 截断了(1|0) base64"，没有能读的东西时只有 "OK"
  static string Page(int maxChars) {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return "OK";
    var root = AutomationElement.FromHandle(h);
    if (seen.Add(h.ToInt64())) Thread.Sleep(300);
    string text = null;
    AutomationElement best = null;
    double area = 0;
    foreach (AutomationElement d in root.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document))) {
      try {
        var r = d.Current.BoundingRectangle;
        if (r.IsEmpty || r.Width * r.Height <= area || !(bool)d.GetCurrentPropertyValue(AutomationElement.IsTextPatternAvailableProperty)) continue;
        best = d; area = r.Width * r.Height;
      } catch (ElementNotAvailableException) {}
    }
    if (best != null) {
      try { text = ((TextPattern)best.GetCurrentPattern(TextPattern.Pattern)).DocumentRange.GetText(maxChars + 1); } catch (Exception) {}
    }
    if (string.IsNullOrWhiteSpace(text)) {
      var sb = new StringBuilder();
      var cond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text);
      foreach (AutomationElement e in root.FindAll(TreeScope.Descendants, cond)) {
        string name;
        try { name = (e.Current.Name ?? "").Trim(); } catch (ElementNotAvailableException) { continue; }
        if (name.Length == 0) continue;
        sb.Append(name).Append('\n');
        if (sb.Length > maxChars) break;
      }
      text = sb.ToString();
    }
    if (string.IsNullOrWhiteSpace(text)) return "OK";
    bool cut = text.Length > maxChars;
    if (cut) text = text.Substring(0, maxChars);
    // 读不到的：图片里的字（截图、海报；头像、图标这种小图不算），点了才出来的折叠内容（"展开全文"这类按钮）
    int images = 0;
    // 每个展开按钮和它前面最近的一段文字（"名字\t前面的文字"一行一个）：前面那段没断（linux.sb 的长帖），藏着的字其实已经在 text 里，
    // 网页只是在屏幕上截短了；子会话照"点了再读"去点就白费一轮，不点又不知道漏没漏（2026-12-04）
    var expanders = new StringBuilder();
    int expanderCount = 0;
    string lastExpander = null;
    var scope = best ?? root;
    // 每张大图的名字和它前面最近的一段文字（"名字\t前面的文字"一行一个）：只说"有几张图"时，模型不知道点开的"展开全文"里多出来的就是一张图，
    // linux.sb 上又是右键、开新标签页看图，最后开了开发者工具（2026-12-04）。和 scroll 的 after 一样按界面上的先后找前面的文字，不管页面怎么组织
    var pictures = new StringBuilder();
    try {
      var picCache = new CacheRequest();
      picCache.Add(AutomationElement.NameProperty);
      picCache.Add(AutomationElement.ControlTypeProperty);
      picCache.Add(AutomationElement.BoundingRectangleProperty);
      AutomationElementCollection found;
      using (picCache.Activate())
        found = scope.FindAll(TreeScope.Descendants, new OrCondition(new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Image), new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text),
          new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button), new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Hyperlink)));
      string lastText = "";
      foreach (AutomationElement e in found) {
        var n = ((string)e.GetCachedPropertyValue(AutomationElement.NameProperty) ?? "").Trim().Replace('\t', ' ').Replace('\n', ' ');
        var type = (ControlType)e.GetCachedPropertyValue(AutomationElement.ControlTypeProperty);
        if (type != ControlType.Image) {
          bool more = n.Length > 0 && n.Length <= 30 && More.IsMatch(n);
          if (more || (n.Length > 0 && n.Length <= 12 && Expander.IsMatch(n))) {
            // 按钮和它里面同名的文字控件是一个：前面的文字一样就只算一次
            var line = n + "\t" + lastText + (more ? "\t1" : "");
            if (line != lastExpander && expanderCount < EXPANDERS_LISTED) { expanders.Append(line).Append('\n'); expanderCount++; }
            lastExpander = line;
          } else if (type == ControlType.Text && n.Length > 0) lastText = n.Length > 40 ? "…" + n.Substring(n.Length - 40) : n;
          continue;
        }
        var r = (System.Windows.Rect)e.GetCachedPropertyValue(AutomationElement.BoundingRectangleProperty);
        if (r.IsEmpty || r.Width < 120 || r.Height < 80) continue;
        images++;
        if (images <= PICTURES_LISTED) pictures.Append(n.Length > 60 ? n.Substring(0, 60) + "…" : n).Append('\t').Append(lastText).Append('\n');
      }
    } catch (Exception) {}
    // 页面还没滚到底（1）、到底了或滚不动（0）、不知道（-）：往下滚才加载的回复、评论不在 text 里，linux.sb 一帖 246 条回复只读到 1 条，
    // 子会话没去滚（2026-12-04）。Chrome 的网页 document 有 ScrollPattern
    string below = "-";
    try {
      object sp;
      if (best != null && best.TryGetCurrentPattern(ScrollPattern.Pattern, out sp)) {
        var s = ((ScrollPattern)sp).Current;
        below = s.VerticallyScrollable && s.VerticalScrollPercent >= 0 && s.VerticalScrollPercent < 99 ? "1" : "0";
      }
    } catch (Exception) {}
    // 标题够长的链接和它的网址（"标题\t网址"一行一个）：整页的文字里没有网址，linux.sb 上子会话照着标题猜帖子编号，打开了 404 和别的帖子
    var links = new StringBuilder();
    var urls = new HashSet<string>();
    try {
      var linkCache = new CacheRequest();
      linkCache.Add(AutomationElement.NameProperty);
      linkCache.Add(ValuePattern.ValueProperty);
      AutomationElementCollection found;
      using (linkCache.Activate()) found = scope.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Hyperlink));
      foreach (AutomationElement e in found) {
        var n = ((string)e.GetCachedPropertyValue(AutomationElement.NameProperty) ?? "").Trim();
        var u = e.GetCachedPropertyValue(ValuePattern.ValueProperty, true) as string;
        if (n.Length < LINK_MIN || u == null || !u.StartsWith("http") || !urls.Add(u)) continue;
        if (links.Length + n.Length + u.Length > LINK_CHARS) break;
        links.Append(n.Replace('\t', ' ').Replace('\n', ' ')).Append('\t').Append(u).Append('\n');
      }
    } catch (Exception) {}
    return "OK " + (cut ? "1" : "0") + " " + Convert.ToBase64String(Encoding.UTF8.GetBytes(text)) + " " + images + " " + Convert.ToBase64String(Encoding.UTF8.GetBytes(expanders.ToString())) + " " + Convert.ToBase64String(Encoding.UTF8.GetBytes(links.ToString())) + " " + Convert.ToBase64String(Encoding.UTF8.GetBytes(pictures.ToString())) + " " + below;
  }
  // read 列出的展开按钮最多这么多个（每条评论下面都有一个时）
  const int EXPANDERS_LISTED = 10;
  // 链接的名字至少这么长才列（帖子、文章的标题；"首页""2""用户名"这种不列），网址加名字最多这么多个字符
  const int LINK_MIN = 8, LINK_CHARS = 6000;
  // read 列出的大图最多这么多张（名字和前面的文字），再多的只算个数
  const int PICTURES_LISTED = 10;
  static readonly System.Text.RegularExpressions.Regex Expander = new System.Text.RegularExpressions.Regex(
    @"^(展开(全文|全部|更多|阅读)?|查看(全文|全部|更多)|阅读全文|显示(全部|更多)|全文|(show|read|see|view) (more|all)|expand|more)\W*$", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
  // 折叠起来、点了才加载的回复、评论（"展开剩余 5 条回复"），同 dom.js 的 MORE：后面的内容一定不在页面里（行尾标 1）
  static readonly System.Text.RegularExpressions.Regex More = new System.Text.RegularExpressions.Regex(
    @"^((展开|查看|显示|加载)(剩余|全部|更多|其余|其他)?\s*\d*\s*条?(回复|评论|楼层?|讨论|答案)|(点击)?加载更多(回复|评论|内容)?|load more( \w+)?|(show|view|see|load) (\d+ )?(more |all |previous |earlier |older |remaining )?(\d+ )?(replies|comments|answers|messages)|\d+ more (replies|comments|answers))\W*$", System.Text.RegularExpressions.RegexOptions.IgnoreCase);

  // OCR 用的图：前台窗口（裁到它所在的显示器）放大 scale 倍（Windows 的 OCR 认小字不准，界面上 12–14 px 的字放大以后好得多）。
  // OCR 本身是 WinRT，Add-Type 编的 C# 引用不到，在 PowerShell 那边做（见 SCRIPT 的 ocr）
  public static Bitmap OcrImage(double scale, out int left, out int top) {
    IntPtr h = GetForegroundWindow();
    var m = ActiveMonitor();
    RECT r;
    if (h == IntPtr.Zero || !GetWindowRect(h, out r)) r = m;
    int x = Math.Max(m.Left, r.Left), y = Math.Max(m.Top, r.Top), w = Math.Min(m.Right, r.Right) - x, hh = Math.Min(m.Bottom, r.Bottom) - y;
    if (w < 8 || hh < 8) { x = m.Left; y = m.Top; w = m.Right - m.Left; hh = m.Bottom - m.Top; }
    left = x; top = y;
    int sw = (int)Math.Round(w * scale), sh = (int)Math.Round(hh * scale);
    var full = new Bitmap(w, hh, PixelFormat.Format24bppRgb);
    using (var g = Graphics.FromImage(full)) g.CopyFromScreen(x, y, 0, 0, new Size(w, hh));
    var big = new Bitmap(sw, sh, PixelFormat.Format24bppRgb);
    using (var g = Graphics.FromImage(big)) { g.InterpolationMode = InterpolationMode.HighQualityBicubic; g.DrawImage(full, 0, 0, sw, sh); }
    // 留着给第二遍（OcrPatches）用
    if (ocrFull != null) ocrFull.Dispose();
    ocrFull = full; ocrLeft = x; ocrTop = y;
    return big;
  }

  // 第二遍 OCR：Windows 的 OCR 认不出单独的两三个字（"发送""确定""搜索""设置""登录""打开"，黑底白字、白底黑字都一样），
  // 前面接上一段字（"按钮："）就认得出。所以找出第一遍没读到、看着像字的块，每块一行"按钮：" + 这块（灰度；字比底亮时反过来，
  // 彩色按钮上的白字也成了白底黑字；拉满对比度），拼成一张图认一次。PatchRows 每行 7 个数：
  // 这一行在拼图里的上、下边，这块从哪个 x 开始（之前是"按钮："），这块在屏幕上的 x、y、宽、高。
  // FindPatches 找块，同时把第一遍的行接上紧挨着的、没认全的后半截（KnownBoxes）；块和行之后也交给模型读（见 Sheets）
  static Bitmap ocrFull;
  static int ocrLeft, ocrTop;
  static int[] lum;
  static List<Rectangle> patchBoxes = new List<Rectangle>();
  public static int[] PatchRows = new int[0];
  /** 第一遍的行（接上后半截以后），每行 x、y、宽、高，屏幕坐标 */
  public static int[] KnownBoxes = new int[0];
  /** 第一遍没读到的块，每块 x、y、宽、高，屏幕坐标 */
  public static int[] PatchBoxes = new int[0];
  const int INK = 48, LINE_RUN = 40, MAX_PATCHES = 40;

  public static void FindPatches(string known) {
    KnownBoxes = new int[0]; PatchBoxes = new int[0]; patchBoxes = new List<Rectangle>(); lum = null;
    var src = ocrFull;
    if (src == null) return;
    int w = src.Width, h = src.Height;
    var L = new int[w * h];
    lum = L;
    var bd = src.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
    var buf = new byte[bd.Stride * h];
    Marshal.Copy(bd.Scan0, buf, 0, buf.Length);
    src.UnlockBits(bd);
    for (int y = 0; y < h; y++) for (int x = 0; x < w; x++) {
      int i = y * bd.Stride + x * 3;
      L[y * w + x] = (buf[i] * 29 + buf[i + 1] * 150 + buf[i + 2] * 77) >> 8;
    }
    // 亮度跳变大的地方是字的笔画边（也有边框、分隔线、图标）
    var edge = new bool[w * h];
    for (int y = 0; y < h; y++) for (int x = 0; x < w; x++) {
      int i = y * w + x;
      if (x + 1 < w && Math.Abs(L[i] - L[i + 1]) >= INK) { edge[i] = true; edge[i + 1] = true; }
      if (y + 1 < h && Math.Abs(L[i] - L[i + w]) >= INK) { edge[i] = true; edge[i + w] = true; }
    }
    // 长的横线、竖线（边框、分隔线、按钮的轮廓）不是字
    for (int y = 0; y < h; y++) for (int x = 0; x < w; ) {
      if (!edge[y * w + x]) { x++; continue; }
      int e = x; while (e < w && edge[y * w + e]) e++;
      if (e - x > LINE_RUN) for (int k = x; k < e; k++) edge[y * w + k] = false;
      x = e;
    }
    for (int x = 0; x < w; x++) for (int y = 0; y < h; ) {
      if (!edge[y * w + x]) { y++; continue; }
      int e = y; while (e < h && edge[e * w + x]) e++;
      if (e - y > LINE_RUN) for (int k = y; k < e; k++) edge[k * w + x] = false;
      y = e;
    }
    // 第一遍读到的行不再读
    var read = new List<Rectangle>();
    foreach (var part in known.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries)) {
      var n = part.Split(',');
      var k = new Rectangle(int.Parse(n[0]) - ocrLeft, int.Parse(n[1]) - ocrTop, int.Parse(n[2]), int.Parse(n[3]));
      read.Add(k);
      for (int y = Math.Max(0, k.Y - 3); y < Math.Min(h, k.Bottom + 3); y++) for (int x = Math.Max(0, k.X - 3); x < Math.Min(w, k.Right + 3); x++) edge[y * w + x] = false;
    }
    // 横向连 4 px、纵向连 1 px：一个词的字连成一块，上下两行分开
    var mask = new bool[w * h];
    for (int y = 0; y < h; y++) for (int x = 0; x < w; x++) {
      if (!edge[y * w + x]) continue;
      for (int dy = -1; dy <= 1; dy++) for (int dx = -4; dx <= 4; dx++) {
        int yy = y + dy, xx = x + dx;
        if (yy >= 0 && yy < h && xx >= 0 && xx < w) mask[yy * w + xx] = true;
      }
    }
    var boxes = new List<Rectangle>();
    var seen = new bool[w * h];
    var queue = new Queue<int>();
    for (int s0 = 0; s0 < w * h && boxes.Count < MAX_PATCHES * 4; s0++) {
      if (!mask[s0] || seen[s0]) continue;
      int x1 = w, y1 = h, x2 = 0, y2 = 0, ink = 0;
      seen[s0] = true; queue.Enqueue(s0);
      while (queue.Count > 0) {
        int i = queue.Dequeue(), x = i % w, y = i / w;
        if (edge[i]) ink++;
        x1 = Math.Min(x1, x); y1 = Math.Min(y1, y); x2 = Math.Max(x2, x); y2 = Math.Max(y2, y);
        if (x > 0 && mask[i - 1] && !seen[i - 1]) { seen[i - 1] = true; queue.Enqueue(i - 1); }
        if (x + 1 < w && mask[i + 1] && !seen[i + 1]) { seen[i + 1] = true; queue.Enqueue(i + 1); }
        if (y > 0 && mask[i - w] && !seen[i - w]) { seen[i - w] = true; queue.Enqueue(i - w); }
        if (y + 1 < h && mask[i + w] && !seen[i + w]) { seen[i + w] = true; queue.Enqueue(i + w); }
      }
      int bw = x2 - x1 + 1, bh = y2 - y1 + 1;
      // 像一行字：高 8–60 px，不比高窄太多，笔画边够密
      if (bh < 8 || bh > 60 || bw < 8 || bw > 800 || bw < bh * 0.6 || ink < 0.06 * bw * bh) continue;
      // 字一行里有好几笔：每一行（像素行）平均穿过至少两段笔画边。头像被第一遍的行切下来的一段圆弧只有一段，不是字（接到一行上的后半截不看这个）
      int runs = 0;
      for (int y = y1; y <= y2; y++) { bool on = false; for (int x = x1; x <= x2; x++) { bool e2 = edge[y * w + x]; if (e2 && !on) runs++; on = e2; } }
      var box = new Rectangle(x1, y1, bw, bh);
      // 和第一遍读到的一行在同一行、隔不到一个字：多半是那一行没认全的后半截（"蔻依小猪"认成"蔻依刂"，框也短），单独认出来是乱的
      // 接到那一行的框上：交给模型读时它看得到整行
      bool tail = false;
      for (int j = 0; j < read.Count; j++) {
        var k = read[j];
        int overlap = Math.Min(box.Bottom, k.Bottom) - Math.Max(box.Y, k.Y);
        int gap = Math.Max(k.X - box.Right, box.X - k.Right);
        if (overlap > Math.Min(box.Height, k.Height) / 2 && gap < Math.Max(12, k.Height)) {
          tail = true;
          // 高矮差不多才是同一行的字；旁边的头像、图标高得多，不接（照旧不单独认）
          if (box.Height <= k.Height * 3 / 2 + 2 && k.Height <= box.Height * 3 / 2 + 2) read[j] = Rectangle.Union(k, box);
          break;
        }
      }
      if (!tail && runs >= 2 * bh) boxes.Add(box);
    }
    boxes.Sort((a, b) => a.Y != b.Y ? a.Y.CompareTo(b.Y) : a.X.CompareTo(b.X));
    if (boxes.Count > MAX_PATCHES) boxes.RemoveRange(MAX_PATCHES, boxes.Count - MAX_PATCHES);
    patchBoxes = boxes;
    KnownBoxes = Flatten(read);
    PatchBoxes = Flatten(boxes);
  }

  static int[] Flatten(List<Rectangle> rs) {
    var o = new int[rs.Count * 4];
    for (int i = 0; i < rs.Count; i++) { o[i * 4] = ocrLeft + rs[i].X; o[i * 4 + 1] = ocrTop + rs[i].Y; o[i * 4 + 2] = rs[i].Width; o[i * 4 + 3] = rs[i].Height; }
    return o;
  }

  // 一块的指纹（FNV-1a，亮度去掉低 3 位）：画面没变的块不用再请模型读
  public static string RegionHash(int sx, int sy, int bw, int bh) {
    var L = lum;
    if (L == null || ocrFull == null) return "0";
    int w = ocrFull.Width, h = ocrFull.Height;
    uint f = 2166136261;
    f = (f ^ (uint)bw) * 16777619; f = (f ^ (uint)bh) * 16777619;
    for (int y = Math.Max(0, sy - ocrTop); y < Math.Min(h, sy - ocrTop + bh); y++)
      for (int x = Math.Max(0, sx - ocrLeft); x < Math.Min(w, sx - ocrLeft + bw); x++) f = (f ^ (uint)(L[y * w + x] >> 3)) * 16777619;
    return f.ToString("x8");
  }

  public static Bitmap OcrPatches(double scale) {
    PatchRows = new int[0];
    var boxes = patchBoxes;
    var L = lum;
    if (boxes.Count == 0 || L == null) return null;
    int w = ocrFull.Width;

    // 每块一行：白底，"按钮："，再接这块
    const int GAP = 10, MARGIN = 6;
    var rows = new List<int>();
    var pieces = new List<Bitmap>();
    int cw = 0, ch = GAP;
    foreach (var b in boxes) {
      int textH = Math.Max(8, b.Height - 2);
      int pw, rh;
      Bitmap row;
      using (var font = new Font("Microsoft YaHei UI", Math.Min(48f, textH * 1.05f), GraphicsUnit.Pixel)) {
        using (var tmp = new Bitmap(1, 1)) using (var tg = Graphics.FromImage(tmp)) pw = (int)Math.Ceiling(tg.MeasureString("按钮：", font).Width);
        rh = Math.Max(b.Height, font.Height) + 8;
        row = new Bitmap(MARGIN + pw + b.Width + MARGIN, rh, PixelFormat.Format24bppRgb);
        using (var g = Graphics.FromImage(row)) {
          g.Clear(Color.White);
          g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
          g.DrawString("按钮：", font, Brushes.Black, MARGIN, (rh - font.Height) / 2f);
        }
      }
      // 这块的亮度：四周一圈是底；字比底亮时反过来；再拉满
      long edgeSum = 0, edgeN = 0, all = 0;
      for (int y = 0; y < b.Height; y++) for (int x = 0; x < b.Width; x++) {
        int l = L[(b.Y + y) * w + b.X + x];
        all += l;
        if (x == 0 || y == 0 || x == b.Width - 1 || y == b.Height - 1) { edgeSum += l; edgeN++; }
      }
      bool light = edgeSum / Math.Max(1, edgeN) < all / (b.Width * b.Height);
      int lo = 255, hi = 0;
      for (int y = 0; y < b.Height; y++) for (int x = 0; x < b.Width; x++) {
        int l = L[(b.Y + y) * w + b.X + x]; if (light) l = 255 - l;
        lo = Math.Min(lo, l); hi = Math.Max(hi, l);
      }
      int span = Math.Max(1, hi - lo), oy = (rh - b.Height) / 2;
      // 画好"按钮："的这一行拷出来，写进这块的像素，再拷回去
      var rr = row.LockBits(new Rectangle(0, 0, row.Width, rh), ImageLockMode.ReadWrite, PixelFormat.Format24bppRgb);
      var pd = new byte[rr.Stride * rh];
      Marshal.Copy(rr.Scan0, pd, 0, pd.Length);
      for (int y = 0; y < b.Height; y++) for (int x = 0; x < b.Width; x++) {
        int l = L[(b.Y + y) * w + b.X + x]; if (light) l = 255 - l;
        byte v = (byte)((l - lo) * 255 / span);
        int i = (oy + y) * rr.Stride + (MARGIN + pw + x) * 3;
        pd[i] = pd[i + 1] = pd[i + 2] = v;
      }
      Marshal.Copy(pd, 0, rr.Scan0, pd.Length);
      row.UnlockBits(rr);
      pieces.Add(row);
      rows.AddRange(new[] { ch, ch + rh, MARGIN + pw, ocrLeft + b.X, ocrTop + b.Y, b.Width, b.Height });
      cw = Math.Max(cw, row.Width);
      ch += rh + GAP;
    }
    var sheet = new Bitmap((int)Math.Round(cw * scale), (int)Math.Round(ch * scale), PixelFormat.Format24bppRgb);
    using (var g = Graphics.FromImage(sheet)) {
      g.Clear(Color.White);
      g.InterpolationMode = InterpolationMode.HighQualityBicubic;
      for (int k = 0; k < pieces.Count; k++) {
        g.DrawImage(pieces[k], 0f, (float)(rows[k * 7] * scale), (float)(pieces[k].Width * scale), (float)(pieces[k].Height * scale));
        pieces[k].Dispose();
      }
    }
    PatchRows = rows.ToArray();
    return sheet;
  }

  // 交给模型读的拼图：上一次 ocr 截的图里的这些块（"x,y,w,h,编号;..."，屏幕坐标），每块一条，左边是编号，原色，
  // 放大到字高约 64 px（最多 5 倍：12 px 的"寇""蔻"放大到 34 px 时 egg-alpha-004 分不清，一张图里的全读成同一个），一列高到 SHEET_H 就换列，宽到 SHEET_W 就换一张。回复 "OK base64(PNG) base64 ..."
  const int SHEET_W = 1400, SHEET_H = 1400, STRIP_W = 1000, LABEL_W = 46, PAD = 3, STRIP_GAP = 8;

  static string Sheets(string spec) {
    var src = ocrFull;
    if (src == null) return "ERR nothing was read from the screen yet";
    var strips = new List<Bitmap>();
    using (var font = new Font("Arial", 16f, FontStyle.Bold, GraphicsUnit.Pixel)) {
      foreach (var part in spec.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries)) {
        var n = part.Split(',');
        var r = Rectangle.Intersect(
          new Rectangle(int.Parse(n[0]) - ocrLeft - PAD, int.Parse(n[1]) - ocrTop - PAD, int.Parse(n[2]) + 2 * PAD, int.Parse(n[3]) + 2 * PAD),
          new Rectangle(0, 0, src.Width, src.Height));
        if (r.Width < 2 || r.Height < 2) continue;
        double s = Math.Max(1.0, Math.Min(5.0, 64.0 / r.Height));
        if (r.Width * s > STRIP_W) s = (double)STRIP_W / r.Width;
        int cw = Math.Max(1, (int)Math.Round(r.Width * s)), chh = Math.Max(1, (int)Math.Round(r.Height * s));
        int sh = Math.Max(chh, 24) + 2;
        var strip = new Bitmap(LABEL_W + cw + 2, sh, PixelFormat.Format24bppRgb);
        using (var g = Graphics.FromImage(strip)) {
          g.Clear(Color.FromArgb(160, 160, 160));
          using (var red = new SolidBrush(Color.FromArgb(180, 20, 20))) g.FillRectangle(red, 0, 0, LABEL_W, sh);
          var label = n[4];
          var size = g.MeasureString(label, font);
          g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
          g.DrawString(label, font, Brushes.White, (LABEL_W - size.Width) / 2f, (sh - size.Height) / 2f);
          g.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g.PixelOffsetMode = PixelOffsetMode.HighQuality;
          g.DrawImage(src, new Rectangle(LABEL_W + 1, 1 + (sh - 2 - chh) / 2, cw, chh), r, GraphicsUnit.Pixel);
        }
        strips.Add(strip);
      }
    }
    var outSheets = new StringBuilder("OK");
    int at = 0;
    while (at < strips.Count) {
      // 先排好这一张放得下的列
      var cols = new List<List<Bitmap>>();
      int width = 0;
      while (at < strips.Count) {
        var col = new List<Bitmap>();
        int ch = 0, cw = 0;
        int k = at;
        while (k < strips.Count && (col.Count == 0 || ch + STRIP_GAP + strips[k].Height <= SHEET_H)) { ch += (col.Count > 0 ? STRIP_GAP : 0) + strips[k].Height; cw = Math.Max(cw, strips[k].Width); col.Add(strips[k]); k++; }
        if (cols.Count > 0 && width + STRIP_GAP * 2 + cw > SHEET_W) break;
        width += (cols.Count > 0 ? STRIP_GAP * 2 : 0) + cw;
        cols.Add(col);
        at = k;
      }
      int height = 0;
      foreach (var col in cols) { int ch = 0; foreach (var b in col) ch += b.Height + STRIP_GAP; height = Math.Max(height, ch - STRIP_GAP); }
      using (var sheet = new Bitmap(Math.Max(1, width), Math.Max(1, height), PixelFormat.Format24bppRgb)) {
        using (var g = Graphics.FromImage(sheet)) {
          g.Clear(Color.White);
          int x = 0;
          foreach (var col in cols) {
            int y = 0, cw = 0;
            foreach (var b in col) { g.DrawImage(b, x, y, b.Width, b.Height); y += b.Height + STRIP_GAP; cw = Math.Max(cw, b.Width); }
            x += cw + STRIP_GAP * 2;
          }
        }
        using (var ms = new MemoryStream()) {
          sheet.Save(ms, ImageFormat.Png);
          outSheets.Append(' ').Append(Convert.ToBase64String(ms.ToArray()));
        }
      }
    }
    foreach (var b in strips) b.Dispose();
    return outSheets.ToString();
  }

  // 从这个点上的控件往外找第一个能上下滚的区域，滚到 pct（0 或 100）。回复 "OK 滚到的百分比"
  static string ScrollTo(int x, int y, double pct) {
    var e = AutomationElement.FromPoint(new System.Windows.Point(x, y));
    var walker = TreeWalker.ControlViewWalker;
    while (e != null) {
      object p;
      if (e.TryGetCurrentPattern(ScrollPattern.Pattern, out p)) {
        var sp = (ScrollPattern)p;
        if (sp.Current.VerticallyScrollable) {
          sp.SetScrollPercent(ScrollPattern.NoScroll, pct);
          return "OK " + sp.Current.VerticalScrollPercent.ToString("0.#", System.Globalization.CultureInfo.InvariantCulture);
        }
      }
      if (e == AutomationElement.RootElement) break;
      e = walker.GetParent(e);
    }
    return "ERR there is nothing that scrolls up and down at that point";
  }

  // 前台窗口里名字是（或包含）text 的东西滚到看得见的地方。read 读到的文字里提到、元素列表里没有的（屏幕外的"展开全文"、某条回复、某个链接），
  // 模型凭截图猜着滚：linux.sb 上滚两次、点开一张图片，按钮一直在屏幕下面（2026-12-04）。
  // 名字一样的优先，其次包含；按钮、链接这类能操作的优先，其次文字；同一档里取界面上最前的。
  // after：只要排在名字含这段文字的东西后面的。界面的树按先后排（网页就是正文的顺序，和 read 的文字一样），
  // 正文、每条评论、每个商品下面都有的"展开全文""查看详情"，靠前面的一句话分得开，不用知道页面怎么组织的。
  // 同名的有几个时，回复里带上每个前面最近的一段文字（最多 5 个），模型照着挑 after。
  // 一个都没有时，再在长列表里按名字找（ItemContainerPattern）：资源管理器这类列表只有滚到附近的项才在树里，这样找得到还没生成的项。
  // 先请它自己滚进来（ScrollItemPattern）；还看不见时用滚轮：先滚一格量出一格多少像素，再按距离一次滚过去，最多试三次。
  // 回复 "OK base64(名字) 类型 同档的个数 看得见(1|0) base64(每个前面的文字，一行一个)"
  static string Reveal(string text, string after) {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return "ERR there is no active window";
    var root = AutomationElement.FromHandle(h);
    var c = new CacheRequest();
    c.Add(AutomationElement.NameProperty);
    c.Add(AutomationElement.ControlTypeProperty);
    AutomationElementCollection all;
    using (c.Activate()) all = root.FindAll(TreeScope.Descendants, new NotCondition(new PropertyCondition(AutomationElement.NameProperty, "")));
    string want = text.Trim();
    after = (after ?? "").Trim();
    bool passed = after.Length == 0;
    AutomationElement best = null;
    int bestRank = 9;
    var prevs = new List<string>();
    string last = "";
    foreach (AutomationElement e in all) {
      var n = ((string)e.GetCachedPropertyValue(AutomationElement.NameProperty) ?? "").Trim();
      var ct = (ControlType)e.GetCachedPropertyValue(AutomationElement.ControlTypeProperty);
      // 网页本身（document）、窗口的名字里也有标题，不算
      bool frame = ct == ControlType.Document || ct == ControlType.Window || ct == ControlType.Pane;
      bool same = string.Equals(n, want, StringComparison.OrdinalIgnoreCase);
      bool match = !frame && passed && (same || n.IndexOf(want, StringComparison.OrdinalIgnoreCase) >= 0);
      if (match) {
        int rank = (same ? 0 : 2) + (Array.IndexOf(Operable, ct) >= 0 ? 0 : 1);
        if (rank < bestRank) { best = e; bestRank = rank; prevs.Clear(); }
        if (rank == bestRank) prevs.Add(last);
        continue;
      }
      if (!frame) last = n.Length > 50 ? "…" + n.Substring(n.Length - 50) : n;
      if (!passed && n.IndexOf(after, StringComparison.OrdinalIgnoreCase) >= 0) passed = true;
    }
    if (best == null && after.Length == 0) best = FindInLists(root, want);
    if (best == null) {
      // 错误信息只用 ASCII：辅助进程的输出不是 UTF-8，中文的名字回到 jade 是乱码（2026-12-04）；名字由 tool.ts 加上
      if (!passed) return "ERR nothing in the active window contains the after text";
      return "ERR nothing with that name is in the active window" + (after.Length > 0 ? " after that text" : "") +
        ": if it loads only when scrolled to (more comments, an endless list), scroll to the bottom or click \"load more\" first and try again";
    }
    int count = Math.Max(1, prevs.Count);
    string name = (best.Current.Name ?? "").Trim();
    string role = best.Current.ControlType.ProgrammaticName.Replace("ControlType.", "").ToLowerInvariant();
    // 能上下滚的最近一层外框：看得见是指在它（没有时是窗口）里面
    AutomationElement scroller = null;
    for (var p = TreeWalker.ControlViewWalker.GetParent(best); p != null && !Automation.Compare(p, root); p = TreeWalker.ControlViewWalker.GetParent(p)) {
      try { if ((bool)p.GetCurrentPropertyValue(AutomationElement.IsScrollPatternAvailableProperty) && (bool)p.GetCurrentPropertyValue(ScrollPattern.VerticallyScrollableProperty)) { scroller = p; break; } } catch (Exception) {}
    }
    Func<System.Windows.Rect> area = () => {
      var w = root.Current.BoundingRectangle;
      if (scroller == null) return w;
      var s = scroller.Current.BoundingRectangle;
      s.Intersect(w);
      return s;
    };
    // 中心在看得见的范围里时为 0，否则是要往下（正）或往上（负）挪的像素
    Func<double> away = () => {
      var r = best.Current.BoundingRectangle;
      var v = area();
      if (r.IsEmpty || v.IsEmpty) return 0;
      double cy = r.Y + r.Height / 2;
      if (cy >= v.Top + 8 && cy <= v.Bottom - 8) return 0;
      return cy - (v.Top + v.Height / 2);
    };
    object sip;
    try { if (away() != 0 && best.TryGetCurrentPattern(ScrollItemPattern.Pattern, out sip)) { ((ScrollItemPattern)sip).ScrollIntoView(); Thread.Sleep(300); } } catch (Exception) {}
    var va = area();
    int wx = (int)(va.X + va.Width / 2), wy = (int)(va.Y + va.Height / 2);
    double perNotch = 0;
    for (int tries = 0; tries < 3 && away() != 0 && !va.IsEmpty; tries++) {
      if (Own(RootAt(wx, wy))) return OWN_POINT;
      string busy = WaitForUser();
      if (busy != null) return busy;
      double before = away();
      int notches = perNotch > 0 ? (int)Math.Max(1, Math.Min(60, Math.Round(Math.Abs(before) / perNotch))) : 1;
      CursorTo(wx, wy);
      Thread.Sleep(30);
      Send(Mouse(0x800, unchecked((uint)(-120 * notches * Math.Sign(before)))));
      Thread.Sleep(perNotch > 0 ? 500 : 250);
      double moved = Math.Abs(before - away());
      if (moved < 1 && away() != 0) break;
      if (perNotch == 0) perNotch = moved / notches;
    }
    var listed = prevs.Count > 1 ? string.Join("\n", prevs.GetRange(0, Math.Min(5, prevs.Count))) : "";
    return "OK " + B64(name) + " " + role + " " + count + " " + (away() == 0 ? "1" : "0") + " " + Convert.ToBase64String(Encoding.UTF8.GetBytes(listed));
  }
  // 长列表（ItemContainerPattern）里名字正好是 name 的项，还没生成的先生成（VirtualizedItemPattern）；没有时 null
  static AutomationElement FindInLists(AutomationElement root, string name) {
    try {
      foreach (AutomationElement list in root.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.IsItemContainerPatternAvailableProperty, true))) {
        try {
          var item = ((ItemContainerPattern)list.GetCurrentPattern(ItemContainerPattern.Pattern)).FindItemByProperty(null, AutomationElement.NameProperty, name);
          if (item == null) continue;
          object vp;
          if (item.TryGetCurrentPattern(VirtualizedItemPattern.Pattern, out vp)) ((VirtualizedItemPattern)vp).Realize();
          return item;
        } catch (Exception) {}
      }
    } catch (Exception) {}
    return null;
  }

  // 列出过、当过前台的窗口：程序后来把它藏起来（ShowWindow SW_HIDE，常是缩到托盘：F-Box 按 esc，2026-12-05）时，
  // 窗口列表还列它，标 x，window 那步重新显示它。只记见过的：每个程序都有一堆从没显示过的隐藏顶层窗口，有标题、有边框，分不出来
  // 记下窗口所属的进程和类名：句柄号会被回收，换成别的程序从没显示过的隐藏窗口时对不上，不当作"程序藏起来的"
  // 也记在文件里（JADE_COMPUTER_SEEN，每个 jade 进程一个）：取消、超时会杀掉辅助进程，新起的照样认得之前见过、后来被程序藏起来的窗口
  static readonly Dictionary<long, string> everShown = new Dictionary<long, string>();
  static readonly string seenFile = Environment.GetEnvironmentVariable("JADE_COMPUTER_SEEN");
  static bool seenLoaded;
  static void LoadSeen() {
    if (seenLoaded) return;
    seenLoaded = true;
    if (string.IsNullOrEmpty(seenFile) || !File.Exists(seenFile)) return;
    try {
      foreach (var line in File.ReadAllLines(seenFile)) {
        int i = line.IndexOf(' ');
        long id;
        if (i > 0 && long.TryParse(line.Substring(0, i), out id) && IsWindow(new IntPtr(id))) everShown[id] = line.Substring(i + 1);
      }
    } catch { }
  }
  static string Sig(IntPtr h) {
    var c = new StringBuilder(64);
    GetClassName(h, c, c.Capacity);
    return PidOf(h) + ":" + c.ToString();
  }
  static void Seen(IntPtr h) {
    LoadSeen();
    long k = h.ToInt64();
    string sig = Sig(h), old;
    if (everShown.TryGetValue(k, out old) && old == sig) return;
    everShown[k] = sig;
    if (!string.IsNullOrEmpty(seenFile)) { try { File.AppendAllText(seenFile, k + " " + sig + "\n"); } catch { } }
  }
  static bool SeenBefore(IntPtr h) {
    LoadSeen();
    string sig;
    return everShown.TryGetValue(h.ToInt64(), out sig) && sig == Sig(h);
  }

  // 打开着的顶层窗口，同 alt+tab：看得见、没被 DWM 隐藏（别的虚拟桌面、挂起的 UWP）、有标题，
  // 不是工具窗口、没有所有者（对话框跟着主窗口），除非标了 WS_EX_APPWINDOW；不含 jade 自己的窗口和桌面。EnumWindows 按 Z 序，最近用过的在前
  static string Windows() {
    var exe = new Dictionary<uint, string>();
    IntPtr snap = CreateToolhelp32Snapshot(2, 0);
    if (snap != new IntPtr(-1)) {
      try {
        var e = new PROCESSENTRY32 { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32)) };
        for (bool ok = Process32First(snap, ref e); ok; ok = Process32Next(snap, ref e)) exe[e.th32ProcessID] = e.szExeFile;
      } finally { CloseHandle(snap); }
    }
    IntPtr fg = GetForegroundWindow();
    var sb = new StringBuilder("OK");
    LoadSeen();
    foreach (var k in new List<long>(everShown.Keys)) if (!IsWindow(new IntPtr(k))) everShown.Remove(k);
    EnumWindows((h, p) => {
      bool shown = IsWindowVisible(h);
      if ((!shown && !SeenBefore(h)) || Own(h)) return true;
      int cloaked;
      if (DwmGetCloaked(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      int ex = GetWindowLong(h, -20);
      bool app = (ex & 0x40000) != 0;
      if (!app && ((ex & 0x80) != 0 || GetWindow(h, 4) != IntPtr.Zero)) return true;
      var t = new StringBuilder(512);
      GetWindowText(h, t, t.Capacity);
      if (t.ToString().Trim().Length == 0) return true;
      var c = new StringBuilder(64);
      GetClassName(h, c, c.Capacity);
      if (c.ToString() == "Progman" || c.ToString() == "WorkerW" || c.ToString() == "Shell_TrayWnd") return true;
      string name;
      if (!exe.TryGetValue(PidOf(h), out name)) name = "";
      if (shown) Seen(h);
      sb.Append(" ").Append(h.ToInt64()).Append(",").Append(IsIconic(h) ? "m" : "").Append(h == fg ? "a" : "").Append(!shown ? "x" : !IsIconic(h) && !Showing(h, h == fg) ? "h" : "")
        .Append(",").Append(B64(name)).Append(",").Append(B64(t.ToString()));
      return true;
    }, IntPtr.Zero);
    return sb.ToString();
  }

  // 换到前台：Windows 只让前台进程换前台窗口，先挂到前台窗口的线程上（AttachThreadInput）；还不行就按一下 shift（最近一次输入是本进程的）再试
  static string Activate(long id) {
    IntPtr h = new IntPtr(id);
    if (!IsWindow(h)) return "ERR that window is no longer open: list the windows again";
    if (Own(h)) return "ERR that is the window jade runs in";
    // 辅助进程是隐藏着启动的（STARTF_USESHOWWINDOW + SW_HIDE），进程里头一次 ShowWindow 的参数会被换成 SW_HIDE：没起作用就再来一次
    if (!IsWindowVisible(h)) { ShowWindow(h, 5); if (!IsWindowVisible(h)) ShowWindow(h, 5); }
    if (IsIconic(h)) { ShowWindow(h, 9); if (IsIconic(h)) ShowWindow(h, 9); }
    for (int attempt = 0; attempt < 2 && GetForegroundWindow() != h; attempt++) {
      // shift 不用 alt：alt 松开时要是已经落到换上来的窗口里，Chrome 把焦点给菜单按钮，之后的方向键打开菜单
      if (attempt == 1) Send(Key(0x10, 0, 0), Key(0x10, 0, 2));
      IntPtr fg = GetForegroundWindow();
      uint pid;
      uint other = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, out pid), me = GetCurrentThreadId();
      bool attached = other != 0 && other != me && AttachThreadInput(me, other, true);
      try { BringWindowToTop(h); SetForegroundWindow(h); } finally { if (attached) AttachThreadInput(me, other, false); }
      for (int i = 0; i < 20 && GetForegroundWindow() != h; i++) Thread.Sleep(25);
    }
    return GetForegroundWindow() == h ? "OK" : "ERR Windows did not let that window come to the front";
  }

  // 用户最后一次动键鼠的时刻（clock 的毫秒）：低级钩子在自己的线程上记，注入的输入不算
  delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int id, HookProc proc, IntPtr mod, uint thread);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern int GetMessage(out HookMsg m, IntPtr h, uint min, uint max);
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput li);
  [DllImport("kernel32.dll")] static extern uint GetTickCount();
  [StructLayout(LayoutKind.Sequential)] struct HookMsg { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public int x, y; }
  [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint cbSize, dwTime; }
  static readonly System.Diagnostics.Stopwatch userClock = System.Diagnostics.Stopwatch.StartNew();
  static long lastUser = long.MinValue / 2;
  // SetCursorPos 产生的移动可能不带"注入"标志：jade 挪鼠标之后这一小会儿里的移动不算用户的
  static long ownMoveUntil;
  static HookProc keyHook, mouseHook;
  static Thread hookThread;
  // 钩子装上了没有（0 是没装上，GetLastError 记在 hookError）：idle 命令报出来，查问题用
  static long hooked;
  static int hookError;
  // 钩子最后一次被调用的时刻（注入的输入也算）和 jade 最后一次注入输入（SendInput、SetCursorPos）的时刻
  static long lastHook, lastInjected = long.MinValue / 2;
  // 钩子被 Windows 悄悄摘掉了（回调超过 LowLevelHooksTimeout 时，Windows 7 起不再调用也不说）：GetLastInputInfo 里有钩子没看到的输入
  static long hooksLost;
  // 这几个值和下面两句话在 driver.ts（三个平台一样）
  const int USER_QUIET_MS = ${USER_QUIET_MS};
  const int USER_WAIT_MS = ${USER_WAIT_MS};
  // 双击 Esc：用户上一次按下 Esc 的时刻、Esc 现在是不是按着（按住不放时钩子收到一串自动重复的按下，只算第一下；只在钩子线程上碰），
  // 停了没有（1：之后的键鼠命令回 STOP esc，resume 清掉）
  const int ESC_TWICE_MS = ${ESC_TWICE_MS};
  static long lastEsc = long.MinValue / 2;
  static bool escHeld;
  static long escStop;
  // 用户按着的键（0 是没有）、从什么时候按着、上一次按住够久之后松开的时刻
  const int HOLD_MS = ${HOLD_MS};
  const int HOLD_QUIET_MS = ${HOLD_QUIET_MS};
  static int heldKey;
  static long heldSince, lastHold = long.MinValue / 2;
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  static bool Holding() {
    long now = userClock.ElapsedMilliseconds;
    int key = Thread.VolatileRead(ref heldKey);
    // 松开的那一下可能没看到（锁屏、切到管理员权限的窗口）：再问一次系统
    if (key != 0 && (GetAsyncKeyState(key) & 0x8000) == 0) { Thread.VolatileWrite(ref heldKey, 0); key = 0; }
    return (key != 0 && now - Interlocked.Read(ref heldSince) >= HOLD_MS) || now - Interlocked.Read(ref lastHold) < HOLD_QUIET_MS;
  }
  static IntPtr KeyHook(int code, IntPtr w, IntPtr l) {
    // KBDLLHOOKSTRUCT.vkCode 在偏移 0，flags 在偏移 8：LLKHF_INJECTED 0x10
    if (code >= 0) Interlocked.Exchange(ref lastHook, userClock.ElapsedMilliseconds);
    if (code >= 0 && (Marshal.ReadInt32(l, 8) & 0x10) == 0) {
      long now = userClock.ElapsedMilliseconds;
      Interlocked.Exchange(ref lastUser, now);
      int vk = Marshal.ReadInt32(l, 0);
      bool up = w.ToInt64() == 0x101 || w.ToInt64() == 0x105;
      if (!up && heldKey != vk) {
        Interlocked.Exchange(ref heldSince, now);
        heldKey = vk;
      } else if (up && heldKey == vk) {
        if (now - heldSince >= HOLD_MS) Interlocked.Exchange(ref lastHold, now);
        heldKey = 0;
      }
      // 0x1b：VK_ESCAPE；w：0x100、0x104 按下，0x101、0x105 松开
      if (Marshal.ReadInt32(l, 0) == 0x1b) {
        long msg = w.ToInt64();
        if (msg == 0x101 || msg == 0x105) escHeld = false;
        else if ((msg == 0x100 || msg == 0x104) && !escHeld) {
          escHeld = true;
          if (now - Interlocked.Read(ref lastEsc) <= ESC_TWICE_MS) {
            Interlocked.Exchange(ref escStop, 1);
            Interlocked.Exchange(ref lastEsc, long.MinValue / 2);
          } else Interlocked.Exchange(ref lastEsc, now);
        }
      }
    }
    return CallNextHookEx(IntPtr.Zero, code, w, l);
  }
  static IntPtr MouseHook(int code, IntPtr w, IntPtr l) {
    // MSLLHOOKSTRUCT.flags 在偏移 12：LLMHF_INJECTED 0x1；w 是消息，0x200 是移动
    if (code >= 0) Interlocked.Exchange(ref lastHook, userClock.ElapsedMilliseconds);
    if (code >= 0 && (Marshal.ReadInt32(l, 12) & 0x1) == 0) {
      long now = userClock.ElapsedMilliseconds;
      if (!(w.ToInt64() == 0x200 && now < Interlocked.Read(ref ownMoveUntil))) Interlocked.Exchange(ref lastUser, now);
    }
    return CallNextHookEx(IntPtr.Zero, code, w, l);
  }
  static void StartHooks() {
    if (hookThread != null) return;
    // 钩子装上之前的输入：GetLastInputInfo（含注入的，这时 jade 还没动过键鼠）
    var li = new LastInput { cbSize = (uint)Marshal.SizeOf(typeof(LastInput)) };
    if (GetLastInputInfo(ref li)) lastUser = userClock.ElapsedMilliseconds - (long)unchecked(GetTickCount() - li.dwTime);
    keyHook = KeyHook;
    mouseHook = MouseHook;
    hookThread = new Thread(() => {
      IntPtr mod = GetModuleHandle(null);
      IntPtr k = SetWindowsHookEx(13, keyHook, mod, 0);
      if (k == IntPtr.Zero) hookError = Marshal.GetLastWin32Error();
      IntPtr ms = SetWindowsHookEx(14, mouseHook, mod, 0);
      if (ms == IntPtr.Zero) hookError = Marshal.GetLastWin32Error();
      Interlocked.Exchange(ref lastHook, userClock.ElapsedMilliseconds);
      Interlocked.Exchange(ref hooked, (k != IntPtr.Zero ? 1 : 0) + (ms != IntPtr.Zero ? 2 : 0));
      HookMsg m;
      while (GetMessage(out m, IntPtr.Zero, 0, 0) > 0) { }
    });
    hookThread.IsBackground = true;
    hookThread.Start();
  }
  static bool AtCorner() {
    POINT p;
    if (!GetCursorPos(out p)) return false;
    var cm = MonitorRect(MonitorFromPoint(p, 1));
    return p.X <= cm.Left + 2 && p.Y <= cm.Top + 2;
  }
  // 急停：双击过 Esc 回 STOP esc，鼠标在左上角回 STOP，都不是时 null
  static string Stopped() {
    if (Interlocked.Read(ref escStop) != 0) return "STOP esc";
    return AtCorner() ? "STOP" : null;
  }
  // 用户最后一次动键鼠的时刻。两个钩子都在时按钩子记的；没装上（SetWindowsHookEx 失败）或被 Windows 摘掉时退回 GetLastInputInfo：
  // 它也算注入的输入，分不出别的程序注入的，只能把 jade 自己注入之后一小会儿里的去掉；jade 正连着注入（打字）时也看不出用户的输入
  static long LastUser() {
    long user = Interlocked.Read(ref lastUser);
    var li = new LastInput { cbSize = (uint)Marshal.SizeOf(typeof(LastInput)) };
    if (!GetLastInputInfo(ref li)) return user;
    long now = userClock.ElapsedMilliseconds;
    long t = now - (long)unchecked(GetTickCount() - li.dwTime);
    if (Interlocked.Read(ref hooked) == 3 && Interlocked.Read(ref hooksLost) == 0) {
      // 有输入发生在钩子最后一次被调用之后 1 s 还多、过了 250 ms 钩子仍没看到：钩子没了（jade 自己注入的输入也算心跳）
      if (t - Interlocked.Read(ref lastHook) > 1000 && now - t >= 250) Interlocked.Exchange(ref hooksLost, 1);
      else return user;
    }
    return t > Interlocked.Read(ref lastInjected) + 150 ? Math.Max(user, t) : user;
  }
  // 用户最近 USER_QUIET_MS 里没动键鼠才往下做；动着就等，最多 USER_WAIT_MS。返回 null 是可以做
  static string WaitForUser() {
    long start = userClock.ElapsedMilliseconds;
    while (true) {
      long now = userClock.ElapsedMilliseconds;
      if (now - LastUser() >= USER_QUIET_MS) return null;
      string stop = Stopped();
      if (stop != null) return stop;
      if (now - start >= USER_WAIT_MS) return "ERR ${USER_BUSY}";
      Thread.Sleep(50);
    }
  }
  static void CursorTo(int x, int y) {
    Interlocked.Exchange(ref ownMoveUntil, userClock.ElapsedMilliseconds + 150);
    SetCursorPos(x, y);
    Interlocked.Exchange(ref lastInjected, userClock.ElapsedMilliseconds);
  }
  // 打字途中（since 以后）用户动了键鼠：他打的字会和 jade 的混在一起，回车可能把一半的话发出去
  const string USER_TYPED = "ERR ${USER_TYPED}";
  static bool UserSince(long since) { return LastUser() > since; }

  // 屏幕上的指示（mark）：jade 在操作桌面时，前台窗口所在的显示器一圈玉色边框和光晕，底下中间一行字说在做什么，做完说一声再消失。样子同网页里的
  // （jade-browser.ts 的 OVERLAY）。两个窗口（边框只在换显示器时重画，字每一步重画）在自己的线程上：鼠标穿透、不抢焦点、不进任务栏和 alt+tab，
  // WDA_EXCLUDEFROMCAPTURE 让截图里没有它（模型看到的、判断画面变没变的都是原来的屏幕）；系统不支持（Windows 10 2004 以前）时整个不显示
  [StructLayout(LayoutKind.Sequential)] struct SIZE { public int W, H; }
  [StructLayout(LayoutKind.Sequential, Pack = 1)] struct BLEND { public byte Op, Flags, Alpha, Format; }
  [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr h, uint affinity);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool SetProp(IntPtr h, string name, IntPtr v);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags);
  [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr h, IntPtr dst, ref POINT at, ref SIZE size, IntPtr src, ref POINT from, uint key, ref BLEND blend, uint flags);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr o);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr o);
  [DllImport("user32.dll")] static extern bool PostThreadMessage(uint thread, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref HookMsg m);
  [DllImport("user32.dll")] static extern IntPtr SetTimer(IntPtr h, IntPtr id, uint ms, IntPtr f);
  [DllImport("user32.dll")] static extern bool KillTimer(IntPtr h, IntPtr id);
  [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr m, int type, out uint x, out uint y);
  const string MARK_DONE = "jade \u00b7 done";
  const int MARK_DONE_MS = 2500;
  static readonly object markLock = new object();
  // 要显示的字：null 是藏起来；markWorking 时有边框
  static string markText;
  static bool markWorking;
  static IntPtr markMonitor;
  static uint markThread;
  static bool markStarted, markFailed;
  static string Mark(string[] a) {
    lock (markLock) {
      // 没在显示时不用说做完了（只看了看、在网页里做的）
      if (a[1] != "on" && !markWorking) return "OK";
      markWorking = a[1] == "on";
      markText = markWorking ? "jade \u00b7 " + Encoding.UTF8.GetString(Convert.FromBase64String(a.Length > 2 ? a[2] : "")) : a[1] == "done" ? MARK_DONE : null;
      if (markWorking) markMonitor = MonitorFromWindow(GetForegroundWindow(), 1);
      if (markFailed) return "OK";
      if (!markStarted) {
        markStarted = true;
        var t = new Thread(MarkLoop);
        t.IsBackground = true;
        t.Start();
      } else if (markThread != 0) PostThreadMessage(markThread, 0x8001, IntPtr.Zero, IntPtr.Zero);
    }
    return "OK";
  }
  static IntPtr MarkWindow() {
    // WS_EX_LAYERED | TRANSPARENT | TOPMOST | TOOLWINDOW | NOACTIVATE，WS_POPUP
    IntPtr h = CreateWindowEx(0x80000 | 0x20 | 0x8 | 0x80 | 0x8000000, "STATIC", "", 0x80000000, 0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    if (h == IntPtr.Zero || !SetWindowDisplayAffinity(h, 0x11)) return IntPtr.Zero;
    // 盖满显示器的窗口别被任务栏当成全屏程序
    SetProp(h, "NonRudeHWND", new IntPtr(1));
    return h;
  }
  static void MarkLoop() {
    try {
      IntPtr frame = MarkWindow(), line = MarkWindow();
      if (frame == IntPtr.Zero || line == IntPtr.Zero) { lock (markLock) markFailed = true; return; }
      HookMsg m;
      IntPtr timer = IntPtr.Zero, framed = IntPtr.Zero;
      // 记下线程号以后来的才发得过来，之前改的在这里第一次画时看到
      lock (markLock) markThread = GetCurrentThreadId();
      for (bool draw = true; ; ) {
        if (draw) {
          string text; bool working; IntPtr mon;
          lock (markLock) { text = markText; working = markWorking; mon = markMonitor; }
          if (timer != IntPtr.Zero) { KillTimer(IntPtr.Zero, timer); timer = IntPtr.Zero; }
          uint dx, dy;
          float k = GetDpiForMonitor(mon, 0, out dx, out dy) == 0 ? dx / 96f : 1f;
          if (working && framed != mon) { DrawFrame(frame, MonitorRect(mon), k); framed = mon; }
          if (text != null) DrawLine(line, mon, k, text);
          // SWP_NOSIZE | NOMOVE | NOACTIVATE，加 SHOWWINDOW 或 HIDEWINDOW；每一步都放到最上面：别的置顶窗口可能后来才开
          SetWindowPos(frame, new IntPtr(-1), 0, 0, 0, 0, 0x13u | (working ? 0x40u : 0x80u));
          SetWindowPos(line, new IntPtr(-1), 0, 0, 0, 0, 0x13u | (text != null ? 0x40u : 0x80u));
          if (!working && text != null) timer = SetTimer(IntPtr.Zero, IntPtr.Zero, MARK_DONE_MS, IntPtr.Zero);
        }
        if (GetMessage(out m, IntPtr.Zero, 0, 0) <= 0) return;
        draw = m.hwnd == IntPtr.Zero && m.message == 0x8001;
        if (m.hwnd == IntPtr.Zero && m.message == 0x113 && m.wParam == timer) {
          lock (markLock) if (!markWorking) { markText = null; draw = true; }
        }
        if (!draw) DispatchMessage(ref m);
      }
    } catch (Exception) { lock (markLock) markFailed = true; }
  }
  // 把带透明度的图放到窗口上（位置是虚拟桌面的物理像素）
  static void Layer(IntPtr h, Bitmap b, int x, int y) {
    IntPtr screen = GetDC(IntPtr.Zero), dc = CreateCompatibleDC(screen), bmp = b.GetHbitmap(Color.FromArgb(0)), old = SelectObject(dc, bmp);
    try {
      var at = new POINT { X = x, Y = y };
      var from = new POINT();
      var size = new SIZE { W = b.Width, H = b.Height };
      var blend = new BLEND { Alpha = 255, Format = 1 };
      UpdateLayeredWindow(h, screen, ref at, ref size, dc, ref from, 0, ref blend, 2);
    } finally { SelectObject(dc, old); DeleteObject(bmp); DeleteDC(dc); ReleaseDC(IntPtr.Zero, screen); }
  }
  static void DrawFrame(IntPtr h, RECT r, float k) {
    int w = r.Right - r.Left, hh = r.Bottom - r.Top, edge = Math.Max(2, (int)Math.Round(4 * k)), glow = (int)Math.Round(30 * k);
    using (var b = new Bitmap(w, hh, PixelFormat.Format32bppPArgb)) {
      using (var g = Graphics.FromImage(b))
        for (int i = 0; i < edge + glow; i++) {
          double fade = 1 - (double)(i - edge) / glow;
          using (var pen = new Pen(Color.FromArgb(i < edge ? 255 : (int)(170 * fade * fade), 0, 168, 107))) g.DrawRectangle(pen, i, i, w - 1 - 2 * i, hh - 1 - 2 * i);
        }
      Layer(h, b, r.Left, r.Top);
    }
  }
  static void DrawLine(IntPtr h, IntPtr mon, float k, string text) {
    var info = new MONITORINFO { cbSize = Marshal.SizeOf(typeof(MONITORINFO)) };
    // 不挡任务栏：按工作区放
    RECT r = GetMonitorInfo(mon, ref info) ? info.rcWork : MonitorRect(mon);
    using (var font = new Font("Segoe UI", 13 * k, FontStyle.Bold, GraphicsUnit.Pixel))
    using (var one = new Bitmap(1, 1))
    using (var f = new StringFormat(StringFormatFlags.NoWrap) { Trimming = StringTrimming.EllipsisCharacter, LineAlignment = StringAlignment.Center, Alignment = StringAlignment.Center }) {
      text = text.Replace('\r', ' ').Replace('\n', ' ');
      float need;
      using (var g = Graphics.FromImage(one)) need = g.MeasureString(text, font, int.MaxValue, f).Width;
      int pad = (int)(14 * k), w = Math.Min((int)Math.Ceiling(need) + 2 * pad, (int)((r.Right - r.Left) * 0.7)), hh = (int)(34 * k);
      using (var b = new Bitmap(w, hh, PixelFormat.Format32bppPArgb)) {
        using (var g = Graphics.FromImage(b))
        using (var pill = new GraphicsPath())
        using (var fill = new SolidBrush(Color.FromArgb(0, 116, 76))) {
          g.SmoothingMode = SmoothingMode.AntiAlias;
          g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
          pill.AddArc(0, 0, hh - 1, hh - 1, 90, 180);
          pill.AddArc(w - hh, 0, hh - 1, hh - 1, 270, 180);
          pill.CloseFigure();
          g.FillPath(fill, pill);
          g.DrawString(text, font, Brushes.White, new RectangleF(pad, 0, w - 2 * pad, hh), f);
        }
        Layer(h, b, r.Left + (r.Right - r.Left - w) / 2, r.Bottom - hh - (int)(20 * k));
      }
    }
  }

  public static string Run(string line) {
    StartHooks();
    var a = line.Split(' ');
    // 用户多久没动键鼠了（毫秒）、钩子装上了哪些（1 键盘、2 鼠标）、装不上时的错误码：只读，查问题用
    // 第四项 1 表示钩子被 Windows 摘掉了（这时和没装上一样，按 GetLastInputInfo 算）
    if (a[0] == "idle") return "OK " + (userClock.ElapsedMilliseconds - LastUser()) + " " + Interlocked.Read(ref hooked) + " " + hookError + " " + Interlocked.Read(ref hooksLost);
    if (a[0] == "holding") return Holding() ? "OK 1" : "OK 0";
    if (a[0] == "shot") return a.Length > 4 ? Shot(int.Parse(a[1]), int.Parse(a[2]), int.Parse(a[3]), int.Parse(a[4])) : Shot(int.Parse(a[1]), a.Length > 2 ? int.Parse(a[2]) : 0);
    if (a[0] == "labels") return Labels(int.Parse(a[1]), a.Length > 2 ? a[2] : "");
    if (a[0] == "zoom") {
      var ic = System.Globalization.CultureInfo.InvariantCulture;
      return Zoom(int.Parse(a[1]), int.Parse(a[2]), int.Parse(a[3]), int.Parse(a[4]), int.Parse(a[5]), int.Parse(a[6]),
        double.Parse(a[7], ic), double.Parse(a[8], ic), double.Parse(a[9], ic), a.Length > 10 ? a[10] : "");
    }
    // 只拼图，不碰屏幕：不看急停、不等用户
    if (a[0] == "board") return Board(int.Parse(a[1]), int.Parse(a[2]), int.Parse(a[3]), int.Parse(a[4]), int.Parse(a[5]), int.Parse(a[6]), a[7], a[8]);
    if (a[0] == "frames") return Frames(int.Parse(a[1]), int.Parse(a[2]), int.Parse(a[3]), int.Parse(a[4]), int.Parse(a[5]), int.Parse(a[6]), int.Parse(a[7]), int.Parse(a[8]), a.Length > 9 ? a[9] : "-", a.Length > 10 ? a[10] : "fg");
    if (a[0] == "baseline") return Baseline(a.Length > 1 && a[1] == "off");
    if (a[0] == "at") return At(int.Parse(a[1]), int.Parse(a[2]));
    if (a[0] == "elements") return Elements(int.Parse(a[1]), a.Length > 2 && a[2] == "1");
    if (a[0] == "texts") return Texts(int.Parse(a[1]));
    if (a[0] == "page") return Page(int.Parse(a[1]));
    if (a[0] == "settle") return Settle(int.Parse(a[1]), int.Parse(a[2]), a.Length > 3 && (a[3] == "1" || a[3] == "2"), a.Length > 4 ? long.Parse(a[4]) : 0, a.Length > 3 && a[3] == "2");
    if (a[0] == "fg") return "OK " + GetForegroundWindow().ToInt64();
    if (a[0] == "crops") return Sheets(a.Length > 1 ? a[1] : "");
    // 前台窗口看得见的范围：DWMWA_EXTENDED_FRAME_BOUNDS（9）不含四周看不见的拖动边框，取不到时用 GetWindowRect
    if (a[0] == "window") {
      IntPtr h = GetForegroundWindow();
      RECT r;
      if (h == IntPtr.Zero) return "OK";
      if (IsWindowVisible(h) && !Own(h)) Seen(h);
      if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0 && !GetWindowRect(h, out r)) return "OK";
      return "OK " + r.Left + " " + r.Top + " " + r.Right + " " + r.Bottom + (Showing(h, true) ? "" : " h") + (Own(h) ? " o" : "");
    }
    if (a[0] == "windows") return Windows();
    // 松开按住的键：不看急停（急停时更要松开），也不看前台是谁（按住时换了前台窗口，也要松开）
    if (a[0] == "keyup") {
      var vks = Vks(a);
      for (int k = vks.Length - 1; k >= 0; k--) Send(KeyEvent(vks[k], true));
      return "OK";
    }
    if (a[0] == "title") {
      var t = new StringBuilder(512);
      GetWindowText(GetForegroundWindow(), t, t.Capacity);
      return "OK " + B64(t.ToString());
    }
    // 交下一个任务时清掉双击 Esc 记下的停
    if (a[0] == "resume") { Interlocked.Exchange(ref escStop, 0); return "OK"; }
    // 屏幕上的指示：不动键鼠，急停时也要去得掉
    if (a[0] == "mark") return Mark(a);
    // 鼠标在哪：只读，不看急停
    if (a[0] == "cursor") { POINT cp; if (!GetCursorPos(out cp)) return "ERR GetCursorPos failed"; return "OK " + cp.X + " " + cp.Y; }
    // 急停：双击过 Esc，或者鼠标在它所在显示器的左上角
    string stopped = Stopped();
    if (stopped != null) return stopped;
    // 键鼠动作：用户正在用电脑时先等他停手。reveal 只有退回滚轮时才动鼠标，在 Reveal 里等
    if (a[0] == "activate" || a[0] == "click" || a[0] == "move" || a[0] == "drag" || a[0] == "scroll" || a[0] == "type" || a[0] == "key" || a[0] == "keydown" || a[0] == "scrollto") {
      string busy = WaitForUser();
      if (busy != null) return busy;
    }
    switch (a[0]) {
      // 只查急停（上面已经查过了）：tool.ts 在 wait、sleep、按住键的时候每隔一会儿发一次
      case "check": return "OK";
      // 后台模式：不动真键鼠，不等用户停手（上面查过急停）
      case "press": return Press(int.Parse(a[1]), int.Parse(a[2]), int.Parse(a[3]), int.Parse(a[4]), a[5], a[6] == "1");
      case "fill": return Fill(Encoding.UTF8.GetString(Convert.FromBase64String(a[1])).Replace("\r", ""));
      case "pick": return Pick(int.Parse(a[1]), int.Parse(a[2]), int.Parse(a[3]), int.Parse(a[4]), a[5], a[6] == "1", Encoding.UTF8.GetString(Convert.FromBase64String(a[7])));
      case "activate": return Activate(long.Parse(a[1]));
      // 把鼠标还给用户：只在用户一直没动时由 tool.ts 发，不等用户停手；急停时上面已经返回了（左上角急停，挪开就解除了）。
      // CursorTo（SetCursorPos）：钩子在之后 150 ms 里看到的移动不算用户的
      case "warp": CursorTo(int.Parse(a[1]), int.Parse(a[2])); return "OK";
      case "click": {
        if (Own(RootAt(int.Parse(a[1]), int.Parse(a[2])))) return OWN_POINT;
        CursorTo(int.Parse(a[1]), int.Parse(a[2]));
        Thread.Sleep(30);
        uint down = Down(a[3]);
        int n = int.Parse(a[4]), hold = a.Length > 5 ? int.Parse(a[5]) : 0;
        if (hold > 0) {
          Send(Mouse(down, 0));
          try { Thread.Sleep(hold); } finally { Send(Mouse(down << 1, 0)); }
          return "OK";
        }
        for (int k = 0; k < n; k++) Send(Mouse(down, 0), Mouse(down << 1, 0));
        return "OK";
      }
      case "move": {
        int x = int.Parse(a[1]), y = int.Parse(a[2]);
        CursorTo(x, y);
        MoveTo(x, y);
        return "OK";
      }
      case "drag": {
        int x1 = int.Parse(a[1]), y1 = int.Parse(a[2]), x2 = int.Parse(a[3]), y2 = int.Parse(a[4]);
        if (Own(RootAt(x1, y1)) || Own(RootAt(x2, y2))) return OWN_POINT;
        uint down = Down(a[5]);
        CursorTo(x1, y1);
        MoveTo(x1, y1);
        Thread.Sleep(50);
        Send(Mouse(down, 0));
        try {
          Thread.Sleep(100);
          for (int k = 1; k <= DRAG_STEPS; k++) {
            MoveTo(x1 + (x2 - x1) * k / DRAG_STEPS, y1 + (y2 - y1) * k / DRAG_STEPS);
            Thread.Sleep(15);
          }
          Thread.Sleep(150);
          MoveTo(x2, y2);
        } finally { Send(Mouse(down << 1, 0)); }
        return "OK";
      }
      case "scroll": {
        CursorTo(int.Parse(a[1]), int.Parse(a[2]));
        Thread.Sleep(30);
        Send(Mouse(0x800, unchecked((uint)(-120 * int.Parse(a[3])))));
        return "OK";
      }
      case "reveal":
        return Reveal(Encoding.UTF8.GetString(Convert.FromBase64String(a[1])), a.Length > 2 ? Encoding.UTF8.GetString(Convert.FromBase64String(a[2])) : "");
      case "scrollto": {
        CursorTo(int.Parse(a[1]), int.Parse(a[2]));
        return ScrollTo(int.Parse(a[1]), int.Parse(a[2]), a[3] == "bottom" ? 100 : 0);
      }
      case "type": {
        string text = Encoding.UTF8.GetString(Convert.FromBase64String(a[1])).Replace("\r", "");
        // 键盘输入进的是当时的前台窗口：每个字之前看前台还是开始时那个，换了就停（别的窗口弹出来、点击点到了后面的窗口）
        IntPtr fg = GetForegroundWindow();
        if (Own(fg)) return OWN_FOCUS;
        // 有 ASCII 以外的字（中文）的行经剪贴板粘贴；\n 不粘进去，照样按回车（粘贴进去的换行在聊天程序里不发送）
        string changed = null;
        int k = 0;
        // 开始前等过用户停手（WaitForUser）；之后每个字、每行之前再看一眼，用户动了就停
        long typeFrom = userClock.ElapsedMilliseconds;
        bool user = false;
        string[] parts = text.Split('\n');
        for (int pi = 0; pi < parts.Length && changed == null && !user; pi++) {
          if (pi > 0) {
            if (UserSince(typeFrom)) { user = true; break; }
            if (GetForegroundWindow() != fg) { changed = "x"; break; }
            Send(Key(0x0D, 0, 0), Key(0x0D, 0, 2));
            Thread.Sleep(5);
            k++;
          }
          string part = parts[pi];
          bool wide = false;
          foreach (char ch in part) if (ch > 0x7E) { wide = true; break; }
          if (wide) {
            if (UserSince(typeFrom)) { user = true; break; }
            string r = Paste(part, fg);
            if (r != "OK") { if (k == 0) return r; changed = "x"; break; }
            k += part.Length;
            continue;
          }
          foreach (char c in part) {
            if (UserSince(typeFrom)) { user = true; break; }
            if (GetForegroundWindow() != fg) { changed = "x"; break; }
            Send(Key(0, c, 4), Key(0, c, 4 | 2));
            Thread.Sleep(5);
            k++;
          }
        }
        // 打字途中双击了 Esc：说是急停，不是"用户在用电脑"
        if (user && Interlocked.Read(ref escStop) != 0) return "STOP esc";
        if (user) return string.Format(USER_TYPED, k, text.Length);
        if (changed != null)
          return "ERR the active window changed after " + k + " of " + text.Length + " characters, so the rest was not typed: look at the screen, click the field again and type what is missing";
        return "OK";
      }
      case "key": {
        var vks = Vks(a);
        if (Own(GetForegroundWindow()) && !SwitchesAway(vks)) return OWN_FOCUS;
        foreach (var vk in vks) Send(KeyEvent(vk, false));
        for (int k = vks.Length - 1; k >= 0; k--) Send(KeyEvent(vks[k], true));
        return "OK";
      }
      // 按住不放（keyup 才松开）：横版游戏里一直往右走，边走边按攻击
      case "keydown": {
        var vks = Vks(a);
        if (Own(GetForegroundWindow())) return OWN_FOCUS;
        foreach (var vk in vks) Send(KeyEvent(vk, false));
        return "OK";
      }
    }
    return "ERR unknown command";
  }
}
`;

// C# 源码经环境变量交给 PowerShell：放进 -EncodedCommand 会超过 Windows 命令行 32767 个字符的上限。
// 这段脚本也经环境变量传（JADE_COMPUTER_PS），命令行只有一句 Invoke-Expression：长命令行（原来的 -EncodedCommand，一万多字）
// 让每个 jade 进程第一次起辅助进程时 spawn 同步卡 0.5–0.85 s（2026-12-23 实测，环境变量传时约 30 ms），整个事件循环跟着停
const SCRIPT = `
$ErrorActionPreference = 'Stop'
Remove-Item Env:JADE_COMPUTER_PS
# 先拿出来再删掉：Add-Type 起编译器时把整个环境带过去，环境超过 65535 字节就报错（源码本身就有六万多字）
$jadeCs = $env:JADE_COMPUTER_CS
Remove-Item Env:JADE_COMPUTER_CS
Add-Type -ReferencedAssemblies System.Drawing,UIAutomationClient,UIAutomationTypes,WindowsBase -TypeDefinition $jadeCs
[JadeComputer]::Init([uint32]$env:JADE_COMPUTER_PID)
# OCR（Windows.Media.Ocr，Windows 10 起自带）：第一次用时才加载。按用户的语言建引擎（中文系统认中英文），装了的语言里没有时用第一个
$ocrEngine = $null
function Invoke-JadeAwait($op, [Type]$t) {
  $task = $script:asTask.MakeGenericMethod($t).Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
  $task.Result
}
function Invoke-JadeOcr([int]$maxChars) {
  if ($null -eq $script:ocrEngine) {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
    $script:asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
    $e = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if ($null -eq $e) {
      $lang = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | Select-Object -First 1
      if ($null -ne $lang) { $e = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang) }
    }
    if ($null -eq $e) { return 'ERR no OCR language is installed (Settings > Time & language > Language)' }
    $script:ocrEngine = $e
  }
  $scale = 2.0
  $left = 0; $top = 0
  $res = Invoke-JadeRecognize ([JadeComputer]::OcrImage($scale, [ref]$left, [ref]$top))
  $out = New-Object System.Text.StringBuilder 'OK'
  $script:ocrTotal = 0
  $known = New-Object System.Text.StringBuilder
  $lines = @()
  foreach ($l in $res.Lines) {
    $x1 = [double]::MaxValue; $y1 = [double]::MaxValue; $x2 = 0.0; $y2 = 0.0
    foreach ($w in $l.Words) {
      $b = $w.BoundingRect
      $x1 = [Math]::Min($x1, $b.X); $y1 = [Math]::Min($y1, $b.Y); $x2 = [Math]::Max($x2, $b.X + $b.Width); $y2 = [Math]::Max($y2, $b.Y + $b.Height)
    }
    $x = [int]($left + $x1 / $scale); $y = [int]($top + $y1 / $scale); $wd = [int](($x2 - $x1) / $scale); $ht = [int](($y2 - $y1) / $scale)
    [void]$known.Append($x).Append(',').Append($y).Append(',').Append($wd).Append(',').Append($ht).Append(';')
    $lines += $l.Text
  }
  # 找第一遍没读到的块，第一遍的行接上没认全的后半截（见 C# 的 FindPatches）；框按接上以后的
  [JadeComputer]::FindPatches($known.ToString())
  $kb = [JadeComputer]::KnownBoxes
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if (-not (Add-JadeOcrLine $out $lines[$i] $kb[$i * 4] $kb[$i * 4 + 1] $kb[$i * 4 + 2] $kb[$i * 4 + 3] $maxChars)) { return $out.ToString() }
  }
  # 第二遍：第一遍没读到的短词（见 C# 的 OcrPatches），按词的 x 去掉前面画的"按钮："。认不出的块也写上（字是空的），模型读得出来
  $sheet = [JadeComputer]::OcrPatches($scale)
  if ($null -eq $sheet) { return $out.ToString() }
  $res2 = Invoke-JadeRecognize $sheet
  $rows = [JadeComputer]::PatchRows
  $texts = @{}
  foreach ($l in $res2.Lines) {
    foreach ($w in $l.Words) {
      $b = $w.BoundingRect
      $cy = ($b.Y + $b.Height / 2) / $scale
      for ($k = 0; $k -lt $rows.Length; $k += 7) {
        if ($cy -ge $rows[$k] -and $cy -lt $rows[$k + 1]) {
          if ($b.X / $scale -ge $rows[$k + 2] - 2) { $texts[$k] = ([string]$texts[$k]) + ' ' + $w.Text }
          break
        }
      }
    }
  }
  for ($k = 0; $k -lt $rows.Length; $k += 7) {
    if (-not (Add-JadeOcrLine $out ([string]$texts[$k]) $rows[$k + 3] $rows[$k + 4] $rows[$k + 5] $rows[$k + 6] $maxChars)) { break }
  }
  $out.ToString()
}
function Invoke-JadeRecognize($bmp) {
  try {
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Bmp)
    $ms.Position = 0
    $ras = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($ms)
    $dec = Invoke-JadeAwait ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $sb = Invoke-JadeAwait ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    Invoke-JadeAwait ($script:ocrEngine.RecognizeAsync($sb)) ([Windows.Media.Ocr.OcrResult])
  } finally { $bmp.Dispose() }
}
# 一行写进回复（x|y|宽|高|base64 的文字|这块的指纹，字可以是空的）；合计超过 maxChars 时不写，返回 false
function Add-JadeOcrLine($out, [string]$text, [int]$x, [int]$y, [int]$w, [int]$h, [int]$maxChars) {
  $t = $text.Trim()
  $script:ocrTotal += $t.Length
  if ($script:ocrTotal -gt $maxChars) { return $false }
  $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($t))
  $hash = [JadeComputer]::RegionHash($x, $y, $w, $h)
  [void]$out.Append(' ').Append($x).Append('|').Append($y).Append('|').Append($w).Append('|').Append($h).Append('|').Append($b64).Append('|').Append($hash)
  return $true
}
[Console]::Out.WriteLine('READY')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    if ($line.StartsWith('ocr ')) { $r = Invoke-JadeOcr ([int]$line.Substring(4)) } else { $r = [JadeComputer]::Run($line) }
  } catch { $r = 'ERR ' + ($_.Exception.GetBaseException().Message -replace '\\s+', ' ') }
  [Console]::Out.WriteLine($r)
}
`;

/** 按键名（driver.ts）到虚拟键码 */
const VK: Record<string, number> = {
  ctrl: 0x11, shift: 0x10, alt: 0x12, meta: 0x5b,
  enter: 0x0d, tab: 0x09, esc: 0x1b, backspace: 0x08, delete: 0x2e,
  space: 0x20, up: 0x26, down: 0x28, left: 0x25, right: 0x27, home: 0x24, end: 0x23,
  pageup: 0x21, pagedown: 0x22, insert: 0x2d,
  // 主键盘上的 =/+、-、逗号、句号、斜杠
  plus: 0xbb, minus: 0xbd, comma: 0xbc, period: 0xbe, slash: 0xbf,
  // 小键盘的乘号（主键盘上的 * 要按 shift，计算器里按 * 算乘法）
  multiply: 0x6a,
};

/** 键名 -> 虚拟键码：字母、数字是它的大写 ASCII，f1–f24 从 0x70 起 */
export function virtualKey(name: string): number {
  const vk = VK[name];
  if (vk !== undefined) return vk;
  if (/^[a-z0-9]$/.test(name)) return name.toUpperCase().charCodeAt(0);
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(name)) return 0x6f + Number(name.slice(1));
  throw new Error(`unknown key: ${name}`);
}

export function windowsDriver(): Driver {
  // 见过的窗口记在这里（C# 的 everShown），辅助进程重启后读回来；驱动关掉时删掉
  const seen = path.join(os.tmpdir(), `jade-computer-seen-${process.pid}-${Date.now().toString(36)}.txt`);
  const d = helperDriver({
    name: "PowerShell helper",
    readyMs: 30_000,
    texts: true,
    page: true,
    reveal: true,
    ocr: true,
    window: true,
    windows: true,
    probe: true,
    hold: true,
    check: true,
    idle: true,
    holding: true,
    esc: true,
    uia: true,
    cursor: true,
    board: true,
    mark: true,
    async start() {
      return spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "Invoke-Expression $env:JADE_COMPUTER_PS"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, JADE_COMPUTER_PS: SCRIPT, JADE_COMPUTER_CS: CSHARP, JADE_COMPUTER_PID: String(process.pid), JADE_COMPUTER_SEEN: seen },
      });
    },
    keyArgs: (keys) => keys.map((k) => String(virtualKey(k))),
  });
  return {
    ...d,
    close() {
      d.close();
      rmSync(seen, { force: true });
    },
  };
}
