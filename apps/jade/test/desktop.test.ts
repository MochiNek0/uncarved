// jade --desktop 的端到端测试：真的启动 jade，像桌面版的外壳那样经 stdin/stdout 说 JSON-RPC，模型换成按脚本回复的用户层插件。
// 协议见 docs/design/desktop.md。

import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PNG } from "pngjs";

const BIN = path.resolve(import.meta.dir, "../bin/jade.js");

let tmp: string[] = [];
afterEach(async () => {
  for (const d of tmp) await rm(d, { recursive: true, force: true });
  tmp = [];
});

// 按这个会话里已有的回复数取脚本的下一条：{ say } 回一段话（带上收到的最后一句），{ tool } 调用一个工具
const FAKE_MODEL = `import { readFileSync } from "node:fs";
const script = JSON.parse(readFileSync(new URL("./script.json", import.meta.url), "utf8"));
// 子 Agent（prompt 里有 [child] 的会话）按 child.json 回复
const childScript = JSON.parse(readFileSync(new URL("./child.json", import.meta.url), "utf8"));
const origin = { by: "model", provider: "scripted", model: "s1" };
const provider = {
  id: "scripted",
  async complete(req) {
    const n = req.messages.filter((m) => m.role === "assistant").length;
    const first = (req.messages[0]?.content ?? []).map((b) => b.text ?? "").join("");
    const next = (first.includes("[child]") ? childScript : script)[n];
    if (!next) throw new Error("script exhausted");
    await new Promise((r) => setTimeout(r, next.delay ?? 0));
    if (next.tool) return { model: "s1", stopReason: "tool_use", content: [{ kind: "tool_use", id: "call" + n, name: next.tool.name, input: next.tool.input, origin, trust: "trusted" }] };
    const heard = req.messages.at(-1).content.map((b) => b.text ?? "").join("");
    return { model: "s1", stopReason: "end", content: [{ kind: "text", text: next.say + " <" + heard + ">", origin, trust: "trusted" }], ...(next.usage ? { usage: next.usage } : {}) };
  },
};
export default { process(ctx) {
  ctx.provide("provider@1", provider);
  // 每个会话用自己的模型：choose 给了会话时只换那个会话的（这里不管默认）
  const picked = new Map();
  const watchers = new Set();
  const modelOf = (s) => (s && picked.get(s)) || "s1";
  ctx.provide("models@1", {
    current: (s) => ({ kind: "scripted", model: modelOf(s), via: "a script", contextWindow: 1000, vision: true }),
    complete: provider.complete,
    list: async () => [],
    saved: async () => [],
    options: async (s) => ({
      current: modelOf(s),
      saved: [],
      groups: [{ name: "g", models: ["s1", "s2"].map((name) => ({ name, ...(name === modelOf(s) ? { current: true } : {}) })) }],
    }),
    catalog: async (s) => [{ name: "g", models: ["s1", "s2"].map((name) => ({ name, ...(name === modelOf(s) ? { current: true } : {}) })) }],
    choose: async (group, name, s) => {
      if (s !== undefined && s !== "ok" && !opened.has(s)) throw new Error("no open session " + s);
      if (s) picked.set(s, name);
      for (const fn of watchers) fn();
    },
    setEffort: async () => {},
    subscribe: (fn) => (watchers.add(fn), () => watchers.delete(fn)),
  });
}, session(ctx) {
  opened.add(ctx.session.id);
  ctx.signal.addEventListener("abort", () => opened.delete(ctx.session.id), { once: true });
} };
const opened = new Set();`;

type Step = { say: string; delay?: number; usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } } | { tool: { name: string; input: unknown }; delay?: number };
type Message = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number; message: string } };

async function desktop(script: Step[], childScript: Step[] = [], config?: Record<string, unknown>, disabled: string[] = []) {
  const home = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), "jade-home-")));
  if (config) await writeFile(path.join(home, "config.json"), JSON.stringify(config));
  // 和 jade plugins disable 写的是同一个文件（src/state.ts）
  if (disabled.length) await writeFile(path.join(home, "plugins.json"), JSON.stringify({ disabled }));
  const cwd = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), "jade-cwd-")));
  tmp.push(home, cwd);
  const dir = path.join(home, "plugins", "fake-model");
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "plugin.json"),
    JSON.stringify({ id: "test/fake-model", version: "1.0.0", api: "^1", entry: "index.mjs", provides: ["provider@1", "models@1"], exposes: { "models@1": ["options", "choose", "setEffort", "services", "saveService", "deleteService", "listService"] }, replaces: ["jade/models"] }),
  );
  await writeFile(path.join(dir, "index.mjs"), FAKE_MODEL);
  await writeFile(path.join(dir, "script.json"), JSON.stringify(script));
  await writeFile(path.join(dir, "child.json"), JSON.stringify(childScript));

  // bun test 自己按 UTC 跑，起的 jade 不设 TZ 时按本机时区：给它同一个时区，按天数的（activity）两边才对得上
  const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const child = spawn(process.execPath, [BIN, "--desktop"], { cwd, env: { ...process.env, TZ, JADE_HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  /** jade 发来的全部消息：回复、通知、请求 */
  const got: Message[] = [];
  const lines: string[] = [];
  const waiters: { match: (m: Message) => boolean; resolve: (m: Message) => void }[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    lines.push(line);
    const m = JSON.parse(line) as Message;
    got.push(m);
    for (const w of [...waiters]) {
      if (!w.match(m)) continue;
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(m);
    }
  });
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  const write = (m: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  /** 等第一条符合的消息（已经到了的也算） */
  const next = (match: (m: Message) => boolean) =>
    new Promise<Message>((resolve) => {
      const seen = got.find(match);
      if (seen) return resolve(seen);
      waiters.push({ match, resolve });
    });
  let nextId = 1;
  /** 发请求，等回复：成功时返回 result，失败时返回 { error } */
  const call = async (method: string, params: Record<string, unknown> = {}): Promise<any> => {
    const id = nextId++;
    write({ id, method, params });
    const reply = await next((m) => m.id === id && m.method === undefined);
    return reply.error ? { error: reply.error } : reply.result;
  };
  const notify = (method: string, params: Record<string, unknown>) => write({ method, params });
  const notes = (method: string, session?: string) => got.filter((m) => m.method === method && m.id === undefined && (session === undefined || m.params?.session === session));
  const items = (session: string) => {
    const byId = new Map<string, any>();
    for (const m of got) if ((m.method === "item/add" || m.method === "item/update") && m.params?.session === session) byId.set((m.params.item as { id: string }).id, m.params.item);
    return [...byId.values()];
  };
  const turnEnded = (session: string, nth = 1) => next(() => items(session).filter((i) => i.kind === "turn").length >= nth);
  return { home, cwd, call, notify, write, next, got, lines, notes, items, turnEnded, exited, end: () => child.stdin.end(), stderr: () => stderr };
}

/** 握手，开一个会话 */
async function opened(d: Awaited<ReturnType<typeof desktop>>) {
  await d.call("initialize", { protocol: 2, client: { name: "test", version: "0" } });
  const { session } = await d.call("session/open");
  return session as string;
}

describe("jade --desktop", () => {
  test("requests before initialize are refused; initialize describes this jade", async () => {
    const d = await desktop([]);
    expect(await d.call("session/list")).toEqual({ error: { code: -32002, message: "send initialize first" } });
    const info = await d.call("initialize", { protocol: 2, client: { name: "test", version: "0" } });
    expect(info).toMatchObject({ protocol: 2, cwd: d.cwd, home: d.home, services: { sessions: true, steer: true, withdraw: true, undo: true, rename: true } });
    expect(typeof info.jade).toBe("string");
    // 仓库里运行的 dev 版不能自动安装；手动安装和启动时的自动检查经 jade/update 的 updates@1 走同一份核心服务
    const callUpdate = (method: string, args: unknown[] = []) => d.call("plugin/call", { plugin: "jade/update", service: "updates@1", method, args });
    expect((await callUpdate("install", ["99.0.0"])).result).toEqual({ status: "skipped", why: "unsupported" });
    expect((await callUpdate("status")).result).toMatchObject({ busy: false });
    expect((await callUpdate("log", [2])).result).toMatchObject({ lines: [], truncated: false, busy: false });
    expect(await callUpdate("check", ["bad"])).toMatchObject({ error: { code: 1007 } });
    expect(await callUpdate("install")).toMatchObject({ error: { code: 1007 } });
    // 设置里的"更新"页（jade/update 的浏览器一半）：一次取全状态，改设置写进 $JADE_HOME/config.json，之后的检查用新的通道
    expect((await callUpdate("state")).result).toMatchObject({ install: "dev", enabled: true, auto: true, channel: "stable", busy: false });
    expect(await callUpdate("configure", ["channel", "prerelease"])).not.toHaveProperty("error");
    expect(await callUpdate("configure", ["auto", false])).not.toHaveProperty("error");
    expect((await callUpdate("state")).result).toMatchObject({ auto: false, channel: "prerelease" });
    expect(JSON.parse(await readFile(path.join(d.home, "config.json"), "utf8"))["jade/update"]).toEqual({ channel: "prerelease", auto: false });
    expect(await callUpdate("configure", ["channel", "nightly"])).toMatchObject({ error: { code: 1007 } });
    // 旧的 update/* 已从协议删掉
    expect(await d.call("update/check")).toMatchObject({ error: { code: -32601 } });
    expect(await d.call("update/install", { latest: "99.0.0" })).toMatchObject({ error: { code: -32601 } });
    expect(await d.call("nope")).toMatchObject({ error: { code: -32601 } });
    expect(await d.call("session/submit", { session: "missing", text: "x" })).toMatchObject({ error: { code: 1001 } });
    d.end();
    expect(await d.exited).toBe(0);
    // stdout 上只有协议
    for (const l of d.lines) expect(() => JSON.parse(l)).not.toThrow();
  }, 60_000);

  test("session/rename names a session in the index; sessions/changed tells the shell", async () => {
    const d = await desktop([{ say: "one" }]);
    const s = await opened(d);
    await d.call("session/submit", { session: s, text: "first message" });
    await d.turnEnded(s);
    // 进索引时就说一声：侧栏不用等这一轮结束
    expect(d.notes("sessions/changed").map((m) => m.params?.session)).toEqual([s]);
    expect(await d.call("session/rename", { session: s, title: "  My   session " })).toEqual({});
    await d.next(() => d.notes("sessions/changed").length === 2);
    const listed = async () => (await d.call("workspaces/list")).workspaces[0].sessions[0];
    expect(await listed()).toMatchObject({ id: s, title: "My session", titledBy: "user" });
    expect(await d.call("session/rename", { session: s })).toMatchObject({ error: { code: -32602 } });
    await d.call("session/rename", { session: s, title: "" });
    expect(await listed()).toMatchObject({ id: s, title: "first message" });
    expect((await listed()).titledBy).toBeUndefined();
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("a request sent just before stdin closes is still answered before jade exits", async () => {
    const d = await desktop([]);
    d.write({ id: 1, method: "initialize", params: { protocol: 2 } });
    d.end();
    expect(await d.exited).toBe(0);
    expect(d.got.find((m) => m.id === 1)).toMatchObject({ result: { protocol: 2 } });
  }, 60_000);

  test("a message runs through: busy while it works, then the user's message, the reply and the end of the turn", async () => {
    const d = await desktop([{ say: "one", delay: 200 }]);
    const s = await opened(d);
    expect(await d.call("session/submit", { session: s, text: "hello" })).toEqual({ as: "sent" });
    await d.turnEnded(s);
    const items = d.items(s).filter((i) => i.kind !== "system");
    expect(items.map((i) => i.kind)).toEqual(["user", "assistant", "turn"]);
    expect(items[0]).toMatchObject({ text: "hello" });
    expect(items[1]).toMatchObject({ text: "one <hello>" });
    expect(items[2]).toMatchObject({ reason: "end" });
    // 窗口会把本地文件的链接画成可点的：请模型把提到的文件写成链接
    const system = d.items(s).find((i) => i.kind === "system") as { sections: { plugin: string; text: string }[] } | undefined;
    expect(system?.sections.some((x) => x.plugin === "jade/desktop" && x.text.includes("Jade Desktop"))).toBe(true);
    // 一轮用了多久：从用户的消息到结束，模型回复前等了 200 ms
    expect((items[2] as { ms?: number }).ms).toBeGreaterThanOrEqual(150);
    const phases = d.notes("session/phase", s).map((m) => m.params!.busy);
    expect(phases).toContain("Working");
    await d.next(() => d.notes("session/phase", s).at(-1)?.params?.busy === undefined);
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("the status bar reports the session's token usage and the cost at the configured price", async () => {
    const d = await desktop([{ say: "one", usage: { inputTokens: 100_000, outputTokens: 10_000 } }, { say: "two" }], [], {
      "jade/cost": { prices: { s1: { input: 10, output: 20 } } },
    });
    const s = await opened(d);
    // 用量段是 jade/cost 的浏览器一半：数据经 cost@1.usage 取，变化经 plugin/event 推（协议不再有 usage 通知）
    expect(await d.call("plugin/subscribe", { plugin: "jade/cost", service: "cost@1" })).toEqual({});
    await d.call("session/submit", { session: s, text: "hello" });
    await d.turnEnded(s);
    await Bun.sleep(100);
    expect(d.notes("status", s).filter((m) => m.params?.plugin === "jade/cost").at(-1)?.params?.segment).toEqual({ text: "spent $1.20", short: "$1.20", role: "cost" });
    expect(d.notes("usage")).toEqual([]);
    expect(d.notes("plugin/event").map((m) => m.params?.data as { session?: string; spent?: unknown } | undefined).find((e) => e?.session === s && e.spent)).toMatchObject({ spent: { input: 100_000, output: 10_000 }, context: 110_000, limit: 1000 });
    const usage = (session: string) => d.call("plugin/call", { plugin: "jade/cost", service: "cost@1", method: "usage", args: [session] });
    expect((await usage(s)).result).toMatchObject({ spent: { input: 100_000, output: 10_000 }, context: 110_000 });
    expect((await usage("nope")).result).toBeUndefined();
    // 每轮结束时快照记进日志的 derived，恢复的会话从它接着算
    expect(await readFile(path.join(d.home, "sessions", `${s}.jsonl`), "utf8")).toContain('"jade/cost/meter"');
    await d.call("session/close", { session: s });
    const resumed = (await d.call("session/open", { resume: s })).session as string;
    await Bun.sleep(100);
    expect((await usage(resumed)).result).toMatchObject({ spent: { input: 100_000, output: 10_000 } });
    // 分叉出来的是新的会话：没在这个进程里算过，用量从日志里第一轮记下的快照恢复
    await d.call("session/submit", { session: s, text: "again" });
    await d.turnEnded(s, 2);
    const second = d.items(s).filter((i) => i.kind === "user").at(-1)!.seq as number;
    const forked = (await d.call("session/open", { fork: { session: s, before: second } })).session as string;
    expect(forked).not.toBe(s);
    expect((await usage(forked)).result).toMatchObject({ spent: { input: 100_000, output: 10_000 }, context: 110_000 });
    // 这个改动之前记的会话没有快照：从日志文件重算一次（把快照的键改个名，事件的编号不变）
    await d.call("session/close", { session: s });
    const file = path.join(d.home, "sessions", `${s}.jsonl`);
    await writeFile(file, (await readFile(file, "utf8")).replaceAll('"jade/cost/meter"', '"jade/cost/meter-gone"'));
    const old = (await d.call("session/open", { fork: { session: s, before: second } })).session as string;
    expect(old).not.toBe(forked);
    await usage(old);
    await d.next(() => d.notes("plugin/event").some((m) => (m.params?.data as { session?: string } | undefined)?.session === old));
    expect((await usage(old)).result).toMatchObject({ spent: { input: 100_000, output: 10_000 }, context: 110_000 });
    expect(d.notes("status", resumed).filter((m) => m.params?.plugin === "jade/cost").at(-1)?.params?.segment).toEqual({ text: "spent $1.20", short: "$1.20", role: "cost" });
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("the system prompt sent to the model is an item at its first request, and again only when it changes", async () => {
    const d = await desktop([{ say: "one" }, { say: "two" }, { say: "three" }]);
    const s = await opened(d);
    await d.call("session/submit", { session: s, text: "hello" });
    await d.turnEnded(s);
    const first = d.items(s).filter((i) => i.kind === "system");
    expect(first).toHaveLength(1);
    expect(first[0].changed).toBeUndefined();
    expect(first[0].sections.some((x: { plugin: string; text: string }) => x.plugin === "jade/prompts" && x.text.length > 0)).toBe(true);
    // 用户的消息、系统提示词、回复：放在这次请求处，回复之前
    expect(d.items(s).map((i) => i.kind)).toEqual(["user", "system", "assistant", "turn"]);
    await d.call("session/submit", { session: s, text: "again" });
    await d.turnEnded(s, 2);
    expect(d.items(s).filter((i) => i.kind === "system")).toHaveLength(1);
    // 换到 plan 模式：它加了一段，下一次请求是"变了"的一项，轨迹里那一步说加了谁的
    await d.call("plugin/call", { plugin: "jade/modes", service: "modes@1", method: "set", args: ["plan"] });
    await d.call("session/submit", { session: s, text: "plan it" });
    await d.turnEnded(s, 3);
    const changed = d.items(s).filter((i) => i.kind === "system");
    expect(changed).toHaveLength(2);
    expect(changed[1].changed).toBe(true);
    const { steps } = await d.call("session/trace", { session: s });
    const sys = steps.filter((x: { kind: string }) => x.kind === "system");
    expect(sys.map((x: { title: string }) => x.title)).toEqual(["System prompt", "System prompt changed"]);
    expect(sys[1].preview).toContain("+ jade/modes");
    expect(await d.call("trace/details", { session: s, id: sys[1].id })).toMatchObject({ output: expect.stringContaining("Added:") });
    // 系统提示词记在日志里：关掉再恢复，对话的页和轨迹里都还在
    await d.call("session/close", { session: s });
    await d.call("session/open", { resume: s });
    const page = await d.call("session/items", { session: s, limit: 100 });
    const kept = page.items.filter((i: { kind: string }) => i.kind === "system");
    expect(kept.map((i: { id: string; changed?: true }) => [i.id, i.changed])).toEqual(changed.map((i) => [i.id, i.changed]));
    expect(page.items.map((i: { kind: string }) => i.kind).slice(0, 3)).toEqual(["user", "system", "assistant"]);
    const again = (await d.call("session/trace", { session: s })).steps.filter((x: { kind: string }) => x.kind === "system");
    expect(again.map((x: { title: string; preview: string }) => [x.title, x.preview])).toEqual(sys.map((x: { title: string; preview: string }) => [x.title, x.preview]));
    expect(await d.call("trace/details", { session: s, id: again[0].id })).toMatchObject({ input: expect.stringContaining("jade/prompts") });
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("a file write that needs approval asks the desktop app, naming the session; allowing it runs the write", async () => {
    const d = await desktop([{ tool: { name: "write_file", input: { path: "a.txt", content: "hi" } } }, { say: "written" }]);
    const s = await opened(d);
    await d.call("session/submit", { session: s, text: "write it" });
    const ask = await d.next((m) => m.method === "ui/select");
    expect(ask.params).toMatchObject({ session: s, title: "Allow write_file?" });
    expect((ask.params!.options as { value: string }[]).map((o) => o.value)).toContain("once");
    const awaiting = d.items(s).find((i) => i.kind === "tool");
    expect(awaiting).toMatchObject({ name: "write_file", state: "awaiting" });
    expect(await d.next((m) => m.method === "session/attention")).toMatchObject({ params: { session: s, waiting: true } });
    d.write({ id: ask.id, result: { value: "once" } });
    await d.next((m) => m.method === "session/attention" && m.params?.waiting === false);
    await d.turnEnded(s);
    // 卡片里是这次写入的 diff
    expect(d.items(s).find((i) => i.kind === "tool")).toMatchObject({ state: "done", card: [{ type: "diff", path: "a.txt", added: 1, removed: 0, patch: "@@ -0,0 +1,1 @@\n+hi" }] });
    expect(await readFile(path.join(d.cwd, "a.txt"), "utf8")).toBe("hi");
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("interrupting while a question is open withdraws the question ($/cancel) and ends the turn as aborted", async () => {
    const d = await desktop([{ tool: { name: "write_file", input: { path: "b.txt", content: "no" } } }]);
    const s = await opened(d);
    await d.call("session/submit", { session: s, text: "write it" });
    const ask = await d.next((m) => m.method === "ui/select");
    await d.call("session/abort", { session: s });
    const cancel = await d.next((m) => m.method === "$/cancel");
    expect(cancel.params).toEqual({ id: ask.id });
    await d.turnEnded(s);
    expect(d.items(s).find((i) => i.kind === "turn")).toMatchObject({ reason: "aborted" });
    expect(existsSync(path.join(d.cwd, "b.txt"))).toBe(false);
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("slash commands run and print into the conversation; commands/list lists them", async () => {
    const d = await desktop([]);
    const s = await opened(d);
    const list = (await d.call("commands/list")) as { name: string }[];
    expect(list.map((c) => c.name)).toContain("compact");
    // 全部列出：窗口里有自己界面的由外壳不显示（apps/desktop 的 WINDOW_HAS），这个插件不认识它们
    for (const name of ["resume", "clear", "mode", "cost", "plugins"]) expect(list.map((c) => c.name)).toContain(name);
    expect(await d.call("session/submit", { session: s, text: "/cost" })).toEqual({ as: "command" });
    await d.next(() => d.items(s).filter((i) => i.kind === "print").length >= 2);
    const printed = d.items(s).filter((i) => i.kind === "print");
    expect(printed[0].text).toEqual({ text: "› /cost", style: "dim" });
    // after：它之前最后一个日志事件，外壳按它把命令的输出插在对的位置
    expect(typeof printed[0].after).toBe("number");
    await d.call("session/submit", { session: s, text: "/nope" });
    await d.next(() => d.items(s).some((i) => i.kind === "print" && JSON.stringify(i.text).includes("unknown command /nope")));
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("a closed session resumes; session/items pages its conversation and item/details gives the card too big for the item", async () => {
    const d = await desktop([{ tool: { name: "read_file", input: { path: "notes.txt" } } }, { say: "read" }, { say: "more" }, { say: "again" }]);
    // 超过 16 KB：对话项里的 code 块省略，完整的经 item/details 取
    const lines = ["line one", "line two", "line three", ...Array.from({ length: 1000 }, (_, i) => `filler line ${i} ${"-".repeat(20)}`)];
    await writeFile(path.join(d.cwd, "notes.txt"), `${lines.join("\n")}\n`);
    const s = await opened(d);
    await d.call("session/submit", { session: s, text: "read notes" });
    await d.turnEnded(s);
    await d.call("session/submit", { session: s, text: "more" });
    await d.turnEnded(s, 2);
    expect(await d.call("session/close", { session: s })).toEqual({});
    expect(await d.call("session/submit", { session: s, text: "x" })).toMatchObject({ error: { code: 1001 } });

    const back = await d.call("session/open", { resume: s });
    expect(back).toMatchObject({ session: s, messages: 6 });
    // 读进来的文件超过假模型的上下文（1000 token），jade/compact 在第二轮清掉了旧的工具输出
    const last = await d.call("session/items", { session: s, limit: 4 });
    expect(last.items.map((i: { kind: string }) => i.kind)).toEqual(["user", "event", "assistant", "turn"]);
    expect(last.more).toBe(true);
    const older = await d.call("session/items", { session: s, before: last.items[0].seq, limit: 100 });
    expect(older.more).toBe(false);
    const tool = older.items.find((i: { kind: string }) => i.kind === "tool");
    expect(tool).toMatchObject({ name: "read_file", state: "done", more: true, card: [{ type: "code", path: "notes.txt", omitted: true }] });
    const { card } = await d.call("item/details", { session: s, id: tool.id });
    expect(card).toEqual([{ type: "code", path: "notes.txt", text: lines.join("\n"), startLine: 1 }]);
    expect(await d.call("item/details", { session: s, id: "nothing" })).toMatchObject({ error: { code: 1003 } });

    // 恢复的会话照样能接着说
    await d.call("session/submit", { session: s, text: "go on" });
    await d.next(() => d.items(s).some((i) => i.kind === "assistant" && i.text === "again <go on>"));
    // 上面翻页时从日志算出的对话项，新的一轮的事件到了接着算：新的一轮在页里
    await d.turnEnded(s, 3);
    const now = await d.call("session/items", { session: s, limit: 2 });
    expect(now.items.map((i: { kind: string; text?: string }) => [i.kind, i.text])).toEqual([
      ["assistant", "again <go on>"],
      ["turn", undefined],
    ]);
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("the turn item carries the files the turn changed and turn/diff gives their patch, also after resuming; untracked commands are noted", async () => {
    const d = await desktop([
      { tool: { name: "write_file", input: { path: "a.txt", content: "one\ntwo\n" } } },
      { say: "written" },
      { tool: { name: "bash", input: { command: "echo hi" } } },
      { say: "ran" },
    ]);
    const s = await opened(d);
    await d.call("session/submit", { session: s, text: "write it" });
    const ask = await d.next((m) => m.method === "ui/select");
    d.write({ id: ask.id, result: { value: "once" } });
    await d.next(() => d.items(s).some((i) => i.kind === "turn" && i.changes));
    const turn = d.items(s).find((i) => i.kind === "turn");
    const a = { path: "a.txt", status: "added", added: 2, removed: 0 };
    expect(turn).toMatchObject({ reason: "end", changes: [a] });
    expect(turn.untracked).toBeUndefined();
    expect(await d.call("turn/diff", { session: s, turn: turn.id })).toEqual({ files: [{ ...a, patch: "@@ -0,0 +1,2 @@\n+one\n+two" }] });
    expect(await d.call("turn/diff", { session: s, turn: turn.id, path: "b.txt" })).toMatchObject({ error: { code: 1005 } });
    expect(await d.call("turn/diff", { session: s, turn: "t9999" })).toMatchObject({ error: { code: 1005 } });
    // 不在 git 仓库里：命令改了什么算不出来，turn 项注明（echo 不用审批）
    await d.call("session/submit", { session: s, text: "run it" });
    await d.next(() => d.items(s).some((i) => i.kind === "turn" && i.untracked));
    expect(d.items(s).filter((i) => i.kind === "turn")[1].changes).toBeUndefined();

    await d.call("session/close", { session: s });
    await d.call("session/open", { resume: s });
    const page = await d.call("session/items", { session: s, limit: 100 });
    const turns = page.items.filter((i: { kind: string }) => i.kind === "turn");
    expect(turns).toMatchObject([{ id: turn.id, changes: [a] }, { untracked: true }]);
    expect(await d.call("turn/diff", { session: s, turn: turn.id, path: "a.txt" })).toEqual({ files: [{ ...a, patch: "@@ -0,0 +1,2 @@\n+one\n+two" }] });
    // 从日志重新算的写文件卡片没有执行前的内容：diff 从 undo@1 的 written 补上，和跑的时候的一样；命令的不补
    const tools = page.items.filter((i: { kind: string }) => i.kind === "tool");
    const live = d.items(s).find((i) => i.kind === "tool" && i.name === "write_file");
    expect(tools.find((i: { name: string }) => i.name === "write_file").card).toEqual(live.card);
    expect(live.card).toContainEqual({ type: "diff", path: "a.txt", added: 2, removed: 0, patch: "@@ -0,0 +1,2 @@\n+one\n+two" });
    expect(tools.find((i: { name: string }) => i.name === "bash").card?.some((b: { type: string }) => b.type === "diff")).toBeFalsy();
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("an image in a tool result is a thumbnail on the item; item/details gives the original", async () => {
    const d = await desktop([{ tool: { name: "read_file", input: { path: "shot.png" } } }, { say: "seen" }]);
    const png = new PNG({ width: 600, height: 400 });
    png.data.fill(200);
    const original = PNG.sync.write(png);
    await writeFile(path.join(d.cwd, "shot.png"), original);
    const s = await opened(d);
    await d.call("session/submit", { session: s, text: "look" });
    await d.turnEnded(s);
    const tool = d.items(s).find((i) => i.kind === "tool");
    expect(tool).toMatchObject({ name: "read_file", state: "done", more: true, card: [{ type: "image", width: 600, height: 400 }] });
    const thumb = PNG.sync.read(Buffer.from(tool.card[0].ref.split(",")[1], "base64"));
    expect([thumb.width, thumb.height]).toEqual([256, 171]);
    const { card } = await d.call("item/details", { session: s, id: tool.id });
    expect(card).toEqual([{ type: "image", ref: `data:image/png;base64,${original.toString("base64")}` }]);
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("workspaces/list gives the session index grouped by directory", async () => {
    const d = await desktop([{ say: "hello" }]);
    const s = await opened(d);
    await d.call("session/submit", { session: s, text: "hi" });
    await d.turnEnded(s);
    const { workspaces } = await d.call("workspaces/list", { limit: 5 });
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]).toMatchObject({ cwd: d.cwd, more: false, sessions: [{ id: s, title: "hi" }] });
    // 一个目录点过"更多"：按它自己的数目
    const second = await opened(d);
    await d.call("session/submit", { session: second, text: "again" });
    await d.turnEnded(second);
    expect((await d.call("workspaces/list", { limit: 1 })).workspaces[0]).toMatchObject({ more: true, sessions: [{}] });
    expect((await d.call("workspaces/list", { limit: 1, limits: { [d.cwd]: 5 } })).workspaces[0]).toMatchObject({ more: false, sessions: [{}, {}] });
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("the permission mode and the model can be read and changed via plugin/call; changes arrive as plugin/event", async () => {
    const d = await desktop([]);
    const info = await d.call("initialize", { protocol: 2, client: { name: "test", version: "0" } });
    expect(info).toMatchObject({ services: { pluginEvents: true }, providers: { "modes@1": "jade/modes", "models@1": "test/fake-model" } });
    // 协议不再知道权限模式：界面的模式菜单是 jade/modes 的浏览器一半
    expect(info.mode).toBeUndefined();
    expect(info.services.modes).toBeUndefined();
    // 旧的 mode/*、model/* 已从协议删掉
    expect(await d.call("mode/list")).toMatchObject({ error: { code: -32601 } });
    expect(await d.call("mode/set", { mode: "auto" })).toMatchObject({ error: { code: -32601 } });
    expect(await d.call("model/options")).toMatchObject({ error: { code: -32601 } });
    expect(await d.call("model/services")).toMatchObject({ error: { code: -32601 } });

    const callModes = (method: string, args: unknown[] = []) => d.call("plugin/call", { plugin: "jade/modes", service: "modes@1", method, args });
    const callModels = (method: string, args: unknown[] = []) => d.call("plugin/call", { plugin: info.providers["models@1"], service: "models@1", method, args });
    const { modes, current } = (await callModes("state")).result;
    expect(current).toBe("ask");
    expect(modes.map((m: { name: string }) => m.name)).toContain("auto");
    // 浏览器一半订阅自己服务的事件（exposes 里有 subscribe）；重复订阅只订一次
    expect(await d.call("plugin/subscribe", { plugin: "jade/modes", service: "modes@1" })).toEqual({});
    expect(await d.call("plugin/subscribe", { plugin: "jade/modes", service: "modes@1" })).toEqual({});
    expect(await callModes("set", ["auto"])).toEqual({});
    expect((await d.next((m) => m.method === "plugin/event")).params).toEqual({ plugin: "jade/modes", service: "modes@1", data: "auto" });
    // 不是自己提供的服务、没在 exposes 里的不给订
    expect(await d.call("plugin/subscribe", { plugin: "jade/modes", service: "models@1" })).toMatchObject({ error: { code: -32601 } });
    expect(await d.call("plugin/subscribe", { plugin: "jade/desktop", service: "ui@1" })).toMatchObject({ error: { code: -32601 } });
    // 退订之后不再收到
    expect(await d.call("plugin/unsubscribe", { plugin: "jade/modes", service: "modes@1" })).toEqual({});
    expect(await callModes("set", ["ask"])).toEqual({});
    expect(d.notes("plugin/event")).toHaveLength(1);
    expect(await callModes("set", ["nope"])).toMatchObject({ error: { code: 1007 } });
    expect((await callModels("options")).result).toEqual({ current: "s1", saved: [], groups: [{ name: "g", models: [{ name: "s1", current: true }, { name: "s2" }] }] });
    // 每个会话用自己的模型，换一个会话的不影响另一个；模型只经 models@1 问（协议里没有 model 通知，session/open 也不带）
    const one = (await d.call("session/open")) as { session: string };
    const two = (await d.call("session/open")) as { session: string };
    expect(one).not.toHaveProperty("model");
    expect(await callModels("choose", ["g", "s2", one.session])).toEqual({});
    expect(d.notes("model")).toEqual([]);
    expect((await callModels("options", [one.session])).result).toMatchObject({ current: "s2", groups: [{ models: [{ name: "s1" }, { name: "s2", current: true }] }] });
    expect((await callModels("options", [two.session])).result).toMatchObject({ current: "s1" });
    expect(await callModels("choose", ["g", "s2", "nope"])).toMatchObject({ error: { code: 1007 } });
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("images are sent with a message and shown as thumbnails on the user's item; not with a command", async () => {
    const d = await desktop([{ say: "nice" }]);
    const s = await opened(d);
    const png = new PNG({ width: 4, height: 4 });
    png.data.fill(255);
    const data = PNG.sync.write(png).toString("base64");
    expect(await d.call("session/submit", { session: s, text: "see", images: [{ data, mediaType: "image/png" }] })).toEqual({ as: "sent" });
    await d.turnEnded(s);
    const user = d.items(s).find((i) => i.kind === "user");
    expect(user).toMatchObject({ text: "see", more: true, card: [{ type: "image", ref: `data:image/png;base64,${data}`, width: 4, height: 4 }] });
    expect(await d.call("session/submit", { session: s, text: "/cost", images: [{ data, mediaType: "image/png" }] })).toMatchObject({ error: { code: 1004 } });
    expect(await d.call("session/submit", { session: s, text: "x", images: [{ data, mediaType: "text/plain" }] })).toMatchObject({ error: { code: -32602 } });
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("a sub-agent's call carries its session; session/watch follows it while it runs and reads it from the log once it ended", async () => {
    const d = await desktop([{ tool: { name: "task", input: { description: "look around", prompt: "[child] look" } } }, { say: "done" }], [{ say: "found", delay: 800 }]);
    const s = await opened(d);
    await d.call("session/submit", { session: s, text: "delegate" });
    // 子 Agent 还在跑：工具项已经带上 child
    const running = await d.next(() => d.items(s).some((i) => i.kind === "tool" && i.child && i.state === "running"));
    expect(running).toBeDefined();
    const child = d.items(s).find((i) => i.kind === "tool").child as string;
    // 子会话可能刚开、日志还是空的：第一页里没有的，经通知带着子会话的 id 发过来
    const first = await d.call("session/watch", { session: child });
    const seen = () => [...first.items, ...d.items(child)];
    await d.next(() => seen().some((i) => i.kind === "assistant" && i.text.startsWith("found")));
    expect(seen().filter((i) => i.kind === "user").map((i) => i.text)).toEqual([expect.stringContaining("[child] look")]);
    await d.turnEnded(s);
    expect(d.items(s).find((i) => i.kind === "tool")).toMatchObject({ state: "done", child });
    const page = await d.call("session/items", { session: child, limit: 10 });
    expect(page.items.map((i: { kind: string }) => i.kind)).toEqual(["user", "system", "assistant", "turn"]);
    expect(await d.call("session/unwatch", { session: child })).toEqual({});
    expect(await d.call("session/items", { session: child, limit: 10 })).toMatchObject({ error: { code: 1001 } });
    // 结束了的：从日志读
    const again = await d.call("session/watch", { session: child });
    expect(again.items.map((i: { kind: string }) => i.kind)).toEqual(["user", "system", "assistant", "turn"]);
    expect(await d.call("session/watch", { session: "no-such-session" })).toMatchObject({ error: { code: 1001 } });
    expect(await d.call("session/watch", { session: s })).toMatchObject({ error: { code: -32602 } });
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("a watched sub-agent's images are thumbnails both on the page read from its log and on items that come later", async () => {
    const d = await desktop(
      [{ tool: { name: "task", input: { description: "look", prompt: "[child] look" } } }, { say: "done" }],
      [{ tool: { name: "read_file", input: { path: "a.png" } } }, { tool: { name: "read_file", input: { path: "b.png" } }, delay: 1500 }, { say: "found" }],
    );
    for (const [name, width] of [["a.png", 300], ["b.png", 500]] as const) {
      const png = new PNG({ width, height: 100 });
      png.data.fill(120);
      await writeFile(path.join(d.cwd, name), PNG.sync.write(png));
    }
    const s = await opened(d);
    await d.call("session/submit", { session: s, text: "delegate" });
    await d.next(() => d.items(s).some((i) => i.kind === "tool" && i.child));
    const child = d.items(s).find((i) => i.kind === "tool").child as string;
    // a.png 已经读了、b.png 还在等：a 在从日志读的那一页里，b 经通知来
    await new Promise((r) => setTimeout(r, 700));
    const first = await d.call("session/watch", { session: child });
    expect(first.items.find((i: { kind: string }) => i.kind === "tool")).toMatchObject({ state: "done", card: [{ type: "image", width: 300, ref: expect.stringMatching(/^data:image\/png;base64,/) }] });
    const b = () => d.items(child).find((i) => i.kind === "tool" && i.state === "done" && i.card?.[0]?.width === 500);
    await d.next(() => !!b());
    expect(b().card[0].ref).toMatch(/^data:image\/png;base64,/);
    await d.turnEnded(s);
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("a watched sub-agent's write after the watch carries the diff from the file as it was before", async () => {
    // 能写文件的子 Agent：它的写文件照常问人
    const d = await desktop(
      [{ tool: { name: "task", input: { description: "edit", prompt: "[child] edit" } } }, { say: "done" }],
      [{ tool: { name: "read_file", input: { path: "a.txt" } } }, { tool: { name: "write_file", input: { path: "a.txt", content: "new\n" } }, delay: 1500 }, { say: "edited" }],
      { "jade/task": { write: true } },
    );
    await writeFile(path.join(d.cwd, "a.txt"), "old\n");
    const s = await opened(d);
    await d.call("session/submit", { session: s, text: "delegate" });
    await d.next(() => d.items(s).some((i) => i.kind === "tool" && i.child));
    const child = d.items(s).find((i) => i.kind === "tool" && i.child).child as string;
    // 写文件（等 1.5 秒才来）在 watch 之后
    await d.call("session/watch", { session: child });
    const ask = await d.next((m) => m.method === "ui/select");
    d.write({ id: ask.id, result: { value: "once" } });
    const done = () => d.items(child).find((i) => i.kind === "tool" && i.name === "write_file" && !["running", "awaiting"].includes(i.state));
    await d.next(() => !!done());
    expect(done()).toMatchObject({ state: "done" });
    expect(done().card).toContainEqual(expect.objectContaining({ type: "diff", path: "a.txt", added: 1, removed: 1 }));
    await d.turnEnded(s);
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("activity counts human messages, finished turns, changed files and cost per day across sessions, not a sub-agent's", async () => {
    const d = await desktop([{ say: "one" }, { say: "two" }], [], { "jade/cost": { prices: { s1: { input: 10, output: 20 } } } });
    // 子 Agent 的会话（session.started 带 parent）和别的种类的输入不算
    const sessions = path.join(d.home, "sessions");
    await mkdir(sessions, { recursive: true });
    const at = "2026-03-04T12:00:00.000Z";
    const line = (type: string, data: unknown, origin: unknown = { by: "runtime" }) => JSON.stringify({ v: 1, id: Math.random().toString(36), seq: 1, at, type, data, origin });
    const text = (by: string) => ({ kind: "text", text: "hi", origin: { by }, trust: "trusted" });
    await writeFile(
      path.join(sessions, "old.jsonl"),
      [
        line("session.started", { plugins: [] }),
        line("input.received", { kind: "message", content: [text("user")] }),
        line("input.received", { kind: "approval" }),
        // 一轮进行中说的话（宪法 4.4）：算消息，不开新的一轮
        line("input.received", { kind: "message", content: [text("user")] }),
        line("turn.ended", { reason: "end" }),
        // 插件自己发的说明（自动续写、待办提醒）：不是人说的话，引出的轮次也不算完成轮次
        line("input.received", { kind: "message", content: [text("plugin")] }),
        line("turn.ended", { reason: "end" }),
        line("input.received", { kind: "message", content: [text("user")] }),
        // 旧版 jade/steer 记的话：它的渲染器说这是用户说的，算消息
        line("jade/steer/said", { text: "also check this" }, { by: "plugin", id: "jade/steer" }),
        line("turn.ended", { reason: "aborted" }),
        // 被输出上限截断、jade/continue 接着续写：还是同一个任务，续写完算一个完成的轮次
        line("input.received", { kind: "message", content: [text("user")] }),
        line("turn.ended", { reason: "max_tokens" }),
        line("input.received", { kind: "message", content: [text("plugin")] }),
        line("turn.ended", { reason: "end" }),
        // 同一个半小时里同一个模型的用量合成一份；插件自己的请求按当前模型（s1）算钱
        line("model.responded", { content: [], usage: { inputTokens: 600_000, outputTokens: 0 } }, { by: "model", provider: "p", model: "s1" }),
        line("model.responded", { content: [], usage: { inputTokens: 400_000, outputTokens: 0 } }, { by: "model", provider: "p", model: "s1" }),
        line("jade/compact/compacted", { usage: { inputTokens: 500_000, outputTokens: 0 } }, { by: "plugin", id: "jade/compact" }),
        // 截断了、后面没有续写：算中断
        line("input.received", { kind: "message", content: [text("user")] }),
        line("turn.ended", { reason: "max_tokens" }),
      ].join("\n") + "\n",
    );
    await writeFile(path.join(sessions, "child.jsonl"), [line("session.started", { plugins: [], parent: { sessionId: "old" } }), line("input.received", { kind: "message", content: [text("user")] }), line("model.responded", { content: [], usage: { inputTokens: 9_000, outputTokens: 1_000 } }, { by: "model", provider: "p", model: "s1" }), line("turn.ended", { reason: "end" })].join("\n") + "\n");
    const s = await opened(d);
    const day = (iso: string) => {
      const t = new Date(iso);
      return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
    };
    const old = day(at);
    const result = await d.call("activity");
    expect(result.messages).toEqual({ [old]: 6 });
    expect(result.turns).toEqual({ [old]: 2 });
    expect(result.interrupted).toEqual({ [old]: 2 });
    expect(result.tokens).toEqual({ [old]: 1_500_000 });
    expect(result.costs).toEqual({ USD: { [old]: 15 } });
    // 新的会话：两轮，各一条消息
    await d.call("session/submit", { session: s, text: "hi" });
    await d.turnEnded(s);
    await d.call("session/submit", { session: s, text: "again" });
    await d.turnEnded(s, 2);
    const today = day(new Date().toISOString());
    const again = await d.call("activity");
    expect(again.messages).toEqual({ [old]: 6, [today]: 2 });
    expect(again.turns).toEqual({ [old]: 2, [today]: 2 });
    // 结果按文件记在缓存里；用量按（半小时, 模型）合计，不是一条请求一条
    const cached = JSON.parse(await readFile(path.join(d.home, "cache", "desktop-activity.json"), "utf8"));
    expect(cached.logs["old.jsonl"].usage).toHaveLength(2);
    expect(cached.logs["child.jsonl"].usage).toEqual([]);
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("settings@1 via plugin/call gives every plugin's state and changes registered settings; old plugins/* methods are removed", async () => {
    const d = await desktop([]);
    const info = await d.call("initialize", { protocol: 2, client: { name: "test", version: "0" } });
    expect(info.services).toMatchObject({ activity: true, plugins: true });
    // 旧的 plugins/* 已从协议删掉
    expect(await d.call("plugins/list")).toMatchObject({ error: { code: -32601 } });
    expect(await d.call("plugins/set", { plugin: "jade/suggest", key: "enabled", value: true })).toMatchObject({ error: { code: -32601 } });

    const callSettings = (method: string, args: unknown[] = []) => d.call("plugin/call", { plugin: "jade/settings", service: "settings@1", method, args });
    const list = async () => (await callSettings("plugins")).result as { id?: string; state: string; settings?: { title: string; fields: { key?: string; value?: unknown }[] } }[];
    const suggest = (await list()).find((p) => p.id === "jade/suggest")!;
    expect(suggest.state).toBe("active");
    expect(suggest.settings).toMatchObject({ title: "Prompt suggestions", fields: [{ kind: "toggle", key: "enabled", value: false }, { kind: "choice", key: "model", value: "" }] });
    expect((await list()).find((p) => p.id === "jade/web")?.settings?.title).toBe("Web search");
    // 没有设置的插件也列出来，只是没有 settings
    expect((await list()).find((p) => p.id === "jade/commands")).toMatchObject({ state: "active" });
    expect((await list()).find((p) => p.id === "jade/commands")?.settings).toBeUndefined();

    const set = (await callSettings("set", ["jade/suggest", "enabled", true])).result;
    expect(set.message).toContain("suggestions are on");
    expect(set.fields[0]).toMatchObject({ key: "enabled", value: true });
    // 和 /suggest 存在同一个文件
    expect(JSON.parse(await readFile(path.join(d.home, "state", "suggest.json"), "utf8"))).toMatchObject({ enabled: true });
    // 插件拒绝的值：1007 带原因，什么都不改
    expect(await callSettings("set", ["jade/suggest", "enabled", "yes"])).toMatchObject({ error: { code: 1007, message: "unknown setting enabled" } });
    expect(JSON.parse(await readFile(path.join(d.home, "state", "suggest.json"), "utf8"))).toMatchObject({ enabled: true });
    expect(await callSettings("set", ["test/fake-model", "x", true])).toMatchObject({ error: { code: -32601 } });
    // 搜索服务的密钥：不给出，只说存着；写进 .env
    expect((await callSettings("set", ["jade/web", "tavily", "tvly-123"])).result).toMatchObject({ message: "Web search is on with Tavily." });
    const web = (await list()).find((p) => p.id === "jade/web")!.settings!.fields.find((f) => f.key === "tavily");
    expect(web).toMatchObject({ kind: "text", value: "", secret: true, saved: true });
    expect(await readFile(path.join(d.home, ".env"), "utf8")).toContain("TAVILY_API_KEY=tvly-123");
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("plugin/call invokes a plugin's own service through the membrane (schedule@1), and refuses other plugins' or core services", async () => {
    const d = await desktop([]);
    const info = await d.call("initialize", { protocol: 2, client: { name: "test", version: "0" } });
    expect(info.services.pluginCall).toBe(true);
    expect(info.services.schedule).toBeUndefined();
    // 旧的 schedule/* 已从协议删掉
    expect(await d.call("schedule/list")).toMatchObject({ error: { code: -32601 } });

    const callSched = (method: string, args: unknown[] = []) => d.call("plugin/call", { plugin: "jade/schedule", service: "schedule@1", method, args });
    expect(await callSched("list")).toEqual({ result: [] });

    const { result: task } = await callSched("create", [{ prompt: "summarize the commits", cron: "0 9 * * 1-5", cwd: d.cwd, title: "Commits" }]);
    expect(task).toMatchObject({ title: "Commits", prompt: "summarize the commits", cron: "0 9 * * 1-5", recurring: true, cwd: d.cwd, status: "active" });
    expect(Date.parse(task.next)).toBeGreaterThan(Date.now());
    // 不给出投递的去向
    expect(task.target).toBeUndefined();
    // 和 /schedule 是同一份
    const stored = JSON.parse(await readFile(path.join(d.home, "state", "schedules.json"), "utf8"));
    expect(stored.tasks.map((t: { id: string }) => t.id)).toEqual([task.id]);

    expect((await callSched("edit", [task.id, "pause"])).result).toMatchObject({ status: "paused" });
    expect((await callSched("edit", [task.id, "pause"])).result.next).toBeUndefined();
    const edited = (await callSched("edit", [task.id, "update", { cron: "30 8 * * *", recurring: false }])).result;
    expect(edited).toMatchObject({ cron: "30 8 * * *", recurring: false, status: "paused" });
    expect((await callSched("edit", [task.id, "resume"])).result.status).toBe("active");
    expect((await callSched("message", [task.id])).result).toBe(`[Scheduled task "Commits" (${task.id})]\nsummarize the commits`);

    const { result: next } = await callSched("preview", ["0 9 * * *", 2]);
    expect(next).toHaveLength(2);
    expect(new Date(next[0]).getHours()).toBe(9);
    // 插件服务抛错：1007 带干净原因
    expect(await callSched("preview", ["0 25 * * *"])).toMatchObject({ error: { code: 1007, message: expect.stringContaining("hour") } });
    expect(await callSched("create", [{ prompt: "x", cron: "0 9 30 2 *", cwd: d.cwd }])).toMatchObject({ error: { code: 1007, message: expect.stringContaining("never fires") } });
    expect(await callSched("edit", ["nope", "pause"])).toMatchObject({ error: { code: 1007 } });
    expect(await callSched("edit", [task.id, "explode"])).toMatchObject({ error: { code: 1007 } });

    // 安全边界：不能冒充调用别的插件的服务、核心服务或原型方法
    expect(await d.call("plugin/call", { plugin: "jade/models", service: "schedule@1", method: "list" })).toMatchObject({ error: { code: -32601 } });
    expect(await d.call("plugin/call", { plugin: "jade", service: "jade@1", method: "plugins" })).toMatchObject({ error: { code: -32601 } });
    expect(await d.call("plugin/call", { plugin: "jade", service: "trust@1", method: "has", args: ["x"] })).toMatchObject({ error: { code: -32601 } });
    expect(await callSched("toString")).toMatchObject({ error: { code: -32601 } });
    expect(await callSched("__proto__")).toMatchObject({ error: { code: -32601 } });
    expect(await d.call("plugin/call", { plugin: "jade/schedule", service: "schedule@1", method: "list", args: "nope" })).toMatchObject({ error: { code: -32602 } });

    expect(await callSched("edit", [task.id, "delete"])).toEqual({});
    expect(await callSched("list")).toEqual({ result: [] });
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("/clear replaces the tab's session and says so with session/replaced", async () => {
    const d = await desktop([{ say: "one" }, { say: "two" }]);
    const s = await opened(d);
    await d.call("session/submit", { session: s, text: "hi" });
    await d.turnEnded(s);
    await d.call("session/submit", { session: s, text: "/clear" });
    const replaced = await d.next((m) => m.method === "session/replaced");
    const fresh = (replaced.params!.next as { session: string }).session;
    expect(replaced.params!.session).toBe(s);
    expect(fresh).not.toBe(s);
    expect(await d.call("session/submit", { session: s, text: "x" })).toMatchObject({ error: { code: 1001 } });
    await d.call("session/submit", { session: fresh, text: "new start" });
    await d.turnEnded(fresh);
    expect(d.items(fresh).find((i) => i.kind === "assistant")).toMatchObject({ text: "one <new start>" });
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);

  test("a tab closed while /clear is opening its new session does not come back with that session", async () => {
    const d = await desktop([]);
    const s = await opened(d);
    // /clear 和 session/close 一起到：close 在 /clear 开新会话的中途
    const clearing = d.call("session/submit", { session: s, text: "/clear" });
    const closing = d.call("session/close", { session: s });
    await Promise.all([clearing, closing]);
    await new Promise((r) => setTimeout(r, 500));
    for (const m of d.notes("session/replaced")) {
      const fresh = (m.params!.next as { session: string }).session;
      expect(await d.call("session/items", { session: fresh })).toMatchObject({ error: { code: 1001 } });
    }
    expect(d.notes("session/replaced")).toEqual([]);
    d.end();
    expect(await d.exited).toBe(0);
  }, 60_000);
});

// 插件之间只经服务、按 plugin.json 的 requires / optional 相连：关掉任何一个内置插件（连同 requires 它的），
// 窗口照样能握手、开会话、跑完一轮，jade 不报错。--desktop 自己要的三个（desktop、commands、renderers）除外；
// jade/models 已被假模型替换掉
describe("jade --desktop with one bundled plugin disabled", () => {
  const KEEP = new Set(["jade/desktop", "jade/commands", "jade/renderers", "jade/models"]);
  const bundled = async () => {
    const root = path.resolve(import.meta.dir, "../plugins");
    const ids: string[] = [];
    for (const name of (await import("node:fs/promises").then((f) => f.readdir(root))).sort()) {
      const file = path.join(root, name, "plugin.json");
      if (existsSync(file)) ids.push((JSON.parse(await readFile(file, "utf8")) as { id: string }).id);
    }
    return ids.filter((id) => !KEEP.has(id));
  };

  test("every other bundled plugin can be disabled", async () => {
    const ids = await bundled();
    expect(ids.length).toBeGreaterThan(30);
    const failures: string[] = [];
    const one = async (id: string) => {
      const d = await desktop([{ say: "hi" }], [], undefined, [id]);
      try {
        const info = await d.call("initialize", { protocol: 2, client: { name: "test", version: "0" } });
        if (info?.error) throw new Error(`initialize: ${info.error.message}`);
        // 前端只经 initialize 报告的提供者调用别的插件：关掉的不能还被报告出来
        if (Object.values(info.providers ?? {}).includes(id)) throw new Error(`initialize still reports ${id} as a provider`);
        const opened = await d.call("session/open");
        if (opened?.error) throw new Error(`session/open: ${opened.error.message}`);
        const submitted = await d.call("session/submit", { session: opened.session, text: "hello" });
        if (submitted?.error) throw new Error(`session/submit: ${submitted.error.message}`);
        await d.turnEnded(opened.session);
        const turn = d.items(opened.session).find((i) => i.kind === "turn");
        if (turn?.reason !== undefined && turn.reason !== "end") throw new Error(`turn ended: ${JSON.stringify(turn)}`);
        d.end();
        const code = await d.exited;
        if (code !== 0) throw new Error(`exit code ${code}`);
        const err = d.stderr().split("\n").filter((l) => /error|failed|cannot|TypeError/i.test(l));
        if (err.length) throw new Error(`stderr: ${err.slice(0, 3).join(" / ")}`);
      } catch (e) {
        d.end();
        failures.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    // 每个都要起一次 jade：几个一起跑
    const queue = [...ids];
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) await one(id);
    }));
    expect(failures).toEqual([]);
  }, 300_000);
});
