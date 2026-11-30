// 提示词里和系统有关的部分：怎么开应用、存文件、快捷键用 ctrl 还是 cmd。别的说明三个系统一样。
// Windows 的文字和只支持 Windows 时一字不差（评测台的数字都是拿它跑的）；macOS、Linux 的没跑过评测。

export type Platform = "windows" | "macos" | "linux";

/** 这台机器的系统；不支持的返回 undefined */
export function currentPlatform(): Platform | undefined {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "macos";
  if (process.platform === "linux") return "linux";
  return undefined;
}

export interface Hints {
  /** the user's ___ computer */
  os: string;
  /** SYSTEM 里几串可以一次做完的键盘操作，以及存文件对话框的说明 */
  sequences: string;
  /** HOW_TO_WORK 里括号中的两个例子 */
  howTo: string;
  /** computer 工具描述里的动作列表例子 */
  example: string;
  /** keys is a combination like ___ */
  keys: string;
  /** 存文件对话框打开时焦点在哪里（工具描述） */
  saveDialog: string;
  /** 文本框有焦点时，哪两个键挪的是光标而不是页面（工具描述） */
  caretKeys: string;
}

export const HINTS: Record<Platform, Hints> = {
  windows: {
    os: "Windows",
    sequences:
      "win, the app's name, enter, then the text to type; win+e, ctrl+l, the path, enter, ctrl+shift+n, the folder name, enter; ctrl+shift+s, the full file path, enter. Each of these is one call. " +
      "(A Save As dialog opens with the file name box focused and its text selected: typing the full path, extension included, replaces it, and the name is kept as typed.) ",
    howTo: "(an app opened from the Start menu: type the text; Save As opened with ctrl+shift+s: type the full path and press enter)",
    example: "[{action:key, keys:win}, {action:type, text:notepad}, {action:key, keys:enter}, {action:wait, ms:1500}, {action:type, text:hello}]",
    keys: "enter, ctrl+c, alt+tab, ctrl+shift+t, f5",
    saveDialog: "in a Save As or Open dialog the file name box has the focus with its text selected, so typing a full path replaces it",
    caretKeys: "ctrl+home and ctrl+end",
  },
  macos: {
    os: "Mac",
    sequences:
      "cmd+space, the app's name, enter, then the text to type; in Finder cmd+shift+g, the folder path, enter, cmd+shift+n, the folder name, enter; cmd+s, the file name, enter. Each of these is one call. " +
      "(A Save dialog opens with the name field focused and its text selected: typing a name replaces it. To save in another folder, first press cmd+shift+g in the dialog, type the folder path and press enter.) " +
      "Shortcuts use cmd (the Command key: cmd+c, cmd+v, cmd+w), not ctrl; alt is the Option key. ",
    howTo: "(an app opened with Spotlight, cmd+space: type the text; a Save dialog opened with cmd+s: type the name and press enter)",
    example: "[{action:key, keys:cmd+space}, {action:type, text:TextEdit}, {action:key, keys:enter}, {action:wait, ms:1500}, {action:type, text:hello}]",
    keys: "enter, cmd+c, cmd+tab, cmd+shift+t, f5 (cmd is the Command key, alt is Option)",
    saveDialog: "in a Save dialog the name field has the focus with its text selected, so typing a name replaces it",
    caretKeys: "cmd+up and cmd+down",
  },
  linux: {
    os: "Linux",
    sequences:
      "super, the app's name, enter, then the text to type; in the file manager ctrl+l, the path, enter, ctrl+shift+n, the folder name, enter; ctrl+shift+s, the full file path, enter. Each of these is one call. " +
      "(A Save As dialog opens with the name field focused and its text selected: typing the full path, extension included, replaces it.) ",
    howTo: "(an app opened from the launcher with super: type the text; Save As opened with ctrl+shift+s: type the full path and press enter)",
    example: "[{action:key, keys:super}, {action:type, text:text editor}, {action:key, keys:enter}, {action:wait, ms:1500}, {action:type, text:hello}]",
    keys: "enter, ctrl+c, alt+tab, ctrl+shift+t, f5 (super is the logo key)",
    saveDialog: "in a Save As or Open dialog the file name box has the focus with its text selected, so typing a full path replaces it",
    caretKeys: "ctrl+home and ctrl+end",
  },
};
