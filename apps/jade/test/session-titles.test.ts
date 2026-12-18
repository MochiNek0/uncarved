// 会话的名字：jade/sessions 的 /rename、sessions@1.rename；jade/titles 打开时第一轮结束后模型起的名字，用量记进会话按起名的模型算钱。

import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import type { Message } from "uncarved";
import type { UI } from "../src/api.ts";
import type { PluginHost } from "../src/index.ts";
import type { CommandContext, Commands } from "../plugins/commands/types.ts";
import type { SessionIndex } from "../plugins/sessions/types.ts";
import { usagesIn } from "../plugins/cost/usage.ts";
import { cleanName } from "../plugins/sessions/index.ts";
import { frame as titleFrame, SYSTEM as TITLE_SYSTEM, tidy as tidyTitle } from "../plugins/titles/index.ts";
import { cleanup, MODEL, say, scriptedHost, textOf, use } from "./scripted-ui.ts";

afterEach(cleanup);

const index = (host: PluginHost) => host.service<SessionIndex>("sessions@1")!;
const ctxFor = (host: PluginHost): CommandContext => ({ signal: new AbortController().signal, ui: host.service<UI>("ui@1")!, sessions: host.sessions, print: () => {} });
const rename = (host: PluginHost, args: string) => host.service<Commands>("commands@1")!.get("rename")!.command.run(args, ctxFor(host));
const entry = async (host: PluginHost, cwd: string, id: string) => (await index(host).list(cwd)).find((x) => x.id === id);

async function until(ok: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 5));
  expect(await ok()).toBe(true);
}

describe("session names", () => {
  test("/rename names the session without moving it; an empty name goes back to the first message", async () => {
    const { host, cwd, shared, send } = await scriptedHost();
    shared.script.push(say("done"));
    const s = await host.sessions.open();
    const seen: string[] = [];
    index(host).subscribe!((id) => seen.push(id));
    await send(s, "fix the login bug");
    const before = (await entry(host, cwd, s.id))!;
    expect(before).toMatchObject({ title: "fix the login bug" });
    expect(before.titledBy).toBeUndefined();

    expect(await rename(host, "  Login   fix ")).toBe('Named this session "Login fix".');
    expect(await entry(host, cwd, s.id)).toEqual({ ...before, title: "Login fix", titledBy: "user" });
    expect(await rename(host, "")).toBeUndefined(); // 没打字就取消（假前端的 input 回答 undefined）
    await index(host).rename!(s.id, "");
    expect(await entry(host, cwd, s.id)).toEqual(before);
    // 进索引一次，改名两次
    expect(seen).toEqual([s.id, s.id, s.id]);
  });

  test("a model's name (rename with by: model) never replaces the user's, and an empty one is ignored", async () => {
    const { host, cwd, shared, send } = await scriptedHost();
    shared.script.push(say("done"));
    const s = await host.sessions.open();
    await send(s, "first");
    await index(host).rename!(s.id, "", { by: "model" });
    expect((await entry(host, cwd, s.id))?.titledBy).toBeUndefined();
    await index(host).rename!(s.id, "From the model", { by: "model" });
    expect(await entry(host, cwd, s.id)).toMatchObject({ title: "From the model", titledBy: "model" });
    await index(host).rename!(s.id, "Mine");
    await index(host).rename!(s.id, "Model again", { by: "model" });
    expect(await entry(host, cwd, s.id)).toMatchObject({ title: "Mine", titledBy: "user" });
  });

  test("off by default: no extra model request", async () => {
    const { host, cwd, shared, send } = await scriptedHost();
    shared.script.push(say("done"));
    const s = await host.sessions.open();
    await send(s, "fix it");
    await new Promise((r) => setTimeout(r, 50));
    expect(shared.requests).toHaveLength(1);
    expect((await entry(host, cwd, s.id))?.titledBy).toBeUndefined();
  });

  test("with titles on, a model names the session after its first turn, once, and its usage is priced at that model", async () => {
    const { host, cwd, shared, send } = await scriptedHost({ config: { "jade/titles": { enabled: true, model: "small" } } });
    const usage = { inputTokens: 120, outputTokens: 6 };
    shared.script.push(use("t1", "todo_write", { todos: [] }), say("Fixed the redirect."), { ...say('Title: "Fix login redirect."'), model: "small-v2", usage });
    const s = await host.sessions.open();
    await send(s, "the login page keeps redirecting");
    await until(async () => (await entry(host, cwd, s.id))?.titledBy === "model");
    expect((await entry(host, cwd, s.id))?.title).toBe("Fix login redirect");

    const req = shared.requests.at(-1)!;
    expect(req.system.map((x) => x.text)).toEqual([TITLE_SYSTEM]);
    expect(req.tools).toEqual([]);
    expect(textOf(req.messages[0]!.content)).toBe(
      ["The conversation so far, oldest first:", "", "<user>\nthe login page keeps redirecting\n</user>", "", "<assistant>\nFixed the redirect.\n</assistant>", "", "Write the title."].join("\n"),
    );
    expect(shared.modelOptions).toEqual(["small"]);

    // 下一轮不再起名；起名的用量在这一轮结束时记进日志
    shared.script.push(say("ok"));
    await send(s, "thanks");
    await new Promise((r) => setTimeout(r, 30));
    expect(shared.requests).toHaveLength(4);
    const titled = (await s.history()).filter((e) => e.type === "jade/titles/titled");
    expect(titled.map((e) => e.data)).toEqual([{ title: "Fix login redirect", usage, byModel: { "small-v2": usage } }]);
    expect(usagesIn(titled[0]!)).toEqual([{ model: "small-v2", usage }]);
  });

  test("a name the user gave is never replaced by the model", async () => {
    const { host, cwd, shared, send } = await scriptedHost({ config: { "jade/titles": { enabled: true } } });
    const s = await host.sessions.open();
    // 发消息之前就改了名
    await index(host).rename!(s.id, "My name");
    shared.script.push(say("done"));
    await send(s, "do the thing");
    await new Promise((r) => setTimeout(r, 50));
    expect(shared.requests).toHaveLength(1);
    expect(await entry(host, cwd, s.id)).toMatchObject({ title: "My name", titledBy: "user" });
  });

  test("a failed naming request says so and keeps the first message", async () => {
    const { host, cwd, shared, reports, send } = await scriptedHost({ config: { "jade/titles": { enabled: true } } });
    shared.script.push(say("done"), { error: "bad key" });
    const s = await host.sessions.open();
    await send(s, "do the thing");
    const said = () => [...shared.notes, ...reports];
    await until(() => said().some((n) => n.includes("could not name the session") && n.includes("bad key")));
    expect(await entry(host, cwd, s.id)).toMatchObject({ title: "do the thing" });
  });

  test("the settings page turns titles on and picks the model, kept in state/titles.json", async () => {
    const { host, home, shared } = await scriptedHost();
    shared.saved = ["small"];
    const panel = host.service<{ list(): { plugin: string; panel: { fields(): Promise<unknown>; set(k: string, v: unknown): Promise<unknown> } }[] }>("settings@1")!.list().find((x) => x.plugin === "jade/titles")!.panel;
    expect(await panel.fields()).toMatchObject([{ key: "enabled", value: false }, { key: "model", value: "" }]);
    await panel.set("enabled", true);
    await panel.set("model", "small");
    await expect(panel.set("model", "nope")).rejects.toThrow("not a saved model");
    expect(JSON.parse(await Bun.file(path.join(home, "state", "titles.json")).text())).toEqual({ enabled: true, model: "small" });
  });
});

describe("session name helpers", () => {
  test("tidyTitle keeps the first line without labels, quotes or a final period", () => {
    expect(tidyTitle('\n  Title: "Fix the build."\nmore')).toBe("Fix the build");
    expect(tidyTitle("标题：「会话自动命名」。")).toBe("会话自动命名");
    expect(tidyTitle("# **Refactor cost**")).toBe("Refactor cost");
    expect(tidyTitle("  \n ")).toBeUndefined();
    expect(tidyTitle('""')).toBeUndefined();
  });

  test("cleanName makes one short line", () => {
    expect(cleanName(" a \n b ")).toBe("a b");
    expect(cleanName("x".repeat(100))).toBe(`${"x".repeat(79)}…`);
  });

  test("titleFrame takes the start of the conversation: the user's own words and the replies' text", () => {
    const text = (t: string, by: "user" | "plugin" = "user") => ({ kind: "text" as const, text: t, origin: by === "user" ? { by } : { by, id: "p" }, trust: "trusted" as const });
    const messages: Message[] = [
      { role: "user", content: [text("first ask"), text("attached by a plugin", "plugin")] },
      { role: "assistant", content: [{ kind: "text", text: "answer", origin: MODEL, trust: "trusted" }] },
      { role: "user", content: [text("y".repeat(5000))] },
      { role: "assistant", content: [{ kind: "text", text: "z".repeat(5000), origin: MODEL, trust: "trusted" }] },
      // 前面已经用了 3000 多字：这条放不下，后面的也不再放
      { role: "user", content: [text("w".repeat(1000))] },
      { role: "assistant", content: [{ kind: "text", text: "too late", origin: MODEL, trust: "trusted" }] },
    ];
    const frame = titleFrame(messages)!;
    expect(frame).toContain("<user>\nfirst ask\n</user>");
    expect(frame).not.toContain("attached by a plugin");
    expect(frame).toContain(`${"y".repeat(1500)}\n…`);
    expect(frame).not.toContain("www");
    expect(frame).not.toContain("too late");
    expect(titleFrame([{ role: "assistant", content: [{ kind: "text", text: "hi", origin: MODEL, trust: "trusted" }] }])).toBeUndefined();
  });
});
