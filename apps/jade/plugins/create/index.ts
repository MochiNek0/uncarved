// jade/create：让 jade 给自己写插件。教模型怎么写的 skill（skills/jade-plugin）、试运行和安装两个工具。
//
// 两个工具只在 skill 加载之后、或者会话是创造模式（role.ts）时才列给模型：平时用不到，不占每次请求的 token。
// 安装每次都问用户（yolo 除外）：插件以用户账号的全部权限运行，而且以后每次启动都在。工具自己问，所以 effect 写成 read，
// 免得 ask 模式下 jade/approval 再问一遍、auto 模式下由审查代替用户答应。

import { existsSync, readFileSync } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { definePlugin, type SessionContext, type Sources, type ToolMeta, type UI } from "@uncarved/jade-api";
import type { Message, Tool, ToolResult } from "uncarved";
import type { Approval } from "../approval/types.ts";
import type { Renderers } from "../renderers/types.ts";
import type { Roles } from "../roles/types.ts";
import type { Skills } from "../skills/types.ts";
import { checkPlugin, type Manifest } from "./check.ts";
import { CREATE } from "./role.ts";
import { installPlugin, openPage, thisJade, tryPlugin, type Page, type Report, type Step, type Tried } from "./try.ts";

export const SKILL = "jade-plugin";
const TRY = "try_plugin";
const INSTALL = "install_plugin";
/** 开着给人看的 jade --web 最多留这么久 */
const PAGE_MS = 15 * 60_000;
const MAX_STEPS = 20;
const MAX_TEXT = 4000;

const clip = (s: string, max = MAX_TEXT) => (s.length > max ? `${s.slice(0, max)}\n… (${s.length - max} more characters)` : s);
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const indent = (s: string) => s.split("\n").map((l) => `    ${l}`).join("\n");

/** 历史里加载过这个 skill（或者已经用过这两个工具） */
export function skillLoaded(messages: readonly Message[]): boolean {
  return messages.some((m) =>
    m.role === "assistant" && m.content.some((b) =>
      b.kind === "tool_use" && (b.name === TRY || b.name === INSTALL || (b.name === "skill" && String((b.input as { name?: unknown } | null)?.name ?? "").toLowerCase() === SKILL)),
    ),
  );
}

/** 给模型看的资料：接口的类型、自带插件的源码，都随 jade 一起装好了 */
export function referencePaths(): { label: string; path: string; dir: string }[] {
  const jade = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
  const pkg = (name: string) => {
    try {
      return path.resolve(path.dirname(fileURLToPath(import.meta.resolve(name))), "..");
    } catch {
      return undefined;
    }
  };
  const api = pkg("@uncarved/jade-api");
  const kernel = pkg("uncarved");
  return [
    ...(api ? [{ label: "plugin API types (ctx, UI, sessions)", path: path.join(api, "src", "index.ts"), dir: path.join(api, "src") }] : []),
    ...(api ? [{ label: "browser slot types", path: path.join(api, "src", "web.ts"), dir: path.join(api, "src") }] : []),
    ...(kernel ? [{ label: "tool, message and event types", path: path.join(kernel, "src", "types.ts"), dir: path.join(kernel, "src") }] : []),
    ...(kernel ? [{ label: "hook points", path: path.join(kernel, "src", "hooks.ts"), dir: path.join(kernel, "src") }] : []),
    { label: "bundled plugins, source code (<name>/types.ts describes each service)", path: path.join(jade, "plugins"), dir: path.join(jade, "plugins") },
    { label: "Python SDK", path: path.join(jade, "sdk", "python", "jade_plugin.py"), dir: path.join(jade, "sdk") },
  ].filter((r) => existsSync(r.path));
}

/** 把试运行的结果写成给模型看的文字。ok：加载了、跑完了；某一步出错不算，模型常常就是要看它怎么拒绝错的输入 */
export function describe(tried: Tried, steps: readonly Step[], known: (tool: string) => boolean): { text: string; ok: boolean } {
  const r: Report | undefined = tried.report;
  const out: string[] = [];
  const ok = tried.failure === undefined && r?.state === "active";
  if (!r) out.push("The plugin was not loaded: jade ended before it got that far.");
  else {
    out.push(`State: ${r.state}${r.reason ? `: ${r.reason}` : ""}`);
    if (r.affected.length) out.push(`Not loaded because of it:\n${r.affected.map((a) => `  ${a}`).join("\n")}`);
    if (r.state === "active") {
      const tools = r.tools.filter((t) => !known(t));
      out.push(`New tools: ${tools.join(", ") || "none"}`, `Commands: ${r.commands.join(", ") || "none"}`);
      if (r.services.length) out.push(`Services: ${r.services.join(", ")}`);
      if (r.prompt.length) out.push(`Added to the system prompt:\n${indent(clip(r.prompt.join("\n\n"), 1500))}`);
      if (r.status) out.push(`Status bar: ${r.status}`);
      if (r.panel) out.push(`Panel above the input box:\n${indent(clip(r.panel, 1500))}`);
    }
    if (r.notes.length) out.push(`While loading:\n${r.notes.map((n) => `  ${clip(n, 1000)}`).join("\n")}`);
    for (const [i, s] of r.steps.entries()) {
      const step = steps[i]!;
      const what = "tool" in step ? `${step.tool} ${JSON.stringify(step.input ?? {})}` : "command" in step ? step.command : "message" in step ? `message ${JSON.stringify(step.message)}` : `${step.service}.${step.method}(${JSON.stringify(step.args ?? []).slice(1, -1)})`;
      out.push(`Step ${i + 1}, ${clip(what, 300)}: ${s.ok ? "ok" : "error"}\n${indent(clip(s.text))}${s.notes.length ? `\n${s.notes.map((n) => `  · ${clip(n, 1000)}`).join("\n")}` : ""}`);
    }
  }
  if (tried.failure) out.push(`${tried.failure[0]!.toUpperCase()}${tried.failure.slice(1)}.`);
  if (tried.output.trim() && (!ok || r?.steps.some((s) => !s.ok))) out.push(`Printed by jade:\n${indent(tried.output.trim())}`);
  return { text: out.join("\n"), ok };
}

/** auto 模式的审查要看的：清单和入口文件的开头（审查自己还会截断） */
function codeOf(dir: string): string {
  const read = (file: string) => {
    try {
      return `--- ${file}\n${clip(readFileSync(path.join(dir, file), "utf8"), 2000)}\n`;
    } catch {
      return "";
    }
  };
  let files: unknown[] = [];
  try {
    const m = JSON.parse(readFileSync(path.join(dir, "plugin.json"), "utf8")) as Partial<Manifest>;
    files = [m.entry, ...(m.runtime?.args ?? [])];
  } catch {
    // 清单坏了：试运行自己会说
  }
  // 只看插件目录里的
  const inside = files.filter((f): f is string => typeof f === "string" && !path.isAbsolute(f) && !f.split(/[\\/]/).includes(".."));
  return ["plugin.json", ...inside].map(read).join("");
}

const failed = (content: string): ToolResult => ({ content, isError: true });

/** 安装前要让用户知道的：它顶替自带的插件（例如审批），或者自己提供服务 */
const takesOver = (m: Manifest) => {
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String).join(", ") : "");
  return `${list(m.replaces) ? `\nReplaces: ${list(m.replaces)}` : ""}${list(m.provides) ? `\nProvides: ${list(m.provides)}` : ""}`;
};

/** 输入里的步骤；写错时说明是哪一个 */
export function parseSteps(raw: unknown): Step[] | string {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return "steps must be a list";
  if (raw.length > MAX_STEPS) return `at most ${MAX_STEPS} steps at a time`;
  for (const [i, s] of raw.entries()) {
    const kinds = typeof s === "object" && s !== null ? ["tool", "command", "message", "service"].filter((k) => typeof (s as Record<string, unknown>)[k] === "string") : [];
    if (kinds.length !== 1) return `steps[${i}] needs exactly one of tool, command, message, service`;
    if (kinds[0] === "service" && typeof (s as { method?: unknown }).method !== "string") return `steps[${i}] needs a method`;
    if ((s as { args?: unknown }).args !== undefined && !Array.isArray((s as { args?: unknown }).args)) return `steps[${i}].args must be a list`;
  }
  return raw as Step[];
}

function register(ctx: SessionContext, workshop: string): void {
  const sources = ctx.require<Sources>("sources@1");
  const jade = thisJade();
  if (!jade) return;
  /** 试过、能加载的内容：插件 id → 目录内容的哈希。改过之后要重新试才能装 */
  const tried = new Map<string, string>();
  let page: Page | undefined;
  let pageTimer: ReturnType<typeof setTimeout> | undefined;
  const closePage = async () => {
    clearTimeout(pageTimer);
    const p = page;
    page = undefined;
    await p?.close();
  };
  void ctx.effect(() => closePage);

  const folder = async (raw: unknown): Promise<string | undefined> => {
    if (typeof raw !== "string" || !raw.trim()) return undefined;
    const dir = path.resolve(ctx.cwd, raw);
    return (await stat(dir).catch(() => undefined))?.isDirectory() ? dir : undefined;
  };

  const tryTool: Tool & { meta: ToolMeta } = {
    name: TRY,
    description:
      "Check a jade plugin and run it in a separate jade: its own empty data folder, no access to the user's sessions or keys, a stand-in for the model. " +
      "Reports whether it loads, what it adds, and what each step did. The plugin's code runs for real, with the user's account. " +
      "Run it after every change, with steps that use everything the plugin does, including bad input.",
    inputSchema: {
      type: "object",
      properties: {
        dir: { type: "string", description: "the plugin's folder (the one with plugin.json)" },
        steps: {
          type: "array",
          description: "what to do once it is loaded, in order, in one session",
          items: {
            type: "object",
            properties: {
              tool: { type: "string", description: "call this tool (any tool, so hooks can be tested too) with input" },
              input: { type: "object" },
              command: { type: "string", description: 'run a slash command, for example "/time utc"' },
              message: { type: "string", description: "send a user message; the stand-in model gives a fixed reply" },
              service: { type: "string", description: "call method with args on a service of the plugin, the way its browser page does (the method must be in exposes)" },
              method: { type: "string" },
              args: { type: "array", items: {} },
            },
            additionalProperties: false,
          },
        },
        config: { type: "object", description: "the plugin's settings for this run" },
        answers: { type: "array", items: { type: "string" }, description: "answers to the questions the plugin asks the user, in order: an option's label or value, or the text to type" },
        cwd: { type: "string", description: "working directory for the run; default: a new empty folder" },
        web: { type: "boolean", description: "also open jade's web interface with the plugin loaded and return its address, for looking at pages and other browser parts" },
      },
      required: ["dir"],
      additionalProperties: false,
    },
    effect: "external",
    concurrency: "exclusive",
    idempotent: false,
    // 跑的是插件现在的代码，步骤里还能调用任何工具：答应过一次不等于以后的都答应
    meta: { askEachTime: true },
    async execute(input, { signal }) {
      const i = input as { dir?: unknown; steps?: unknown; config?: unknown; answers?: unknown; cwd?: unknown; web?: unknown };
      const dir = await folder(i.dir);
      if (!dir) return failed(`There is no folder ${String(i.dir)}.`);
      const steps = parseSteps(i.steps);
      if (typeof steps === "string") return failed(steps);
      const cwd = i.cwd === undefined ? undefined : await folder(i.cwd);
      if (i.cwd !== undefined && !cwd) return failed(`There is no folder ${String(i.cwd)}.`);
      await closePage();
      const checked = await checkPlugin(dir);
      const { manifest } = checked;
      const warnings = checked.warnings.length ? `\nWarnings:\n${checked.warnings.map((w) => `  ${w}`).join("\n")}` : "";
      if (!manifest || checked.errors.length) return failed(`Not run; fix this first:\n${checked.errors.map((e) => `  ${e}`).join("\n")}${warnings}`);
      const hash = await sources.hash(dir);
      const config = typeof i.config === "object" && i.config !== null ? (i.config as Record<string, unknown>) : undefined;
      const common = { jade, dir, manifest, signal, ...(config ? { config } : {}), ...(cwd ? { cwd } : {}) };
      const result = await tryPlugin({ ...common, steps, answers: Array.isArray(i.answers) ? i.answers.map(String) : [] });
      const { text, ok } = describe(result, steps, (t) => ctx.session.tool(t) !== undefined);
      const parts = [text];
      const active = result.report?.state === "active" && result.failure === undefined;
      if (active) tried.set(manifest.id, hash);
      else tried.delete(manifest.id);
      if (i.web === true && active) {
        try {
          const p = await openPage(common);
          // 打开的时候会话关了：收尾已经跑过，这里自己关
          if (ctx.signal.aborted) {
            await p.close();
            throw new Error("the session was closed");
          }
          page = p;
          pageTimer = setTimeout(() => void closePage(), PAGE_MS);
          pageTimer.unref?.();
          const pages = (Array.isArray(manifest.clientPages) ? manifest.clientPages : []).map((c) => `  ${p.url}#page=${c.id}`);
          parts.push(
            `The web interface is open at ${p.url} (until the next ${TRY}, or ${PAGE_MS / 60_000} minutes). Look at it with the screenshot tool, with wait: 2000 (jade itself takes a moment to start). It is another jade with its own empty data, so what the steps changed does not show there.` +
              (pages.length ? ` The plugin's pages:\n${pages.join("\n")}` : " Add #page=<page id> to open a page the plugin registers."),
          );
        } catch (e) {
          parts.push(`The web interface could not be opened: ${errorText(e)}`);
        }
      }
      return { content: parts.join("\n") + warnings, ...(ok ? {} : { isError: true }) };
    },
  };

  const installTool: Tool = {
    name: INSTALL,
    description: `Install a plugin into the user's jade (a copy; the user is asked first). It must have loaded in ${TRY} since the last change. It is used after jade restarts.`,
    inputSchema: { type: "object", properties: { dir: { type: "string", description: "the plugin's folder" } }, required: ["dir"], additionalProperties: false },
    effect: "read",
    concurrency: "exclusive",
    idempotent: false,
    async execute(input, { signal }) {
      const dir = await folder((input as { dir?: unknown }).dir);
      if (!dir) return failed(`There is no folder ${String((input as { dir?: unknown }).dir)}.`);
      const mode = ctx.service<Approval>("approval@1")?.mode();
      if (mode === "plan" || mode === "readonly") return failed(`The session is in ${mode === "plan" ? "plan" : "read-only"} mode, so nothing can be installed now.`);
      const { manifest, errors } = await checkPlugin(dir);
      if (!manifest || errors.length) return failed(`Not installed; fix this first:\n${errors.map((e) => `  ${e}`).join("\n")}`);
      const hash = await sources.hash(dir);
      if (tried.get(manifest.id) !== hash) return failed(`Not installed: run ${TRY} on the plugin as it is now first; it has to load there.`);
      const existing = path.join(ctx.home, "plugins", manifest.id.replaceAll("/", "__"));
      // lstat：指向的目录已经不在了的链接（plugins add --link）也占着位置
      const replace = (await lstat(existing).catch(() => undefined)) !== undefined;
      if (mode !== "yolo") {
        const ui = ctx.service<UI>("ui@1");
        const command = `jade plugins add "${dir}"${replace ? " --force" : ""}`;
        if (!ui?.interactive) return failed(`Not installed: the user cannot be asked here. Tell the user to run: ${command}`);
        const answer = await ui.select(
          {
            title: replace ? `Replace the installed plugin ${manifest.id}?` : `Install the plugin ${manifest.id}?`,
            detail: `${manifest.id}@${manifest.version}\n${dir}${takesOver(manifest)}\n\nIt runs every time jade starts, with all the permissions of your account.`,
            options: [
              { label: "Install", value: "yes" },
              { label: "No", value: "no" },
            ],
          },
          signal,
        );
        if (answer !== "yes") return failed("The user did not want to install it. Ask what to change, or leave it.");
        // 等用户回答的时候文件可能又改了：装的必须是试过、问过的那一份
        if ((await sources.hash(dir)) !== hash) return failed(`Not installed: the plugin changed while the user was asked. Run ${TRY} again.`);
      }
      const r = await installPlugin({ jade, home: ctx.home, dir, force: replace, signal });
      if (!r.ok) return failed(`Installing failed:\n${r.text}`);
      return { content: `${r.text}\nTell the user to restart jade to use it. To remove it: jade plugins remove ${manifest.id}. The source stays in ${dir}; after changing it, try and install it again.` };
    },
  };
  ctx.kernel.tool(tryTool);
  ctx.kernel.tool(installTool);

  const refs = referencePaths();
  const reference = `\nWhere things are: new plugins go in ${workshop}${path.sep}<name> unless the user is already working in a plugin's folder.\n${refs.map((r) => `${r.label}: ${r.path}`).join("\n")}`;
  let shown = false;
  ctx.kernel.hook({
    kind: "transform",
    point: "context.build",
    order: -1,
    fn: (req) => {
      // 压缩之后历史里可能没有了：加载过就一直给
      if (!shown && (skillLoaded(req.messages) || ctx.service<Roles>("roles@1")?.current(ctx.session.id) === CREATE.id)) {
        shown = true;
        // 写在这里的只是源码，装（复制）之后才会加载，所以和工作目录一样对待；不写插件的会话用不着
        ctx.service<Approval>("approval@1")?.allowWrite(workshop);
      }
      if (!shown) return { ...req, tools: req.tools.filter((t) => t.name !== TRY && t.name !== INSTALL) };
      return { ...req, tools: req.tools.map((t) => (t.name === TRY ? { ...t, description: t.description + reference } : t)) };
    },
  });
}

export default definePlugin({
  process(ctx) {
    ctx.service<Skills>("skills@1")?.add(fileURLToPath(new URL("./skills", import.meta.url)));
    ctx.service<Roles>("roles@1")?.add(CREATE);
    const renderers = ctx.service<Renderers>("renderers@1");
    const dirOf = (input: unknown) => String((input as { dir?: unknown } | null)?.dir ?? "");
    renderers?.tool({
      tool: TRY,
      summary: dirOf,
      // auto 模式的审查看不到插件的代码：说明这个调用实际做什么
      review: (input) => `Loads the plugin in ${dirOf(input)} (code the agent wrote or was given) in a separate jade with an empty data folder, and runs the listed steps there without asking. The code runs with the user's account.\n${codeOf(path.resolve(ctx.cwd, dirOf(input)))}`,
    });
    renderers?.tool({ tool: INSTALL, summary: dirOf });
  },

  session(ctx) {
    // 子 Agent 不写插件：安装要问用户，它们看不到
    if (ctx.session.parent) return;
    const approval = ctx.service<Approval>("approval@1");
    const workshop = path.join(ctx.home, "workshop");
    for (const dir of new Set(referencePaths().map((r) => r.dir))) approval?.allowRead(dir);
    register(ctx, workshop);
  },
});
