// 定时任务页上 jade 报的错的中文。按英文原文查，查不到照原样显示；原文改了要连这里一起改（webui/test/translate.test.ts 会核对）

export const SCHEDULE_ZH: Readonly<Record<string, string>> = {
  "cron needs 5 fields (minute hour day-of-month month day-of-week), got {0}": "cron 要有 5 个字段（分 时 日 月 星期），现在是 {0}",
  'cron "{0}" never fires': "cron“{0}”永远不会触发",
  'invalid {0} field "{1}"': "{0} 字段“{1}”不对",
  '{0} field "{1}" is out of range {2}': "{0} 字段“{1}”超出范围 {2}",
  "no scheduled task {0}": "没有定时任务 {0}",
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
export const scheduleError = (locale: string, text: string): string => (locale === "zh" ? translate(SCHEDULE_ZH, text) : text);
