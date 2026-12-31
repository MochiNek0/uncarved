// pptx 转成文字：每页的标题、文字、表格、图表的数据、备注、批注。

import { chartLines } from "./chart.ts";
import { all, cell, child, type Doc, type El, els, load, MAX_LEVEL, rels, rid, small, table, textOf, val, type Rel } from "./xml.ts";
import type { Zip } from "./zip.ts";

/** 每页都一样的占位符：页码、日期、页脚 */
const BOILERPLATE = new Set(["sldNum", "dt", "ftr", "hdr", "sldImg"]);

function paragraphs(body: El | undefined): { text: string; level: number }[] {
  return els(body)
    .filter((p) => p.name === "p")
    .map((p) => ({
      level: small(val(child(p, "pPr"), "lvl"), MAX_LEVEL),
      text: els(p)
        .map((r) => (r.name === "br" ? "\n" : r.name === "r" || r.name === "fld" ? textOf(child(r, "t")) : all(r, "t").map(textOf).join("")))
        .join("")
        .trim(),
    }))
    .filter((p) => p.text);
}

/** 不用 push(...lines)：很长的表格有几十万行，展开成参数会超出调用栈 */
function append(to: string[], lines: readonly string[]): void {
  for (const l of lines) to.push(l);
}

const placeholder = (sp: El) => val(all(child(sp, "nvSpPr"), "ph")[0], "type");

export async function readSlides(zip: Zip, part: string, root: El, signal?: AbortSignal): Promise<Doc> {
  const links = await rels(zip, part, signal);
  const doc: Doc = { kind: "PowerPoint presentation", lines: [], sections: [], notes: [] };
  /** 批注的作者：旧的（commentAuthors）按数字编号，新的（authors）按 GUID */
  const authors = new Map<string, string>();
  for (const r of links.values()) {
    if (r.type !== "commentAuthors" && r.type !== "authors") continue;
    for (const a of els(await load(zip, r.target, signal))) authors.set(val(a, "id") ?? "", (val(a, "name") ?? "").slice(0, 200));
  }
  /** 一条批注，和它下面的回复（新的格式才有） */
  const comment = (c: El, depth = 0): string[] => {
    const text = (textOf(child(c, "text")) || paragraphs(child(c, "txBody")).map((p) => p.text).join("\n")).split("\n").map((l) => l.trim()).filter(Boolean).join(" ");
    const by = authors.get(val(c, "authorId") ?? "");
    const at = (val(c, "dt") ?? val(c, "created"))?.slice(0, 10);
    const done = val(c, "status") === "resolved" ? " [resolved]" : "";
    const replies = els(child(c, "replyLst")).filter((r) => r.name === "reply");
    return [`${"  ".repeat(depth)}- ${by || "unknown"}${at ? ` (${at})` : ""}${done}: ${text}`, ...replies.flatMap((r) => comment(r, depth + 1))];
  };
  let images = 0;
  let n = 0;
  for (const id of els(child(root, "sldIdLst"))) {
    n++;
    const target = links.get(rid(id.attrs) ?? "")?.target;
    const slide = await load(zip, target, signal);
    if (!slide || !target) continue;
    const slideLinks = await rels(zip, target, signal);
    let title = "";
    const body: string[] = [];

    const shapes = async (el: El | undefined): Promise<void> => {
      for (const k of els(el)) {
        if (k.name === "sp") {
          const ph = placeholder(k);
          if (ph && BOILERPLATE.has(ph)) continue;
          const text = paragraphs(child(k, "txBody"));
          if (!title && (ph === "title" || ph === "ctrTitle")) title = text.map((p) => p.text.replace(/\n/g, " ")).join(" ");
          else for (const p of text) body.push(...p.text.split("\n").map((l, i) => `${"  ".repeat(p.level)}${p.level && i === 0 ? "- " : ""}${l}`));
        } else if (k.name === "graphicFrame") append(body, await graphic(k, slideLinks));
        else if (k.name === "pic") {
          images++;
          const about = val(all(k, "cNvPr")[0], "descr");
          body.push(`[image${about ? `: ${about.replace(/\s+/g, " ")}` : ""}]`);
        } else if (k.name !== "Fallback") await shapes(k);
      }
    };
    const graphic = async (frame: El, from: Map<string, Rel>): Promise<string[]> => {
      const tbl = all(frame, "tbl")[0];
      if (tbl) {
        const rows = els(tbl).filter((r) => r.name === "tr");
        return ["", ...table(rows.map((r) => els(r).filter((c) => c.name === "tc").map((c) => cell(paragraphs(child(c, "txBody")).map((p) => p.text).join("\n"))))), ""];
      }
      const chart = all(frame, "chart")[0];
      if (chart) return ["", ...chartLines(await load(zip, from.get(rid(chart.attrs) ?? "")?.target, signal)), ""];
      // SmartArt：文字在另一个文件里
      const diagram = all(frame, "relIds")[0];
      const data = diagram && (await load(zip, from.get(rid(diagram.attrs, "dm") ?? "")?.target, signal));
      return data ? all(data, "pt").map((p) => paragraphs(child(p, "t")).map((t) => t.text.replace(/\n/g, " ")).join(" ")).filter(Boolean).map((t) => `- ${t}`) : [];
    };
    await shapes(child(child(slide, "cSld"), "spTree"));

    const heading = `Slide ${n}${title ? `: ${title}` : ""}${/^(0|false)$/.test(val(slide, "show") ?? "") ? " (hidden)" : ""}`;
    if (doc.lines.length) doc.lines.push("");
    doc.sections.push({ title: heading, start: doc.lines.length });
    doc.lines.push(`## ${heading}`);
    append(doc.lines, body);
    const notes = await load(zip, [...slideLinks.values()].find((r) => r.type === "notesSlide")?.target, signal);
    const said = all(notes, "sp").filter((sp) => !BOILERPLATE.has(placeholder(sp) ?? "")).flatMap((sp) => paragraphs(child(sp, "txBody")).flatMap((p) => p.text.split("\n")));
    if (said.length) doc.lines.push("Speaker notes:", ...said.map((l) => `> ${l}`));
    const remarks: string[] = [];
    for (const r of slideLinks.values()) {
      if (r.type === "comments") remarks.push(...els(await load(zip, r.target, signal)).filter((c) => c.name === "cm").flatMap((c) => comment(c)));
    }
    if (remarks.length) doc.lines.push("Comments:", ...remarks);
  }
  if (images) doc.notes.push(`${images} image${images === 1 ? " is" : "s are"} not shown`);
  return doc;
}
