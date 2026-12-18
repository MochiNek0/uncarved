// 按行比较两段文本（jade/undo 用于计算每轮改动的行数，并经 undo@1.patch 给桌面版算 unified diff）。

export type DiffLine = { kind: " " | "-" | "+"; text: string; old?: number; new?: number };

const MAX_CELLS = 4_000_000;
const MAX_PATCH_LINES = 5000;

const splitLines = (s: string) => {
  if (s === "") return [];
  const lines = s.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

export function diffLines(before: string, after: string): DiffLine[] {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const out: DiffLine[] = [];
  for (let i = 0; i < start; i++) out.push({ kind: " ", text: a[i]!, old: i + 1, new: i + 1 });
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  for (const op of middle(midA, midB)) {
    if (op.kind === " ") out.push({ kind: " ", text: midA[op.i]!, old: start + op.i + 1, new: start + op.j + 1 });
    else if (op.kind === "-") out.push({ kind: "-", text: midA[op.i]!, old: start + op.i + 1 });
    else out.push({ kind: "+", text: midB[op.j]!, new: start + op.j + 1 });
  }
  for (let k = 0; endA + k < a.length; k++) out.push({ kind: " ", text: a[endA + k]!, old: endA + k + 1, new: endB + k + 1 });
  return out;
}

type Op = { kind: " " | "-" | "+"; i: number; j: number };

function middle(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0 || n * m > MAX_CELLS) {
    return [...a.map((_, i) => ({ kind: "-" as const, i, j: 0 })), ...b.map((_, j) => ({ kind: "+" as const, i: 0, j }))];
  }
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) ops.push({ kind: " ", i: i++, j: j++ });
    else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) ops.push({ kind: "-", i: i++, j });
    else ops.push({ kind: "+", i, j: j++ });
  }
  while (i < n) ops.push({ kind: "-", i: i++, j });
  while (j < m) ops.push({ kind: "+", i, j: j++ });
  return ops;
}

function hunks(lines: DiffLine[], context = 3): DiffLine[][] {
  const changed = lines.flatMap((l, i) => (l.kind === " " ? [] : [i]));
  const out: DiffLine[][] = [];
  let from = -1;
  let to = -1;
  for (const i of changed) {
    if (from >= 0 && i - context <= to + 1) {
      to = Math.min(lines.length - 1, i + context);
      continue;
    }
    if (from >= 0) out.push(lines.slice(from, to + 1));
    from = Math.max(0, i - context);
    to = Math.min(lines.length - 1, i + context);
  }
  if (from >= 0) out.push(lines.slice(from, to + 1));
  return out;
}

export function diffStats(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.kind === "+") added++;
    else if (l.kind === "-") removed++;
  }
  return { added, removed };
}

export function unifiedPatch(lines: DiffLine[], maxLines = MAX_PATCH_LINES): string {
  const out: string[] = [];
  let shown = 0;
  let total = 0;
  for (const h of hunks(lines)) {
    total += h.length;
    if (shown >= maxLines) continue;
    const old = h.filter((l) => l.kind !== "+");
    const now = h.filter((l) => l.kind !== "-");
    out.push(`@@ -${old[0]?.old ?? 0},${old.length} +${now[0]?.new ?? 0},${now.length} @@`);
    for (const l of h.slice(0, maxLines - shown)) out.push(`${l.kind}${l.text}`);
    shown += Math.min(h.length, maxLines - shown);
  }
  if (total > shown) out.push(`\\ … ${total - shown} more lines`);
  return out.join("\n");
}
