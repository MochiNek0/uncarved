// 终端界面输入框里的补全（completions@1，例如 jade/mentions 的 @ 文件）：找出光标处正在输入的那一段、给候选排序。

export function mentionAt(value: string, cursor: number, triggers: readonly string[]): { trigger: string; start: number; query: string } | undefined {
  if (triggers.length === 0) return undefined;
  const chars = triggers.map((t) => t.replace(/[\\^\]\-]/g, "\\$&")).join("");
  const m = new RegExp(`(?:^|\\s)([${chars}])("?[^\\s"]*)$`, "u").exec(value.slice(0, cursor));
  if (!m) return undefined;
  return { trigger: m[1]!, start: cursor - m[2]!.length - m[1]!.length, query: m[2]!.replace(/^"/, "") };
}

export function mentionDir(query: string): string | undefined {
  const q = query.replaceAll("\\", "/");
  if (!/^(\.{1,2}\/|~\/|\/|[A-Za-z]:\/)/.test(q)) return undefined;
  return q.slice(0, q.lastIndexOf("/") + 1);
}

export const mentionText = (trigger: string, p: string) => (/\s/.test(p) ? `${trigger}"${p}"` : `${trigger}${p}`);

interface Prepared {
  lower: string;
  base: string;
}

function createPathRanker(): (paths: string[], query: string, limit: number) => string[] {
  const prepared = new WeakMap<readonly string[], Prepared[]>();
  const prepare = (paths: readonly string[]): Prepared[] => {
    let out = prepared.get(paths);
    if (!out) {
      out = paths.map((p) => {
        const lower = p.toLowerCase();
        const trimmed = lower.endsWith("/") ? lower.slice(0, -1) : lower;
        return { lower, base: trimmed.slice(trimmed.lastIndexOf("/") + 1) };
      });
      prepared.set(paths, out);
    }
    return out;
  };
  let last: { paths: readonly string[]; q: string; hits: number[] } | undefined;

  return (paths, query, limit) => {
    const q = query.toLowerCase().replaceAll("\\", "/");
    if (!q) return paths.filter((p) => !p.slice(0, -1).includes("/")).slice(0, limit);
    const info = prepare(paths);
    const from = last && last.paths === paths && q.startsWith(last.q) ? last.hits : undefined;
    const scored: { i: number; score: number }[] = [];
    const check = (i: number) => {
      const { lower, base } = info[i]!;
      let score: number;
      if (lower.startsWith(q)) score = 0;
      else if (base.startsWith(q)) score = 1;
      else if (base.includes(q)) score = 2;
      else if (lower.includes(q)) score = 3;
      else if (subsequence(lower, q)) score = 4;
      else return;
      scored.push({ i, score });
    };
    if (from) for (const i of from) check(i);
    else for (let i = 0; i < paths.length; i++) check(i);
    last = { paths, q, hits: scored.map((s) => s.i) };
    const cmp = (a: { i: number; score: number }, b: { i: number; score: number }) =>
      a.score - b.score || paths[a.i]!.length - paths[b.i]!.length || paths[a.i]!.localeCompare(paths[b.i]!);
    const top: { i: number; score: number }[] = [];
    for (const s of scored) {
      if (top.length === limit && cmp(s, top[limit - 1]!) >= 0) continue;
      let at = top.length;
      while (at > 0 && cmp(s, top[at - 1]!) < 0) at--;
      top.splice(at, 0, s);
      if (top.length > limit) top.pop();
    }
    return top.map((s) => paths[s.i]!);
  };
}

function subsequence(text: string, q: string): boolean {
  let i = 0;
  for (const ch of text) if (ch === q[i] && ++i === q.length) return true;
  return false;
}

export const rankPaths = createPathRanker();
