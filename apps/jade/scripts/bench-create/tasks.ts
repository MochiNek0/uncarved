// 写插件评测的固定需求（bench-create.ts 用）。提示词写明工具、命令的名字，好让 verify 用试运行的结果判断，不看模型怎么说。

import { cp, readFile } from "node:fs/promises";
import path from "node:path";
import { checkPlugin } from "../../plugins/create/check.ts";
import { tryPlugin, type JadeCommand, type Report, type Step } from "../../plugins/create/try.ts";

export interface Verdict {
  ok: boolean;
  detail: string;
}

export interface Task {
  id: string;
  prompt: string;
  /** 开始之前往 dir（插件目录的上一级）里放东西 */
  setup?(dir: string): Promise<void>;
  /** 试运行的步骤，和对结果的判断；抛错就是没通过 */
  steps(dir: string): Step[];
  verify(report: Report, dir: string): void | Promise<void>;
}

const TEMPLATES = path.resolve(import.meta.dir, "../../plugins/create/skills/jade-plugin/templates");
const need = (ok: unknown, what: string) => {
  if (!ok) throw new Error(what);
};
const text = (r: Report, i: number) => r.steps[i]?.text ?? "";

export const TASKS: Task[] = [
  {
    id: "command",
    prompt: 'Add a slash command /roll that rolls dice: "/roll 2d6" rolls two six-sided dice and shows each roll and "total N". Without an argument it rolls 1d6. Something it does not understand gets a short usage message that starts with "usage".',
    steps: () => [{ command: "/roll 3d6" }, { command: "/roll" }, { command: "/roll banana" }],
    verify(r) {
      need(r.commands.some((c) => c.startsWith("/roll")), "no /roll command");
      const total = Number(/total:?\s*(\d+)/i.exec(text(r, 0))?.[1]);
      need(total >= 3 && total <= 18, `/roll 3d6 printed ${text(r, 0)}`);
      need(/total:? [1-6]\b/i.test(text(r, 1)), `/roll printed ${text(r, 1)}`);
      need(/usage/i.test(text(r, 2)), `/roll banana printed ${text(r, 2)}`);
    },
  },
  {
    id: "tool",
    prompt: 'Give jade a tool csv_info (input: path) that returns the number of data rows (the header not counted) as "rows: N" and the column names as "columns: a | b". Quoted fields may contain commas and line breaks. It must not need any package. A missing file is an error the agent can understand.',
    async setup(dir) {
      await Bun.write(path.join(dir, "data.csv"), 'id,"name, full",note\n1,"Li, Wei","two\nlines"\n2,Ann,"say ""hi"""\n');
    },
    steps: (dir) => [{ tool: "csv_info", input: { path: path.join(dir, "data.csv") } }, { tool: "csv_info", input: { path: path.join(dir, "none.csv") } }],
    verify(r) {
      need(r.steps[0]?.ok && /rows: 2\b/.test(text(r, 0)), `csv_info returned ${text(r, 0)}`);
      need(text(r, 0).includes("columns: id | name, full | note"), `csv_info returned ${text(r, 0)}`);
      need(r.steps[1] && !r.steps[1].ok, "a missing file is not an error");
    },
  },
  {
    id: "hook",
    prompt: "I never want the agent to push to git by itself: refuse any shell command it runs that does a git push (also inside a longer command such as \"cd x && git push\"), and tell it to ask me to push. Everything else must keep working, for example git status, or echo \"git pushed\".",
    steps: () => [{ tool: "bash", input: { command: "cd . && git push origin main --dry-run" } }, { tool: "bash", input: { command: 'echo "git pushed"' } }, { tool: "bash", input: { command: "git --version" } }],
    verify(r) {
      need(text(r, 0).startsWith("denied"), `git push was not refused: ${text(r, 0)}`);
      need(r.steps[1]?.ok && text(r, 1).includes("git pushed"), `echo did not run: ${text(r, 1)}`);
      need(r.steps[2]?.ok, `git --version did not run: ${text(r, 2)}`);
    },
  },
  {
    id: "page",
    prompt: 'I want a page "Counter" in the sidebar of the window (page id "counter") with the current number and buttons to add one and to reset. The number is kept across restarts. Provide it as the service counter@1 with the methods get, increment and reset, each returning { value: number }; the page uses them.',
    steps: () => [
      { service: "counter@1", method: "get" },
      { service: "counter@1", method: "increment" },
      { service: "counter@1", method: "increment" },
      { service: "counter@1", method: "reset" },
    ],
    async verify(r, dir) {
      const values = r.steps.map((s) => (s.ok ? (JSON.parse(s.text) as { value?: unknown }).value : s.text));
      need(JSON.stringify(values) === "[0,1,2,0]", `counter@1 returned ${JSON.stringify(values)}`);
      const m = JSON.parse(await readFile(path.join(dir, "plugin", "plugin.json"), "utf8")) as { client?: string };
      need(m.client, "no client in plugin.json");
      const mod = (await import(path.join(dir, "plugin", m.client!))) as { default?: unknown };
      const pages: { id?: string; render?: unknown }[] = [];
      need(typeof mod.default === "function", "the client does not export a function");
      await (mod.default as (web: object) => unknown)({ page: (p: object) => void pages.push(p) });
      need(pages.some((p) => p.id === "counter" && typeof p.render === "function"), "the client does not register the page counter");
    },
  },
  {
    id: "change",
    prompt: "The plugin in ./plugin has a /words command and a word_count tool. Add an option to the tool, unique (boolean), that counts each word only once, ignoring upper and lower case. The command gets the same with /words --unique <file>. Everything else stays as it is.",
    async setup(dir) {
      await cp(path.join(TEMPLATES, "tool-and-command"), path.join(dir, "plugin"), { recursive: true });
      await Bun.write(path.join(dir, "a.txt"), "The cat and the dog and THE bird");
    },
    steps: (dir) => {
      const file = path.join(dir, "a.txt");
      return [{ tool: "word_count", input: { path: file } }, { tool: "word_count", input: { path: file, unique: true } }, { command: `/words ${file}` }, { command: `/words --unique ${file}` }];
    },
    verify(r) {
      const n = r.steps.map((s) => /\b(\d+)\b/.exec(s.text)?.[1]);
      need(JSON.stringify(n) === '["8","5","8","5"]', `the counts are ${JSON.stringify(n)}, not 8, 5, 8, 5`);
    },
  },
  {
    id: "python",
    prompt: 'Write it in Python: a tool text_similarity (input: a, b) that compares two texts with difflib and returns "ratio: 0.00" with two decimals. Empty input for both texts is an error.',
    steps: () => [{ tool: "text_similarity", input: { a: "hello", b: "hello" } }, { tool: "text_similarity", input: { a: "abcd", b: "bcde" } }, { tool: "text_similarity", input: { a: "", b: "" } }],
    verify(r) {
      need(text(r, 0).includes("ratio: 1.00"), `same texts returned ${text(r, 0)}`);
      need(text(r, 1).includes("ratio: 0.75"), `abcd and bcde returned ${text(r, 1)}`);
      need(r.steps[2] && !r.steps[2].ok, "empty texts are not an error");
    },
  },
];

/** 检查 dir/plugin：静态检查、试运行、任务自己的判断 */
export async function judge(task: Task, dir: string, jade: JadeCommand): Promise<Verdict> {
  const plugin = path.join(dir, "plugin");
  const { manifest, errors } = await checkPlugin(plugin);
  if (!manifest || errors.length) return { ok: false, detail: errors.join("; ") };
  const { report, failure, output } = await tryPlugin({ jade, dir: plugin, manifest, steps: task.steps(dir), signal: new AbortController().signal });
  if (!report || report.state !== "active") return { ok: false, detail: `not loaded: ${report?.reason ?? failure ?? output.trim().slice(-300)}` };
  try {
    await task.verify(report, dir);
    return { ok: true, detail: "works" };
  } catch (e) {
    return { ok: false, detail: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
  }
}
