// computer 的轻量描述和共用常量：delegate.ts、tool.ts 和 index.ts 用。
// 只放不依赖驱动、工具实现的代码，这样启动时 index.ts 加载它，不必加载 delegate.ts / tool.ts。

export const KEEP_READS = 2;
export const USE_COMPUTER = "use_computer";

type Step = {
  action?: string;
  x?: number;
  y?: number;
  element?: number;
  to_x?: number;
  to_y?: number;
  to_element?: number;
  text?: string;
  keys?: string;
  amount?: number;
  to?: string;
  ms?: number;
  option?: string;
};

/**
 * 这次调用按 realtime 跑不跑：模型给了就照它的；没给时，一串里按住了键（key_down、带 ms 的 key）就按 realtime 跑，导出给 delegate 和测试。
 * 按住键是在玩动作游戏，每步之后等画面停下来、比较画面只会把动作拆散：一个子 agent 交接时没带上 realtime，
 * 16 步的 key 列表跑了 49 秒，上一个同样长的带 realtime 的 5 秒（造梦西游三，2026-12-05）。不看 code：脚本里写不写是模型的事
 */
export function realtimeOf(input: unknown): boolean {
  const i = (input ?? {}) as { realtime?: unknown; actions?: unknown; steps?: unknown; code?: unknown };
  if (typeof i.realtime === "boolean") return i.realtime;
  if (i.code !== undefined) return false;
  const list = Array.isArray(i.actions) ? i.actions : Array.isArray(i.steps) ? i.steps : undefined;
  return !!list?.some((s: Step | undefined) => s?.action === "key_down" || (s?.action === "key" && s.ms !== undefined));
}

/** 一次 computer 调用的一行描述：click [3] → type "hi" → key enter */
export function describeSteps(input: unknown): string {
  const one = (i: Step) => {
    const at = (element?: number, x?: number, y?: number) => (element !== undefined ? `[${element}]` : `${x}, ${y}`);
    if (i.action === "drag") return `drag ${at(i.element, i.x, i.y)} to ${at(i.to_element, i.to_x, i.to_y)}`;
    if (i.action === "select") return `select ${at(i.element, i.x, i.y)} ${JSON.stringify(i.option ?? "")}`;
    if (i.action === "click" && i.ms) return `hold ${at(i.element, i.x, i.y)} ${i.ms}ms`;
    if (i.action === "scroll" && i.to && i.element === undefined && i.x === undefined) return `scroll to ${JSON.stringify(i.to)}`;
    if (i.action === "click" || i.action === "scroll" || i.action === "move") return `${i.action} ${at(i.element, i.x, i.y)}${i.amount ? ` ${i.amount}` : ""}${i.to ? ` to ${i.to}` : ""}`;
    if (i.action === "type") return `type ${JSON.stringify(i.text ?? "")}`;
    if (i.action === "key") return `key ${i.keys ?? ""}${i.ms ? ` ${i.ms}ms` : ""}`;
    if (i.action === "key_down") return `hold ${i.keys ?? ""}`;
    if (i.action === "key_up") return `release ${i.keys ?? ""}`;
    if (i.action === "wait") return `wait ${i.ms}ms`;
    if (i.action === "window") return `window ${(i as { window?: number }).window ?? ""}`;
    if (i.action === "open") return `open ${(i as { url?: string }).url ?? ""}`;
    return String(i.action ?? "");
  };
  const i = (input ?? {}) as Step & { actions?: Step[]; steps?: Step[]; code?: unknown; title?: unknown };
  if (typeof i.code === "string") return `script${typeof i.title === "string" && i.title ? ` ${JSON.stringify(i.title.slice(0, 60))}` : ""}`;
  const list = Array.isArray(i.actions) ? i.actions : Array.isArray(i.steps) ? i.steps : undefined;
  const realtime = realtimeOf(i) ? " (realtime)" : "";
  return (list ? list.map(one).join(" → ") : one(i)) + realtime;
}

/** 看不到图的模型：写在 computer 工具的描述和子会话的系统提示词最前面 */
export const TEXT_ONLY =
  "You cannot see images: no screenshot or picture is sent to you, whatever the text below says about looking at one. " +
  "You work only on web pages in jade's browser, by their element list, their text (read), and the speech and captions of videos (watch); the desktop and other programs are out of reach. " +
  "Do not try to see something in another way: no zoom, no repeated screenshots, no playing a video again. " +
  "Once you have the text and speech, that is all there is to get: report it, and say that the pictures were not seen. Never describe what a picture might show.";
