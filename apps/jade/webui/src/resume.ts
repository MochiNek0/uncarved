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

/** 输入框里的字；key 同 Composer 的草稿 */
export function saveDraft(key: string, text: string): void {
  const all = get<Record<string, string>>(DRAFTS) ?? {};
  if ((all[key] ?? "") === text) return;
  if (text) all[key] = text;
  else delete all[key];
  put(DRAFTS, Object.keys(all).length ? all : undefined);
}
export const savedDraft = (key: string): string | undefined => {
  const t = get<Record<string, unknown>>(DRAFTS)?.[key];
  return typeof t === "string" ? t : undefined;
};
