// jade --desktop 的测试工具：真的启动 jade，像桌面版的外壳那样经 stdin/stdout 说 JSON-RPC，模型换成按脚本回复的用户层插件。
// desktop.test.ts 和 out-of-tree.test.ts 共用。

import { type ChildProcess, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Delta } from "uncarved";

/** 要测的 jade：默认是仓库里的；scripts/out-of-tree.mjs --npm 设 JADE_TEST_BIN 换成从 npm 装的 */
export const BIN = process.env.JADE_TEST_BIN ?? path.resolve(import.meta.dir, "../bin/jade.js");

const tmp: string[] = [];
const running = new Map<ChildProcess, Promise<unknown>>();
/**
 * 结束还在跑的 jade，删掉 desktop() 建的临时目录：测试文件在 afterEach 里调用。
 * 测试中途失败时走不到 end()，那个 jade 还占着工作目录（Windows 上 EBUSY），不结束它，后面的测试会跟着失败。
 */
export async function cleanup() {
  const left = [...running];
  running.clear();
  for (const [child] of left) child.kill("SIGKILL");
  await Promise.all(left.map(([, exited]) => exited));
  for (const d of tmp.splice(0)) await remove(d);
}

/** 进程刚退出时文件可能还占着（Bun 的 rm 不管 maxRetries）：自己重试，最多 2 秒；还不行就留在临时目录里，不算到测试头上 */
async function remove(dir: string) {
  for (let i = 0; ; i++) {
    try {
      return await rm(dir, { recursive: true, force: true });
    } catch (e) {
      if (i >= 20) return console.warn(`left ${dir}: ${e instanceof Error ? e.message : e}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

// 按这个会话里已有的回复数取脚本的下一条：{ say } 回一段话（带上收到的最后一句），{ tool } 调用一个工具
const FAKE_MODEL = `import { readFileSync } from "node:fs";
const script = JSON.parse(readFileSync(new URL("./script.json", import.meta.url), "utf8"));
// 子 Agent（prompt 里有 [child] 的会话）按 child.json 回复
const childScript = JSON.parse(readFileSync(new URL("./child.json", import.meta.url), "utf8"));
const origin = { by: "model", provider: "scripted", model: "s1" };
const provider = {
  id: "scripted",
  async complete(req, options) {
    const n = req.messages.filter((m) => m.role === "assistant").length;
    const first = (req.messages[0]?.content ?? []).map((b) => b.text ?? "").join("");
    const next = (first.includes("[child]") ? childScript : script)[n];
    if (!next) throw new Error("script exhausted");
    await new Promise((r) => setTimeout(r, next.delay ?? 0));
    for (const d of next.deltas ?? []) {
      options?.onDelta?.(d);
      // 比桌面插件攒的 30 ms 长：一段一段地发出去
      await new Promise((r) => setTimeout(r, 60));
    }
    if (next.tool) return { model: "s1", stopReason: "tool_use", content: [...(next.thinking ? [{ kind: "thinking", text: next.thinking, origin, trust: "trusted" }] : []), { kind: "tool_use", id: "call" + n, name: next.tool.name, input: next.tool.input, origin, trust: "trusted" }] };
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

export type Step = { say: string; delay?: number; usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } } | { tool: { name: string; input: unknown }; delay?: number; thinking?: string; /** 回复完整之前先流式输出这些 */ deltas?: Delta[] };
export type Message = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number; message: string } };

/** setup：起 jade 之前对 JADE_HOME 做的事（例如装插件） */
export async function desktop(script: Step[], childScript: Step[] = [], config?: Record<string, unknown>, disabled: string[] = [], setup?: (home: string) => Promise<void>) {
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
    JSON.stringify({ id: "test/fake-model", version: "1.0.0", api: "^2", entry: "index.mjs", provides: ["provider@1", "models@1"], exposes: { "models@1": ["options", "choose", "setEffort", "services", "saveService", "deleteService", "listService"] }, replaces: ["jade/models"] }),
  );
  await writeFile(path.join(dir, "index.mjs"), FAKE_MODEL);
  await writeFile(path.join(dir, "script.json"), JSON.stringify(script));
  await writeFile(path.join(dir, "child.json"), JSON.stringify(childScript));
  await setup?.(home);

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
  running.set(child, exited);
  void exited.then(() => running.delete(child));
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
export async function opened(d: Awaited<ReturnType<typeof desktop>>) {
  await d.call("initialize", { protocol: 4, client: { name: "test", version: "0" } });
  const { session } = await d.call("session/open");
  return session as string;
}
