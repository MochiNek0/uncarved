// 修改的显示（审批时的预览、对话里修改结果的展开内容）。从旧 jade 的 ui/diff.ts 移植；比较本身在 @uncarved/jade-api/diff。

import type { Text } from "@uncarved/jade-api";
import { type DiffLine, diffLines, diffStats, hunks } from "@uncarved/jade-api/diff";
import { added as plus, dim, lines as joinLines, removed as minus } from "./style.ts";

export { type DiffLine, type DiffStats, diffLines, diffStats, hunks, unifiedPatch } from "@uncarved/jade-api/diff";

/**
 * 显示用：每行前面是行号（新增行用新文件的行号，其余用旧文件的），段与段之间用 ⋯ 分开。
 * 超过 maxLines 行时截断
 */
export function renderDiff(before: string, after: string, maxLines = 60, lines = diffLines(before, after)): Text {
  const parts = hunks(lines);
  if (parts.length === 0) return dim("  (no changes)");
  const width = String(lines.reduce((w, l) => Math.max(w, l.old ?? 0, l.new ?? 0), 0)).length;
  const out: Text[] = [];
  let shown = 0;
  let total = 0;
  for (const h of parts) total += h.length;
  for (const [k, h] of parts.entries()) {
    if (k > 0) out.push(dim(`${" ".repeat(width)}  ⋯`));
    for (const l of h) {
      if (shown >= maxLines) break;
      const no = String((l.kind === "+" ? l.new : l.old) ?? "").padStart(width);
      const text = `${no} ${l.kind} ${l.text}`;
      out.push(l.kind === "+" ? plus(text) : l.kind === "-" ? minus(text) : dim(text));
      shown++;
    }
  }
  if (total > shown) out.push(dim(`  … ${total - shown} more lines`));
  const { added, removed } = diffStats(lines);
  out.push(["  ", plus(`+${added}`), " ", minus(`-${removed}`)]);
  return joinLines(out);
}
