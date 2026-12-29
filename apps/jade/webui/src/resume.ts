// 手机切到别的应用，浏览器常把页面收掉，回来时整页重新加载：回到刚才看的对话，没发出的字还在。
// 记在 sessionStorage 里：只管这一个标签页，关掉就没了

const PLACE = "jade.place";
const DRAFTS = "jade.drafts";

function get<T>(key: string): T | undefined {
  try {
    return (JSON.parse(globalThis.sessionStorage?.getItem(key) ?? "null") as T | null) ?? undefined;
  } catch {
    return undefined;
  }
}
function put(key: string, value: unknown): void {
  try {
    if (value === undefined) globalThis.sessionStorage?.removeItem(key);
    else globalThis.sessionStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // 存不下、不让存：只是回不到原处
  }
}

export interface Place {
  ws: string;
  session: string;
}
export const savePlace = (p: Place | undefined): void => put(PLACE, p);
export const savedPlace = (): Place | undefined => {
  const p = get<Place>(PLACE);
  return typeof p?.ws === "string" && typeof p.session === "string" ? p : undefined;
};

const UNREAD = "jade.unread";
/** 跑完了还没看的会话 */
export const saveUnread = (ids: readonly string[]): void => put(UNREAD, ids.length ? ids : undefined);
export const savedUnread = (): string[] => {
  const ids = get<unknown>(UNREAD);
  return Array.isArray(ids) ? ids.filter((x) => typeof x === "string") : [];
};

/** 打字时每个键都来一次：先记在内存里，停这么久再写 */
const SAVE_MS = 300;
let drafts: Record<string, string> | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

/** 记着的草稿都写下去。手机收掉后台的页面时不一定有 pagehide，切到后台（hidden）时就写 */
export function flushDrafts(): void {
  if (timer === undefined) return;
  clearTimeout(timer);
  timer = undefined;
  put(DRAFTS, drafts && Object.keys(drafts).length ? drafts : undefined);
}
globalThis.window?.addEventListener?.("pagehide", flushDrafts);
globalThis.document?.addEventListener?.("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushDrafts();
});

const all = () => (drafts ??= get<Record<string, string>>(DRAFTS) ?? {});

/** 输入框里的字；key 同 Composer 的草稿 */
export function saveDraft(key: string, text: string): void {
  const d = all();
  if ((d[key] ?? "") === text) return;
  if (text) d[key] = text;
  else delete d[key];
  clearTimeout(timer);
  timer = setTimeout(flushDrafts, SAVE_MS);
}
export const savedDraft = (key: string): string | undefined => {
  const t: unknown = all()[key];
  return typeof t === "string" ? t : undefined;
};
