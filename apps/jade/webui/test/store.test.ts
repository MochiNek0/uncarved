// 外壳的状态：jade 的通知怎么落进去（desktop.md 第 6 节），diff 块的 patch 怎么拆

import { describe, expect, test } from "bun:test";
import { costOn, dayKey, daysOf, heatmap, metricsOf, moneyText, stats } from "../src/activity.ts";
import { parsePatch, splitRows } from "../src/diff.ts";
import { priceDraft, priceFromDraft } from "../../plugins/models/price-draft.ts";
import { pickerPrice as priceShort, pickerPriceSummary, rankModels } from "../../plugins/models/picker.ts";
import { usageParts } from "../../plugins/cost/client.ts";
import { keySpec } from "../src/keys.ts";
import type { Item, Step } from "../src/protocol.ts";
import { ago, duration, tokens } from "../src/format.ts";
import { locale } from "../src/i18n.ts";
import { prefs } from "../src/prefs.ts";
import { apply, emptyApp, emptySession, emptyWorkspace, jobsInSession, keyOf, MAX_ITEMS, MAX_STEPS, putItem, putPage, putSteps, shownWorkspaces } from "../src/store.ts";

const say = (seq: number, text = `a${seq}`): Item => ({ kind: "assistant", id: `a${seq}`, seq, text });
const print = (id: string, after: number): Item => ({ kind: "print", id, after, text: id });

describe("items", () => {
  test("items are kept in log order; a command's print goes after the item it followed, after earlier prints there", () => {
    const s = emptySession("s", "w");
    putItem(s, say(5));
    putItem(s, say(1));
    putItem(s, print("p1", 1));
    putItem(s, print("p2", 1));
    putItem(s, say(3));
    expect(s.items.map((i) => i.id)).toEqual(["a1", "p1", "p2", "a3", "a5"]);
  });

  test("an update replaces the item with the same id where it is", () => {
    const s = emptySession("s", "w");
    putItem(s, say(1));
    putItem(s, say(2));
    putItem(s, { ...say(1), text: "changed" } as Item);
    expect(s.items.map((i) => (i as { text: string }).text)).toEqual(["changed", "a2"]);
  });

  test("past MAX_ITEMS the oldest are dropped and more says there are earlier ones to fetch", () => {
    const s = emptySession("s", "w");
    for (let i = 1; i <= MAX_ITEMS + 3; i++) putItem(s, say(i));
    expect(s.items.length).toBe(MAX_ITEMS);
    expect(s.items[0]!.id).toBe("a4");
    expect(s.more).toBe(true);
  });

  test("past MAX_ITEMS an older page is kept, and items arriving afterwards do not push it out", () => {
    const s = emptySession("s", "w");
    for (let i = 101; i <= 100 + MAX_ITEMS; i++) putItem(s, say(i));
    putPage(s, [say(98), say(99), say(100)], true, true);
    expect(s.items.length).toBe(MAX_ITEMS + 3);
    expect(s.items[0]!.id).toBe("a98");
    putItem(s, say(101 + MAX_ITEMS));
    expect(s.items[0]!.id).toBe("a99");
    expect(s.items.at(-1)!.id).toBe(`a${101 + MAX_ITEMS}`);
  });

  test("a page merges with items that arrived meanwhile; the first page and older pages set more", () => {
    const s = emptySession("s", "w");
    putItem(s, say(9));
    putPage(s, [say(7), say(8)], true, false);
    expect(s.items.map((i) => i.id)).toEqual(["a7", "a8", "a9"]);
    // 不是只有这一页（有通知先到了）：第一页不改 more
    expect(s.more).toBe(false);
    putPage(s, [say(5), say(6)], false, true);
    expect(s.items.map((i) => i.id)).toEqual(["a5", "a6", "a7", "a8", "a9"]);
    expect(s.more).toBe(false);
    const fresh = emptySession("t", "w");
    putPage(fresh, [say(1)], true, false);
    expect(fresh.more).toBe(true);
  });
});

describe("notifications", () => {
  const opened = () => {
    const app = emptyApp();
    app.sessions.s = emptySession("s", "w");
    app.current = "s";
    return app;
  };

  test("a model notification with a session is that session's model; without one it is the folder's default for new sessions", () => {
    const app = opened();
    app.workspaces.w = emptyWorkspace("w", false);
    apply(app, "w", "model", { model: { kind: "k", model: "m1", contextWindow: 1 } });
    apply(app, "w", "model", { session: "s", model: { kind: "k", model: "m2", contextWindow: 2 } });
    expect(app.workspaces.w!.model?.model).toBe("m1");
    expect(app.sessions.s!.model?.model).toBe("m2");
    // 不在这个窗口里的会话：不改默认
    apply(app, "w", "model", { session: "gone", model: { kind: "k", model: "m3", contextWindow: 3 } });
    expect(app.workspaces.w!.model?.model).toBe("m1");
  });

  test("deltas build up the streaming text and are dropped when the reply arrives or on reset", () => {
    const app = opened();
    apply(app, "w", "delta", { session: "s", kind: "text", text: "Hel" });
    apply(app, "w", "delta", { session: "s", kind: "text", text: "lo" });
    expect(app.sessions.s!.delta).toEqual({ kind: "text", text: "Hello" });
    apply(app, "w", "delta", { session: "s", kind: "thinking", text: "hm" });
    expect(app.sessions.s!.delta).toEqual({ kind: "thinking", text: "hm" });
    apply(app, "w", "item/add", { session: "s", item: say(3, "Hello") });
    expect(app.sessions.s!.delta).toBeUndefined();
    apply(app, "w", "delta", { session: "s", kind: "text", text: "x" });
    apply(app, "w", "delta", { session: "s", kind: "reset" });
    expect(app.sessions.s!.delta).toBeUndefined();
  });

  test("a tool's progress line goes when it stops running", () => {
    const app = opened();
    const tool = { kind: "tool", id: "c1", seq: 2, toolUseId: "c1", name: "bash", call: "bash(ls)", state: "running" } as const;
    apply(app, "w", "item/add", { session: "s", item: tool });
    apply(app, "w", "progress", { session: "s", toolUseId: "c1", line: "50%" });
    expect(app.sessions.s!.progress).toEqual({ c1: "50%" });
    apply(app, "w", "item/update", { session: "s", item: { ...tool, state: "done" } });
    expect(app.sessions.s!.progress).toEqual({});
  });

  test("phase, status, panels, attention and the draft land on their session; unknown sessions and methods are ignored", () => {
    const app = opened();
    apply(app, "w", "session/phase", { session: "s", busy: "Working", queued: ["next"] });
    apply(app, "w", "status", { session: "s", plugin: "p", segment: { text: "ok" } });
    apply(app, "w", "panel", { session: "s", plugin: "p", text: "panel" });
    apply(app, "w", "session/attention", { session: "s", waiting: true });
    apply(app, "w", "draft/set", { session: "s", text: "taken back" });
    apply(app, "w", "item/add", { session: "other", item: say(1) });
    apply(app, "w", "something/new", { session: "s" });
    const s = app.sessions.s!;
    expect([s.busy, s.queued, s.status, s.panels, s.attention, s.draft]).toEqual(["Working", ["next"], { p: { text: "ok" } }, { p: "panel" }, true, { text: "taken back", version: 1 }]);
    apply(app, "w", "status", { session: "s", plugin: "p" });
    apply(app, "w", "session/phase", { session: "s", queued: [] });
    expect([s.busy, s.status]).toEqual([undefined, {}]);
  });

  test("how long the running turn has run: from jade's since when it gives one, else from when the window saw busy", () => {
    const app = opened();
    const before = Date.now();
    apply(app, "w", "session/phase", { session: "s", busy: "Working", queued: [] });
    const s = app.sessions.s!;
    expect(s.busySince).toBeGreaterThanOrEqual(before);
    apply(app, "w", "session/phase", { session: "s", busy: "Working", since: 1000, queued: [] });
    expect(s.busySince).toBe(1000);
    // 还在跑、这次没给 since：不从头算
    apply(app, "w", "session/phase", { session: "s", busy: "Working", queued: ["next"] });
    expect(s.busySince).toBe(1000);
    apply(app, "w", "session/phase", { session: "s", queued: [] });
    expect(s.busySince).toBeUndefined();
  });

  test("the usage segments (jade/cost's status slot): what shows, which can collapse, when they warn", () => {
    expect(usageParts({}, "en")).toEqual([]);
    const parts = usageParts({ spent: { input: 1000, output: 200 }, context: 170_000, limit: 200_000, speed: { tps: 42, live: true }, cache: { last: 0.2, avg: 0.6 } }, "en");
    expect(parts.map((p) => p.text)).toEqual(["tokens 1.0K in / 200 out", "ctx 170K/200K (85%)", "~42.0 tok/s", "cache 20% (avg 60%)"]);
    expect(parts.map((p) => p.part)).toEqual(["tokens", undefined, "speed", "cache"]);
    expect(parts.map((p) => p.warn)).toEqual([undefined, true, undefined, true]);
    // 不知道上下文窗口：只写用了多少
    expect(usageParts({ context: 1200 }, "zh")).toEqual([expect.objectContaining({ text: "上下文 1.2K" })]);
  });

  test("a session's notice of any level is one line in its conversation, rewritten in place (a model retry's countdown), coloured by level", () => {
    const app = opened();
    const s = app.sessions.s!;
    apply(app, "w", "notice", { id: "r", session: "s", message: "model request failed; retrying in 2s (retry 1, at most 9)", level: "warning" });
    apply(app, "w", "notice", { id: "r", session: "s", message: "model request failed; retrying in 1s (retry 1, at most 9)", level: "warning" });
    expect(s.items).toEqual([{ kind: "print", id: "note:notice:r", after: 0, text: { text: "model request failed; retrying in 1s (retry 1, at most 9)", style: "warn" } }]);
    expect(app.toasts).toEqual([]);
  });

  test("a session's info notices go into its conversation as a line, not a toast; warnings still pop up", () => {
    const app = opened();
    const s = app.sessions.s!;
    apply(app, "w", "notify", { session: "s", message: "loaded instructions: AGENTS.md", level: "info" });
    putPage(s, [say(1), say(2)], true, false);
    // 窗口自己加的行不影响"还有更早的"
    expect(s.more).toBe(true);
    apply(app, "w", "notice", { id: "n", session: "s", message: "indexing 1/2", level: "info" });
    apply(app, "w", "notice", { id: "n", session: "s", message: "indexing 2/2", level: "info" });
    apply(app, "w", "notify", { session: "s", message: "careful", level: "warning" });
    expect(s.items.map((i) => (i.kind === "print" ? i.text : i.kind))).toEqual(["loaded instructions: AGENTS.md", "assistant", "assistant", "indexing 2/2"]);
    expect(app.toasts.map((t) => t.message)).toEqual(["careful"]);
  });

  test("a notice is rewritten in place by its id; model and mode are the workspace's; jobs are kept per workspace", () => {
    const app = opened();
    app.workspaces.w = emptyWorkspace("C:\\w", true);
    app.workspaces.v = emptyWorkspace("C:\\v", true);
    apply(app, "w", "notice", { id: "n", message: "one", level: "info" });
    apply(app, "w", "notify", { message: "other", level: "warning" });
    apply(app, "w", "notice", { id: "n", message: "two", level: "info" });
    expect(app.toasts.map((t) => t.message)).toEqual(["two", "other"]);
    // 另一个 jade 的 notice 编号也从 1 数：不改写这个工作区的
    apply(app, "v", "notice", { id: "n", message: "three", level: "info" });
    expect(app.toasts.map((t) => t.message)).toEqual(["two", "other", "three"]);
    apply(app, "w", "model", { model: { kind: "k", model: "m" } });
    expect(app.workspaces.w!.model).toEqual({ kind: "k", model: "m" });
    expect(app.workspaces.v!.model).toBeUndefined();
    // 两个 jade 的 job 编号都从 1 开始
    apply(app, "w", "job/add", { job: 1, title: "build" });
    apply(app, "v", "job/add", { job: 1, title: "serve" });
    apply(app, "w", "job/update", { job: 1, done: true });
    expect(app.jobs).toEqual({ "w#1": { job: 1, title: "build", done: true, ws: "w" }, "v#1": { job: 1, title: "serve", ws: "v" } });
    apply(app, "w", "job/remove", { job: 1 });
    expect(Object.keys(app.jobs)).toEqual(["v#1"]);
  });

  test("the job badge only shows the current session's jobs, so a new session starts empty", () => {
    const app = opened();
    app.sessions.t = emptySession("t", "w");
    apply(app, "w", "job/add", { job: 1, session: "s", title: "old session build" });
    apply(app, "w", "job/add", { job: 2, title: "workspace job" });
    expect(jobsInSession(app.jobs, "s").map(([, job]) => job.title)).toEqual(["old session build"]);
    expect(jobsInSession(app.jobs, "t")).toEqual([]);
    expect(jobsInSession(app.jobs, undefined)).toEqual([]);
    apply(app, "w", "job/add", { job: 3, session: "t", title: "new session build" });
    expect(jobsInSession(app.jobs, "t").map(([, job]) => job.title)).toEqual(["new session build"]);
  });

  test("a session that closes takes the sub-agent conversations opened from it and its review along", () => {
    const app = opened();
    app.sessions.c = { ...emptySession("c", "w"), watch: { parent: "s" } };
    app.current = "c";
    app.review = { session: "s", turn: "t1", changes: [], path: "a.txt", files: {} };
    apply(app, "w", "session/closed", { session: "s" });
    expect(app.sessions).toEqual({});
    expect(app.current).toBeUndefined();
    expect(app.review).toBeUndefined();
  });

  test("/clear replaces the tab's session in the same workspace; /exit closes it", () => {
    const app = opened();
    apply(app, "w", "session/replaced", { session: "s", next: { session: "t", messages: 0 } });
    expect(Object.keys(app.sessions)).toEqual(["t"]);
    expect(app.sessions.t!.ws).toBe("w");
    expect(app.current).toBe("t");
    apply(app, "w", "session/closed", { session: "t" });
    expect(app.sessions).toEqual({});
    expect(app.current).toBeUndefined();
  });
});

test("a folder's key ignores case, slashes and a trailing separator on Windows; other paths keep their case", () => {
  expect(keyOf("C:/Users/Me/Proj/")).toBe("c:\\users\\me\\proj");
  expect(keyOf("c:\\users\\me\\proj")).toBe("c:\\users\\me\\proj");
  expect(keyOf("/home/Me/proj/")).toBe("/home/Me/proj");
});

test("a patch is split into rows with old and new line numbers", () => {
  expect(parsePatch("@@ -2,3 +2,3 @@\n a\n-b\n+B\n c\n\\ … 4 more lines")).toEqual([
    { kind: "hunk", text: "@@ -2,3 +2,3 @@" },
    { kind: "ctx", text: "a", old: 2, new: 2 },
    { kind: "del", text: "b", old: 3 },
    { kind: "add", text: "B", new: 3 },
    { kind: "ctx", text: "c", old: 4, new: 4 },
    { kind: "note", text: "… 4 more lines" },
  ]);
  expect(parsePatch("@@ -0,0 +1,2 @@\n+one\n+two").filter((r) => r.kind === "add").map((r) => r.new)).toEqual([1, 2]);
});

test("side by side, removed and added lines pair up, the longer side leaves the other empty, context is on both sides", () => {
  const rows = splitRows(parsePatch("@@ -1,4 +1,3 @@\n a\n-b\n-c\n+B\n d\n+e\n\\ … 1 more line"));
  const show = rows.map((r) => (r.kind === "pair" ? `${r.left?.text ?? "_"}|${r.right?.text ?? "_"}` : r.kind));
  expect(show).toEqual(["hunk", "a|a", "b|B", "c|_", "d|d", "_|e", "note"]);
  expect(rows[2]).toMatchObject({ left: { old: 2 }, right: { new: 2 } });
});

test("keys become keys@1's specs; the keys text editing needs are left alone", () => {
  const k = (key: string, mods: { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean } = {}) =>
    keySpec({ key, ctrlKey: !!mods.ctrl, altKey: !!mods.alt, shiftKey: !!mods.shift, metaKey: !!mods.meta });
  expect([k("g", { ctrl: true }), k("G", { ctrl: true }), k("3", { alt: true }), k("Tab", { shift: true })]).toEqual(["ctrl+g", "ctrl+g", "alt+3", "shift+tab"]);
  expect([k("v", { ctrl: true }), k("z", { ctrl: true }), k("g"), k("g", { ctrl: true, shift: true }), k("g", { meta: true }), k("Enter", { ctrl: true })]).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

test("the sidebar lists added folders first, then folders from the index by recency, and hides a folder with nothing in it", () => {
  const a = emptyApp();
  const at = (t: string) => [{ id: t, cwd: "x", title: t, at: t }];
  a.workspaces = {
    added: emptyWorkspace("added", true),
    old: { ...emptyWorkspace("old", false), sessions: at("2026-01-01") },
    recent: { ...emptyWorkspace("recent", false), sessions: at("2026-02-01") },
    home: emptyWorkspace("home", false),
    open: emptyWorkspace("open", false),
  };
  a.folders = ["added"];
  a.sessions = { s: emptySession("s", "open") };
  expect(shownWorkspaces(a)).toEqual(["added", "recent", "old", "open"]);
  a.selected = "home";
  expect(shownWorkspaces(a)).toContain("home");
});

describe("the trace", () => {
  const step = (id: string, seq: number, extra: Partial<Step> = {}): Step => ({ id, seq, turn: 1, kind: "tool", at: "2026-12-07T10:00:00.000Z", title: id, ...extra });

  test("steps from trace notifications replace the ones with the same id and go in seq order", () => {
    const app = emptyApp();
    app.workspaces.w = emptyWorkspace("C:\w", true);
    app.sessions.s = emptySession("s", "w");
    // 还没看过轨迹：通知不落
    apply(app, "w", "trace", { session: "s", steps: [step("a", 1)] });
    expect(app.sessions.s!.trace).toBeUndefined();
    app.sessions.s!.trace = { steps: [], more: false, details: {} };
    apply(app, "w", "trace", { session: "s", steps: [step("c", 5), step("a", 1, { state: "running" })] });
    apply(app, "w", "trace", { session: "s", steps: [step("b", 3), step("a", 1, { state: "done" })] });
    expect(app.sessions.s!.trace!.steps.map((x) => [x.id, x.state])).toEqual([
      ["a", "done"],
      ["b", undefined],
      ["c", undefined],
    ]);
  });

  test("past MAX_STEPS the oldest steps are dropped and more says the trace is not whole", () => {
    const t = { steps: [] as Step[], more: false, details: {} };
    putSteps(t, Array.from({ length: MAX_STEPS + 2 }, (_, i) => step(`s${i}`, i)));
    expect(t.steps.length).toBe(MAX_STEPS);
    expect(t.steps[0]!.id).toBe("s2");
    expect(t.more).toBe(true);
  });

  test("durations, token counts and how long ago read short", () => {
    expect([duration(320), duration(12_340), duration(100_000), duration(7_200_000)]).toEqual(["320 ms", "12.3 s", "1m 40s", "2h 0m"]);
    expect([tokens(850), tokens(1234), tokens(56_789), tokens(2_500_000)]).toEqual(["850", "1.2K", "57K", "2.5M"]);
    const now = Date.parse("2026-12-07T12:00:00Z");
    expect([ago("2026-12-07T11:59:40Z", now), ago("2026-12-07T11:55:00Z", now), ago("2026-12-07T09:00:00Z", now), ago("2026-12-05T12:00:00Z", now)]).toEqual(["now", "5m", "3h", "2d"]);
  });

  test("the app's own text follows the language setting; English when nothing says otherwise", () => {
    const now = Date.parse("2026-12-07T12:00:00Z");
    const ages = () => [ago("2026-12-07T11:59:40Z", now), ago("2026-12-07T11:55:00Z", now), ago("2026-12-07T09:00:00Z", now), ago("2026-12-05T12:00:00Z", now)];
    expect(locale()).toBe("en");
    try {
      prefs.setLanguage("zh");
      expect(locale()).toBe("zh");
      expect(ages()).toEqual(["刚刚", "5 分钟", "3 小时", "2 天"]);
      expect(pickerPriceSummary({ currency: "CNY", input: 2, output: 8 }, locale())).toBe("输入 ¥2 · 输出 ¥8");
      prefs.setLanguage("en");
      expect(ages()).toEqual(["now", "5m", "3h", "2d"]);
    } finally {
      prefs.setLanguage("system");
    }
  });

  test("the model search puts names starting with the query first, then containing it, then with its letters in order", () => {
    const list = ["deepseek-chat", "gpt-5", "chat-gpt", "claude-haiku"].map((name) => ({ name }));
    expect(rankModels(list, "chat").map((m) => m.name)).toEqual(["chat-gpt", "deepseek-chat"]);
    expect(rankModels(list, "ch").map((m) => m.name)).toEqual(["chat-gpt", "deepseek-chat", "claude-haiku"]);
    expect(rankModels(list, "").length).toBe(4);
  });
});

describe("the activity heatmap", () => {
  // 2026-12-08 是星期二
  const today = new Date(2026, 11, 8, 15);
  test("53 columns of a week each, Sunday first, ending with this week; later days are marked", () => {
    const { weeks } = heatmap({}, today);
    expect(weeks).toHaveLength(53);
    expect(weeks.every((w) => w.length === 7)).toBe(true);
    expect(weeks[0]![0]!.date.getDay()).toBe(0);
    const last = weeks.at(-1)!;
    expect(last[2]!.key).toBe("2026-12-08");
    expect(last[2]!.future).toBe(false);
    expect(last[3]!.future).toBe(true);
  });
  test("four shades by quartiles of the days with messages, so one busy day does not wash out the rest", () => {
    const days: Record<string, number> = { "2026-12-01": 1, "2026-12-02": 2, "2026-12-03": 3, "2026-12-04": 4, "2026-12-05": 200 };
    const cells = new Map(heatmap(days, today).weeks.flat().map((c) => [c.key, c.level]));
    expect([1, 2, 3, 4, 5].map((d) => cells.get(`2026-12-0${d}`))).toEqual([1, 1, 2, 3, 4]);
    expect(cells.get("2026-12-06")).toBe(0);
    // 方块图之外的天不算
    expect(heatmap({ "2020-01-01": 9 }, today).max).toBe(0);
  });
  test("totals, active days, the current streak (today may still be empty) and the longest one", () => {
    const days = { "2026-12-07": 2, "2026-12-06": 1, "2026-12-05": 4, "2026-12-01": 1, "2026-11-30": 1, "2026-11-29": 1, "2026-11-28": 1, "2025-01-01": 50 };
    expect(stats(days, today)).toEqual({ total: 11, active: 7, current: 3, longest: 4, best: { key: "2026-12-05", count: 4 } });
    expect(stats({ ...days, "2026-12-08": 1 }, today).current).toBe(4);
    expect(stats({}, today)).toEqual({ total: 0, active: 0, current: 0, longest: 0, best: undefined });
    expect(dayKey(new Date(2026, 0, 2))).toBe("2026-01-02");
  });
  test("the metrics jade sends fall back to the old message days; the cost metric adds up every currency", () => {
    const legacy = metricsOf({ days: { "2026-12-01": 3 } });
    expect(legacy.messages).toEqual({ "2026-12-01": 3 });
    const fresh = metricsOf({ messages: { "2026-12-01": 3 }, turns: { "2026-12-01": 2 }, interrupted: {}, tokens: { "2026-12-01": 5000 }, costs: { USD: { "2026-12-01": 0.5 }, CNY: { "2026-12-01": 2 } } });
    expect(daysOf(fresh, "turns")).toEqual({ "2026-12-01": 2 });
    expect(daysOf(fresh, "tokens")).toEqual({ "2026-12-01": 5000 });
    // 不同货币不相加：各自按占自己合计的份额
    expect(daysOf(fresh, "cost")).toEqual({ "2026-12-01": 2 });
    const two = metricsOf({ costs: { USD: { "2026-12-01": 1, "2026-12-02": 3 }, CNY: { "2026-12-02": 100 } } });
    expect(daysOf(two, "cost")).toEqual({ "2026-12-01": 0.25, "2026-12-02": 1.75 });
    expect(costOn(fresh, "2026-12-01")).toEqual({ USD: 0.5, CNY: 2 });
    expect(moneyText({ USD: 0.5, CNY: 2, EUR: 0.001 })).toBe("$0.50 + ¥2.00 + 0.0010 EUR");
    // 什么都没有时全是空的
    expect(metricsOf(undefined)).toEqual({ messages: {}, turns: {}, interrupted: {}, tokens: {}, costs: {} });
  });
});

describe("model prices in the Models page", () => {
  test("a draft with nothing filled in is no price; a saved price comes back unchanged", () => {
    expect(priceFromDraft(priceDraft(undefined))).toBeUndefined();
    const price = { currency: "CNY" as const, input: 2, output: 8, cacheRead: 0.5, rules: [{ days: [0, 6], times: [{ from: "00:30", to: "08:30" }], tz: "UTC+8", scale: 0.5 }, { input: 1, since: "2026-12-01" }] };
    expect(priceFromDraft(priceDraft(price))).toEqual(price);
    expect(pickerPriceSummary(price)).toBe("¥2 in · ¥8 out · 2 time-based prices");
    expect(priceShort(price)).toBe("¥2 / ¥8+");
  });
  test("an off-peak rule from the form: times, a time zone, a share of the base price; to midnight with 24:00", () => {
    const d = { ...priceDraft(undefined), input: "0.27", output: "1.1" };
    d.rules = [{ days: [], times: "00:30-08:30, 22:00-24:00", tz: "Asia/Shanghai", mode: "scale", scale: "50", input: "", output: "", cacheRead: "", cacheWrite: "" }];
    expect(priceFromDraft(d)).toEqual({ currency: "USD", input: 0.27, output: 1.1, rules: [{ times: [{ from: "00:30", to: "08:30" }, { from: "22:00" }], tz: "Asia/Shanghai", scale: 0.5 }] });
  });
  test("mistakes are reported, not saved", () => {
    const base = { ...priceDraft(undefined), input: "1", output: "2" };
    expect(() => priceFromDraft({ ...base, output: "" })).toThrow("both the input and the output price");
    expect(() => priceFromDraft({ ...base, input: "-1" })).toThrow("the input price must be a number");
    const rule = { days: [], times: "", tz: "", mode: "scale" as const, scale: "", input: "", output: "", cacheRead: "", cacheWrite: "" };
    expect(() => priceFromDraft({ ...base, rules: [rule] })).toThrow("time-based price 1: write the share");
    expect(() => priceFromDraft({ ...base, rules: [{ ...rule, scale: "50", times: "8:30" }] })).toThrow("HH:MM-HH:MM");
    expect(() => priceFromDraft({ ...base, rules: [{ ...rule, mode: "rates" }] })).toThrow("at least one price");
  });
});
