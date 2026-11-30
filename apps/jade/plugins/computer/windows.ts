// Windows 上的截屏和键鼠：一个常驻的 PowerShell 进程，用 Add-Type 编译一段 C#，按行收命令、按行回结果。
// 不需要装任何东西。命令一次一条（工具是 exclusive 的）；等待中被取消或超时就结束进程，下次再启动，
// 免得迟到的回复和下一条命令对不上。
//
// DPI：进程先声明 per-monitor DPI aware，截屏和 SetCursorPos 都按物理像素算；不声明的话在缩放 125%/150% 的屏幕上
// 截到的图和点击的位置对不上。多显示器时截前台窗口所在的那块（C# 的 ActiveMonitor），坐标按整个虚拟桌面算。
//
// 急停：每个键鼠动作之前看鼠标是不是在（它所在显示器的）左上角，是的话不执行，回 STOP（用户把鼠标甩到角上就能让它停）。
//
// 元素：用 UI Automation 读前台窗口里能操作的控件（按钮、输入框、勾选框……）的名字、状态和位置，模型可以按编号点，
// 不用从截图里估坐标。Chrome 和 Edge 的网页内容也在里面；它们第一次被问时才打开网页的无障碍树，所以每个窗口第一次读两遍。

import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export interface Screen {
  /** 图片的字节，格式见 mediaType */
  data: Buffer;
  mediaType: "image/png" | "image/jpeg";
  /** 截的那块显示器（前台窗口所在的）的物理像素 */
  width: number;
  height: number;
  /** 这块显示器左上角在虚拟桌面里的位置（主屏是 0, 0；主屏左边、上边的显示器是负数）。控件和点击的坐标都按虚拟桌面算；没有时当 0 */
  left?: number;
  top?: number;
  /** 交给模型的图的大小（按 maxSide 缩小后） */
  shotWidth: number;
  shotHeight: number;
}

export type Button = "left" | "right" | "middle";

export interface Settled {
  ms: number;
  /** false：等满了还在变 */
  stable: boolean;
  changed: boolean;
}

/** 前台窗口里的一个控件；位置是屏幕的物理像素 */
export interface Element {
  /** UI Automation 的控件类型，小写：button、edit、checkbox、combobox…… */
  role: string;
  name: string;
  /** 输入框、下拉框的内容（密码框没有） */
  value?: string;
  checked?: boolean;
  selected?: boolean;
  disabled?: boolean;
  /** 能上下滚的区域（网页、列表）：滚到了哪里、一屏是全部内容的多少，都是 0–100 */
  scroll?: { percent: number; view: number };
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Driver {
  /** quality 给了就是这个质量（1–100）的 JPEG，没给是 PNG */
  screenshot(maxSide: number, signal: AbortSignal, quality?: number): Promise<Screen>;
  /** 坐标是屏幕的物理像素。holdMs 给了就是按住这么久再松开（长按），count 不看 */
  click(x: number, y: number, button: Button, count: number, signal: AbortSignal, holdMs?: number): Promise<void>;
  /** 把鼠标移到这里，不点（悬停） */
  move(x: number, y: number, signal: AbortSignal): Promise<void>;
  /** 在 (x1, y1) 按下，分几步移到 (x2, y2) 再松开 */
  drag(x1: number, y1: number, x2: number, y2: number, button: Button, signal: AbortSignal): Promise<void>;
  type(text: string, signal: AbortSignal): Promise<void>;
  /** 虚拟键码，按顺序按下、倒序松开 */
  key(vks: number[], signal: AbortSignal): Promise<void>;
  /** notches > 0 往下滚 */
  scroll(x: number, y: number, notches: number, signal: AbortSignal): Promise<void>;
  /**
   * 把这个点所在的能上下滚的区域（往外找第一个）直接滚到最上面或最下面（UI Automation 的 ScrollPattern），返回马上读回来的百分比
   * （Chrome 过一会儿才更新，可能还是滚之前的）。
   * 不用键盘焦点，也不用猜要滚几格。这里没有能滚的区域时报错
   */
  scrollTo(x: number, y: number, to: "top" | "bottom", signal: AbortSignal): Promise<number>;
  /**
   * 等前台窗口不再变化：至少 minMs，之后每 100 ms 看一次，连续两次一样就返回，最多 maxMs。
   * change：要等到一个新窗口（前台不是 avoid 的窗口）出来、画面变过、连续约 0.5 s 不变才算（等一个还没出现的窗口）。
   * 返回用了多少毫秒、停下来没有、变过没有
   */
  settle(minMs: number, maxMs: number, change: boolean, signal: AbortSignal, avoid?: number): Promise<Settled>;
  /** 前台窗口的句柄（0：没有） */
  foreground(signal: AbortSignal): Promise<number>;
  /** 前台窗口的标题（没有前台窗口时是空的） */
  title(signal: AbortSignal): Promise<string>;
  /** 前台窗口里能操作的控件，按界面上的顺序，最多 max 个 */
  elements(max: number, signal: AbortSignal): Promise<Element[]>;
  close(): void;
}

/** 用户把鼠标移到了左上角 */
export class StoppedError extends Error {}

const READY_MS = 30_000;
const COMMAND_MS = 15_000;

const CSHARP = String.raw`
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

  struct RECT { public int Left, Top, Right, Bottom; }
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

  public static void Init() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (EntryPointNotFoundException) {}
    SetProcessDPIAware();
  }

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
    if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))) != inputs.Length)
      throw new Exception("SendInput was blocked (error " + Marshal.GetLastWin32Error() + "); a window running as administrator may have focus");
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
  static string Shot(int maxSide, int quality) {
    var m = ActiveMonitor();
    int w = m.Right - m.Left, h = m.Bottom - m.Top;
    using (var full = new Bitmap(w, h, PixelFormat.Format24bppRgb)) {
      using (var g = Graphics.FromImage(full)) g.CopyFromScreen(m.Left, m.Top, 0, 0, new Size(w, h));
      double s = Math.Min(1.0, (double)maxSide / Math.Max(w, h));
      int sw = Math.Max(1, (int)Math.Round(w * s)), sh = Math.Max(1, (int)Math.Round(h * s));
      using (var small = new Bitmap(sw, sh, PixelFormat.Format24bppRgb))
      using (var ms = new MemoryStream()) {
        using (var g = Graphics.FromImage(small)) {
          g.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g.DrawImage(full, 0, 0, sw, sh);
        }
        if (quality <= 0) small.Save(ms, ImageFormat.Png);
        else {
          if (jpeg == null) foreach (var c in ImageCodecInfo.GetImageEncoders()) if (c.FormatID == ImageFormat.Jpeg.Guid) jpeg = c;
          var ps = new EncoderParameters(1);
          ps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
          small.Save(ms, jpeg, ps);
        }
        return "OK " + w + " " + h + " " + sw + " " + sh + " " + m.Left + " " + m.Top + " " + Convert.ToBase64String(ms.ToArray());
      }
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
  // 至少等 min 毫秒，之后每 STEP 毫秒看一次前台窗口，连续两次一样就返回；最多等 max。
  // change 为 1 时要先看到和开始时不一样，再停下来才算：等的东西（新窗口、网页）还没出现时屏幕也是静止的。
  // 回复 "OK 用了多少毫秒 停下来了(1|0) 变过(1|0)"
  const int STEP = 100;
  // change 时只认新出现的窗口：前台换成 avoid（这次调用开始时的前台窗口）以外的窗口、画面和开始时不一样，
  // 而且连续 CHANGE_STABLE 次一样才算。原来只看画面：按 enter 打开应用时，开始菜单一关、回到原来的窗口，
  // 画面就"变过又停下"，应用还没出来就往下走，后面打的字进了原来的窗口（VS Code）；资源管理器画出来以后还要一会儿才接得住键盘
  const int CHANGE_STABLE = 5;
  static string Settle(int min, int max, bool change, long avoid) {
    var t = System.Diagnostics.Stopwatch.StartNew();
    byte[] first = Fingerprint(), prev = first;
    bool changed = false;
    int same = 0;
    while (true) {
      Thread.Sleep(STEP);
      byte[] cur = Fingerprint();
      same = Same(prev, cur) ? same + 1 : 0;
      if (!changed && !Same(first, cur)) {
        long fg = GetForegroundWindow().ToInt64();
        if (!change || (fg != 0 && fg != avoid)) changed = true;
        else same = 0;
      }
      prev = cur;
      long ms = t.ElapsedMilliseconds;
      if (ms >= min && (change ? changed && same >= CHANGE_STABLE : same >= 1)) return "OK " + ms + " 1 " + (changed ? 1 : 0);
      if (ms >= max) return "OK " + ms + " 0 " + (changed ? 1 : 0);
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
        ScrollPattern.VerticallyScrollableProperty, ScrollPattern.VerticalScrollPercentProperty, ScrollPattern.VerticalViewSizeProperty }) cache.Add(p);
    }
    using (cache.Activate()) return root.FindAll(TreeScope.Descendants, operable);
  }

  // 文档读开头这么多个字符；名字、内容交给 TS 时也截到这么长（TS 那边再截到 60）
  const int DOC_CHARS = 200;
  static string B64(string s) {
    if (s == null) s = "";
    if (s.Length > DOC_CHARS) s = s.Substring(0, DOC_CHARS);
    return Convert.ToBase64String(Encoding.UTF8.GetBytes(s));
  }

  // 每个控件一段：role|x|y|w|h|flags|名字|内容|滚动，名字和内容是 base64 的 UTF-8。flags：c 勾上、u 没勾、s 选中、d 不可用、v 有内容。
  // 滚动是能上下滚的区域的 "滚到的百分比,一屏占的百分比"，别的是空的
  static string Elements(int max) {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return "OK";
    var root = AutomationElement.FromHandle(h);
    var found = Find(root);
    if (seen.Add(h.ToInt64())) { Thread.Sleep(300); found = Find(root); }
    var mon = MonitorRect(MonitorFromWindow(h, 1));
    int n = 0;
    var sb = new StringBuilder("OK");
    // 列表的一行（资源管理器的文件）里还有每一列的单元格：行本身就代表这一项，里面的不再单列，免得名额被单元格占满
    var rows = new List<System.Windows.Rect>();
    foreach (AutomationElement e in found) {
      if (n >= max) break;
      var r = (System.Windows.Rect)e.GetCachedPropertyValue(AutomationElement.BoundingRectangleProperty);
      if (r.IsEmpty || r.Width < 2 || r.Height < 2) continue;
      double cx = r.X + r.Width / 2, cy = r.Y + r.Height / 2;
      // 只列截图里的（前台窗口所在的显示器）
      if (cx < mon.Left || cy < mon.Top || cx >= mon.Right || cy >= mon.Bottom) continue;
      bool inRow = false;
      foreach (var row in rows) if (row.Contains(cx, cy)) { inRow = true; break; }
      if (inRow) continue;
      var type = (ControlType)e.GetCachedPropertyValue(AutomationElement.ControlTypeProperty);
      if (type == ControlType.ListItem || type == ControlType.DataItem) rows.Add(r);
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

  public static string Run(string line) {
    var a = line.Split(' ');
    if (a[0] == "shot") return Shot(int.Parse(a[1]), a.Length > 2 ? int.Parse(a[2]) : 0);
    if (a[0] == "elements") return Elements(int.Parse(a[1]));
    if (a[0] == "settle") return Settle(int.Parse(a[1]), int.Parse(a[2]), a.Length > 3 && a[3] == "1", a.Length > 4 ? long.Parse(a[4]) : 0);
    if (a[0] == "fg") return "OK " + GetForegroundWindow().ToInt64();
    if (a[0] == "title") {
      var t = new StringBuilder(512);
      GetWindowText(GetForegroundWindow(), t, t.Capacity);
      return "OK " + B64(t.ToString());
    }
    POINT p;
    // 急停：鼠标在它所在显示器的左上角
    if (GetCursorPos(out p)) {
      var cm = MonitorRect(MonitorFromPoint(p, 1));
      if (p.X <= cm.Left + 2 && p.Y <= cm.Top + 2) return "STOP";
    }
    switch (a[0]) {
      case "click": {
        SetCursorPos(int.Parse(a[1]), int.Parse(a[2]));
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
        SetCursorPos(x, y);
        MoveTo(x, y);
        return "OK";
      }
      case "drag": {
        int x1 = int.Parse(a[1]), y1 = int.Parse(a[2]), x2 = int.Parse(a[3]), y2 = int.Parse(a[4]);
        uint down = Down(a[5]);
        SetCursorPos(x1, y1);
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
        SetCursorPos(int.Parse(a[1]), int.Parse(a[2]));
        Thread.Sleep(30);
        Send(Mouse(0x800, unchecked((uint)(-120 * int.Parse(a[3])))));
        return "OK";
      }
      case "scrollto": {
        SetCursorPos(int.Parse(a[1]), int.Parse(a[2]));
        return ScrollTo(int.Parse(a[1]), int.Parse(a[2]), a[3] == "bottom" ? 100 : 0);
      }
      case "type": {
        string text = Encoding.UTF8.GetString(Convert.FromBase64String(a[1]));
        foreach (char c in text) {
          if (c == '\r') continue;
          if (c == '\n') Send(Key(0x0D, 0, 0), Key(0x0D, 0, 2));
          else Send(Key(0, c, 4), Key(0, c, 4 | 2));
          Thread.Sleep(5);
        }
        return "OK";
      }
      case "key": {
        var vks = new ushort[a.Length - 1];
        for (int k = 1; k < a.Length; k++) vks[k - 1] = ushort.Parse(a[k]);
        foreach (var vk in vks) Send(Key(vk, 0, Extended(vk) ? 1u : 0u));
        for (int k = vks.Length - 1; k >= 0; k--) Send(Key(vks[k], 0, (Extended(vks[k]) ? 1u : 0u) | 2));
        return "OK";
      }
    }
    return "ERR unknown command";
  }
}
`;

// C# 源码经环境变量交给 PowerShell：放进 -EncodedCommand 会超过 Windows 命令行 32767 个字符的上限
const SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Drawing,UIAutomationClient,UIAutomationTypes,WindowsBase -TypeDefinition $env:JADE_COMPUTER_CS
[JadeComputer]::Init()
[Console]::Out.WriteLine('READY')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try { $r = [JadeComputer]::Run($line) } catch { $r = 'ERR ' + ($_.Exception.GetBaseException().Message -replace '\\s+', ' ') }
  [Console]::Out.WriteLine($r)
}
`;

/** 解析 elements 命令的回复（格式见 C# 的 Elements），导出给测试 */
export function parseElements(reply: string): Element[] {
  const text = (b64: string) => Buffer.from(b64, "base64").toString("utf8");
  return reply
    .split(" ")
    .slice(1)
    .map((part) => {
      const [role, x, y, w, h, flags = "", name = "", value = "", scroll = ""] = part.split("|");
      const [percent, view] = scroll.split(",").map(Number);
      return {
        role: role!,
        name: text(name),
        ...(flags.includes("v") ? { value: text(value) } : {}),
        ...(flags.includes("c") ? { checked: true } : flags.includes("u") ? { checked: false } : {}),
        ...(flags.includes("s") ? { selected: true } : {}),
        ...(flags.includes("d") ? { disabled: true } : {}),
        ...(scroll ? { scroll: { percent: percent!, view: view! } } : {}),
        x: +x!,
        y: +y!,
        width: +w!,
        height: +h!,
      };
    });
}

export function windowsDriver(): Driver {
  let proc: { child: ChildProcess; lines: AsyncIterator<string> } | undefined;

  const kill = () => {
    proc?.child.kill();
    proc = undefined;
  };

  /** 等一行输出；取消或超时就结束进程 */
  async function next(p: NonNullable<typeof proc>, ms: number, signal: AbortSignal): Promise<string> {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.aborted ? signal.reason : new Error(`the PowerShell helper did not answer within ${ms / 1000}s`));
      stop.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const r = await Promise.race([p.lines.next(), aborted]);
      if (r.done) throw new Error("the PowerShell helper exited");
      return r.value;
    } catch (err) {
      kill();
      throw err;
    } finally {
      stop.removeEventListener("abort", onAbort);
    }
  }

  async function start(signal: AbortSignal) {
    const encoded = Buffer.from(SCRIPT, "utf16le").toString("base64");
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, JADE_COMPUTER_CS: CSHARP },
    });
    let stderr = "";
    child.stderr!.on("data", (d) => (stderr += d));
    child.on("error", () => {});
    const p = { child, lines: createInterface({ input: child.stdout! })[Symbol.asyncIterator]() };
    proc = p;
    let first: string;
    try {
      first = await next(p, READY_MS, signal);
    } catch (err) {
      throw stderr ? new Error(`could not start the PowerShell helper: ${stderr.trim()}`) : err;
    }
    if (first !== "READY") {
      kill();
      throw new Error(`could not start the PowerShell helper: ${first} ${stderr.trim()}`);
    }
    return p;
  }

  async function run(cmd: string, signal: AbortSignal): Promise<string> {
    const p = proc ?? (await start(signal));
    p.child.stdin!.write(cmd + "\n");
    const r = await next(p, COMMAND_MS, signal);
    if (r === "STOP") throw new StoppedError("stopped by the user");
    if (r.startsWith("ERR ")) throw new Error(r.slice(4));
    return r;
  }

  return {
    async screenshot(maxSide, signal, quality) {
      const q = quality ? Math.min(100, Math.max(1, Math.round(quality))) : 0;
      const [, w, h, sw, sh, left, top, data] = (await run(`shot ${maxSide} ${q}`, signal)).split(" ");
      return { data: Buffer.from(data!, "base64"), mediaType: q ? "image/jpeg" : "image/png", width: +w!, height: +h!, left: +left!, top: +top!, shotWidth: +sw!, shotHeight: +sh! };
    },
    async click(x, y, button, count, signal, holdMs) {
      await run(`click ${x} ${y} ${button} ${count}${holdMs ? ` ${Math.round(holdMs)}` : ""}`, signal);
    },
    async move(x, y, signal) {
      await run(`move ${x} ${y}`, signal);
    },
    async drag(x1, y1, x2, y2, button, signal) {
      await run(`drag ${x1} ${y1} ${x2} ${y2} ${button}`, signal);
    },
    async type(text, signal) {
      await run(`type ${Buffer.from(text, "utf8").toString("base64")}`, signal);
    },
    async key(vks, signal) {
      await run(`key ${vks.join(" ")}`, signal);
    },
    async scroll(x, y, notches, signal) {
      await run(`scroll ${x} ${y} ${notches}`, signal);
    },
    async scrollTo(x, y, to, signal) {
      return Number((await run(`scrollto ${x} ${y} ${to}`, signal)).split(" ")[1]);
    },
    async foreground(signal) {
      return Number((await run("fg", signal)).split(" ")[1]);
    },
    async settle(minMs, maxMs, change, signal, avoid) {
      const [, ms, stable, changed] = (await run(`settle ${Math.round(minMs)} ${Math.round(maxMs)} ${change ? 1 : 0} ${avoid ?? 0}`, signal)).split(" ");
      return { ms: +ms!, stable: stable === "1", changed: changed === "1" };
    },
    async title(signal) {
      return Buffer.from((await run("title", signal)).split(" ")[1] ?? "", "base64").toString("utf8");
    },
    async elements(max, signal) {
      return parseElements(await run(`elements ${max}`, signal));
    },
    close: kill,
  };
}
