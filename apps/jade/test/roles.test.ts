// jade/roles：模式（提示词、工具、skill 按会话换）。真实的 bundled 插件，模型按脚本回复。

import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ModelRequest } from "uncarved";
import { plainText } from "@uncarved/jade-api";
import type { Commands } from "../plugins/commands/types.ts";
import type { Roles } from "../plugins/roles/types.ts";
import { msg, resultText, say, scripted, turn, use } from "./scripted-host.ts";

const system = (r: ModelRequest) => r.system.map((s) => s.text).join("\n\n");
const tools = (r: ModelRequest) => r.tools.map((t) => t.name).sort();
const rolesOf = (h: Awaited<ReturnType<typeof scripted>>) => h.host.service<Roles>("roles@1")!;

async function skill(home: string, name: string) {
  await mkdir(path.join(home, "skills", name), { recursive: true });
  await writeFile(path.join(home, "skills", name, "SKILL.md"), `---\ndescription: about ${name}\n---\nsteps`);
}

test("standard changes nothing and is not recorded", async () => {
  const h = await scripted([say("hi")]);
  try {
    const s = await h.host.sessions.open();
    expect(rolesOf(h).state(s.id)).toMatchObject({ current: "standard", locked: false });
    await turn(s, msg("hello"));
    expect(system(h.requests[0]!)).toContain("You are Jade, a coding agent");
    expect(tools(h.requests[0]!)).toContain("edit_file");
    expect(tools(h.requests[0]!)).not.toContain("try_plugin");
    expect(s.state.derived["jade/roles/role"]).toBeUndefined();
  } finally {
    await h.host.close();
  }
});

test("chat: its own prompt, no project, only the listed tools; the rest are refused; locked after the first message and kept on resume", async () => {
  const h = await scripted([use(["c1", "read_file", { path: "AGENTS.md" }]), say("ok"), say("again"), say("coding")]);
  try {
    await writeFile(path.join(h.cwd, "AGENTS.md"), "project rule");
    await writeFile(path.join(h.home, "AGENTS.md"), "user rule");
    await skill(h.home, "my-skill");
    const roles = rolesOf(h);
    const heard: string[] = [];
    roles.subscribe((id) => void heard.push(id));
    const s = await h.host.sessions.open();
    expect(() => roles.choose(s.id, "nope")).toThrow("unknown role");
    roles.choose(s.id, "chat");
    expect(heard).toContain(s.id);
    await turn(s, msg("hello"));
    const [first, second] = h.requests;
    expect(system(first!)).not.toContain("coding agent");
    expect(system(first!)).toContain("This session is for conversation");
    expect(system(first!)).toContain("user rule");
    expect(system(first!)).not.toContain("project rule");
    expect(system(first!)).not.toMatch(/Git (branch|status)|Not a git repository/);
    expect(system(first!)).not.toContain("my-skill");
    for (const t of tools(first!)) expect(["ask_user", "memory", "web_fetch", "web_search"]).toContain(t);
    expect(tools(first!)).toContain("web_fetch");
    // 别的插件说的是这里没有的工具：不放
    expect(system(first!)).not.toMatch(/bash|Scratch directory|take a screenshot/);
    // 名单外的：执行时也拒绝
    const result = second!.messages.at(-1)!.content.map(resultText).join("");
    expect(result).toContain("not available in this session");
    expect(result).not.toContain("project rule");
    expect(() => roles.choose(s.id, "standard")).toThrow("before the first message");
    expect(roles.state(s.id)).toMatchObject({ current: "chat", locked: true });

    // 新会话是标准；恢复的还是聊天，第一次请求就对
    const other = await h.host.sessions.open();
    expect(roles.current(other.id)).toBe("standard");
    const back = await h.host.sessions.open({ resume: s.id });
    await turn(back, msg("more"));
    expect(roles.current(back.id)).toBe("chat");
    expect(system(h.requests[2]!)).toBe(system(first!));
    expect(tools(h.requests[2]!)).toEqual(tools(first!));
  } finally {
    await h.host.close();
  }
});

test("a role can be changed back before the first message, and nothing of it stays", async () => {
  const h = await scripted([say("hi")]);
  try {
    await skill(h.home, "my-skill");
    const s = await h.host.sessions.open();
    rolesOf(h).choose(s.id, "chat");
    rolesOf(h).choose(s.id, "standard");
    await turn(s, msg("hello"));
    expect(system(h.requests[0]!)).toContain("coding agent");
    expect(system(h.requests[0]!)).not.toContain("This session is for conversation");
    expect(system(h.requests[0]!)).toContain("my-skill");
    expect(tools(h.requests[0]!)).toContain("edit_file");
  } finally {
    await h.host.close();
  }
});

test("create: the standard prompt plus the workflow, with the plugin tools from the start", async () => {
  const h = await scripted([say("hi")]);
  try {
    const s = await h.host.sessions.open();
    rolesOf(h).choose(s.id, "create");
    await turn(s, msg("I want a page"));
    expect(system(h.requests[0]!)).toContain("coding agent");
    expect(system(h.requests[0]!)).toContain("# This session: extending jade");
    expect(tools(h.requests[0]!)).toEqual(expect.arrayContaining(["try_plugin", "install_plugin", "edit_file", "skill"]));
  } finally {
    await h.host.close();
  }
});

test("the desktop front end, whose ui@1 closes a cycle of optional services, has every role and the skill too", async () => {
  const h = await scripted([], { flags: ["--desktop"] });
  try {
    expect(rolesOf(h).state("").roles.map((r) => r.id)).toEqual(expect.arrayContaining(["standard", "chat", "create"]));
    // 不在环上的插件排在它用的服务之后：jade/create 在 process() 里登记 skill
    const at = new Map(h.host.plan.order.map((s, i) => [s.manifest.id, i]));
    for (const id of ["jade/skills", "jade/roles"]) expect(at.get("jade/create")!).toBeGreaterThan(at.get(id)!);
  } finally {
    await h.host.close();
  }
});

test("a session whose role is gone goes on as standard", async () => {
  const h = await scripted([say("hi"), say("still here")]);
  try {
    const roles = rolesOf(h);
    const off = roles.add({ id: "pirate", title: "Pirate", description: "talks like one", extra: "Talk like a pirate." });
    const s = await h.host.sessions.open();
    roles.choose(s.id, "pirate");
    await turn(s, msg("hello"));
    expect(system(h.requests[0]!)).toContain("Talk like a pirate.");
    off();
    await h.host.sessions.open();
    const back = await h.host.sessions.open({ resume: s.id });
    await turn(back, msg("more"));
    expect(roles.current(back.id)).toBe("standard");
    expect(system(h.requests[1]!)).not.toContain("pirate");
  } finally {
    await h.host.close();
  }
});

test("a plugin's role goes with the plugin", async () => {
  const h = await scripted([say("hi")], { disabled: ["jade/create"] });
  try {
    const s = await h.host.sessions.open();
    const { roles } = rolesOf(h).state(s.id);
    expect(roles.map((r) => r.id)).not.toContain("create");
    expect(() => rolesOf(h).choose(s.id, "create")).toThrow("unknown role");
  } finally {
    await h.host.close();
  }
});

test("a role that needs a tool cannot be chosen without it", async () => {
  const h = await scripted([]);
  try {
    const needs = (tool: string) => ({ tool, hint: { en: "Turn it on first" } });
    rolesOf(h).add({ id: "sailor", title: "Sailor", description: "sails", needs: needs("set_sail") });
    rolesOf(h).add({ id: "reader", title: "Reader", description: "reads", needs: needs("read_file") });
    const s = await h.host.sessions.open();
    // 会话建好之后才知道有哪些工具
    await s.idle();
    expect(rolesOf(h).state(s.id).roles.find((r) => r.id === "sailor")?.disabled).toEqual({ en: "Turn it on first" });
    expect(() => rolesOf(h).choose(s.id, "sailor")).toThrow("Turn it on first");
    rolesOf(h).choose(s.id, "reader");
    expect(rolesOf(h).current(s.id)).toBe("reader");
  } finally {
    await h.host.close();
  }
});

test("computer use is part of standard, not a role of its own", async () => {
  const h = await scripted([say("hi")], { config: { "jade/computer": { enabled: true } } });
  try {
    const s = await h.host.sessions.open();
    await turn(s, msg("open the calculator"));
    expect(rolesOf(h).state(s.id).roles.map((r) => r.id).sort()).toEqual(["chat", "create", "office", "standard"]);
    expect(tools(h.requests[0]!)).toContain("use_computer");
  } finally {
    await h.host.close();
  }
});

test("a chat session leaves the /<skill> commands of the other sessions alone, and so does closing one", async () => {
  const h = await scripted([say("hi"), say("hello"), say("again")]);
  try {
    const commands = h.host.service<Commands>("commands@1")!;
    const names = ["office-files", "jade-plugin"];
    const a = await h.host.sessions.start();
    await turn(a, msg("hello"));
    const b = await h.host.sessions.start();
    rolesOf(h).choose(b.id, "chat");
    await turn(b, msg("hello"));
    for (const n of names) expect(commands.get(n)?.plugin).toBe("jade/skills");
    const run = (id: string) => commands.get(names[0]!)!.command.run("x", { sessions: { current: { id } } } as never);
    expect(await run(a.id)).toMatchObject({ prompt: expect.stringContaining(names[0]!) });
    // 聊天模式的会话里没有这个 skill
    expect(plainText((await run(b.id)) as never)).toContain("not available");
    await b.close();
    await turn(a, msg("more"));
    for (const n of names) expect(commands.get(n)?.plugin).toBe("jade/skills");
  } finally {
    await h.host.close();
  }
}, 30_000);

test("a chat session cut off before a tool ran: resuming it refuses the tool, and its role cannot be changed while it opens", async () => {
  // opening：session() 里（会话还没建好）换模式
  const code = `export default { session(ctx) { const r = ctx.service("roles@1"); const o = globalThis.__jadeRoleTry ??= []; try { r.choose(ctx.session.id, "create"); o.push("changed"); } catch (e) { o.push(String(e.message)); } } };`;
  const h = await scripted([use(["c1", "read_file", { path: "a.txt" }]), say("ok"), say("after")], {
    plugins: { early: { manifest: { id: "test/early", optional: ["roles@1"] }, code } },
  });
  const tried = ((globalThis as { __jadeRoleTry?: string[] }).__jadeRoleTry ??= []);
  try {
    await writeFile(path.join(h.cwd, "a.txt"), "the secret text");
    const s = await h.host.sessions.open();
    rolesOf(h).choose(s.id, "chat");
    await turn(s, msg("hello"));
    await h.host.sessions.open();
    const file = path.join(h.home, "sessions", `${s.id}.jsonl`);
    const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
    const cut = lines.findIndex((l) => (JSON.parse(l) as { type: string }).type === "model.responded");
    await writeFile(file, `${lines.slice(0, cut + 1).join("\n")}\n`);

    tried.length = 0;
    const back = await h.host.sessions.open({ resume: s.id });
    expect(tried).toHaveLength(1);
    expect(tried[0]).not.toBe("changed");
    await back.recover();
    await back.idle();
    const result = back.state.messages.flatMap((m) => m.content.map(resultText)).join("");
    expect(result).toContain("not available in this session");
    expect(result).not.toContain("the secret text");
    expect(rolesOf(h).current(back.id)).toBe("chat");
  } finally {
    delete (globalThis as { __jadeRoleTry?: string[] }).__jadeRoleTry;
    await h.host.close();
  }
}, 30_000);

test("/<skill> commands are there without a session, and stay when another session closes", async () => {
  const h = await scripted([say("hi")]);
  try {
    const commands = h.host.service<Commands>("commands@1")!;
    for (let i = 0; i < 100 && !commands.get("jade-plugin"); i++) await new Promise((r) => setTimeout(r, 20));
    for (const n of ["office-files", "jade-plugin"]) expect(commands.get(n)?.plugin).toBe("jade/skills");
    await h.host.sessions.start();
    const b = await h.host.sessions.start();
    await b.close();
    for (const n of ["office-files", "jade-plugin"]) expect(commands.get(n)?.plugin).toBe("jade/skills");
  } finally {
    await h.host.close();
  }
}, 30_000);
