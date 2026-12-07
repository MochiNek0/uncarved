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
