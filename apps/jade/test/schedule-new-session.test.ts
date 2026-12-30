// 到点的定时任务在后台新开会话来做（modes-and-skills.md 2.1）：真的 jade --desktop，没有会话开着；
// 后一半经 jade --web 的 hub，页面不知道有这个会话，点开时要接得上。

import { afterEach, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DesktopUI } from "../plugins/desktop/ui.ts";
import schedulePlugin, { createTask, editTask, retryDelay } from "../plugins/schedule/index.ts";
import { fieldsOf, PRESETS, requestOf } from "../plugins/schedule/presets.ts";
import { claimDue, ScheduleStore, unclaim } from "../plugins/schedule/store.ts";
import { defaultWhen, toCron } from "../plugins/schedule/when.ts";
import { preview } from "../plugins/schedule/index.ts";
import { cleanup, desktop, opened } from "./desktop-harness.ts";

afterEach(cleanup);

const FAST = { "jade/schedule": { checkSeconds: 0.1 } };
const LONG_AGO = new Date(2020, 0, 1);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(get: () => Promise<T | undefined> | T | undefined, what: string): Promise<T> {
  const end = Date.now() + 15_000;
  for (;;) {
    const v = await get();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(30);
  }
}

test("a due task runs in a new session of its own, also when no session is open", async () => {
  const d = await desktop([{ say: "sunny" }], [], FAST);
  await d.call("initialize", { protocol: 4, client: { name: "test", version: "0" } });
  const store = new ScheduleStore(d.home);
  const t = await createTask(store, { prompt: "the weather", title: "Weather", cron: "0 9 * * *", recurring: false, cwd: d.cwd }, LONG_AGO);
  const session = (await d.next((m) => m.method === "session/started")).params!.session as string;
  await d.turnEnded(session);
  expect(JSON.stringify(d.items(session))).toContain(`sunny <[Scheduled task \\"Weather\\" (${t.id})]`);
  // 对话里看得到是什么任务，侧栏里有它、用任务的名称
  expect(d.items(session).find((i) => i.kind === "event")).toMatchObject({ plugin: "jade/schedule", line: 'Scheduled task "Weather"', more: true });
  await until(async () => JSON.stringify(await d.call("workspaces/list", {})).includes('"title":"Weather"'), "the session to be listed");
  // 忙不忙说得出来，做完了也说：jade --web 靠它决定能不能关掉
  const phases = await until(() => {
    const all = d.notes("session/phase", session).map((m) => m.params!.busy);
    return all.length > 1 && all.at(-1) === undefined ? all : undefined;
  }, "the session to be idle");
  expect(phases[0]).toBe("Working");
  // 别的通知都在 session/started 之后
  const first = d.got.findIndex((m) => m.params?.session === session);
  expect(d.got[first]!.method).toBe("session/started");
  const [after] = await store.list();
  expect(after).toMatchObject({ status: "ended", last: { session } });
  expect(d.notes("session/started")).toHaveLength(1);
  d.end();
  expect(await d.exited).toBe(0);
}, 60_000);

test("the session the user has open is left alone", async () => {
  const d = await desktop([{ say: "one" }], [], FAST);
  const mine = await opened(d);
  await createTask(new ScheduleStore(d.home), { prompt: "apart", cron: "0 9 * * *", recurring: false, cwd: d.cwd }, LONG_AGO);
  const other = (await d.next((m) => m.method === "session/started")).params!.session as string;
  expect(other).not.toBe(mine);
  await d.turnEnded(other);
  expect(d.items(mine).filter((i) => i.kind === "turn")).toHaveLength(0);
  d.end();
  expect(await d.exited).toBe(0);
}, 60_000);

test("a task that stays in one session runs in the one that made it: open next to others, closed, or deleted", async () => {
  const d = await desktop([{ say: "one" }, { say: "two" }, { say: "three" }], [], FAST);
  const maker = await opened(d);
  const other = (await d.call("session/open")).session as string;
  const store = new ScheduleStore(d.home);
  const t = await createTask(store, { prompt: "look again", title: "CI", cron: "0 9 * * *", newSession: false, session: maker, cwd: d.cwd }, LONG_AGO);
  const task = async () => (await store.list())[0]!;
  // 只读一次：分几次读时，中间它可能又被认领了（session 是空的）
  const ran = (at?: string) =>
    until(async () => {
      const { last } = await task();
      return last?.session && last.at !== at ? last : undefined;
    }, "the task to run");
  const due = () => store.update((tasks) => void (tasks[0]!.next = LONG_AGO.toISOString()));
  const idle = (id: string) => until(() => d.notes("session/phase", id).at(-1)?.params!.busy === undefined || undefined, "the session to be idle");

  // 开着：发给它，不发给另一个，也不当成新会话
  let last = await ran();
  expect(last.session).toBe(maker);
  await until(() => JSON.stringify(d.items(maker)).includes("one <") || undefined, "the first reply");
  await idle(maker);
  expect(d.items(other)).toEqual([]);
  expect(d.notes("session/started")).toEqual([]);

  // 关了：在后台恢复，接着原来的对话（回复是第二条）
  await d.call("session/close", { session: maker });
  await due();
  last = await ran(last.at);
  expect(last.session).toBe(maker);
  expect(d.notes("session/started").map((m) => m.params)).toMatchObject([{ session: maker, messages: 2 }]);
  await until(() => JSON.stringify(d.items(maker)).includes("two <") || undefined, "the second reply");
  await idle(maker);

  // 删了：新开一个，记下来，以后用它
  await d.call("session/close", { session: maker });
  expect(await d.call("session/delete", { sessions: [maker] })).toMatchObject({ deleted: [maker] });
  await due();
  last = await ran(last.at);
  expect(last.session).not.toBe(maker);
  expect(last.session).not.toBe(other);
  expect((await task()).session).toBe(last.session);
  const next = last.session;
  await until(() => JSON.stringify(d.items(next)).includes("one <") || undefined, "the reply in the new session");
  await idle(next);
  await due();
  expect((await ran(last.at)).session).toBe(next);
  expect(d.items(other)).toEqual([]);
  expect((await task()).id).toBe(t.id);
  d.end();
  expect(await d.exited).toBe(0);
}, 60_000);

test("a recurring task is not started again while its last run is still going", async () => {
  const d = await desktop([{ say: "slow", delay: 1500 }], [], FAST);
  await d.call("initialize", { protocol: 4, client: { name: "test", version: "0" } });
  const store = new ScheduleStore(d.home);
  const t = await createTask(store, { prompt: "p", cron: "* * * * *", cwd: d.cwd }, LONG_AGO);
  const session = (await d.next((m) => m.method === "session/started")).params!.session as string;
  const due = () => store.update((tasks) => void (tasks.find((x) => x.id === t.id)!.next = LONG_AGO.toISOString()));
  await until(async () => (await store.list())[0]!.last?.session, "the session to be recorded");
  await due();
  await sleep(600);
  expect(d.notes("session/started")).toHaveLength(1);
  await d.turnEnded(session);
  await until(() => d.notes("session/started").length === 2, "the next run");
  d.end();
  expect(await d.exited).toBe(0);
}, 60_000);

test("editing moves a task between new sessions and one session; tasks made before that was recorded get a session of their own", async () => {
  const d = await desktop([]);
  d.end();
  await d.exited;
  const store = new ScheduleStore(d.home);
  const t = await createTask(store, { prompt: "p", cron: "0 9 * * *", session: "s1", cwd: d.cwd }, LONG_AGO);
  expect(t).toMatchObject({ target: { kind: "new" }, session: "s1" });
  expect(await editTask(store, t.id, "update", { newSession: false })).toMatchObject({ target: { kind: "session" }, session: "s1" });
  expect(await editTask(store, t.id, "update", { title: "x" })).toMatchObject({ target: { kind: "session" } });
  expect(await editTask(store, t.id, "update", { newSession: false, session: "s2" })).toMatchObject({ session: "s2" });
  expect(await editTask(store, t.id, "update", { newSession: true })).toMatchObject({ target: { kind: "new" } });

  // 没开成的放回去
  await store.update((tasks) => void (tasks[0]!.next = LONG_AGO.toISOString()));
  const claimed = await claimDue(store, d.cwd, "", new Date());
  expect(claimed).toHaveLength(1);
  await unclaim(store, claimed);
  expect((await store.list())[0]).toMatchObject({ status: "active", next: LONG_AGO.toISOString() });

  // 旧文件里的 cwd
  await store.update((tasks) => {
    delete tasks[0]!.session;
    (tasks[0]!.target as { kind: string }).kind = "cwd";
  });
  const [old] = await store.list();
  expect(old!.target).toEqual({ kind: "session" });
  expect(old!.session).toBeUndefined();
});

test("startSession: not for project plugins, and rejects while no window is connected", async () => {
  const ui = new DesktopUI();
  const input = { kind: "message" as const, content: [] };
  await expect(ui.forCaller({ layer: "user" }).startSession!(input)).rejects.toThrow("not connected");
  ui.starter = async () => "s1";
  expect(await ui.forCaller({ layer: "user" }).startSession!(input)).toBe("s1");
  await expect(ui.forCaller({ layer: "project" }).startSession!(input)).rejects.toThrow("project plugins cannot");
});

test("presets: valid times, the same blanks in both languages, and the request asks about them", () => {
  for (const p of PRESETS) {
    const c = toCron({ ...defaultWhen(), ...p.when });
    expect(preview(c.cron)).toHaveLength(3);
    expect(c.recurring).toBe(true);
    expect({ id: p.id, blanks: fieldsOf(p.zh.prompt).length }).toEqual({ id: p.id, blanks: fieldsOf(p.en.prompt).length });
    for (const t of [p.en, p.zh]) for (const v of [t.title, t.description, t.prompt]) expect(v.trim()).not.toBe("");
  }
  expect(new Set(PRESETS.map((p) => p.id)).size).toBe(PRESETS.length);
  const weather = PRESETS.find((p) => p.id === "weather")!;
  expect(fieldsOf(weather.zh.prompt)).toEqual(["城市"]);
  const zh = requestOf(weather, "zh", "每天 07:30");
  expect(zh).toStartWith("创建一个名为「天气」的定时任务，每天 07:30 运行。创建前先问我{城市}填什么");
  expect(zh).toEndWith(weather.zh.prompt);
  expect(requestOf(PRESETS[0]!, "en", "Weekdays at 09:00")).not.toContain("ask me");
});

test("a session whose log cannot be read is not taken for a deleted one: the task waits and stays with it", async () => {
  const d = await desktop([{ say: "one" }, { say: "two" }], [], FAST);
  const maker = await opened(d);
  await d.call("session/submit", { session: maker, text: "hi" });
  await d.turnEnded(maker);
  await d.call("session/close", { session: maker });
  const log = path.join(d.home, "sessions", `${maker}.jsonl`);
  const good = await readFile(log);
  await writeFile(log, `not json\n${good}`);
  const store = new ScheduleStore(d.home);
  await createTask(store, { prompt: "look again", cron: "0 9 * * *", recurring: false, newSession: false, session: maker, cwd: d.cwd }, LONG_AGO);
  const said = await d.next((m) => m.method === "notify" && JSON.stringify(m.params).includes("could not start"));
  expect(said).toBeDefined();
  expect(d.notes("session/started")).toEqual([]);
  await until(async () => (await store.list())[0]!.status === "active", "the task to be put back");
  expect((await store.list())[0]).toMatchObject({ session: maker });

  // 又读得了了：还是在原来的会话里
  await writeFile(log, good);
  expect((await d.next((m) => m.method === "session/started")).params!.session).toBe(maker);
  await until(() => JSON.stringify(d.items(maker)).includes("two <") || undefined, "the reply");
  d.end();
  expect(await d.exited).toBe(0);
}, 60_000);

test("a task for an open session that waits for the user to approve changed plugins is not lost", async () => {
  const first = await desktop([{ say: "one" }]);
  const maker = await opened(first);
  await first.call("session/submit", { session: maker, text: "hi" });
  await first.turnEnded(maker);
  first.end();
  await first.exited;

  const d = await desktop([{ say: "one" }, { say: "two" }], [], FAST, [], async (home) => {
    await cp(path.join(first.home, "sessions"), path.join(home, "sessions"), { recursive: true, filter: (f) => !f.endsWith(".lock") });
    const dir = path.join(home, "plugins", "extra");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "plugin.json"), JSON.stringify({ id: "test/extra", version: "1.0.0", api: "^2", entry: "index.mjs" }));
    const tool = '{ name: "extra", description: "x", inputSchema: { type: "object" }, effect: "read", concurrency: "safe", idempotent: true, execute: async () => ({ content: "x" }) }';
    await writeFile(path.join(dir, "index.mjs"), `export default { session(ctx) { ctx.kernel.tool(${tool}); } };`);
  });
  await d.call("initialize", { protocol: 4, client: { name: "test", version: "0" } });
  expect(await d.call("session/open", { resume: maker })).toMatchObject({ session: maker, held: { resolution: "ask" } });
  const store = new ScheduleStore(d.home);
  await createTask(store, { prompt: "look again", cron: "0 9 * * *", recurring: false, newSession: false, session: maker, cwd: d.cwd }, LONG_AGO);
  await d.next((m) => m.method === "notify" && JSON.stringify(m.params).includes("need your approval"));
  await until(async () => (await store.list())[0]!.status === "active", "the task to be put back");
  expect(JSON.stringify(d.items(maker))).not.toContain("two <");

  await d.call("session/plugins", { session: maker, approved: true });
  await until(() => JSON.stringify(d.items(maker)).includes("two <") || undefined, "the task to run");
  expect((await store.list())[0]).toMatchObject({ status: "ended", last: { session: maker } });
  d.end();
  expect(await d.exited).toBe(0);
}, 60_000);

/** 只有进程级检查的 jade/schedule：假的前端，start 是 startSession */
async function background(start: (n: number) => Promise<string>, checkSeconds: number) {
  const home = await mkdtemp(path.join(os.tmpdir(), "jade-schedule-bg-"));
  const stop = new AbortController();
  const offs: (() => void)[] = [];
  const notes: string[] = [];
  const started: string[] = [];
  let n = 0;
  const ui = {
    interactive: true,
    notify: (text: string) => void notes.push(text),
    startSession: (input: { content: { text: string }[] }) => {
      started.push(/"([^"]+)"/.exec(input.content[0]!.text)![1]!);
      return start(++n);
    },
  };
  const run = () =>
    schedulePlugin.process!({ home, cwd: home, config: { checkSeconds }, signal: stop.signal, provide: () => {}, service: (s: string) => (s === "ui@1" ? ui : undefined), effect: async (fn: () => () => void) => void offs.push(fn()) } as never);
  return {
    store: new ScheduleStore(home),
    cwd: home,
    notes,
    started,
    run,
    close: async () => {
      stop.abort();
      for (const off of offs) off();
      await sleep(50);
      await rm(home, { recursive: true, force: true });
    },
  };
}

test("one failed write to the task file does not drop the other tasks that came due with it", async () => {
  const b = await background(async (n) => {
    if (n === 2) throw new Error("locked");
    return `s${n}`;
  }, 0.05);
  const { update } = ScheduleStore.prototype;
  try {
    for (const title of ["a", "b", "c"]) await createTask(b.store, { prompt: title, title, cron: "0 9 * * *", recurring: false, cwd: b.cwd }, LONG_AGO);
    // 第 1 次写是认领；第 2 次记下 a 在哪个会话，第 3 次把 b 放回去：都失败
    let writes = 0;
    ScheduleStore.prototype.update = function (this: ScheduleStore, ...args: Parameters<typeof update>) {
      writes++;
      return writes === 2 || writes === 3 ? Promise.reject(new Error("disk")) : update.apply(this, args);
    } as typeof update;
    await b.run();
    await until(() => b.started.length >= 4 || undefined, "every task to start");
    expect(b.started).toEqual(["a", "b", "c", "b"]);
    await until(async () => (await b.store.list()).every((t) => t.status === "ended"), "all to end");
  } finally {
    ScheduleStore.prototype.update = update;
    await b.close();
  }
}, 30_000);

test("a task that cannot start is tried less and less often, and does not hold up the others", async () => {
  expect([1, 2, 3, 4].map((n) => retryDelay(n, 30_000))).toEqual([0, 60_000, 120_000, 240_000]);
  expect(retryDelay(50, 30_000)).toBe(600_000);
  expect(retryDelay(50, 3_600_000)).toBe(3_600_000);

  const b = await background(() => Promise.reject(new Error("locked")), 0.05);
  try {
    await createTask(b.store, { prompt: "a", title: "a", cron: "0 9 * * *", recurring: false, cwd: b.cwd }, LONG_AGO);
    await b.run();
    await sleep(1500);
    // 每 50 ms 看一次：不退避时有近三十次
    expect(b.started.length).toBeGreaterThan(1);
    expect(b.started.length).toBeLessThan(8);
    expect(b.notes).toHaveLength(1);
    expect((await b.store.list())[0]!.status).toBe("active");
  } finally {
    await b.close();
  }
}, 30_000);

test("changing a task that cannot start tries it again at once instead of waiting", async () => {
  let ok = false;
  const b = await background((n) => (ok ? Promise.resolve(`s${n}`) : Promise.reject(new Error("locked"))), 0.05);
  try {
    const t = await createTask(b.store, { prompt: "a", title: "a", cron: "0 9 * * *", recurring: false, cwd: b.cwd }, LONG_AGO);
    await b.run();
    await until(() => b.started.length >= 5 || undefined, "a few failures");
    // 下一次要等 0.8 秒以上
    ok = true;
    const from = Date.now();
    await editTask(b.store, t.id, "update", { prompt: "b" });
    await until(() => b.started.length >= 6 || undefined, "it to start");
    expect(Date.now() - from).toBeLessThan(500);
  } finally {
    await b.close();
  }
}, 30_000);
