// jade/activity 的存档（count.ts）：会话日志删掉之后，数过的数字还在。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LogEvent } from "uncarved";
import { activity, archiveActivity, forgetActivity, localDay } from "../plugins/activity/count.ts";

const at = "2026-03-04T12:00:00.000Z";
const day = localDay(new Date(at));
const ev = (seq: number, type: string, data: unknown, origin: unknown = { by: "runtime" }) => ({ v: 1, id: `e${seq}`, seq, at, type, data, origin }) as unknown as LogEvent;
/** 从 seq 开始的一轮：人说一句，模型回一句（10 个 token） */
const turn = (seq: number, reason = "end") => [
  ev(seq, "input.received", { kind: "message", content: [{ origin: { by: "user" } }] }),
  ev(seq + 1, "model.responded", { usage: { inputTokens: 7, outputTokens: 3 } }, { by: "model", model: "m" }),
  ev(seq + 2, "turn.ended", { reason }),
];

let home: string;
let logs: Record<string, LogEvent[]>;
const source = {
  logs: async () => Object.entries(logs).map(([session, l]) => ({ session, version: String(l.length) })),
  history: async (session: string, from = 1) => (logs[session] ?? []).filter((e) => e.seq >= from),
};
const summary = () => activity(source, home);
const file = () => path.join(home, "state", "activity-archive.jsonl");

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "jade-activity-"));
  logs = { a: [ev(1, "session.started", {}), ...turn(2)], b: [ev(1, "session.started", {}), ...turn(2, "max_tokens")] };
  forgetActivity();
});
afterEach(() => rm(home, { recursive: true, force: true }));

describe("the activity archive", () => {
  test("a session that was counted and then deleted still counts, also after a restart and without the cache", async () => {
    const before = await summary();
    expect(before).toMatchObject({ messages: { [day]: 2 }, turns: { [day]: 1 }, interrupted: { [day]: 1 }, tokens: { [day]: 20 } });
    logs = {};
    expect(await summary()).toEqual(before);
    forgetActivity();
    await rm(path.join(home, "cache"), { recursive: true });
    expect(await summary()).toEqual(before);
  });

  test("what was never counted is archived right before the deletion, once, without any message text", async () => {
    await archiveActivity(source, home);
    await archiveActivity(source, home);
    expect((await readFile(file(), "utf8")).split("\n").filter(Boolean)).toHaveLength(2);
    // 还在的会话不重复算
    expect((await summary()).messages).toEqual({ [day]: 2 });
    forgetActivity();
    await rm(path.join(home, "cache"), { recursive: true });
    logs = {};
    expect((await summary()).tokens).toEqual({ [day]: 20 });
  });

  test("a session used again after it was archived counts once, with its latest numbers", async () => {
    await archiveActivity(source, home);
    logs.a!.push(...turn(5));
    expect((await summary()).messages).toEqual({ [day]: 3 });
    await archiveActivity(source, home);
    logs = {};
    expect((await summary()).messages).toEqual({ [day]: 3 });
  });

  test("a broken line is skipped; an unwritable archive keeps the numbers in the cache until it can be written", async () => {
    await writeFile(path.join(home, "state"), "in the way");
    await summary();
    logs = {};
    expect((await summary()).messages).toEqual({ [day]: 2 });
    forgetActivity();
    await rm(path.join(home, "state"));
    expect((await summary()).messages).toEqual({ [day]: 2 });
    await appendFile(file(), '{"v":1,"session":"c","la');
    logs = { d: [ev(1, "session.started", {}), ...turn(2)] };
    await archiveActivity(source, home);
    logs = {};
    expect((await summary()).messages).toEqual({ [day]: 3 });
  });
});
