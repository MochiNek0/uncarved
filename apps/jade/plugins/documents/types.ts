// documents@1（jade/documents）的服务类型；只有类型，没有运行时值。

/** 看不了的原因：none 是没有能用的程序，failed 是文件的问题（message 说明） */
export interface PagesError {
  code: "none" | "failed";
  message: string;
  /** code 是 none 时：能替用户下载 LibreOffice，要下载、要占多少 MB；installing 是正在下载，百分之几 */
  download?: { downloadMB: number; diskMB: number; installing?: number };
}

export type Pages =
  | {
      /** 文件没变时一样 */
      stamp: string;
      /** 排版的程序，例如 "WPS Office"；PDF 不用排版，是空的 */
      engine: string;
      /** 总页数 */
      pages: number;
      /** 从第 first 页起每页一张 PNG（data URL）；first 超出总页数时为空 */
      images: string[];
    }
  /** 文件还是给的 stamp 那时的样子 */
  | { unchanged: true }
  | { error: PagesError };

/** percent：下了百分之几；done：结束了，没成时有 error */
export type DownloadEvent = { percent: number } | { done: true; error?: string };

/** documents@1：看 Office 文件和 PDF 的页面，右栏的预览用它 */
export interface Documents {
  /**
   * 第 first 到 last 页（从 1 开始，一次最多 8 页）的图。path 是工作目录里的相对路径，或者绝对路径；只读。
   * 给了 stamp 而文件没变时只回 unchanged。文件的问题在 error 里，不 reject
   */
  pages(path: string, first: number, last: number, stamp?: string): Promise<Pages>;
  /**
   * 开始下载 LibreOffice 给 jade 用（用户点了才叫），不等它下完：jade 退出前要等没回复的请求，等着就来不及清理了。
   * 进度和结果经 subscribe；已经装好时回 installed: true，没有事件
   */
  install(): Promise<{ installed: boolean }>;
  /** 下载的进度和结果。返回取消订阅的函数 */
  subscribe(fn: (e: DownloadEvent) => void): () => void;
}
