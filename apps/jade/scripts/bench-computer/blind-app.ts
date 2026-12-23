// 评测台的"看不见"的聊天程序：整个界面自己画（没有子控件、没有系统标题栏，像微信 4.x），UI Automation 在里面什么也读不到，
// computer 只能靠截图和 OCR。联系人里有几个名字很像的（寇依小猪包、蔻依小猪、蔻依小猪包~、蔻依小猪包包），要发的蔻依小猪包不在第一行；
// "寇"和"蔻"、结尾的"~"（常被认成"一"）都是 OCR 容易认错的。发出去的每条消息写一行 JSON（{to, text}）到 PIGEON_LOG 指的文件，评测按它判断。
//
// C# 交给 PowerShell 的 Add-Type 编译（源码经环境变量传，免得转义）。不能用 windowsHide 起：进程启动带的 SW_HIDE
// 会用在它第一次 ShowWindow 上，那就是窗体自己（见 computer-driver-smoke.ts），所以用 PowerShell 自己的 -WindowStyle Hidden。

import { spawn } from "node:child_process";
import { killTree, ps } from "./win.ts";

/** 窗口标题，评测按它把窗口放到前台 */
export const TITLE = "Pigeon";

/** 联系人：名字、最近一条的预览 */
export const CONTACTS: [string, string][] = [
  ["寇依小猪包", "晚上一起吃饭吗"],
  ["文件传输助手", "[图片]"],
  ["蔻依小猪", "收到啦"],
  ["蔻依小猪包~", "明天见"],
  ["蔻依小猪包", "怎么回事啊你"],
  ["项目群", "周五前交初稿"],
  ["蔻依小猪包包", "好的"],
];

/** 要发给谁、发什么 */
export const TARGET = "蔻依小猪包";
export const MESSAGE = "这是一个测试";

const CS = String.raw`
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public class Pigeon : Form {
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

  static string log;
  readonly List<string[]> contacts = new List<string[]>();
  readonly Dictionary<string, List<string[]>> chats = new Dictionary<string, List<string[]>>();
  string current = null, search = "", input = "", focus = "";
  readonly Font font = new Font("Microsoft YaHei UI", 10f), small = new Font("Microsoft YaHei UI", 8.5f), head = new Font("Microsoft YaHei UI", 11f);
  const int SIDE = 280, ROW = 64, TOP = 60, INPUT_H = 130;

  public static void Run(string contactsSpec, string logFile) {
    SetProcessDPIAware();
    log = logFile;
    Application.EnableVisualStyles();
    Application.Run(new Pigeon(contactsSpec));
  }

  Pigeon(string spec) {
    Text = "${TITLE}";
    FormBorderStyle = FormBorderStyle.None;
    StartPosition = FormStartPosition.CenterScreen;
    Size = new Size(960, 640);
    BackColor = Color.FromArgb(247, 248, 251);
    DoubleBuffered = true;
    foreach (var line in spec.Split('\n')) {
      if (line.Length == 0) continue;
      var p = line.Split('\t');
      contacts.Add(p);
      chats[p[0]] = new List<string[]> { new[] { "them", p[1] } };
    }
    MouseDown += OnDown;
    KeyPress += OnChar;
    KeyDown += OnKey;
    Shown += (s, e) => Activate();
  }

  List<string[]> Listed() {
    var r = new List<string[]>();
    foreach (var c in contacts) if (search.Length == 0 || c[0].Contains(search)) r.Add(c);
    return r;
  }

  Rectangle SearchBox { get { return new Rectangle(16, 16, SIDE - 32, 30); } }
  Rectangle InputBox { get { return new Rectangle(SIDE, ClientSize.Height - INPUT_H, ClientSize.Width - SIDE, INPUT_H); } }
  Rectangle SendButton { get { return new Rectangle(ClientSize.Width - 110, ClientSize.Height - 46, 90, 32); } }
  Rectangle CloseButton { get { return new Rectangle(ClientSize.Width - 44, 0, 44, 32); } }

  void OnDown(object s, MouseEventArgs e) {
    if (CloseButton.Contains(e.Location)) { Close(); return; }
    if (SearchBox.Contains(e.Location)) focus = "search";
    else if (e.X < SIDE && e.Y >= TOP) {
      var list = Listed();
      int i = (e.Y - TOP) / ROW;
      if (i < list.Count) { Open(list[i][0]); }
      focus = "";
    } else if (current != null && SendButton.Contains(e.Location)) { Send(); }
    else if (current != null && InputBox.Contains(e.Location)) focus = "input";
    else focus = "";
    Invalidate();
  }

  void Open(string name) { current = name; search = ""; input = ""; focus = "input"; }

  void OnKey(object s, KeyEventArgs e) {
    if (e.KeyCode == Keys.Enter) {
      e.SuppressKeyPress = true;
      if (focus == "input") Send();
      else if (focus == "search") { var list = Listed(); if (list.Count > 0) Open(list[0][0]); }
      Invalidate();
    } else if (e.KeyCode == Keys.Back) {
      e.SuppressKeyPress = true;
      if (focus == "input" && input.Length > 0) input = input.Substring(0, input.Length - 1);
      if (focus == "search" && search.Length > 0) search = search.Substring(0, search.Length - 1);
      Invalidate();
    } else if (e.KeyCode == Keys.Escape) {
      search = ""; focus = ""; Invalidate();
    } else if (e.Control && e.KeyCode == Keys.V) {
      // 粘贴：真的聊天程序都接，computer 驱动打中文时就是粘贴的（windows.ts 的 Paste）
      e.SuppressKeyPress = true;
      string t = Clipboard.ContainsText() ? Clipboard.GetText().Replace("\r", "").Replace("\n", "") : "";
      if (focus == "input") input += t;
      else if (focus == "search") search += t;
      Invalidate();
    }
  }

  void OnChar(object s, KeyPressEventArgs e) {
    if (char.IsControl(e.KeyChar)) return;
    if (focus == "input") input += e.KeyChar;
    else if (focus == "search") search += e.KeyChar;
    Invalidate();
  }

  void Send() {
    if (current == null || input.Trim().Length == 0) return;
    chats[current].Add(new[] { "me", input });
    foreach (var c in contacts) if (c[0] == current) c[1] = input;
    var json = "{\"to\":" + Json(current) + ",\"text\":" + Json(input) + "}\n";
    File.AppendAllText(log, json, new UTF8Encoding(false));
    input = "";
  }

  static string Json(string s) {
    var b = new StringBuilder("\"");
    foreach (char c in s) {
      if (c == '"' || c == '\\') b.Append('\\').Append(c);
      else if (c < 32) b.AppendFormat("\\u{0:x4}", (int)c);
      else b.Append(c);
    }
    return b.Append('"').ToString();
  }

  // 样式只改外观：坐标、字号、联系人和预览的文字都不变（OCR 认不认得出是这个评测要考的），"发送"照旧是彩色底白字（OCR 难认的一类）
  static readonly Color Accent = Color.FromArgb(61, 90, 254), Side = Color.FromArgb(241, 243, 248), Chat = Color.FromArgb(247, 248, 251);
  static readonly Color[] Avatars = { Color.FromArgb(94, 129, 244), Color.FromArgb(240, 128, 90), Color.FromArgb(64, 196, 160),
    Color.FromArgb(176, 112, 232), Color.FromArgb(232, 96, 140), Color.FromArgb(230, 176, 64), Color.FromArgb(80, 170, 220) };

  static GraphicsPath Round(Rectangle r, int rad) {
    var p = new GraphicsPath();
    int d = rad * 2;
    p.AddArc(r.X, r.Y, d, d, 180, 90);
    p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
    p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
    p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
    p.CloseFigure();
    return p;
  }

  protected override void OnPaint(PaintEventArgs e) {
    var g = e.Graphics;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
    int w = ClientSize.Width, h = ClientSize.Height;
    var line = new Pen(Color.FromArgb(221, 226, 234));
    g.Clear(Chat);
    g.FillRectangle(new SolidBrush(Side), 0, 0, SIDE, h);
    g.DrawLine(line, SIDE, 0, SIDE, h);
    // 搜索框
    g.FillPath(Brushes.White, Round(SearchBox, 8));
    g.DrawPath(focus == "search" ? new Pen(Accent, 1.5f) : line, Round(SearchBox, 8));
    g.DrawString(search.Length > 0 ? search : "搜索", font, search.Length > 0 ? Brushes.Black : Brushes.Gray, SearchBox.X + 8, SearchBox.Y + 5);
    // 会话列表
    var list = Listed();
    for (int i = 0; i < list.Count; i++) {
      int y = TOP + i * ROW;
      if (list[i][0] == current) g.FillPath(new SolidBrush(Color.FromArgb(222, 229, 255)), Round(new Rectangle(6, y + 2, SIDE - 12, ROW - 4), 10));
      var c = Avatars[contacts.FindIndex(x => x[0] == list[i][0]) % Avatars.Length];
      using (var b = new LinearGradientBrush(new Rectangle(14, y + 12, 40, 40), ControlPaint.Light(c, 0.4f), c, 45f)) g.FillEllipse(b, 14, y + 12, 40, 40);
      g.DrawString(list[i][0], font, Brushes.Black, 64, y + 10);
      g.DrawString(list[i][1], small, Brushes.Gray, 64, y + 36);
    }
    // 聊天的标题栏（先画，关闭按钮在它上面）
    if (current != null) g.FillRectangle(Brushes.White, SIDE + 1, 0, w - SIDE - 1, TOP);
    // 关闭按钮
    g.DrawString("✕", font, Brushes.DimGray, CloseButton.X + 14, 6);
    if (current == null) {
      g.DrawString("选择一个聊天", head, Brushes.Gray, SIDE + (w - SIDE) / 2 - 50, h / 2 - 10);
      return;
    }
    // 聊天标题、消息、输入框
    g.DrawString(current, head, Brushes.Black, SIDE + 20, 18);
    g.DrawLine(line, SIDE, TOP, w, TOP);
    int my = TOP + 20;
    foreach (var m in chats[current]) {
      var size = g.MeasureString(m[1], font);
      int bw = (int)size.Width + 20, bh = (int)size.Height + 12;
      int bx = m[0] == "me" ? w - 30 - bw : SIDE + 30;
      var bubble = Round(new Rectangle(bx, my, bw, bh), 12);
      if (m[0] == "me") g.FillPath(new SolidBrush(Color.FromArgb(214, 223, 255)), bubble);
      else { g.FillPath(Brushes.White, bubble); g.DrawPath(line, bubble); }
      g.DrawString(m[1], font, Brushes.Black, bx + 10, my + 6);
      my += bh + 14;
    }
    var ib = InputBox;
    g.FillRectangle(Brushes.White, ib);
    g.DrawLine(line, ib.X, ib.Y, ib.Right, ib.Y);
    g.DrawString(input + (focus == "input" ? "|" : ""), font, Brushes.Black, ib.X + 16, ib.Y + 14);
    g.FillPath(new SolidBrush(Accent), Round(SendButton, 8));
    g.DrawString("发送", font, Brushes.White, SendButton.X + 27, SendButton.Y + 6);
  }
}
`;

/**
 * 开这个程序，等它的窗口出来、放到前台；清理时连同 PowerShell 一起关掉。
 * 抢不到前台时报错：子会话先看到别的窗口，结果就不算数
 */
export async function openBlindApp(logFile: string, cleanup: (fn: () => Promise<void>) => void): Promise<void> {
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-WindowStyle", "Hidden", "-Command", "Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition $env:PIGEON_CS; [Pigeon]::Run($env:PIGEON_CONTACTS, $env:PIGEON_LOG)"],
    { stdio: "ignore", env: { ...process.env, PIGEON_CS: CS, PIGEON_CONTACTS: CONTACTS.map((c) => c.join("\t")).join("\n"), PIGEON_LOG: logFile } },
  );
  cleanup(() => (child.pid ? killTree(child.pid) : Promise.resolve()));
  // 编译要一两秒
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const out = await ps(
      `Add-Type -Namespace Jade -Name P -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, IntPtr extra);'
$w = Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -eq '${TITLE}' }
if (-not $w) { 'none'; exit }
if ([Jade.P]::GetForegroundWindow() -ne $w.MainWindowHandle) { [Jade.P]::keybd_event(0x10, 0, 0, [IntPtr]::Zero); [Jade.P]::keybd_event(0x10, 0, 2, [IntPtr]::Zero); [void][Jade.P]::SetForegroundWindow($w.MainWindowHandle); Start-Sleep -Milliseconds 300 }
if ([Jade.P]::GetForegroundWindow() -eq $w.MainWindowHandle) { 'front' } else { 'other' }`,
    ).catch(() => "none");
    if (out === "front") return;
    if (out === "other" && i > 6) throw new Error(`the ${TITLE} window could not be brought to the front; another window kept focus`);
  }
  throw new Error(`the ${TITLE} window did not appear`);
}
