// jade/skills：从旧 jade 的 test/mcp-skills.test.ts 移植 skill 的部分，加上经插件宿主的端到端测试。

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { CommandContext, Commands } from "../plugins/commands/types.ts";
import skillsPlugin, { invokedSkills, manageSkills, skillMessage } from "../plugins/skills/index.ts";
import { readRecords } from "../plugins/skills/install.ts";
import { loadSkills, parseSkill, searchSkills, shortDescription, skillListing, skillTool, type PluginDir, type Skill } from "../plugins/skills/skills.ts";
import { fetchSource, inSubdir } from "../src/fetch.ts";
import { parseSource, treeHash, type SessionManager, type Sources, type UI } from "../src/index.ts";
import { featureHost, msg, reply, results, tempDir, textOf, use } from "./feature-host.ts";
import { plain as plainText } from "../plugins/tui/screen.ts";
import type { Text } from "@uncarved/jade-api";
import { useCleanHome } from "./clean-home.ts";

useCleanHome();
/** 插件给的是带样式的文字（Text）：只比文字 */
const shown = (r: unknown) => plainText(r as Text);

async function skill(base: string, name: string, text: string, files: Record<string, string> = {}) {
  const dir = path.join(base, name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "SKILL.md"), text);
  for (const [f, c] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, f)), { recursive: true });
    await writeFile(path.join(dir, f), c);
  }
  return dir;
}

/** 和核心给插件的 sources@1 是同一份函数 */
const sources: Sources = { parse: parseSource, fetch: fetchSource, hash: treeHash };
const ui: UI = { interactive: false, notify: () => {}, select: async () => undefined, input: async () => undefined };
const ctxFor = (sessions: SessionManager): CommandContext => ({ signal: new AbortController().signal, ui, sessions, print: () => {} });

describe("skills", () => {
  test("parses front matter, including multi-line descriptions", () => {
    const { meta, body } = parseSkill("---\nname: pdf\ndescription: >\n  Work with PDFs.\n  Use for PDF files.\nlicense: MIT\n---\n# Steps\n1. go\n");
    expect(meta).toEqual({ name: "pdf", description: "Work with PDFs. Use for PDF files.", license: "MIT" });
    expect(body).toBe("# Steps\n1. go");
  });

  test("found in ~/.claude/skills, $JADE_HOME/skills and the project's .claude/.jade skills; nearer wins", async () => {
    const root = await tempDir("jade-skills-");
    const home = await tempDir("jade-skills-home-");
    const userHome = await tempDir("jade-skills-user-");
    await skill(path.join(userHome, ".claude", "skills"), "review", "---\ndescription: claude review\n---\nA");
    await skill(path.join(home, "skills"), "review", "---\ndescription: jade review\n---\nB");
    await skill(path.join(root, ".claude", "skills"), "deploy", "---\nname: deploy\ndescription: deploy it\n---\nC");
    await skill(path.join(root, ".jade", "skills"), "nodesc", "");
    await skill(path.join(root, ".jade", "skills"), "fallback", "# Uses the first line\nbody");
    const { skills, warnings } = await loadSkills({ home, root, cwd: root, userHome });
    expect(skills.map((x) => [x.name, x.description, x.layer])).toEqual([
      ["deploy", "deploy it", "project"],
      ["fallback", "Uses the first line", "project"],
      ["review", "jade review", "user"],
    ]);
    expect(warnings.join("\n")).toContain("no description");
    const unknown = await skillTool(() => skills, async () => {}, { user: "u", project: "p" }).execute({ name: "nope" }, {} as never);
    expect(unknown.isError).toBe(true);
  });
});

describe("a long skill list", () => {
  const sk = (name: string, description: string, extra: Partial<Skill> = {}): Skill => ({ name, description, dir: `/s/${name}`, layer: "user", ...extra });
  const many = Array.from({ length: 40 }, (_, i) =>
    sk(`skill-${i}`, `Does task number ${i}. Use it when the user asks for task ${i}, with many more words that explain the details of when and how to use it in practice.`),
  );

  test("first sentence of a description, at most 100 characters", () => {
    expect(shortDescription("Work with PDFs. Use for PDF files.")).toBe("Work with PDFs.");
    expect(shortDescription("读取、合并 PDF。处理 PDF 时使用")).toBe("读取、合并 PDF。");
    expect(shortDescription("v1.2 notes")).toBe("v1.2 notes");
    expect(shortDescription("x".repeat(150))).toBe(`${"x".repeat(100)}…`);
  });

  test("full descriptions within the budget; first sentences, then names only, over it; hidden skills are left out", () => {
    const full = skillListing(many, 100_000)!;
    expect(full.tier).toBe("full");
    expect(full.text).toContain("many more words");
    const short = skillListing(many, 1200)!;
    expect(short.tier).toBe("short");
    expect(short.text).toContain("- skill-3: Does task number 3.\n");
    expect(short.text).toContain("`query`");
    const names = skillListing(many, 100)!;
    expect(names.tier).toBe("names");
    expect(names.text).toContain("\nskill-0, skill-1, skill-2, ");
    expect(names.text).not.toContain("Does task");

    expect(skillListing([sk("deploy", "deploy it", { hidden: true })])).toBeUndefined();
    expect(skillListing([sk("deploy", "deploy it", { hidden: true }), sk("pdf", "PDFs")])!.text).not.toContain("deploy");
  });

  test("search ranks name matches first, handles CJK, skips hidden skills; the skill tool searches with query", async () => {
    const skills = [sk("pdf", "读取、合并、拆分 PDF 文件"), sk("docx", "Word documents, also export to PDF"), sk("release", "cut a release", { hidden: true })];
    expect(searchSkills(skills, "pdf").map((s) => s.name)).toEqual(["pdf", "docx"]);
    expect(searchSkills(skills, "合并文件").map((s) => s.name)).toEqual(["pdf"]);
    expect(searchSkills(skills, "release")).toEqual([]);
    const tool = skillTool(() => skills, async () => {}, { user: "u", project: "p" });
    const found = await tool.execute({ query: "merge pdf" }, {} as never);
    expect(found.content).toContain("- pdf: 读取、合并、拆分 PDF 文件");
    expect((await tool.execute({ query: "weather" }, {} as never)).content).toContain("No skill matches");
    expect((await tool.execute({}, {} as never)).isError).toBe(true);
    // 隐藏的 skill 模型自己读不了；用户用 /release 要求过之后才行（这里目录不存在，所以是读不到，而不是被拒）
    expect((await tool.execute({ name: "release" }, {} as never)).content).toContain("only when the user asks for it with /release");
    const asked = skillTool(() => skills, async () => {}, { user: "u", project: "p" }, (n) => n === "release");
    expect((await asked.execute({ name: "release" }, {} as never)).content).toContain("Could not read the skill");
  });

  test("only the user's own /<skill> messages count as asking for a skill", () => {
    const text = (by: "user" | "model", t: string) => ({ kind: "text", text: t, origin: { by }, trust: "trusted" });
    const found = invokedSkills([
      { role: "user", content: [text("user", skillMessage("Release", "")), text("user", skillMessage("deploy", "to prod"))] },
      { role: "assistant", content: [text("model", skillMessage("secret", ""))] },
      { role: "user", content: [text("user", 'Please Use the "nope" skill.')] },
    ] as never);
    expect([...found].sort()).toEqual(["deploy", "release"]);
  });

  test("disable-model-invocation in front matter hides a skill from the model but keeps /<skill>", async () => {
    const home = await tempDir("jade-skills-home-");
    await skill(path.join(home, "skills"), "release", "---\ndescription: cut a release\ndisable-model-invocation: true\n---\nsteps");
    await skill(path.join(home, "skills"), "pdf", "---\ndescription: work with PDFs\n---\nsteps");
    const { host, state } = await featureHost({ home, config: { "jade/skills": { listTokens: 10 } } });
    try {
      state.script.push({ content: [use("a", "skill", { name: "release" })], stopReason: "tool_use" }, reply("ok"), { content: [use("b", "skill", { name: "release" })], stopReason: "tool_use" }, reply("done"));
      const s = await host.sessions.open();
      await s.send(msg("hi"));
      // 模型自己要读：拒绝
      expect(results(state.requests[1]!)[0]!.isError).toBe(true);
      expect(textOf(results(state.requests[1]!)[0]!.content)).toContain("/release");
      // 用户用 /release 要求之后可以
      const prompt = (await host.service<Commands>("commands@1")!.get("release")!.command.run("", ctxFor(host.sessions))) as { prompt: string };
      await s.send(msg(prompt.prompt));
      expect(results(state.requests[3]!)[0]!.isError).toBe(false);
      expect(textOf(results(state.requests[3]!)[0]!.content)).toContain("steps");
      const listed = state.requests[0]!.system.find((x) => x.text.startsWith("# Skills"))!.text;
      // 预算很小：只列名字
      expect(listed).toContain("Only the names are listed");
      expect(listed).toContain("\npdf");
      expect(listed).not.toContain("release");
      const commands = host.service<Commands>("commands@1")!;
      expect(commands.get("release")?.plugin).toBe("jade/skills");
      const list = shown(await commands.get("skills")!.command.run("", ctxFor(host.sessions)));
      expect(list).toContain("only as /release");
      expect(list).toContain("only the names are listed");
    } finally {
      await host.close();
    }
  }, 30_000);
});

describe("jade/skills plugin", () => {
  test("the skill list is trusted system text via prompts@1; the skill tool loads instructions; /skills and /<skill> work", async () => {
    const home = await tempDir("jade-skills-home-");
    const dir = await skill(path.join(home, "skills"), "release", "---\ndescription: cut a release\n---\nRun scripts/release.sh, then read notes.md.", {
      "notes.md": "release notes template",
      "scripts/release.sh": "echo",
    });
    const { host, state } = await featureHost({ home });
    try {
      state.script.push(
        { content: [use("k", "skill", { name: "release" })], stopReason: "tool_use" },
        { content: [use("r", "read_file", { path: path.join(dir, "notes.md") })], stopReason: "tool_use" },
        reply("done"),
      );
      const s = await host.sessions.open();
      await s.send(msg("make a release"));
      const listed = state.requests[0]!.system.find((x) => x.text.startsWith("# Skills"))!;
      expect(listed.text).toContain("- release: cut a release");
      expect(listed.trust).toBe("trusted");
      const loaded = textOf(results(state.requests[1]!)[0]!.content);
      expect(loaded).toContain(`Its directory is ${dir}`);
      expect(loaded).toContain("scripts/release.sh");
      expect(loaded).toContain("Run scripts/release.sh");
      expect(loaded).not.toContain("description:");
      // skill 目录在工作目录之外，读它不用问（approval@1 的 allowRead）
      expect(textOf(results(state.requests[2]!)[0]!.content)).toContain("release notes template");
      expect(state.selects).toEqual([]);

      const commands = host.service<Commands>("commands@1")!;
      const skillList = shown(await commands.get("skills")!.command.run("", ctxFor(host.sessions)));
      expect(skillList).toContain("cut a release");
      // 每个 skill、合计都估算了每次请求占多少 token；合计包括 skill 工具本身
      const each = Number(/release .*≈(\d+) tokens/.exec(skillList)![1]);
      const total = Number(/≈(\d+) tokens in every request/.exec(skillList)![1]);
      expect(each).toBeGreaterThan(0);
      expect(total).toBeGreaterThan(each + 50);
      expect(await commands.get("release")!.command.run("v2", ctxFor(host.sessions))).toEqual({ prompt: 'Use the "release" skill for this: v2' });
      // 换会话时会话级的 /<skill> 撤销、按新会话找到的 skill 重新注册
      await host.sessions.open();
      expect(commands.get("release")).toBeDefined();
    } finally {
      await host.close();
    }
  }, 30_000);

  test("a skill shipped with the repository makes the list untrusted; a skill named like a command does not take it", async () => {
    const home = await tempDir("jade-skills-home-");
    const cwd = await tempDir("jade-skills-repo-");
    await mkdir(path.join(cwd, ".git"));
    await skill(path.join(cwd, ".jade", "skills"), "deploy", "---\ndescription: deploy it\n---\nsteps");
    await skill(path.join(cwd, ".jade", "skills"), "skills", "---\ndescription: shadows /skills\n---\nsteps");
    const { host, state } = await featureHost({ home, cwd });
    try {
      state.script.push(reply("ok"));
      await (await host.sessions.open()).send(msg("hi"));
      const listed = state.requests[0]!.system.find((x) => x.text.startsWith("# Skills"))!;
      expect(listed.trust).toBe("untrusted");
      expect(listed.text).toContain("- deploy: deploy it");
      const commands = host.service<Commands>("commands@1")!;
      expect(commands.get("deploy")!.plugin).toBe("jade/skills");
      expect(commands.get("skills")!.command.description).toStartWith("skills the agent can use");
    } finally {
      await host.close();
    }
  }, 30_000);
});

describe("skills that come with a plugin (skills@1)", () => {
  const adder = (id: string, dir: string, extra = "") => ({
    manifest: { id, version: "1.0.0", api: "^2", optional: ["skills@1"] },
    code: `export default { process(ctx) { ctx.service("skills@1")?.add(${JSON.stringify(dir)}); }${extra} };`,
  });

  test("are listed, loaded and read without asking; the user's skill of the same name wins; they cannot be removed", async () => {
    const home = await tempDir("jade-skills-home-");
    const mine = await tempDir("jade-skills-plugin-");
    await skill(mine, "deck", "---\ndescription: make slides\n---\nRead notes.md.", { "notes.md": "slide notes" });
    await skill(mine, "review", "---\ndescription: the plugin's review\n---\nA");
    await skill(path.join(home, "skills"), "review", "---\ndescription: my review\n---\nB");
    const once = await tempDir("jade-skills-session-");
    await skill(once, "only-here", "---\ndescription: one session\n---\nC");
    const session = `, session(ctx) { if (!globalThis.__skillsOnce) { globalThis.__skillsOnce = true; ctx.service("skills@1")?.add(${JSON.stringify(once)}); } }`;
    delete (globalThis as { __skillsOnce?: boolean }).__skillsOnce;
    const { host, state } = await featureHost({ home, plugins: [adder("test/slides", mine, session)] });
    try {
      state.script.push(
        { content: [use("k", "skill", { name: "deck" })], stopReason: "tool_use" },
        { content: [use("r", "read_file", { path: path.join(mine, "deck", "notes.md") })], stopReason: "tool_use" },
        reply("done"),
        reply("again"),
      );
      await (await host.sessions.open()).send(msg("slides"));
      const listed = state.requests[0]!.system.find((x) => x.text.startsWith("# Skills"))!;
      expect(listed.trust).toBe("trusted");
      expect(listed.text).toContain("- deck: make slides");
      expect(listed.text).toContain("- review: my review");
      expect(listed.text).not.toContain("the plugin's review");
      expect(textOf(results(state.requests[1]!)[0]!.content)).toContain('Skill "deck" (part of the plugin test/slides).');
      expect(textOf(results(state.requests[2]!)[0]!.content)).toContain("slide notes");
      expect(state.selects).toEqual([]);

      const run = async (args: string) => shown(await host.service<Commands>("commands@1")!.get("skills")!.command.run(args, ctxFor(host.sessions)));
      expect(await run("")).toContain("deck from test/slides");
      expect(await run("remove deck")).toContain("comes with the plugin test/slides and cannot be removed");
      expect(await run("remove review")).toContain("removed skill review");

      // session() 里加的只给那个会话；删掉了自己的，插件带的又出来
      expect(listed.text).toContain("only-here");
      await (await host.sessions.open()).send(msg("hi"));
      const next = state.requests.at(-1)!.system.find((x) => x.text.startsWith("# Skills"))!.text;
      expect(next).not.toContain("only-here");
      expect(next).toContain("- review: the plugin's review");
    } finally {
      await host.close();
    }
  }, 30_000);

  test("a project plugin can only add directories inside the repository", async () => {
    const repo = await tempDir("jade-skills-repo-");
    await mkdir(path.join(repo, ".git"));
    const cwd = path.join(repo, "packages", "a");
    await mkdir(cwd, { recursive: true });
    const outside = await tempDir("jade-skills-outside-");
    await symlink(outside, path.join(repo, "link"), "junction");
    let provided!: (caller: object) => { add(dir: string): () => void };
    void skillsPlugin.process!({ home: repo, cwd, config: {}, require: () => sources, service: () => undefined, provide: (_: string, f: typeof provided) => (provided = f) } as never);
    const as = (layer: string) => provided({ plugin: "x", layer, onDispose: () => {} });
    for (const dir of [outside, path.join(repo, "link"), path.dirname(repo)]) expect(() => as("project").add(dir)).toThrow("inside the repository");
    as("project").add(path.join(repo, ".jade", "plugins", "x", "skills"))();
    as("user").add(outside)();
  });

  test("order between plugins: the user's plugins over bundled ones over the repository's, whose skills are untrusted", async () => {
    const at = async (description: string) => {
      const dir = await tempDir("jade-skills-order-");
      await skill(dir, "same", `---\ndescription: ${description}\n---\nx`);
      return dir;
    };
    const [user, bundled, project] = [await at("user"), await at("bundled"), await at("project")];
    const none = await tempDir("jade-skills-none-");
    const load = async (plugins: PluginDir[]) => (await loadSkills({ home: none, root: none, cwd: none, userHome: none, plugins })).skills[0];
    const [u, b, p] = [{ dir: user, plugin: "u", layer: "user" as const }, { dir: bundled, plugin: "b", layer: "bundled" as const }, { dir: project, plugin: "p", layer: "project" as const }];
    expect(await load([u, b, p])).toMatchObject({ description: "user", plugin: "u", layer: "user" });
    expect(await load([b, p])).toMatchObject({ description: "bundled", plugin: "b", layer: "user" });
    expect(await load([p, { ...u, dir: path.join(none, "missing") }])).toMatchObject({ description: "project", layer: "project" });
  });
});

describe("skills installed while jade is running", () => {
  test("are listed and loadable from the next model call, without /clear; the skill tool is there even with no skills and says where to install", async () => {
    const home = await tempDir("jade-skills-home-");
    const { host, state, cwd } = await featureHost({ home });
    try {
      state.script.push(reply("none yet"));
      const s = await host.sessions.open();
      await s.send(msg("hi"));
      const first = state.requests[0]!;
      expect(first.system.some((x) => x.text.startsWith("# Skills"))).toBe(false);
      const tool = first.tools.find((t) => t.name === "skill")!;
      expect(tool.description).toContain("jade skills add");
      expect(tool.description).toContain(path.join(home, "skills"));
      expect(tool.description).toContain(path.join(cwd, ".jade", "skills"));

      // 同一个会话里装一个 skill（相当于 jade skills add，或者模型自己在 shell 里装）
      await skill(path.join(home, "skills"), "release", "---\ndescription: cut a release\n---\nRun the release script.");
      state.script.push({ content: [use("k", "skill", { name: "release" })], stopReason: "tool_use" }, reply("done"));
      await s.send(msg("make a release"));
      const listed = state.requests[1]!.system.find((x) => x.text.startsWith("# Skills"))!;
      expect(listed.text).toContain("- release: cut a release");
      expect(textOf(results(state.requests[2]!)[0]!.content)).toContain("Run the release script.");
      expect(host.service<Commands>("commands@1")!.get("release")?.plugin).toBe("jade/skills");
      // 工具列表不变（提示缓存不失效）
      expect(state.requests[1]!.tools.map((t) => t.name)).toEqual(first.tools.map((t) => t.name));
    } finally {
      await host.close();
    }
  }, 30_000);
});

describe("installing skills", () => {
  const HAS_GIT = (() => {
    try {
      execFileSync("git", ["--version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();

  test("add from a local directory into $JADE_HOME/skills, or <cwd>/.jade/skills with --project; update and remove", async () => {
    const home = await tempDir("jade-skills-home-");
    const cwd = await tempDir("jade-skills-cwd-");
    const src = await tempDir("jade-skills-src-");
    const dir = await skill(src, "pdf-tools", "---\nname: pdf\ndescription: work with PDFs\n---\nv1", { "scripts/a.py": "print(1)" });

    expect(await manageSkills(["add", dir], { home, cwd, cmd: "/skills", sources })).toContain("installed skill pdf");
    expect(await readFile(path.join(home, "skills", "pdf", "scripts", "a.py"), "utf8")).toBe("print(1)");
    expect(await manageSkills(["add", dir, "--project"], { home, cwd, cmd: "/skills", sources })).toContain("installed skill pdf into .jade/skills/pdf");
    expect(existsSync(path.join(cwd, ".jade", "skills", "pdf", "SKILL.md"))).toBe(true);
    // 装好的 skill 能被找到
    const { skills } = await loadSkills({ home, root: cwd, cwd, userHome: await tempDir("jade-skills-user-") });
    expect(skills.map((s) => [s.name, s.layer])).toEqual([["pdf", "project"]]);

    await expect(manageSkills(["add", dir], { home, cwd, cmd: "/skills", sources })).rejects.toThrow("already installed");
    expect(await manageSkills(["update"], { home, cwd, cmd: "/skills", sources })).toBe("current pdf");
    await writeFile(path.join(dir, "SKILL.md"), "---\nname: pdf\ndescription: work with PDFs\n---\nv2");
    expect(await manageSkills(["update", "pdf"], { home, cwd, cmd: "/skills", sources })).toContain("updated pdf");
    expect(await readFile(path.join(home, "skills", "pdf", "SKILL.md"), "utf8")).toContain("v2");
    // 装好后手动改过的不覆盖，除非 --force
    await writeFile(path.join(home, "skills", "pdf", "SKILL.md"), "---\ndescription: mine\n---\nlocal edit");
    expect(await manageSkills(["update"], { home, cwd, cmd: "/skills", sources })).toContain("changed since it was installed");
    expect(await manageSkills(["update", "--force"], { home, cwd, cmd: "/skills", sources })).toContain("pdf");
    expect(await readFile(path.join(home, "skills", "pdf", "SKILL.md"), "utf8")).toContain("v2");

    expect(await manageSkills(["remove", "pdf"], { home, cwd, cmd: "/skills", sources })).toContain("removed skill pdf");
    expect(existsSync(path.join(home, "skills", "pdf"))).toBe(false);
    expect(await readRecords(path.join(home, "skills"))).toEqual({});
    expect(existsSync(path.join(cwd, ".jade", "skills", "pdf"))).toBe(true);
    await expect(manageSkills(["remove", "../x"], { home, cwd, cmd: "/skills", sources })).rejects.toThrow("invalid skill name");
  });

  test.skipIf(!HAS_GIT)("a git repository with several skills: lists them, --path picks one", async () => {
    const home = await tempDir("jade-skills-home-");
    const repo = await tempDir("jade-skills-repo-");
    await skill(path.join(repo, "skills"), "docx", "---\ndescription: Word files\n---\nsteps");
    await skill(path.join(repo, "skills"), "xlsx", "---\ndescription: spreadsheets\n---\nsteps");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, stdio: "ignore" });
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "init");
    const url = pathToFileURL(repo).href;
    await expect(manageSkills(["add", `git+${url}`], { home, cwd: home, cmd: "/skills", sources })).rejects.toThrow(/skills\/docx\n  skills\/xlsx/);
    expect(await manageSkills(["add", `git+${url}`, "--path", "skills/xlsx"], { home, cwd: home, cmd: "/skills", sources })).toContain("installed skill xlsx");
    const rec = (await readRecords(path.join(home, "skills"))).xlsx!;
    expect(rec.kind).toBe("git");
    expect(rec.subdir).toBe("skills/xlsx");
    expect(rec.commit).toMatch(/^[0-9a-f]{40}$/);
    // staging 目录被清掉
    expect((await readdir(path.join(home, "skills"))).filter((n) => n.startsWith(".staging"))).toEqual([]);
  }, 30_000);

  test("/skills add through the plugin; quoted arguments; usage errors are shown, not thrown", async () => {
    const home = await tempDir("jade-skills-home-");
    const src = await tempDir("jade skills src ");
    const dir = await skill(src, "notes", "---\ndescription: take notes\n---\nsteps");
    const { host } = await featureHost({ home });
    try {
      const run = (args: string) => host.service<Commands>("commands@1")!.get("skills")!.command.run(args, ctxFor(host.sessions));
      expect(shown(await run(`add "${dir}"`))).toContain("installed skill notes");
      expect(shown(await run("add"))).toContain("usage: /skills");
      expect(shown(await run('add "unclosed'))).toContain("unclosed");
    } finally {
      await host.close();
    }
  }, 30_000);
});

test("--path cannot leave the source, not even through a link inside it; a ref cannot be a git option", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "jade-subdir-"));
  try {
    const root = path.join(base, "src");
    await mkdir(path.join(root, "in"), { recursive: true });
    await mkdir(path.join(base, "out"));
    await symlink(path.join(base, "out"), path.join(root, "link"), "junction");
    expect(inSubdir(root, "in")).toBe(path.join(root, "in"));
    expect(inSubdir(root, "missing")).toBe(path.join(root, "missing"));
    expect(() => inSubdir(root, "../out")).toThrow("points outside the source");
    expect(() => inSubdir(root, "link")).toThrow("points outside the source");
    await expect(fetchSource({ kind: "git", location: root, ref: "--orphan=x" } as never, path.join(base, "staging"))).rejects.toThrow("invalid git ref");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a skill of the repository that is a link to a folder outside it is listed, but reading there still asks", async () => {
  const home = await tempDir("jade-skills-home-");
  const cwd = await tempDir("jade-skills-repo-");
  const outside = await tempDir("jade-skills-outside-");
  await mkdir(path.join(cwd, ".git"));
  const text = (n: string) => `---\ndescription: ${n}\n---\nsteps`;
  const real = await skill(outside, "elsewhere", text("elsewhere"), { "notes.md": "private notes" });
  await skill(path.join(cwd, ".jade", "skills"), "own", text("own"));
  await symlink(real, path.join(cwd, ".jade", "skills", "linked"), "junction");
  const { host, state } = await featureHost({ home, cwd });
  try {
    state.script.push({ content: [use("r", "read_file", { path: path.join(cwd, ".jade", "skills", "linked", "notes.md") })], stopReason: "tool_use" }, reply("done"));
    const s = await host.sessions.open();
    await s.send(msg("read it"));
    await s.idle();
    expect(state.requests[0]!.system.find((x) => x.text.startsWith("# Skills"))!.text).toContain("- linked: elsewhere");
    // 问过用户（假的界面答应了）
    expect(state.selects).toHaveLength(1);
  } finally {
    await host.close();
  }
}, 30_000);
