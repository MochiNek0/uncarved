// 启动页的中英文：跟系统语言，或照用户之前在 jade.prefs 里选的语言。

function currentLocale(): "en" | "zh" {
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem("jade.prefs") ?? "null") as { language?: string } | null;
    if (saved?.language === "zh") return "zh";
    if (saved?.language === "en") return "en";
  } catch {}
  return (globalThis.navigator?.language ?? "").toLowerCase().startsWith("zh") ? "zh" : "en";
}

type Msg = string | ((...args: never[]) => string);

export function messages<T extends Record<string, Msg>>(en: T, zh: NoInfer<T>): () => T {
  const loc = currentLocale();
  if (globalThis.document?.documentElement) document.documentElement.lang = loc === "zh" ? "zh-CN" : "en";
  return () => (loc === "zh" ? zh : en);
}
