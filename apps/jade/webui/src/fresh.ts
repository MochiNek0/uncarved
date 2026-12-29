// 开着的窗口是不是旧的：jade 在后台升级（或重新构建）之后，新会话用新版本，窗口还是旧界面，两边可能对不上。
// 隔一阵、窗口回到前面时重新取一次首页，看它引用的入口文件还是不是自己这份。

/** 首页引用的入口脚本（文件名带内容的摘要）；开发服务器的页面没有 */
export const entryOf = (html: string): string | undefined => /<script\b[^>]*\bsrc="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];

/** 隔这么久看一次 */
const EVERY_MS = 10 * 60_000;
/** 窗口来回切换时，离上次不到这么久就不看 */
const MIN_GAP_MS = 30_000;

/** 定时、窗口回到前面时调 check，它给 true 时调一次 found 就停。返回停下来的函数 */
export function watchStale(check: () => Promise<boolean>, found: () => void, on: { now?: () => number; target?: Pick<EventTarget, "addEventListener" | "removeEventListener">; visible?: () => boolean } = {}): () => void {
  const now = on.now ?? Date.now;
  const target = on.target ?? window;
  const visible = on.visible ?? (() => document.visibilityState === "visible");
  let last = now();
  let busy = false;
  let done = false;
  const look = async () => {
    if (done || busy || !visible() || now() - last < MIN_GAP_MS) return;
    busy = true;
    last = now();
    // 取不到（断线、jade 正在重启）：下次再看
    const stale = await check().catch(() => false);
    busy = false;
    if (!stale || done) return;
    stop();
    found();
  };
  const run = () => void look();
  const timer = setInterval(run, EVERY_MS);
  // 手机上切回来时可能只有 visibilitychange（从 document 冒泡到 window）
  const EVENTS = ["focus", "visibilitychange"];
  for (const e of EVENTS) target.addEventListener(e, run);
  const stop = () => {
    done = true;
    clearInterval(timer);
    for (const e of EVENTS) target.removeEventListener(e, run);
  };
  return stop;
}
