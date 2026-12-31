// 驱动的接口和三个平台共用的部分。
//
// 每个平台一个常驻的辅助进程（Windows：PowerShell 里编译的 C#；macOS：编译好的 Swift；Linux：Python），按行收命令、按行回结果，
// 协议一样（见 helperDriver），所以 TS 这边只有启动方式和按键的写法不同。命令一次一条（工具是 exclusive 的）；
// 等待中被取消或超时就结束进程，下次再启动，免得迟到的回复和下一条命令对不上。
//
// 坐标：Windows 和 Linux 的 X11 是屏幕的物理像素，macOS 是点（CGEvent、辅助功能都按点算，Retina 屏上一个点是两个像素），
// Linux 的 Wayland 是合成器的逻辑坐标（同 macOS 的点）。
// 交给模型的截图按 maxSide 缩小，tool.ts 按 Screen 的宽高换算，所以单位是什么不影响别的代码，只要截图、控件、点击用同一种。

import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

/**
 * 等用户停手（设计文档 5.6 第 16 项）：键鼠动作之前，用户最近 USER_QUIET_MS 里动过鼠标或键盘就等（期间照样看急停），
 * 最多 USER_WAIT_MS，还在动就不做这一步，回 ERR USER_BUSY。等的是哪些命令：activate、click、move、drag、scroll、scrollto、
 * type、key、keydown（驱动有的那些），reveal 退回滚轮时也等；keyup、check 不等。type 途中每个字、每次回车、每次粘贴之前再看，
 * 用户动了就停，回 ERR USER_TYPED（{0} 打了几个字，{1} 一共几个）。
 * 三个辅助进程（C#、Swift、Python）各自做，这几个值和说法从这里拼进它们的源码，对模型说的话各平台一样
 */
export const USER_QUIET_MS = 500;
export const USER_WAIT_MS = 5000;
export const USER_BUSY =
  `someone is using the mouse or keyboard right now (still moving after ${USER_WAIT_MS / 1000} s), so this step was not done and nothing was clicked, typed or pressed: ` +
  "the user may be working on this computer. Give a wait of a few seconds and try again; if it keeps happening, stop and report that the user was using the computer";
export const USER_TYPED =
  "someone used the mouse or keyboard while this was being typed, so typing stopped after {0} of {1} characters: the user may be working on this computer. " +
  "Look at the screen before typing the rest; if it keeps happening, stop and report that the user was using the computer";
/**
 * 只给冒烟测试：辅助进程第一次看用户动没动之后的这么多毫秒里，当用户一直在动（CI 上没有真的键鼠，靠它走一遍等和拒绝）。
 * macOS、Linux 的辅助进程认得
 */
export const TEST_BUSY_ENV = "JADE_COMPUTER_TEST_BUSY_MS";
/**
 * 双击 Esc 急停（设计文档 5.7 第 2 项，借鉴 Skydive、Freefall）：用户亲手按的 Esc（注入的不算，按住不放的自动重复不算），
 * 两次按下相隔不到 ESC_TWICE_MS 就记下"停"，之后键鼠命令和 check 都回 STOP esc，直到 resume（use_computer 交下一个任务时）。
 * 不是像左上角那样鼠标挪开就恢复：停在半路的子会话再调用也做不了，用户要重新开口。三个辅助进程各自在已有的输入监听里认，
 * 监听装不上、Wayland 上没有，只剩左上角
 */
export const ESC_TWICE_MS = 1000;

/** 按住一个键这么久算"按着不放"，平常打字、按快捷键不算（见 Driver.holding） */
export const HOLD_MS = 400;
/** 松开之后再等这么久：说的话要识别、送过来 */
export const HOLD_QUIET_MS = 1500;
/** 一步之前最多为按着的键等这么久 */
export const HOLD_WAIT_MS = 60_000;

/** idle 命令的回复：OK 毫秒 钩子 错误码 [摘掉了 [方法 [多久没见到事件]]]，导出给测试 */
export function parseIdle(reply: string): Idle {
  const [, ms, hooked, error, lost, via, seen] = reply.split(" ");
  return {
    ms: Number(ms),
    hooked: Number(hooked),
    error: Number(error),
    ...(lost !== undefined ? { lost: lost === "1" } : {}),
    ...(via ? { via } : {}),
    ...(seen !== undefined && Number(seen) >= 0 ? { seen: Number(seen) } : {}),
  };
}

/** 驱动的 idle()：用户多久没动键鼠、看用户输入的东西装上了没有 */
export interface Idle {
  /** 用户多久没动键鼠了（毫秒；程序注入的输入不算）。什么都看不到时是 -1 */
  ms: number;
  /** 看输入的钩子装上了哪些：1 键盘、2 鼠标（Windows 的低级钩子；macOS 的事件监听、Linux 的 XInput2 一个管两样，装上是 3） */
  hooked: number;
  /** 装不上时的错误码（Windows 的 GetLastError；macOS、Linux 的见各自的辅助进程），0 是没出错 */
  error: number;
  /** 钩子装过、后来没了（Windows 被系统摘掉、macOS 的监听被停用、Linux 的监听线程出错）：这时退回系统的"多久没输入"，分不出注入的 */
  lost?: boolean;
  /**
   * 按什么判断：hooks（Windows 的钩子）、eventtap（macOS 的事件监听）、hidstate（macOS 系统记的硬件输入时间）、xinput2（X11 的原始事件）、
   * xscreensaver（X11 的空闲时间）、mutter（GNOME 的空闲时间）、none（看不到，不等）。Windows 的驱动不报
   */
  via?: string;
  /** 监听多久没收到任何键鼠事件了（注入的也算，毫秒）：证明它真在收。macOS、X11 有 */
  seen?: number;
}

export interface Screen {
  /** 图片的字节，格式见 mediaType */
  data: Buffer;
  mediaType: "image/png" | "image/jpeg";
  /** 截的那块显示器（前台窗口所在的）的大小，单位同点击的坐标 */
  width: number;
  height: number;
  /** 这块显示器左上角在虚拟桌面里的位置（主屏是 0, 0；主屏左边、上边的显示器是负数）。控件和点击的坐标都按虚拟桌面算；没有时当 0 */
  left?: number;
  top?: number;
  /** 交给模型的图的大小（按 maxSide 缩小后） */
  shotWidth: number;
  shotHeight: number;
  /** 截图用的方法，驱动说了才有（macOS：sck、cgwindow、screencapture；Linux：x11、pipewire-mutter、pipewire-portal），冒烟测试看 */
  via?: string;
}

export type Button = "left" | "right" | "middle";

export interface Settled {
  ms: number;
  /** false：等满了还在变 */
  stable: boolean;
  changed: boolean;
  /**
   * 和 baseline() 记下的那一屏比，前台窗口有没有变（窗口换了、挪了，或有一点像素变了；比 changed 灵敏，闪烁的光标也算变）。
   * 驱动有 baseline、调过而且没 off 时才有
   */
  sinceBaseline?: boolean;
}

/** at() 查到的：屏幕上这一点在谁上面 */
export interface Hit {
  /** 这一点所在的顶层窗口是前台窗口 */
  active: boolean;
  /** 那个顶层窗口的程序和标题（没有窗口时是空的） */
  app: string;
  title: string;
  /** 这一点上最里面的控件（UI Automation 等读得到时；没名字的面板、窗口本身不算） */
  element?: { role: string; name: string };
}

/** 前台窗口里的一个控件；位置的单位同点击的坐标 */
export interface Element {
  /**
   * 控件类型，小写，按 Windows UI Automation 的叫法：button、edit、checkbox、combobox、listitem、menuitem、hyperlink……
   * macOS（AXRole）和 Linux（AT-SPI 的 role）的驱动换成这些名字，tool.ts 和提示词只认一套
   */
  role: string;
  name: string;
  /** 输入框、下拉框的内容（密码框没有） */
  value?: string;
  checked?: boolean;
  selected?: boolean;
  disabled?: boolean;
  /** 能上下滚的区域（网页、列表）：滚到了哪里，0–100；view 是一屏占全部内容的多少（0–100），读不到时没有 */
  scroll?: { percent: number; view?: number };
  x: number;
  y: number;
  width: number;
  height: number;
  /**
   * 不是控件，是 OCR 从屏幕上读到的一行字（role 是 text）：UI Automation 读不到东西的窗口里由 tool.ts 加进列表，
   * 好按编号点。驱动的 elements() 不给它
   */
  ocr?: true;
  /** 在网页里（网页 document 的后代）：elements() 给了 web 时 Windows 的驱动才标。browser.ts 换成 DOM 读到的 */
  web?: true;
}

export interface Driver {
  /**
   * quality 给了就是这个质量（1–100）的 JPEG，没给是 PNG。
   * mark：在图上这一点（单位同点击的坐标）画一个红圈，标出上一次点在了哪里；驱动的 marks 为 true 时才画
   */
  screenshot(maxSide: number, signal: AbortSignal, quality?: number, mark?: { x: number; y: number }): Promise<Screen>;
  /** screenshot 认得 mark */
  readonly marks?: boolean;
  /**
   * 屏幕上这一点在哪个窗口、哪个控件上（点之前查：模型估的坐标、编号的中心被弹出的东西挡住时，当场说出点到的是什么）。
   * 目前只有 Windows 的驱动有
   */
  at?(x: number, y: number, signal: AbortSignal): Promise<Hit>;
  /**
   * 在上一次 screenshot 的图上画控件的编号（Set-of-Mark），返回新的图（格式同那次截图）；boxes 的位置单位同点击的坐标。
   * 不重新截屏：编号和列表读的是同一个画面。目前只有 Windows 的驱动有
   */
  labels?(boxes: readonly (Rect & { n: number })[], quality: number | undefined, signal: AbortSignal): Promise<Buffer>;
  /**
   * 现截一块（region，单位同点击的坐标）放大到长边约 maxSide（最多 4 倍），画上截图坐标的网格（map：截图坐标 = (屏幕坐标 - left) * k）
   * 和 boxes 的编号。zoom 是实际放大的倍数。目前只有 Windows 的驱动有
   */
  zoom?(
    region: Rect,
    maxSide: number,
    quality: number,
    map: { left: number; top: number; k: number },
    boxes: readonly (Rect & { n: number })[],
    signal: AbortSignal,
  ): Promise<{ data: Buffer; mediaType: "image/jpeg"; width: number; height: number; zoom: number }>;
  /**
   * 看一段（watch）：每隔 intervalMs 现截一次 region（单位同点击的坐标），一共 count 张，拼成一张故事板（长边不超过 maxSide），
   * 每格写着第几张和离开始几秒。times 是每张截下来时离开始的毫秒数。目前只有 Windows 的驱动有。
   * wav 给了就同时录声音，存成这个 16 kHz 单声道 wav，时间零点和第一张相同：只录前台窗口那个程序（连同子进程）的，
   * 系统不支持时录整台电脑的。sound 是录下的秒数、峰值（0..1，几乎为 0 就是没声音）和录的是谁，录不了时是 error
   */
  /** 现在读控件列表很便宜（jade 的标签页，几十毫秒）：按编号点之前先重读，控件已经不在了就不点 */
  rereads?(): boolean;
  frames?(
    region: Rect,
    count: number,
    intervalMs: number,
    maxSide: number,
    quality: number,
    signal: AbortSignal,
    wav?: string,
  ): Promise<{ data: Buffer; mediaType: "image/jpeg"; width: number; height: number; cols: number; rows: number; times: number[]; sound?: Sound }>;
  /**
   * 前台的网页里正在放的视频（最大的那个看得见的 <video>）：屏幕上的位置、播到哪里、字幕。
   * 没有视频、前台不是接上了扩展的浏览器时 undefined。again：接着读上一次那个标签页，不再找前台窗口（辅助进程忙着时也读得到）。
   * 只有接上浏览器扩展时有（browser.ts）
   */
  media?(signal: AbortSignal, again?: boolean): Promise<Media | undefined>;
  /** 记下前台窗口现在的样子：之后的 settle 的 sinceBaseline 和它比，直到 off（不再比）或下一次 baseline。目前只有 Windows 的驱动有 */
  baseline?(signal: AbortSignal, off?: boolean): Promise<void>;
  /** holdMs 给了就是按住这么久再松开（长按），count 不看 */
  click(x: number, y: number, button: Button, count: number, signal: AbortSignal, holdMs?: number): Promise<void>;
  /** 把鼠标移到这里，不点（悬停） */
  move(x: number, y: number, signal: AbortSignal): Promise<void>;
  /** 在 (x1, y1) 按下，分几步移到 (x2, y2) 再松开 */
  drag(x1: number, y1: number, x2: number, y2: number, button: Button, signal: AbortSignal): Promise<void>;
  type(text: string, signal: AbortSignal): Promise<void>;
  /** 按键名（tool.ts 的 parseKeys 规范过的：ctrl、shift、alt、meta、enter、a、f5、plus……），按顺序按下、倒序松开 */
  key(keys: string[], signal: AbortSignal): Promise<void>;
  /** 按下这些键不松开（keyUp 才松开）。目前只有 Windows 的驱动有 */
  keyDown?(keys: string[], signal: AbortSignal): Promise<void>;
  /** 倒序松开这些键；急停时也松开（辅助进程不拦） */
  keyUp?(keys: string[], signal: AbortSignal): Promise<void>;
  /** 只查急停：用户把鼠标甩到了角落、双击了 Esc 时抛 StoppedError。等待（wait、sleep、按住键）期间用：那时没有别的命令替它查。目前只有 Windows 的驱动有 */
  check?(signal: AbortSignal): Promise<void>;
  /** 清掉双击 Esc 记下的"停"（见 ESC_TWICE_MS）：use_computer 交下一个任务时，用户又开口了 */
  resume?(signal: AbortSignal): Promise<void>;
  /**
   * 用户多久没动键鼠了（毫秒，程序注入的输入不算）、看输入的钩子装上了没有，见 Idle。
   * 键鼠动作之前驱动自己等用户停手（USER_QUIET_MS），这个只读、查问题用。三个平台的辅助进程都有
   */
  idle?(signal: AbortSignal): Promise<Idle>;
  /**
   * 用户按着一个键不放（按住说话、按住快捷键）超过 HOLD_MS，或者刚松开不到 HOLD_QUIET_MS。这时下一步先不做：
   * 他多半正在说或刚说完要 jade 改什么。只看按了多久，不管是哪个键、干什么用。目前只有 Windows 的驱动有
   */
  holding?(signal: AbortSignal): Promise<boolean>;
  /**
   * 把别处截下的几张图（JPEG / PNG）各裁出 crop（图的像素）拼成一张故事板，排法、每格的标签同 frames；times 是每张离开始的毫秒数（负数时不写标签）。
   * jade 的窗口里看视频、把高分屏上的截图缩小用（jade-browser.ts：截图经 DevTools 拿到）。目前只有 Windows 的驱动有
   */
  board?(images: readonly Buffer[], crop: Rect, times: readonly number[], maxSide: number, quality: number, signal: AbortSignal): Promise<{ data: Buffer; width: number; height: number; cols: number; rows: number }>;
  /**
   * jade 的浏览器：active 是接下来的步骤做在它里面，open 是有打开着的网页（id 给 activate 用）。桌面驱动没有这一项。
   * 看不到图的模型只许在它里面做（tool.ts 的 textOnly）
   */
  web?(): { active: boolean; open: boolean; id: number };
  /**
   * watch 用：放、停网页里的视频（media 说的那个）。play：从 from 秒起放；没给时接着上次停的地方（往回 back 秒），第一次看、才放了不到半分钟的从头放；
   * 快到结尾时页面自己停住，不让网站跳到下一个视频。没有视频、是直播、不在 jade 的浏览器里时 undefined
   */
  playback?(a: { play: boolean; from?: number; back?: number }, signal: AbortSignal): Promise<Playback | undefined>;
  /**
   * 告诉驱动这一步在做什么（"click [3] button \"Submit\""），用户看得出 jade 在干什么：jade 的标签页在用户的浏览器里时显示在页面里（jade-browser.ts），
   * 操作桌面时显示在屏幕上（windows.ts 的 mark，截图里没有）。web：这一步要去网页里做（open），桌面上不显示。只是给人看的，不等、不出错
   */
  status?(text: string, web?: boolean): void;
  /** 一次 use_computer 做完：去掉 status 留下的指示，桌面上说一声做完了。quiet：只是换到网页里去做了，不说 */
  rest?(quiet?: boolean): void;
  /** 鼠标现在在哪（屏幕的物理像素）。只读，不看急停 */
  cursor?(signal: AbortSignal): Promise<{ x: number; y: number }>;
  /**
   * 把鼠标直接放到这一点（不是一次鼠标移动，程序收不到移动的过程），用来把鼠标还给用户。急停时不做（左上角急停：挪开就解除了），
   * 不等用户停手：只在用户一直没动的时候调用
   */
  warp?(x: number, y: number, signal: AbortSignal): Promise<void>;
  /** notches > 0 往下滚 */
  scroll(x: number, y: number, notches: number, signal: AbortSignal): Promise<void>;
  /**
   * 把这个点所在的能上下滚的区域（往外找第一个）直接滚到最上面或最下面，返回马上读回来的百分比
   * （Chrome 过一会儿才更新，可能还是滚之前的）。不用键盘焦点，也不用猜要滚几格。这里没有能滚的区域时报错
   */
  scrollTo(x: number, y: number, to: "top" | "bottom", signal: AbortSignal): Promise<number>;
  /**
   * 等前台窗口不再变化：至少 minMs，之后每 100 ms 看一次，连续两次一样就返回，最多 maxMs。
   * change：要等到一个新窗口（前台不是 avoid 的窗口）出来、画面变过、连续约 0.5 s 不变才算（等一个还没出现的窗口）。
   * "seen"：等的变化已经有了（步骤里新窗口已经出来、画面已经变过），只等它连续约 0.5 s 不变（协议里写 2）。
   * 返回用了多少毫秒、停下来没有、变过没有
   */
  settle(minMs: number, maxMs: number, change: boolean | "seen", signal: AbortSignal, avoid?: number): Promise<Settled>;
  /** 前台窗口的编号（0：没有） */
  foreground(signal: AbortSignal): Promise<number>;
  /** 前台窗口的标题（没有前台窗口时是空的） */
  title(signal: AbortSignal): Promise<string>;
  /** 前台窗口里能操作的控件，按界面上的顺序，最多 max 个。web：标出哪些在网页里（Element.web；只有 Windows 的驱动标） */
  elements(max: number, signal: AbortSignal, web?: boolean): Promise<Element[]>;
  /**
   * 前台窗口里看得见的文字（网页段落、聊天记录、标签），按界面上的顺序，合计最多 maxChars 个字符。
   * 截图会被省略、控件列表只有能操作的东西，读消息这类任务要靠它（见设计文档 5.4 第 10a 项）。三个驱动都有（macOS 读 AXStaticText，Linux 读 AT-SPI 里有自己文字的节点）
   */
  texts?(maxChars: number, signal: AbortSignal): Promise<string[]>;
  /**
   * 前台窗口里整篇的文字（网页、文档），包括滚出屏幕的部分，最多 maxChars 个字符；truncated：后面还有。没有能读的东西时 undefined。
   * 读一篇帖子、文章不用一屏一屏地滚着截图（滚一次跳过一截、一串滚动只看到最后一屏）。目前只有 Windows 的驱动有
   */
  page?(maxChars: number, signal: AbortSignal): Promise<Page | undefined>;
  /**
   * 前台窗口里名字是（或包含）text 的控件、文字滚到看得见的地方：read 读到的、元素列表里没有的（屏幕外）东西靠它弄到屏幕上。
   * after：只找界面上排在名字含这段文字的东西后面的（重名的按钮靠前面的一句话分开）。
   * 返回找到的那个的名字、类型、同一档里有几个、滚完看不看得见、有几个时每个前面最近的文字；找不到时报错。目前只有 Windows 的驱动有
   */
  reveal?(text: string, after: string | undefined, signal: AbortSignal): Promise<Revealed>;
  /**
   * 用系统的 OCR 读前台窗口（裁到它所在的显示器）里的文字，一行一个，带位置（和控件一样：Windows 按虚拟桌面的物理像素，macOS 按点），合计最多 maxChars 个字符。
   * UI Automation 什么都读不到的窗口（微信 4.x 这类 Qt 程序、游戏）靠它读字。Windows、macOS 的驱动有（Windows OCR、Vision），Linux 没有。
   * 也给出看着像字、系统的 OCR 却认不出的块（text 是空的）：crops 把它们交给模型读
   */
  ocr?(maxChars: number, signal: AbortSignal): Promise<OcrLine[]>;
  /**
   * 上一次 ocr 截的图里的这些块拼成的图（PNG，一张放不下就几张），每块一条，左边写着 label。
   * 系统的 OCR 认错、认不出的字交给模型看图读（tool.ts 的 read）。有 ocr 的驱动才有
   */
  crops?(regions: readonly (Rect & { label: number })[], signal: AbortSignal): Promise<Buffer[]>;
  /**
   * 前台窗口看得见的范围（不含 Windows 10 起窗口四周看不见的拖动边框），按虚拟桌面的物理像素；没有前台窗口时 undefined。
   * 窗口没铺满屏幕时告诉模型它在截图里的哪一块，免得按截图估的坐标点到窗口外面。三个驱动都有（macOS 按点，Linux 含窗口管理器的边框、不含 GTK 窗口的阴影）
   */
  window?(signal: AbortSignal): Promise<(Rect & { hidden?: true; own?: true }) | undefined>;
  /**
   * 这一点上是网页的 <select> 时直接选上名字是 option 的那项（Chrome 的下拉弹出框不在网页里，点开了也读不到选项）：
   * handled 为 false 时不是 <select>，照常点开再找；error 是找不到这一项。只有接上浏览器扩展时有（browser.ts）
   */
  choose?(x: number, y: number, option: string, signal: AbortSignal): Promise<{ handled: false } | { handled: true; name?: string; error?: string }>;
  /**
   * 后台模式（tool.ts 的 background）：按编号点一下改调控件自己的接口，不挪真鼠标、不等用户停手。e 是列表里那个控件现在的位置和类型，
   * 在它中心往上找类型一样、位置对得上的控件；web 是网页里的（选中列表项、单选框、标签页只在网页里改调接口）。返回用了什么（select、toggle、expand、focus、invoke）；对不上、没有合适的接口时 undefined，照旧真点击。
   * 目前只有 Windows 的驱动有（UI Automation）
   */
  press?(e: Rect & { role: string; web?: boolean }, signal: AbortSignal): Promise<string | undefined>;
  /** 后台模式的打字：键盘焦点在前台窗口里一个空的、能改的输入框（不是密码框）、没有换行和制表符时直接设值，返回 true；不然 false，照旧真键盘 */
  fill?(text: string, signal: AbortSignal): Promise<boolean>;
  /** 后台模式的 select：网页里的下拉框 e 里名字对得上的一项直接选上，返回它的名字；找不到、不在网页里时 undefined，照旧点开再点 */
  pick?(e: Rect & { role: string; web?: boolean }, option: string, signal: AbortSignal): Promise<string | undefined>;
  /**
   * 打开着的顶层窗口（任务栏、alt+tab 里的那些，不含 jade 自己的），从上到下（最近用过的在前）。
   * 子会话只看得见前台窗口，要去别的窗口时原来只能按 alt+tab、点任务栏去碰运气（两个 Chrome 时进了另一个，2026-12-04）。目前只有 Windows 的驱动有
   */
  windows?(signal: AbortSignal): Promise<WindowInfo[]>;
  /**
   * 在 jade 自己的浏览器里打开网址，并把它当作前台窗口（jade-browser.ts）：之后截图、点击、打字都在那个浏览器里，经 DevTools 协议，
   * 不动用户的鼠标键盘、不换系统的前台窗口。返回一句做了什么；找不到 Chrome / Edge 时没有这个方法
   */
  open?(url: string, signal: AbortSignal): Promise<string>;
  /** 把 windows() 里的一个窗口换到前台（最小化的先还原）；不在了、换不过去时报错 */
  activate?(id: number, signal: AbortSignal): Promise<void>;
  close(): void;
}

/** media() 读到的视频；位置单位同点击的坐标 */
/**
 * frames 录下的声音：秒数、峰值，录的是哪个程序（program：进程号和程序名，连同子进程；没有时是整台电脑的声音，
 * fallback 是按程序录不了的原因；video：只有网页里那个视频自己的声音），或者录不了的原因
 */
export type Sound = { seconds: number; peak: number; video?: true; program?: { pid: number; name: string }; fallback?: string } | { error: string };

/** 视频现在的时间、总长、放的速度（秒） */
export interface Playback {
  time: number;
  duration: number;
  rate: number;
}

export interface Media extends Rect {
  /** 播到第几秒 */
  time: number;
  /** 总长（秒）；直播、读不到时没有 */
  duration?: number;
  paused: boolean;
  ended: boolean;
  muted: boolean;
  /** 播放速度 */
  rate: number;
  /** 直播（总长是无穷大） */
  live?: true;
  /** 此刻屏幕上的字幕：<track> 的当前字幕，和视频上面类名像字幕的元素里的字 */
  captions: string[];
  /** 此刻视频上飘过的弹幕（类名像弹幕的元素里的字） */
  danmaku?: string[];
  /** 网页里还有几个看得见的视频（不含这个） */
  others: number;
}

/** windows() 里的一个窗口 */
export interface WindowInfo {
  /** 驱动里的编号（Windows 的窗口句柄），activate 用 */
  id: number;
  title: string;
  /** 程序：chrome.exe、WeChat.exe */
  app: string;
  minimized: boolean;
  /** 是前台窗口 */
  active: boolean;
  /**
   * 没最小化，屏幕上却看不见：全透明、在所有显示器外面、大小是 0；前台窗口还包括被别的窗口整个挡住（程序把自己藏到托盘时常这样：
   * 窗口还在、还是前台，画面上已经没有了）。只有 Windows 的驱动标
   */
  hidden?: boolean;
  /** 程序把它藏起来了（不可见，常是缩到了托盘），之前显示过：window 那步会重新显示它。只有 Windows 的驱动标 */
  concealed?: boolean;
}

/** 屏幕上的一块：虚拟桌面的物理像素 */
/** reveal() 找到并滚过去的 */
export interface Revealed {
  name: string;
  role: string;
  /** 同一档（名字一样或都只是包含）的有几个，取的是界面上最前的 */
  count: number;
  visible: boolean;
  /** count > 1 时每个前面最近的一段文字（最多 5 个），给模型挑 after */
  before: string[];
}

/** page() 读到的整页文字 */
export interface Page {
  text: string;
  /** 后面还有，没读完 */
  truncated: boolean;
  /** 页面里的大图（截图、海报）有几张：图里的字不在 text 里 */
  images?: number;
  /** 点了才出来更多内容的按钮、链接（"展开全文"），按页面上的先后，和它前面最近的一段文字：前面那段断了，折叠着的内容不在 text 里 */
  expanders?: { name: string; before: string; more?: boolean }[];
  /** 页面还没滚到底：往下滚才加载的（更多回复、评论）不在 text 里。不知道时没有 */
  below?: boolean;
  /** 读的时候滚到底加载出了更多（浏览器扩展），已经在 text 里；可能还有 */
  loaded?: boolean;
  /** 标题够长的链接（帖子、文章）和它们的网址：text 里只有标题，没有网址 */
  links?: { name: string; url: string }[];
  /** 前几张大图的名字（多是文件名或 alt，可能是空的）和它前面最近的一段文字：图在页面的哪里 */
  pictures?: { name: string; before: string }[];
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** OCR 读到的一行，或者像字、没认出来的一块（text 是空的） */
export interface OcrLine {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** 这块像素的指纹：一样的块不用再请模型读 */
  hash?: string;
}

/** 解析 ocr 命令的回复：每行一段 x|y|w|h|文字（base64 的 UTF-8）|指纹，导出给测试 */
export function parseOcr(reply: string): OcrLine[] {
  return reply
    .split(" ")
    .slice(1)
    .filter(Boolean)
    .map((part) => {
      const [x, y, w, h, b64 = "", hash] = part.split("|");
      return { text: Buffer.from(b64, "base64").toString("utf8"), x: +x!, y: +y!, width: +w!, height: +h!, ...(hash ? { hash } : {}) };
    });
}

/** 用户叫停了：把鼠标移到了左上角（corner），或者双击了 Esc（esc） */
export class StoppedError extends Error {
  readonly how: "corner" | "esc";
  constructor(message: string, how: "corner" | "esc" = "corner") {
    super(message);
    this.how = how;
  }
}

/** 交给模型的"用户叫停了"：so 是叫停之前做了的（" Done before that: …."，可以空） */
export function stoppedText(err: StoppedError, so = ""): string {
  const how = err.how === "esc" ? "pressed Esc twice" : "moved the mouse to the top-left corner of a screen";
  return `The user stopped computer use (${how}).${so} Do not use this tool again unless the user asks; tell them what you did so far.`;
}

/** 解析 elements 命令的回复：每个控件一段 role|x|y|w|h|flags|名字|内容|滚动（名字、内容是 base64 的 UTF-8），导出给测试 */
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
        ...(flags.includes("w") ? { web: true as const } : {}),
        ...(scroll ? { scroll: view !== undefined && view >= 0 ? { percent: percent!, view } : { percent: percent! } } : {}),
        x: +x!,
        y: +y!,
        width: +w!,
        height: +h!,
      };
    });
}

export interface HelperOptions {
  /** 出错信息里怎么称呼它（the PowerShell helper） */
  name: string;
  /** 起进程；可以先做些准备（macOS 编译 Swift），signal 取消时放弃 */
  start(signal: AbortSignal): Promise<ChildProcess>;
  /** 等 READY 最多这么久 */
  readyMs: number;
  /** key 命令的参数：Windows 换成虚拟键码，别的平台直接给键名 */
  keyArgs?(keys: string[]): string[];
  /** 辅助进程认得 texts 命令 */
  texts?: boolean;
  /** 辅助进程认得 page 命令 */
  page?: boolean;
  /** 辅助进程认得 reveal 命令 */
  reveal?: boolean;
  /** 辅助进程认得 ocr 命令 */
  ocr?: boolean;
  /** 辅助进程认得 window 命令 */
  window?: boolean;
  /** 辅助进程认得 windows、activate 命令 */
  windows?: boolean;
  /** 辅助进程认得 at、baseline 命令，shot 认得标记的点 */
  probe?: boolean;
  /** 辅助进程认得 keydown、keyup 命令 */
  hold?: boolean;
  /** 辅助进程认得 check 命令（只查急停） */
  check?: boolean;
  /** 辅助进程认得 idle 命令（用户多久没动键鼠） */
  idle?: boolean;
  /** 辅助进程认得 holding 命令（用户按着一个键不放） */
  holding?: boolean;
  /** 辅助进程认双击 Esc，认得 resume 命令 */
  esc?: boolean;
  /** 辅助进程认得 press、fill、pick 命令（后台模式） */
  uia?: boolean;
  /** 辅助进程认得 cursor、warp 命令（把鼠标还给用户） */
  cursor?: boolean;
  /** 辅助进程认得 board 命令（把别处截的图拼成故事板） */
  board?: boolean;
  /** 辅助进程认得 mark 命令（屏幕上的指示：jade 在操作、在做什么、做完了） */
  mark?: boolean;
}

const COMMAND_MS = 15_000;
/** 指示的那行字最多这么长（同 jade-browser.ts 的 OVERLAY），显示不下的再由辅助进程截短 */
const MARK_CHARS = 160;
/**
 * type 每个字再多等这么久：Windows 一个字一个字地发，一千多字的正文要十几秒，原来 15 s 一到就结束进程，
 * 打到一半停下（还以为失败了重来）
 */
const TYPE_MS_PER_CHAR = 30;
/** 粘贴一行要的时间（放进剪贴板、ctrl+v、等程序读完再换回去） */
const PASTE_MS = 1_500;

/**
 * 按行协议的驱动。辅助进程先回一行 READY，之后每收一行命令回一行：
 * OK ...、ERR 原因，或者 STOP（急停：鼠标在左上角，没执行）、STOP esc（用户双击了 Esc，没执行，见 ESC_TWICE_MS）。命令：
 *   shot 长边 质量 [x y]     → OK 宽 高 缩小后的宽 高 左 上 base64 [截图用的方法]（x y：在这一点画红圈，只有 HelperOptions.probe 时才发）
 *   elements 最多几个 [1]    → OK 控件 控件 ...（见 parseElements；1：标出网页里的，只有 Windows）
 *   texts 最多几个字符       → OK base64 base64 ...（只有 HelperOptions.texts 时才发）
 *   page 最多几个字符        → OK 截断了(1|0) base64 大图几张 base64(展开按钮：名字\t前面的文字，一行一个) base64(链接：名字\t网址，一行一个) base64(大图：名字\t前面的文字，一行一个) 没滚到底(1|0|-)，没有能读的东西时 OK（只有 HelperOptions.page 时才发）
 *   reveal base64(文字) [base64(after)] → OK base64(找到的名字) 类型 同档的个数 看得见(1|0) base64(每个前面的文字，一行一个)，找不到时 ERR（只有 HelperOptions.reveal 时才发）
 *   ocr 最多几个字符         → OK x|y|w|h|base64|指纹 ...（只有 HelperOptions.ocr 时才发，见 parseOcr）
 *   crops x,y,w,h,编号;...   → OK base64(PNG) ...（同上）
 *   settle 最少 最多 0|1|2 避开的窗口 → OK 毫秒 停下来(1|0) 变过(1|0) [和 baseline 比变过(1|0)]
 *   baseline [off]           → OK（记下前台窗口的样子，之后 settle 的回复里多一项，off 时不再比；只有 HelperOptions.probe 时才发）
 *   labels 质量 [x,y,w,h,编号;...] → OK base64（在上一次 shot 的图上画编号；只有 HelperOptions.probe 时才发）
 *   zoom x y w h 长边 质量 k 左 上 [x,y,w,h,编号;...] → OK 宽 高 倍数 base64（现截一块放大，画截图坐标的网格；同上）
 *   frames x y w h 张数 间隔毫秒 长边 质量 [wav 路径（URL 编码）|- [fg|all]] → OK 宽 高 列 行 毫秒,毫秒,... 声音 base64
 *     （每隔一段现截一块，拼成故事板；同上。fg：只录前台窗口那个程序的声音。声音是 -、"秒数,峰值,谁"
 *     （谁是 p:进程号:程序名、all 或 all:按程序录不了的原因，都 URL 编码）或 "!原因"）
 *   at x y                   → OK 标记 base64(程序) base64(标题) 类型 base64(控件名)；标记里 a 是前台窗口，没有控件时类型是 -（同上）
 *   fg                       → OK 前台窗口的编号
 *   title                    → OK base64
 *   windows                  → OK 窗口 窗口 ...，每个是 句柄,标记,base64(程序),base64(标题)；标记里 m 最小化、a 前台、h 看不见（只有 HelperOptions.windows 时才发）
 *   window                   → OK 左 上 右 下 [h] [o]（h：前台窗口在屏幕上看不见；o：是 jade 自己的窗口，跑 jade 的终端、编辑器），没有前台窗口时 OK
 *   activate 句柄            → OK，换不过去时 ERR（同上）
 *   click x y 按钮 次数 [按住毫秒] / move x y / drag x1 y1 x2 y2 按钮 / scroll x y 格数 → OK
 *   scrollto x y top|bottom  → OK 百分比
 *   type base64              → OK
 *   key 键 键 ...            → OK
 *   keydown 键 ... / keyup 键 ... → OK（按住、松开；keyup 急停时也做；只有 HelperOptions.hold 时才发）
 *   idle                     → OK 毫秒 钩子 错误码 [摘掉了(1|0) [方法 [多久没见到事件]]]（只读，见 parseIdle；只有 HelperOptions.idle 时才发）
 *   holding                  → OK 1|0（用户按着一个键不放，或刚松开，见 Driver.holding；只有 HelperOptions.holding 时才发）
 *   resume                   → OK（清掉双击 Esc 记下的停；只有 HelperOptions.esc 时才发）
 *   press x y 宽 高 类型 网页(1|0) → OK 用了什么 | OK -（后台模式点一下，见 Driver.press；只有 HelperOptions.uia 时才发）
 *   fill base64              → OK 1|0（后台模式打字，见 Driver.fill）
 *   pick x y 宽 高 类型 网页(1|0) base64(选项) → OK base64(名字) | OK -（后台模式的 select，见 Driver.pick）
 *   mark on base64(在做什么) | mark done | mark off → OK（屏幕上的指示，见 Driver.status、rest；只有 HelperOptions.mark 时才发）
 * 键鼠命令之前辅助进程先等用户停手（见 USER_QUIET_MS），用户一直在动时回 ERR USER_BUSY，type 途中用户动了回 ERR USER_TYPED
 */
export function helperDriver(opts: HelperOptions): Driver {
  let proc: { child: ChildProcess; lines: AsyncIterator<string>; stderr: () => string } | undefined;
  /** close() 过几次：关之前排着的命令、正在起的进程不再继续，不然又起一个没人关的 */
  let closes = 0;

  const kill = () => {
    proc?.child.kill();
    proc = undefined;
  };

  /** 等一行输出；取消或超时就结束进程 */
  async function next(p: NonNullable<typeof proc>, ms: number, signal: AbortSignal): Promise<string> {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.aborted ? signal.reason : new Error(`the ${opts.name} did not answer within ${ms / 1000}s`));
      stop.addEventListener("abort", onAbort, { once: true });
      // 起进程的时候就取消了：stop 一开始就是中止的，不会再有 abort 事件，连超时也不会来
      if (stop.aborted) onAbort();
    });
    try {
      const r = await Promise.race([p.lines.next(), aborted]);
      if (r.done) {
        const err = p.stderr().trim();
        throw new Error(`the ${opts.name} exited${err ? `: ${err.slice(-500)}` : ""}`);
      }
      return r.value;
    } catch (err) {
      kill();
      throw err;
    } finally {
      stop.removeEventListener("abort", onAbort);
    }
  }

  async function start(signal: AbortSignal) {
    const was = closes;
    const child = await opts.start(signal);
    if (was !== closes) {
      child.on("error", () => {});
      child.kill();
      throw new Error(`the ${opts.name} was closed`);
    }
    let stderr = "";
    child.stderr?.on("data", (d) => (stderr += d));
    child.on("error", (err) => (stderr += `${err.message}\n`));
    // 辅助进程自己退出了（Linux 的 Wayland：用户停止了共享屏幕）：下一条命令重新起，不往关掉的管道里写
    child.stdin?.on("error", () => {});
    child.on("exit", () => {
      if (proc?.child === child) proc = undefined;
    });
    const p = { child, lines: createInterface({ input: child.stdout! })[Symbol.asyncIterator](), stderr: () => stderr };
    proc = p;
    let first: string;
    try {
      first = await next(p, opts.readyMs, signal);
    } catch (err) {
      throw stderr.trim() ? new Error(`could not start the ${opts.name}: ${stderr.trim().slice(-500)}`) : err;
    }
    if (first !== "READY") {
      kill();
      throw new Error(`could not start the ${opts.name}: ${first.startsWith("ERR ") ? first.slice(4) : first} ${stderr.trim().slice(-500)}`.trim());
    }
    return p;
  }

  /**
   * 辅助进程一次做一条命令：同时来的（tool.ts 同时请几批 crops）排队，前一条答完才写下一条。
   * 不排队时几条命令的超时都从写进去时算起，排在后面的还没轮到就超时，杀掉进程连累其他几条
   */
  let tail: Promise<unknown> = Promise.resolve();
  function run(cmd: string, signal: AbortSignal, ms = COMMAND_MS): Promise<string> {
    const was = closes;
    const go = tail.then(() => {
      signal.throwIfAborted();
      if (was !== closes) throw new Error(`the ${opts.name} was closed`);
      return exec(cmd, signal, ms);
    });
    tail = go.catch(() => undefined);
    return go;
  }

  async function exec(cmd: string, signal: AbortSignal, ms: number): Promise<string> {
    const p = proc ?? (await start(signal));
    p.child.stdin!.write(cmd + "\n");
    const r = await next(p, ms, signal);
    if (r === "STOP") throw new StoppedError("stopped by the user");
    if (r === "STOP esc") throw new StoppedError("stopped by the user (Esc twice)", "esc");
    if (r.startsWith("ERR ")) throw new Error(r.slice(4));
    return r;
  }

  /** 屏幕上的指示：只给人看，不为它起辅助进程（被取消时进程已经结束，指示跟着没了），出错不管 */
  const mark = (what: string) => {
    if (!proc) return;
    // 排到的时候进程可能已经没了：再看一次
    tail = tail.then(() => (proc ? exec(`mark ${what}`, new AbortController().signal, COMMAND_MS) : undefined)).catch(() => undefined);
  };

  return {
    ...(opts.probe ? { marks: true } : {}),
    ...(opts.mark
      ? {
          status(text: string) {
            mark(`on ${Buffer.from(text.slice(0, MARK_CHARS), "utf8").toString("base64")}`);
          },
          rest(quiet?: boolean) {
            mark(quiet ? "off" : "done");
          },
        }
      : {}),
    async screenshot(maxSide, signal, quality, mark) {
      const q = quality ? Math.min(100, Math.max(1, Math.round(quality))) : 0;
      const at = opts.probe && mark ? ` ${Math.round(mark.x)} ${Math.round(mark.y)}` : "";
      const [, w, h, sw, sh, left, top, data, via] = (await run(`shot ${maxSide} ${q}${at}`, signal)).split(" ");
      return { data: Buffer.from(data!, "base64"), mediaType: q ? "image/jpeg" : "image/png", width: +w!, height: +h!, left: +left!, top: +top!, shotWidth: +sw!, shotHeight: +sh!, ...(via ? { via } : {}) };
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
      // 有中文的文字一行粘贴一次，每次要等程序读完剪贴板（约 1 s）
      const lines = text.split("\n").length;
      await run(`type ${Buffer.from(text, "utf8").toString("base64")}`, signal, COMMAND_MS + text.length * TYPE_MS_PER_CHAR + lines * PASTE_MS);
    },
    async key(keys, signal) {
      await run(`key ${(opts.keyArgs ? opts.keyArgs(keys) : keys).join(" ")}`, signal);
    },
    async scroll(x, y, notches, signal) {
      await run(`scroll ${x} ${y} ${notches}`, signal);
    },
    ...(opts.hold
      ? {
          async keyDown(keys: string[], signal: AbortSignal) {
            await run(`keydown ${(opts.keyArgs ? opts.keyArgs(keys) : keys).join(" ")}`, signal);
          },
          async keyUp(keys: string[], signal: AbortSignal) {
            await run(`keyup ${(opts.keyArgs ? opts.keyArgs(keys) : keys).join(" ")}`, signal);
          },
        }
      : {}),
    ...(opts.check
      ? {
          async check(signal: AbortSignal) {
            await run("check", signal);
          },
        }
      : {}),
    ...(opts.idle
      ? {
          async idle(signal: AbortSignal) {
            return parseIdle(await run("idle", signal));
          },
        }
      : {}),
    ...(opts.holding
      ? {
          async holding(signal: AbortSignal) {
            return (await run("holding", signal)) === "OK 1";
          },
        }
      : {}),
    ...(opts.board
      ? {
          async board(images: readonly Buffer[], crop: Rect, times: readonly number[], maxSide: number, quality: number, signal: AbortSignal) {
            const r = [crop.x, crop.y, crop.width, crop.height].map(Math.round).join(" ");
            const cmd = `board ${r} ${Math.round(maxSide)} ${Math.round(quality)} ${times.map(Math.round).join(",")} ${images.map((b) => b.toString("base64")).join(",")}`;
            const [, w, h, cols, rows, data] = (await run(cmd, signal)).split(" ");
            return { data: Buffer.from(data ?? "", "base64"), width: +w!, height: +h!, cols: +cols!, rows: +rows! };
          },
        }
      : {}),
    ...(opts.cursor
      ? {
          async cursor(signal: AbortSignal) {
            const [, x, y] = (await run("cursor", signal)).split(" ");
            return { x: +x!, y: +y! };
          },
          async warp(x: number, y: number, signal: AbortSignal) {
            await run(`warp ${Math.round(x)} ${Math.round(y)}`, signal);
          },
        }
      : {}),
    ...(opts.esc
      ? {
          async resume(signal: AbortSignal) {
            await run("resume", signal);
          },
        }
      : {}),
    ...(opts.uia
      ? {
          async press(e: Rect & { role: string; web?: boolean }, signal: AbortSignal) {
            const how = (await run(`press ${Math.round(e.x)} ${Math.round(e.y)} ${Math.round(e.width)} ${Math.round(e.height)} ${e.role} ${e.web ? 1 : 0}`, signal)).split(" ")[1];
            return how && how !== "-" ? how : undefined;
          },
          async fill(text: string, signal: AbortSignal) {
            return (await run(`fill ${Buffer.from(text, "utf8").toString("base64")}`, signal)).split(" ")[1] === "1";
          },
          async pick(e: Rect & { role: string; web?: boolean }, option: string, signal: AbortSignal) {
            const got = (await run(`pick ${Math.round(e.x)} ${Math.round(e.y)} ${Math.round(e.width)} ${Math.round(e.height)} ${e.role} ${e.web ? 1 : 0} ${Buffer.from(option, "utf8").toString("base64")}`, signal)).split(" ")[1];
            return got && got !== "-" ? Buffer.from(got, "base64").toString("utf8") : undefined;
          },
        }
      : {}),
    async scrollTo(x, y, to, signal) {
      return Number((await run(`scrollto ${x} ${y} ${to}`, signal)).split(" ")[1]);
    },
    async foreground(signal) {
      return Number((await run("fg", signal)).split(" ")[1]);
    },
    async settle(minMs, maxMs, change, signal, avoid) {
      const [, ms, stable, changed, since] = (await run(`settle ${Math.round(minMs)} ${Math.round(maxMs)} ${change === "seen" ? 2 : change ? 1 : 0} ${avoid ?? 0}`, signal)).split(" ");
      return { ms: +ms!, stable: stable === "1", changed: changed === "1", ...(since === "1" || since === "0" ? { sinceBaseline: since === "1" } : {}) };
    },
    async title(signal) {
      return Buffer.from((await run("title", signal)).split(" ")[1] ?? "", "base64").toString("utf8");
    },
    async elements(max, signal, web) {
      return parseElements(await run(`elements ${max}${web ? " 1" : ""}`, signal));
    },
    ...(opts.texts
      ? {
          async texts(maxChars: number, signal: AbortSignal) {
            return (await run(`texts ${maxChars}`, signal))
              .split(" ")
              .slice(1)
              .map((b) => Buffer.from(b, "base64").toString("utf8"));
          },
        }
      : {}),
    ...(opts.page
      ? {
          async page(maxChars: number, signal: AbortSignal) {
            const [, cut, b, images, ex, ln, pics, below] = (await run(`page ${maxChars}`, signal)).split(" ");
            if (b === undefined) return undefined;
            const pairs = (s: string | undefined) =>
              (s ? Buffer.from(s, "base64").toString("utf8").split("\n") : []).flatMap((l) => {
                if (!l) return [];
                const [name = "", before = "", more] = l.split("\t");
                return [{ name, before, ...(more === "1" ? { more: true } : {}) }];
              });
            const expanders = pairs(ex);
            const links = (ln ? Buffer.from(ln, "base64").toString("utf8").split("\n") : []).flatMap((l) => {
              const [name, url] = l.split("\t");
              return name && url ? [{ name, url }] : [];
            });
            const pictures = pairs(pics);
            return {
              text: Buffer.from(b, "base64").toString("utf8"),
              truncated: cut === "1",
              images: Number(images) || 0,
              expanders,
              links,
              pictures,
              ...(below === "1" || below === "0" ? { below: below === "1" } : {}),
            };
          },
        }
      : {}),
    ...(opts.reveal
      ? {
          async reveal(text: string, after: string | undefined, signal: AbortSignal) {
            const b64 = (t: string) => Buffer.from(t, "utf8").toString("base64");
            const [, name, role, count, visible, listed] = (await run(`reveal ${b64(text)}${after?.trim() ? ` ${b64(after)}` : ""}`, signal)).split(" ");
            const before = listed ? Buffer.from(listed, "base64").toString("utf8").split("\n") : [];
            return { name: Buffer.from(name ?? "", "base64").toString("utf8"), role: role ?? "", count: Number(count) || 1, visible: visible === "1", before };
          },
        }
      : {}),
    ...(opts.ocr
      ? {
          async ocr(maxChars: number, signal: AbortSignal) {
            return parseOcr(await run(`ocr ${maxChars}`, signal));
          },
          async crops(regions: readonly (Rect & { label: number })[], signal: AbortSignal) {
            if (!regions.length) return [];
            const spec = regions.map((r) => [r.x, r.y, r.width, r.height, r.label].map(Math.round).join(",")).join(";");
            return (await run(`crops ${spec}`, signal))
              .split(" ")
              .slice(1)
              .filter(Boolean)
              .map((b) => Buffer.from(b, "base64"));
          },
        }
      : {}),
    ...(opts.window
      ? {
          async window(signal: AbortSignal) {
            // OK 左 上 右 下 [h] [o]；没有前台窗口时只有 OK
            const parts = (await run("window", signal)).split(" ").slice(1);
            const [l, t, r, b] = parts.slice(0, 4).map(Number);
            if (l === undefined || t === undefined || r === undefined || b === undefined || r <= l || b <= t) return undefined;
            const flags = parts.slice(4);
            return { x: l, y: t, width: r - l, height: b - t, ...(flags.includes("h") ? { hidden: true as const } : {}), ...(flags.includes("o") ? { own: true as const } : {}) };
          },
        }
      : {}),
    ...(opts.windows
      ? {
          async windows(signal: AbortSignal) {
            return parseWindows(await run("windows", signal));
          },
          async activate(id: number, signal: AbortSignal) {
            await run(`activate ${id}`, signal);
          },
        }
      : {}),
    ...(opts.probe
      ? {
          async at(x: number, y: number, signal: AbortSignal) {
            return parseHit(await run(`at ${Math.round(x)} ${Math.round(y)}`, signal));
          },
          async labels(boxes: readonly (Rect & { n: number })[], quality: number | undefined, signal: AbortSignal) {
            const q = quality ? Math.min(100, Math.max(1, Math.round(quality))) : 0;
            return Buffer.from((await run(`labels ${q} ${boxSpec(boxes)}`.trimEnd(), signal)).split(" ")[1] ?? "", "base64");
          },
          async zoom(
            region: Rect,
            maxSide: number,
            quality: number,
            map: { left: number; top: number; k: number },
            boxes: readonly (Rect & { n: number })[],
            signal: AbortSignal,
          ) {
            const r = [region.x, region.y, region.width, region.height].map(Math.round).join(" ");
            const [, w, h, z, data] = (await run(`zoom ${r} ${Math.round(maxSide)} ${Math.round(quality)} ${map.k} ${map.left} ${map.top} ${boxSpec(boxes)}`.trimEnd(), signal)).split(" ");
            return { data: Buffer.from(data ?? "", "base64"), mediaType: "image/jpeg" as const, width: +w!, height: +h!, zoom: +z! };
          },
          async frames(region: Rect, count: number, intervalMs: number, maxSide: number, quality: number, signal: AbortSignal, wav?: string) {
            const r = [region.x, region.y, region.width, region.height].map(Math.round).join(" ");
            const n = Math.max(1, Math.round(count)), every = Math.max(0, Math.round(intervalMs));
            const cmd = `frames ${r} ${n} ${every} ${Math.round(maxSide)} ${Math.round(quality)} ${wav ? `${encodeURIComponent(wav)} fg` : "-"}`;
            const [, w, h, cols, rows, times, audio, data] = (await run(cmd, signal, COMMAND_MS + n * every)).split(" ");
            return {
              ...(wav ? { sound: parseSound(audio ?? "") } : {}),
              data: Buffer.from(data ?? "", "base64"),
              mediaType: "image/jpeg" as const,
              width: +w!,
              height: +h!,
              cols: +cols!,
              rows: +rows!,
              times: (times ?? "").split(",").filter(Boolean).map(Number),
            };
          },
          async baseline(signal: AbortSignal, off?: boolean) {
            await run(off ? "baseline off" : "baseline", signal);
          },
        }
      : {}),
    close() {
      closes++;
      kill();
    },
  };
}

/** frames 回复里的声音："秒数,峰值" 或 "!原因"；导出给测试 */
export function parseSound(s: string): Sound {
  if (s.startsWith("!")) return { error: decodeURIComponent(s.slice(1)) || "the sound could not be recorded" };
  const [a, b, who = "all"] = s.split(",");
  const sec = Number(a), peak = Number(b);
  if (!Number.isFinite(sec) || !Number.isFinite(peak)) return { error: "the sound could not be recorded" };
  const p = /^p:(\d+):(.*)$/.exec(who);
  if (p) return { seconds: sec, peak, program: { pid: +p[1]!, name: decodeURIComponent(p[2]!) } };
  const why = who.startsWith("all:") ? decodeURIComponent(who.slice(4)) : "";
  return { seconds: sec, peak, ...(why ? { fallback: why } : {}) };
}

/** labels、zoom 命令里的框："x,y,w,h,编号;..."（整数） */
function boxSpec(boxes: readonly (Rect & { n: number })[]): string {
  return boxes.map((b) => [b.x, b.y, b.width, b.height, b.n].map(Math.round).join(",")).join(";");
}

/** at 命令的回复，导出给测试 */
export function parseHit(line: string): Hit {
  const b64 = (t: string | undefined) => Buffer.from(t ?? "", "base64").toString("utf8");
  const [, flags = "", app, title, role, name] = line.split(" ");
  const element = role && role !== "-" ? { role, name: b64(name).trim() } : undefined;
  return { active: flags.includes("a"), app: b64(app), title: b64(title), ...(element ? { element } : {}) };
}

/** windows 命令的回复，导出给测试 */
export function parseWindows(line: string): WindowInfo[] {
  const b64 = (t: string | undefined) => Buffer.from(t ?? "", "base64").toString("utf8");
  return line
    .split(" ")
    .slice(1)
    .flatMap((w) => {
      const [id, flags = "", app, title] = w.split(",");
      const n = Number(id);
      return Number.isFinite(n) && n !== 0
        ? [{ id: n, title: b64(title), app: b64(app), minimized: flags.includes("m"), active: flags.includes("a"), ...(flags.includes("h") ? { hidden: true } : {}), ...(flags.includes("x") ? { concealed: true } : {}) }]
        : [];
    });
}
