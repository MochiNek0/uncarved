import { expect, test } from "bun:test";
import { suggested, suggestion } from "../src/frontend.ts";
import type { Commands } from "../src/services.ts";

const registry = (list: ReturnType<Commands["list"]>): Pick<Commands, "list"> => ({ list: () => list });

test("commands that declare a situation are suggested for it, in registry order", () => {
  const commands = registry([
    { name: "clear", plugin: "a", suggest: { "no-session": "start a new session", "session-held": "start a new session" } },
    { name: "help", plugin: "b" },
    { name: "resume", plugin: "a", suggest: { "no-session": "continue an earlier session" } },
    { name: "retry", plugin: "a", suggest: { "turn-failed": "request again without adding a message" } },
  ]);
  expect(suggested(commands, "turn-failed")).toEqual([{ name: "retry", text: "request again without adding a message" }]);
  expect(suggestion(commands, "no-session")).toBe("/clear (start a new session) or /resume (continue an earlier session)");
  expect(suggestion(commands, "session-held")).toBe("/clear (start a new session)");
});

test("no command for a situation, or a quarantined registry, suggests nothing", () => {
  expect(suggestion(registry([{ name: "help", plugin: "b" }]), "no-session")).toBeUndefined();
  const broken = { list: () => { throw new Error("service unavailable"); } };
  expect(suggested(broken, "turn-failed")).toEqual([]);
  expect(suggestion(broken, "no-session")).toBeUndefined();
});
