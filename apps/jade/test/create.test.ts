// jade/create：检查、试运行、安装插件的工具，和教模型写插件的 skill。
// 试运行的测试真的起 jade（bin/jade.js）：skill 里的每个模板都要能照原样跑起来，模型照着抄的就是它们。

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Message } from "uncarved";
import { checkPlugin, runtimeImports } from "../plugins/create/check.ts";
import { describe as describeRun, parseSteps, referencePaths, skillLoaded } from "../plugins/create/index.ts";
import { openPage, tryPlugin, type Step } from "../plugins/create/try.ts";
import tryRun from "../plugins/create/try/run/index.ts";
import { BIN, cleanup, desktop } from "./desktop-harness.ts";
import { msg, say, scripted, turn, use } from "./scripted-host.ts";

const SKILL = path.resolve(import.meta.dir, "../plugins/create/skills/jade-plugin");
const jade = { command: process.execPath, args: [BIN] };
const signal = new AbortController().signal;

let tmp: string[] = [];
afterEach(async () => {
  await cleanup();
  for (const d of tmp) await rm(d, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  tmp = [];
});
async function dirOf(files: Record<string, string | object> = {}) {
  const d = await realpath(await mkdtemp(path.join(os.tmpdir(), "jade-create-")));
  tmp.push(d);
  for (const [f, c] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(d, f)), { recursive: true });
    await writeFile(path.join(d, f), typeof c === "string" ? c : JSON.stringify(c));
  }
  return d;
}
const manifest = (more: object = {}) => ({ id: "me/x", version: "1.0.0", api: "^2", entry: "./index.mjs", ...more });

/** 照原样复制一个模板（像模型那样），检查、试运行 */
async function template(name: string, steps: Step[], opts: { config?: Record<string, unknown>; answers?: string[] } = {}) {
  const dir = await dirOf();
  await cp(path.join(SKILL, "templates", name), dir, { recursive: true });
  const checked = await checkPlugin(dir);
  expect(checked).toMatchObject({ errors: [], warnings: [] });
  const r = await tryPlugin({ jade, dir, manifest: checked.manifest!, steps, signal, ...opts });
  return { dir, r, ...describeRun(r, steps, () => false) };
}

describe("checks without running code", () => {
  test("mistakes that only show up as odd errors later are named", async () => {
    const bad = await dirOf({
      "plugin.json": manifest({ id: "jade/x", entry: "./index.ts", client: "./client.ts" }),
      "package.json": { dependencies: { got: "1" } },
      "index.ts": `import { x } from "@uncarved/jade/plugins/commands/types";\nimport got from "got";\nimport left from "left-pad";\nimport { y } from "./y";\nenum A { B }\nexport default {};\n`,
    });
    const { errors, warnings } = await checkPlugin(bad);
    const all = errors.join("\n");
    expect(all).toContain('"jade/"');
    expect(all).toContain("must be a .js file");
    expect(all).toContain('can only be used with "import type"');
    expect(all).toContain("got is not installed");
    expect(all).toContain("./y does not exist");
    expect(all).toContain("enum and namespace");
    expect(warnings.join("\n")).toContain("left-pad is not in the dependencies");
    expect((await checkPlugin(await dirOf())).errors[0]).toContain("there is none in");
    const web = await dirOf({ "plugin.json": manifest({ client: "./client.js" }), "index.mjs": "export default {}", "client.js": 'import x from "lodash";\n' });
    expect((await checkPlugin(web)).errors).toEqual([expect.stringContaining("a browser cannot import")]);
  });

  test("runtimeImports skips types and comments", () => {
    expect(runtimeImports(`import type { A } from "a";\nimport { b } from "b";\nimport "c";\nexport { d } from "d";\nexport type { E } from "e";\n// import x from "x";\nconst f = await import("f");\nimport {\n  g,\n} from "g";\nexport const h = "not an import";\n`).sort()).toEqual(["b", "c", "d", "f", "g"]);
  });

  test("a step names exactly one thing to do", () => {
    expect(parseSteps(undefined)).toEqual([]);
    expect(parseSteps([{ tool: "a", input: {} }, { command: "/b" }])).toHaveLength(2);
    expect(parseSteps([{}])).toContain("exactly one of");
    expect(parseSteps([{ tool: "a", command: "b" }])).toContain("exactly one of");
    expect(parseSteps([{ service: "x@1" }])).toContain("needs a method");
  });
});

describe("the skill", () => {
  test("every file it names exists, and the material it points to is there", async () => {
    const files = (await readdir(SKILL, { recursive: true, withFileTypes: true })).filter((e) => e.isFile() && e.name.endsWith(".md"));
    for (const f of files) {
      const text = await readFile(path.join(f.parentPath, f.name), "utf8");
      for (const m of text.matchAll(/`((?:references|templates)\/[\w./-]+)`/g)) expect(existsSync(path.join(SKILL, m[1]!))).toBe(true);
    }
    expect(referencePaths().map((r) => r.label)).toHaveLength(6);
    // 扩展点表里的例子、类型都是真有的插件
    const table = await readFile(path.join(SKILL, "references", "extension-points.md"), "utf8");
    const plugins = path.resolve(SKILL, "../../..");
    for (const line of table.split("\n").filter((l) => l.startsWith("| ") && l.split("|").length === 6).slice(2)) {
      const [, , , types, example] = line.split("|").map((c) => c.trim());
      if (/^`[a-z-]+`$/.test(types!)) expect([types, existsSync(path.join(plugins, types!.slice(1, -1), "types.ts"))]).toEqual([types, true]);
      for (const m of example!.matchAll(/`([a-z-]+)`/g)) expect([m[1], existsSync(path.join(plugins, m[1]!))]).toEqual([m[1], true]);
    }
  });

  test("the tools show up once the skill was loaded", () => {
    const call = (name: string, input: unknown): Message => ({ role: "assistant", content: [{ kind: "tool_use", id: "1", name, input, origin: { by: "model", provider: "p", model: "m" }, trust: "trusted" }] });
    expect(skillLoaded([])).toBe(false);
    expect(skillLoaded([call("skill", { name: "other" })])).toBe(false);
    expect(skillLoaded([call("skill", { name: "Jade-Plugin" })])).toBe(true);
    expect(skillLoaded([call("try_plugin", {})])).toBe(true);
  });
});

test("requests carry the two tools, and where the reference is, only after the skill was loaded", async () => {
  const { host, home, requests } = await scripted([say("hi"), use(["1", "skill", { name: "jade-plugin" }]), say("ready")]);
  const s = await host.sessions.open();
  await turn(s, msg("hello"));
  await turn(s, msg("I want a plugin"));
  const ours = requests.map((r) => r.tools.filter((t) => t.name === "try_plugin" || t.name === "install_plugin"));
  expect(ours.map((t) => t.length)).toEqual([0, 0, 2]);
  expect(ours[2]![0]!.description).toContain(path.join(home, "workshop"));
  expect(ours[2]![0]!.description).toContain("bundled plugins, source code");
  expect(JSON.stringify(requests[0]!.system)).toContain("- jade-plugin: ");
  expect(JSON.stringify(requests[2]!.messages.at(-1))).toContain("Writing a jade plugin");
  await host.close();
});

describe("templates run as they are", () => {
  test("tool-and-command", async () => {
    const file = path.join(await dirOf({ "a.txt": "one two three" }), "a.txt");
    const { text, r } = await template("tool-and-command", [{ tool: "word_count", input: { path: file } }, { command: `/words ${file}` }, { command: "/words" }, { tool: "word_count", input: { path: "missing.txt" } }]);
    expect(r.report).toMatchObject({ state: "active", commands: ["/words <file>"], affected: [], notes: [] });
    expect(r.report!.tools).toContain("word_count");
    expect(r.report!.steps.map((s) => s.ok)).toEqual([true, true, true, false]);
    expect(text).toContain(`3 words in ${file}`);
    expect(text).toContain("usage: /words <file>");
    expect(text).toContain("missing.txt is not a file");
  }, 60_000);

  test("hook", async () => {
    const { r, text } = await template("hook", [{ tool: "write_file", input: { path: ".env", content: "x" } }, { tool: "write_file", input: { path: "a.sql", content: "x" } }]);
    expect(r.report!.steps.map((s) => s.ok)).toEqual([false, true]);
    expect(text).toContain("denied: .env is protected by the user");
    expect(text).toContain("Reminder: migrations");
  }, 60_000);

  test("web-page: its service answers the way the page calls it, and the page is served", async () => {
    const { dir, r, ok } = await template("web-page", [
      { service: "notes@1", method: "add", args: ["milk"] },
      { service: "notes@1", method: "list" },
      { service: "notes@1", method: "add", args: [" "] },
      { service: "notes@1", method: "load" },
    ]);
    expect(r.report!.services).toEqual(["notes@1"]);
    expect(r.report!.steps.map((s) => s.ok)).toEqual([true, true, false, false]);
    expect(r.report!.steps[1]!.text).toContain("milk");
    expect(r.report!.steps[2]!.text).toContain("Write something first.");
    // 步骤出错是试出来的结果，不是没试成
    expect(ok).toBe(true);
    const { manifest } = await checkPlugin(dir);
    const page = await openPage({ jade, dir, manifest: manifest!, signal });
    try {
      const url = new URL(page.url);
      const res = await fetch(new URL("/api/plugins", url), { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${url.searchParams.get("token")}` }, body: "{}" });
      expect(JSON.stringify(await res.json())).toContain("me/notes");
    } finally {
      await page.close();
    }
    // 用完只删临时目录，不顺着链接删到插件本身
    expect(existsSync(path.join(dir, "client.js"))).toBe(true);
  }, 90_000);

  test("web-status: the button's service starts and ends a round", async () => {
    const { r } = await template("web-status", [
      { service: "focus@1", method: "state" },
      { service: "focus@1", method: "toggle" },
      { service: "focus@1", method: "state" },
      { service: "focus@1", method: "toggle" },
    ]);
    expect(r.report!.steps.map((s) => s.ok)).toEqual([true, true, true, true]);
    const [before, on, kept, off] = r.report!.steps.map((s) => JSON.parse(s.text) as { until?: number });
    expect(before!.until).toBeUndefined();
    expect(on!.until).toBeGreaterThan(Date.now());
    expect(kept).toEqual(on!);
    expect(off!.until).toBeUndefined();
  }, 60_000);

  test.skipIf(!Bun.which("python"))("python", async () => {
    const { r, text } = await template("python", [{ tool: "number_stats", input: { numbers: [1, 2, 3] } }, { tool: "number_stats", input: { numbers: [] } }]);
    expect(r.report!.steps.map((s) => s.ok)).toEqual([true, false]);
    expect(text).toContain("mean=2");
  }, 60_000);
});

describe("trying a plugin", () => {
  const run = async (code: string, steps: Step[] = [], more: object = {}, answers: string[] = []) => {
    const dir = await dirOf({ "plugin.json": manifest(more), "index.mjs": code });
    const r = await tryPlugin({ jade, dir, manifest: (await checkPlugin(dir)).manifest!, steps, answers, signal });
    return { r, ...describeRun(r, steps, () => false) };
  };

  test("says why it did not load: a throw, a wrong manifest, a missing service, a crash", async () => {
    const results = await Promise.all([
      run(`export default { process() { throw new Error("no luck"); } }`),
      run("export default {}", [], { provides: "x" }),
      run("export default {}", [], { requires: ["nope@1"] }),
      run("process.exit(3)"),
    ]);
    expect(results.map((x) => x.ok)).toEqual([false, false, false, false]);
    expect(results[0]!.text).toContain("State: failed: no luck");
    expect(results[1]!.text).toContain('"provides" must be a list of services');
    expect(results[2]!.text).toContain("requires nope@1");
    expect(results[3]!.text).toContain("Jade exited with code 3");
  }, 90_000);

  test("answers its questions, shows its notices, and says so when a plain message already fails", async () => {
    const asks = await run(
      `export default { process(ctx) { ctx.require("commands@1").register({ name: "pick", run: async (_a, c) => { c.ui.notify("hi"); return "got " + await c.ui.select({ title: "Which?", options: [{ label: "Red", value: "r" }] }); } }); } }`,
      [{ command: "/pick" }, { command: "/pick" }, { command: "/nope" }],
      { requires: ["commands@1"] },
      ["Red"],
    );
    expect(asks.r.report!.steps.map((s) => s.text)).toEqual(["got r", "got undefined", "there is no command /nope"]);
    expect(asks.text).toContain("asked: Which? [Red] → Red");
    expect(asks.text).toContain("notify (info): hi");
    const hook = await run(`export default { session(ctx) { ctx.kernel.hook({ kind: "transform", point: "context.build", fn() { throw new Error("oops"); } }); } }`);
    expect(hook.text).toContain("a plain message without tool calls already fails");
  }, 90_000);
});

test("in a session: tools appear with the skill, installing needs a trial and the user's yes", async () => {
  const dir = await dirOf({ "plugin.json": manifest(), "index.mjs": "export default {}" });
  const d = await desktop(
    [
      { tool: { name: "install_plugin", input: { dir } } },
      { tool: { name: "try_plugin", input: { dir } } },
      { tool: { name: "install_plugin", input: { dir } } },
      { tool: { name: "install_plugin", input: { dir } } },
      { say: "done" },
    ],
    [],
    { "jade/approval": { mode: "ask" } },
  );
  await d.call("initialize", { protocol: 4, client: { name: "test", version: "0" } });
  const s = (await d.call("session/open")).session as string;
  await d.call("session/submit", { session: s, text: "make a plugin" });
  const answered = new Set<unknown>();
  const asked: string[] = [];
  const answer = async (value: string) => {
    const m = await d.next((x) => x.method === "ui/select" && !answered.has(x.id));
    answered.add(m.id);
    asked.push(String(m.params!.title));
    d.write({ id: m.id, result: { value } });
  };
  await answer("once"); // try_plugin 由审批问
  await answer("no");
  await answer("yes");
  await d.turnEnded(s);
  expect(asked).toEqual([expect.stringContaining("try_plugin"), "Install the plugin me/x?", "Install the plugin me/x?"]);
  const texts = d.items(s).filter((i) => i.kind === "tool").map((i) => JSON.stringify(i));
  expect(texts[0]).toContain("run try_plugin on the plugin as it is now first");
  expect(texts[1]).toContain("State: active");
  expect(texts[2]).toContain("did not want to install");
  expect(texts[3]).toContain("(+2 lines)");
  expect(existsSync(path.join(d.home, "plugins", "me__x", "plugin.json"))).toBe(true);
  d.end();
  await d.exited;
}, 120_000);

test("a plugin with a symbolic link in it is refused: what it points to can change after the trial", async () => {
  const outside = await dirOf({ "helper.mjs": "export default 1" });
  const dir = await dirOf({ "plugin.json": manifest(), "index.mjs": "export default {}" });
  await symlink(outside, path.join(dir, "lib"), "junction");
  expect((await checkPlugin(dir)).errors).toEqual([expect.stringContaining("lib is a symbolic link")]);
});

test("a run that is stopped also ends the processes the plugin started", async () => {
  const dir = await dirOf({
    "plugin.json": manifest(),
    // 孙进程：直接的子进程在 Windows 上会跟着 jade 一起结束
    "mid.mjs": `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "inherit" });
writeFileSync(new URL("./pid", import.meta.url), String(c.pid));`,
    "index.mjs": `import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
export default { process() { spawn(process.execPath, [fileURLToPath(new URL("./mid.mjs", import.meta.url))], { stdio: "inherit" }); return new Promise(() => {}); } };`,
  });
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("stop")), 5000);
  const from = Date.now();
  await expect(tryPlugin({ jade, dir, manifest: (await checkPlugin(dir)).manifest!, steps: [], signal: ac.signal })).rejects.toThrow("stop");
  expect(Date.now() - from).toBeLessThan(20_000);
  const pid = Number(await readFile(path.join(dir, "pid"), "utf8"));
  const alive = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 50 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
  const left = alive();
  if (left) process.kill(pid);
  expect(left).toBe(false);
}, 40_000);

test("a command that does not finish in time is stopped, and the next step gets its own result", async () => {
  const home = await dirOf({ "try.json": { id: "me/x", steps: [{ command: "/slow" }, { command: "/next" }], answers: [], stepMs: 200 } });
  let stopped = false;
  const run: Record<string, (a: string, c: { signal: AbortSignal; print(t: string): void }) => unknown> = {
    slow: (_a, c) => new Promise((_, reject) => c.signal.addEventListener("abort", () => ((stopped = true), reject(c.signal.reason)))),
    next: () => "fine",
  };
  const services: Record<string, unknown> = {
    "jade@1": { plugins: () => [{ id: "me/x", layer: "user", state: "active" }], services: () => [] },
    "commands@1": { list: () => [], get: (n: string) => run[n] && { command: { run: run[n] } } },
  };
  const provided: Record<string, any> = {};
  const ctx = { home, require: (s: string) => services[s], service: (s: string) => services[s], provide: (s: string, v: unknown) => (provided[s] = v) };
  tryRun.process(ctx as never);
  const session = { subscribe: () => () => {}, send: async () => {}, idle: async () => {}, abort: () => {} };
  await provided["frontend@1"].run({ sessions: { open: async () => session }, signal });
  const report = JSON.parse(await readFile(path.join(home, "result.json"), "utf8"));
  expect(stopped).toBe(true);
  expect(report.steps.map((s: { ok: boolean; text: string }) => [s.ok, s.text])).toEqual([[false, "did not finish within 0.2s"], [true, "fine"]]);
});
