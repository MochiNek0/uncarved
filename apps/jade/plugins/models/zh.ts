// "模型"页保存、取模型列表时 jade 报的错的中文。按英文原文查，查不到照原样显示；原文改了要连这里一起改（webui/test/translate.test.ts 会核对）

export const MODELS_ZH: Readonly<Record<string, string>> = {
  "a base URL is required": "要填 Base URL",
  "the base URL must start with http:// or https://, got {0}": "Base URL 要以 http:// 或 https:// 开头，现在是 {0}",
  "the service's address or protocol changed: enter the API key again": "服务的地址或协议变了：请重新填 API 密钥",
  "the API key can only have printable ASCII characters, without spaces": "API 密钥只能有可见的 ASCII 字符，不能有空格",
  "this service is no longer saved; open the list again": "这个服务商已经不在保存的列表里了，请重新打开列表",
  "the ID {0} is already used by another service": "ID {0} 已经被别的服务商用了",
  "add at least one model, and give every model a name": "至少加一个模型，每个模型都要有名字",
  "the model {0} is listed twice": "模型 {0} 写了两遍",
  "the same service (protocol, address and key) is already saved as {0}": "同样的服务（协议、地址、密钥都相同）已经保存过了，叫 {0}",
  "{0} is in use; switch to a model of another service first": "{0} 正在用；请先换到别的服务商的模型",
  "could not fetch the model list: {0}": "取不到模型列表：{0}",
  "saved, but could not use {0}": "已保存，但用不了 {0}",
  "could not switch to {0}": "换不到 {0}",
  "no saved model {0} in {1}": "{1} 里没有保存过的模型 {0}",
  "an API key could not be saved": "API 密钥没有存成",
  "{0} is not a valid model list; fix it, or delete it to start over": "{0} 不是有效的模型列表；请改好它，或者删掉重来",
  "{0}: context window must be a number of tokens such as 32000, 512K or 1M, got {1}": "{0}：上下文窗口要写 token 数，例如 32000、512K、1M，现在是 {1}",
  "{0}: output limit must be a number of tokens such as 32000, 512K or 1M, got {1}": "{0}：输出上限要写 token 数，例如 32000、512K、1M，现在是 {1}",
};

/** text 的译文：先整句查，再查带 {0} 的（会变的部分原样放回译文）；表里没有时是 text 本身 */
function translate(table: Readonly<Record<string, string>>, text: string): string {
  if (Object.hasOwn(table, text)) return table[text]!;
  for (const [key, to] of Object.entries(table)) {
    if (!key.includes("{0}")) continue;
    const parts = key.split(/\{\d\}/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const m = new RegExp(`^${parts.join("([\\s\\S]*?)")}$`).exec(text);
    // 原文里的空按 {0}、{1}…… 的顺序写
    if (m) return to.replace(/\{(\d)\}/g, (_, n: string) => m[Number(n) + 1] ?? "");
  }
  return text;
}

/** 按界面语言显示的一条错误 */
export const modelsError = (locale: string, text: string): string => (locale === "zh" ? translate(MODELS_ZH, text) : text);
