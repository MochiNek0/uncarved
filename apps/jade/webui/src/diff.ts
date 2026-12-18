// diff 块的 patch（各段，"@@ -a,b +c,d @@" 开头，不带文件头；desktop.md 第 13 节）拆成一行一行，带上新旧行号

export interface DiffRow {
  kind: "hunk" | "add" | "del" | "ctx" | "note";
  text: string;
  old?: number;
  new?: number;
}

export function parsePatch(patch: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldLine = 0;
  let newLine = 0;
  for (const line of patch.split("\n")) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (h) {
      oldLine = Number(h[1]);
      newLine = Number(h[2]);
      // 新建的文件是 "-0,0"：第一行仍是 1
      if (oldLine === 0) oldLine = 1;
      if (newLine === 0) newLine = 1;
      rows.push({ kind: "hunk", text: line });
    } else if (line.startsWith("+")) rows.push({ kind: "add", text: line.slice(1), new: newLine++ });
    else if (line.startsWith("-")) rows.push({ kind: "del", text: line.slice(1), old: oldLine++ });
    else if (line.startsWith("\\")) rows.push({ kind: "note", text: line.slice(1).trim() });
    else if (line.startsWith(" ")) rows.push({ kind: "ctx", text: line.slice(1), old: oldLine++, new: newLine++ });
  }
  return rows;
}

/** 并排显示的一行：左边是旧的，右边是新的；段头和注明占整行 */
export type SplitRow = { kind: "hunk" | "note"; text: string } | { kind: "pair"; left?: DiffRow; right?: DiffRow };

/** 拆好的行排成并排的：连着的删除和添加一行对一行，多出来的那边空着；上下文两边都有 */
export function splitRows(rows: readonly DiffRow[]): SplitRow[] {
  const out: SplitRow[] = [];
  let dels: DiffRow[] = [];
  let adds: DiffRow[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) out.push({ kind: "pair", left: dels[i], right: adds[i] });
    dels = [];
    adds = [];
  };
  for (const r of rows) {
    if (r.kind === "del") {
      // 添加之后又有删除：前面那一块先排好
      if (adds.length) flush();
      dels.push(r);
    } else if (r.kind === "add") adds.push(r);
    else {
      flush();
      out.push(r.kind === "ctx" ? { kind: "pair", left: r, right: r } : { kind: r.kind, text: r.text });
    }
  }
  flush();
  return out;
}
