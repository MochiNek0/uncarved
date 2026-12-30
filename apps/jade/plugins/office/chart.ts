// 图表里存着的数据（docx、pptx 里的图表）：标题和一张表，一行一个类别、一列一个系列。

import { all, cell, child, type El, table, textOf, val } from "./xml.ts";

const MAX_POINTS = 200;

/** strCache、numCache 里的点，按下标 */
function points(el: El | undefined): string[] {
  const out: string[] = [];
  for (const pt of all(el, "pt")) {
    const i = Number(val(pt, "idx"));
    if (i >= 0 && i < MAX_POINTS) out[i] = textOf(child(pt, "v"));
  }
  return out;
}

/** 类别。多级的（年、季度）每级一个 lvl，里层在前；外层只在每组的第一个点上有字，写成 "2026 Q1" */
function categories(el: El | undefined): string[] {
  const levels = all(el, "lvl").map(points);
  if (levels.length < 2) return points(el);
  const count = Math.max(...levels.map((l) => l.length));
  const out = Array.from({ length: count }, () => "");
  for (const level of levels.reverse()) {
    let last = "";
    for (let i = 0; i < count; i++) {
      last = level[i] ?? last;
      out[i] = `${out[i]} ${last}`.trim();
    }
  }
  return out;
}

export function chartLines(chart: El | undefined): string[] {
  const inner = child(chart, "chart");
  const title = all(child(inner, "title"), "t").map(textOf).join("");
  const series = all(child(inner, "plotArea"), "ser");
  const head = `[chart${title ? `: ${title}` : ""}]`;
  if (series.length === 0) return [head];
  const cats = categories(child(series[0], "cat") ?? child(series[0], "xVal"));
  const values = series.map((s) => points(child(s, "val") ?? child(s, "yVal")));
  const count = Math.max(cats.length, ...values.map((v) => v.length));
  const rows = [["", ...series.map((s, i) => cell(points(child(s, "tx"))[0] ?? textOf(child(child(s, "tx"), "v")) ?? "") || `series ${i + 1}`)]];
  for (let i = 0; i < count; i++) rows.push([cell(cats[i] ?? String(i + 1)), ...values.map((v) => cell(v[i] ?? ""))]);
  return [head, ...table(rows)];
}
