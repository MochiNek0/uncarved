// Skills：打包好的做事方法。一个目录就是一个 skill，入口是 SKILL.md（和 Claude Code、Agent Skills 的格式相同）：
//   ---
//   name: pdf
//   description: 读取、合并、拆分 PDF。处理 PDF 文件时使用
//   ---
//   正文：具体步骤，可以引用同目录里的脚本、模板、参考资料
//
// 系统提示词里只列出每个 skill 的名字和描述；模型判断任务用得上时调用 skill 工具，才读入正文（渐进加载，省上下文）。
// 装的 skill 多了，列表本身也会很长：超过预算（listTokens）时描述只留第一句，还超就只列名字，
// 模型用 skill 工具的 query 按完整描述搜索（skillListing、searchSkills）。
// front matter 写了 disable-model-invocation: true 的 skill 不列给模型、也搜不到；skill 工具只在用户用 /<skill 名> 要求过之后才读入它。
// 用户也可以用 /<skill 名> 直接要求使用某个 skill。
//
// 查找位置（同名时后面的覆盖前面的）：
//   插件带的（skills@1 的 add）：项目层插件的、自带插件的、用户层插件的；
//   ~/.claude/skills、$JADE_HOME/skills（用户层）；
//   仓库根目录到工作目录每一级的 .claude/skills、.jade/skills（项目层）。
// 从旧 jade 的 src/skills.ts 移植。

import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Tool } from "uncarved";
import type { PluginLayer } from "@uncarved/jade-api";
import { estimateTokens, projectDirs } from "./project.ts";

export interface Skill {
  name: string;
  description: string;
  /** skill 目录的绝对路径 */
  dir: string;
  layer: "user" | "project";
  /** 是哪个插件带的；layer 随插件：项目层插件的是 project，别的是 user */
  plugin?: string;
  /** 前一个同名 skill 被它覆盖 */
  overrides?: string;
  /** disable-model-invocation: true：不列给模型、搜不到，用户用 /<skill 名> 要求过才能读入 */
  hidden?: boolean;
}

/** 插件登记的一个放 skill 的目录（skills@1） */
export interface PluginDir {
  dir: string;
  plugin: string;
  layer: PluginLayer;
}

/** 插件之间同名时后面的覆盖前面的 */
const PLUGIN_ORDER: readonly PluginLayer[] = ["project", "bundled", "user"];

export const NAME = /^[a-z0-9][a-z0-9_-]*$/i;
/** 系统提示词里每个描述的上限 */
const MAX_DESCRIPTION = 400;
/** skill 工具列出的目录内文件数上限 */
const MAX_FILES = 60;
/** 压缩后每个描述留的长度上限 */
const MAX_SHORT = 100;
/** 一次搜索最多返回几个 */
const MAX_MATCHES = 8;
/** 系统提示词里 skill 列表的默认预算（token） */
export const DEFAULT_LIST_TOKENS = 2000;

export async function loadSkills(opts: {
  home: string;
  root: string;
  cwd: string;
  /** 用户的主目录，读 ~/.claude/skills 用；测试时可以换掉 */
  userHome?: string;
  /** 插件带的 skill 目录 */
  plugins?: readonly PluginDir[];
}): Promise<{ skills: Skill[]; warnings: string[] }> {
  const dirs: { dir: string; layer: Skill["layer"]; plugin?: string }[] = [
    ...PLUGIN_ORDER.flatMap((layer) =>
      (opts.plugins ?? []).filter((p) => p.layer === layer).map((p) => ({ dir: p.dir, layer: layer === "project" ? ("project" as const) : ("user" as const), plugin: p.plugin })),
    ),
    { dir: path.join(opts.userHome ?? os.homedir(), ".claude", "skills"), layer: "user" },
    { dir: path.join(opts.home, "skills"), layer: "user" },
  ];
  for (const d of projectDirs(opts.root, opts.cwd)) {
    dirs.push({ dir: path.join(d, ".claude", "skills"), layer: "project" }, { dir: path.join(d, ".jade", "skills"), layer: "project" });
  }
  const out = new Map<string, Skill>();
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const { dir, layer, plugin } of dirs) {
    // JADE_HOME 就是 ~/.claude 之类的情况，同一个目录不读两次
    if (seen.has(path.resolve(dir))) continue;
    seen.add(path.resolve(dir));
    let names: string[];
    try {
      names = (await readdir(dir)).filter((n) => !n.startsWith(".")).sort();
    } catch {
      continue;
    }
    for (const n of names) {
      const skillDir = path.join(dir, n);
      let text: string;
      try {
        if (!(await stat(skillDir)).isDirectory()) continue;
        text = await readFile(path.join(skillDir, "SKILL.md"), "utf8");
      } catch {
        continue;
      }
      const { meta, body } = parseSkill(text);
      const name = meta.name && NAME.test(meta.name) ? meta.name : n;
      if (!NAME.test(name)) {
        warnings.push(`skill ${skillDir} is skipped: the name may only contain letters, digits, - and _`);
        continue;
      }
      const firstLine = body.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "").trim() ?? "";
      const description = (meta.description || firstLine).trim();
      if (!description) {
        warnings.push(`skill ${skillDir} is skipped: SKILL.md has no description`);
        continue;
      }
      const prev = out.get(name.toLowerCase());
      out.set(name.toLowerCase(), {
        name,
        description: description.length > MAX_DESCRIPTION ? `${description.slice(0, MAX_DESCRIPTION)}…` : description,
        dir: skillDir,
        layer,
        ...(plugin !== undefined ? { plugin } : {}),
        overrides: prev?.dir,
        ...(/^(true|yes)$/i.test(meta["disable-model-invocation"] ?? "") ? { hidden: true } : {}),
      });
    }
  }
  return { skills: [...out.values()].sort((a, b) => a.name.localeCompare(b.name)), warnings };
}

/** front matter 里的简单键值（支持引号和 YAML 的 > | 多行写法），以及正文 */
export function parseSkill(text: string): { meta: Record<string, string>; body: string } {
  let body = text.replace(/^﻿/, "");
  const meta: Record<string, string> = {};
  const fm = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(body);
  if (fm) {
    const lines = fm[1]!.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = /^([A-Za-z][\w-]*)\s*:\s*(.*?)\s*$/.exec(lines[i]!);
      if (!m) continue;
      let value = m[2]!;
      if (/^[>|][+-]?$/.test(value)) {
        // 多行：后面缩进的行都属于这个值
        const parts: string[] = [];
        while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || lines[i + 1]!.trim() === "")) parts.push(lines[++i]!.trim());
        value = parts.join(value.startsWith(">") ? " " : "\n").trim();
      }
      meta[m[1]!.toLowerCase()] = value.replace(/^(["'])(.*)\1$/, "$2");
    }
    body = body.slice(fm[0].length);
  }
  return { meta, body: body.trim() };
}

/** 系统提示词的 skill 列表里这个 skill 的一行（/skills 按它估算占用） */
export const skillLine = (s: Skill) => `- ${s.name}: ${s.description.replace(/\s+/g, " ")}`;

/** 描述的第一句，最多 MAX_SHORT 个字符 */
export function shortDescription(description: string): string {
  const flat = description.replace(/\s+/g, " ").trim();
  const end = /[.!?](?=\s)|[。！？]/.exec(flat);
  const first = end ? flat.slice(0, end.index + 1) : flat;
  return first.length > MAX_SHORT ? `${first.slice(0, MAX_SHORT).trimEnd()}…` : first;
}

/** 列表的详细程度：完整描述、第一句、只有名字 */
export type ListTier = "full" | "short" | "names";

const HEADER =
  "Instructions for specific kinds of tasks. When a task matches a description, call the skill tool with the skill's name before starting, then follow what it returns. " +
  "Files a skill refers to are relative to its directory, which the tool tells you.";

/**
 * 系统提示词里的 skill 列表；没有要列的 skill 时为 undefined。
 * 按预算选详细程度：完整描述放得下就用完整的，否则每个只留第一句，还放不下就只列名字（名字总是全列）。
 * 结果只取决于 skill 和预算，不变时提示缓存不失效
 */
export function skillListing(skills: Skill[], budget = DEFAULT_LIST_TOKENS): { text: string; tier: ListTier; count: number } | undefined {
  const shown = skills.filter((s) => !s.hidden);
  if (shown.length === 0) return undefined;
  const full = ["# Skills", HEADER, "", ...shown.map(skillLine)].join("\n");
  if (estimateTokens(full) <= budget) return { text: full, tier: "full", count: shown.length };
  const search = "When a task might match a skill, call the skill tool with `query` (a few words about the task) to search the full descriptions, then load the one that fits by `name`.";
  const short = [
    "# Skills",
    HEADER,
    `The descriptions below are shortened to fit (${shown.length} skills). ${search}`,
    "",
    ...shown.map((s) => `- ${s.name}: ${shortDescription(s.description)}`),
  ].join("\n");
  if (estimateTokens(short) <= budget) return { text: short, tier: "short", count: shown.length };
  const names = ["# Skills", HEADER, `Only the names are listed to fit (${shown.length} skills). ${search}`, "", shown.map((s) => s.name).join(", ")].join("\n");
  return { text: names, tier: "names", count: shown.length };
}

/** 系统提示词里的 skill 列表的文字；没有要列的 skill 时为 undefined */
export function skillsPrompt(skills: Skill[], budget?: number): string | undefined {
  return skillListing(skills, budget)?.text;
}

/** 搜索用的词：字母数字连成的词，中日韩文字每两个字一组（只有一个字时就是这个字） */
function terms(text: string): string[] {
  const out = new Set<string>();
  for (const w of text.toLowerCase().match(/[a-z0-9]+|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+/g) ?? []) {
    if (/^[a-z0-9]/.test(w)) {
      if (w.length > 1 || /\d/.test(w)) out.add(w);
    } else if (w.length === 1) out.add(w);
    else for (let i = 0; i + 1 < w.length; i++) out.add(w.slice(i, i + 2));
  }
  return [...out];
}

/** 按关键词给 skill 排序：词出现在名字里 3 分，在描述里 1 分；一个词也没对上的不要 */
export function searchSkills(skills: Skill[], query: string, limit = MAX_MATCHES): Skill[] {
  const words = terms(query);
  if (words.length === 0) return [];
  const scored: { s: Skill; score: number }[] = [];
  for (const s of skills) {
    if (s.hidden) continue;
    const name = s.name.toLowerCase();
    const description = s.description.toLowerCase();
    let score = 0;
    for (const w of words) score += (name.includes(w) ? 3 : 0) + (description.includes(w) ? 1 : 0);
    if (score > 0) scored.push({ s, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.s.name.localeCompare(b.s.name))
    .slice(0, limit)
    .map((x) => x.s);
}

/**
 * skill 工具：读入某个 skill 的正文，以及它目录里的文件。
 * 会话里的工具列表在会话创建时就定了，所以不管有没有 skill 都注册它，名字也不写成 enum：
 * 会话中途装的 skill 用 current() 取最新的列表，找不到时先 refresh() 重新查找一次。
 * 说明里告诉模型怎么装 skill（装到 install 给的目录），否则它会照别的工具的习惯放进 .claude/skills。
 * invoked：用户在这个会话里用 /<skill 名> 要求过的 skill；隐藏的（disable-model-invocation）只有这些能读入
 */
export function skillTool(
  current: () => Skill[],
  refresh: () => Promise<void>,
  install: { user: string; project: string },
  invoked: (name: string) => boolean = () => false,
): Tool {
  const lookup = (name: string) => current().find((s) => s.name.toLowerCase() === name.toLowerCase());
  return {
    name: "skill",
    description:
      'Load the instructions of a skill listed in the system prompt under "# Skills" (give `name`), then follow them. ' +
      "When the list there is shortened, give `query` instead to search the full descriptions. " +
      "To install a skill, run `jade skills add <source>` in the shell (a git repository such as user/repo or a URL, an npm package, or a local directory; " +
      "`--path <dir>` picks one skill of several). It goes into " +
      `${install.user}, or with \`--project\` into ${install.project}, and can be used right away. Do not copy skills into .claude/skills.`,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "the skill's name: load its instructions" },
        query: { type: "string", description: "a few words about the task: search the skills' descriptions instead of loading one" },
      },
      additionalProperties: false,
    },
    effect: "read",
    concurrency: "safe",
    idempotent: true,
    async execute(input) {
      const { name: rawName, query } = input as { name?: unknown; query?: unknown };
      if (typeof rawName !== "string" || !rawName.trim()) {
        if (typeof query !== "string" || !query.trim()) return { content: "Give the skill's name to load it, or a query to search the skills.", isError: true };
        let found = searchSkills(current(), query);
        if (found.length === 0) {
          await refresh();
          found = searchSkills(current(), query);
        }
        if (found.length === 0) return { content: `No skill matches ${JSON.stringify(query)}. Try other words, or pick from the names in the system prompt.` };
        return {
          content: [`Skills matching ${JSON.stringify(query)} (load one with the skill tool and its name):`, ...found.map((s) => skillLine(s))].join("\n"),
        };
      }
      const name = rawName;
      let skill = lookup(name);
      if (!skill) {
        await refresh();
        skill = lookup(name);
      }
      if (!skill) {
        const names = current()
          .filter((s) => !s.hidden)
          .map((s) => s.name);
        return { content: `There is no skill named ${JSON.stringify(name)}. ${names.length ? `Available: ${names.join(", ")}.` : "No skills are installed."}`, isError: true };
      }
      if (skill.hidden && !invoked(skill.name)) {
        return { content: `The skill ${JSON.stringify(skill.name)} is used only when the user asks for it with /${skill.name}. Do not load it on your own.`, isError: true };
      }
      let text: string;
      try {
        text = await readFile(path.join(skill.dir, "SKILL.md"), "utf8");
      } catch (err) {
        return { content: `Could not read the skill: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
      const files = (await listFiles(skill.dir)).filter((f) => f !== "SKILL.md");
      const shown = files.slice(0, MAX_FILES);
      return {
        content: [
          `Skill "${skill.name}" (${skill.plugin !== undefined ? `part of the plugin ${skill.plugin}` : skill.layer === "project" ? "shipped with the repository" : "installed by the user"}).`,
          `Its directory is ${skill.dir}; paths in the instructions are relative to it.`,
          files.length ? `Files in the skill:\n${shown.map((f) => `  ${f}`).join("\n")}${files.length > shown.length ? `\n  … ${files.length - shown.length} more` : ""}` : "",
          "",
          parseSkill(text).body,
        ]
          .filter((l, i) => l !== "" || i === 3)
          .join("\n"),
      };
    },
  };
}

async function listFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    return entries
      .filter((e) => e.isFile())
      .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
      .filter((f) => !f.split("/").some((seg) => seg.startsWith(".") || seg === "node_modules" || seg === "__pycache__"))
      .sort();
  } catch {
    return [];
  }
}
