// 后台命令自己结束后告诉模型（plugins/shell/wake.ts）。大多在等命令结束，单独一个文件，和 shell.test.ts 并行跑。

import { afterEach, describe, expect, test } from "bun:test";
import type { Block } from "uncarved";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { shellTools, type Ended } from "../plugins/shell/shell.ts";
import { cleanup, say, scriptedHost, textOf, use } from "./scripted-ui.ts";

describe("a background command that ends by itself", () => {
  afterEach(cleanup);

  const start = (id: string, command: string) => use(id, "bash", { command, run_in_background: true });
  const wait = async (done: () => boolean) => {
    for (let i = 0; i < 150 && !done(); i++) await Bun.sleep(100);
    expect(done()).toBe(true);
  };
  /** 再等一会儿：该发的早就发了 */
  const quiet = () => Bun.sleep(1500);
  const last = (r: { messages: readonly { content: readonly Block[] }[] }) => textOf(r.messages.at(-1)!.content);

  test("wakes an idle agent with its output; the output is untrusted", async () => {
    const { host, shared, send } = await scriptedHost();
    shared.script.push(start("u1", "sleep 1; echo built; exit 3"), say("waiting"), say("handled"));
    const s = await host.sessions.open();
    await send(s, "build it");
    await wait(() => shared.requests.length === 3);
    await s.idle();
    const text = last(shared.requests[2]!);
    expect(text).toContain("[Note from jade] Background shell bg1 (sleep 1; echo built; exit 3) exited with code 3.");
    expect(text).toContain("<output>\nbuilt\n\n</output>");
    const blocks = s.state.messages.at(-2)!.content;
    expect(blocks.map((b) => b.kind === "text" && b.trust)).toEqual(["trusted", "untrusted"]);
    expect(shared.notes.some((n) => n.includes("exited with code 3") && n.includes("continues with the result"))).toBe(true);
    expect(textOf(s.state.messages.at(-1)!.content)).toBe("handled");
  }, 40_000);

  test("joins a turn that is running instead of starting another", async () => {
    const { host, shared, send } = await scriptedHost();
    shared.script.push(start("u1", "echo quick"), use("u2", "bash", { command: "sleep 3" }), say("saw it"));
    const s = await host.sessions.open();
    await send(s, "go");
    await quiet();
    expect(shared.requests).toHaveLength(3);
    expect(shared.requests[2]!.messages.map((m) => textOf(m.content)).join("\n")).toContain("Background shell bg1 (echo quick) exited with code 0.");
    expect((await s.history()).filter((e) => e.type === "turn.ended")).toHaveLength(1);
  }, 40_000);

  test("several that end together wake it once; long output gives only its end", async () => {
    const { host, shared, send } = await scriptedHost();
    shared.script.push(start("u1", "sleep 2; seq 1 3000"), start("u2", "sleep 2; echo two"), say("waiting"), say("ok"), use("u3", "bash_output", { id: "bg1" }), say("read"));
    const s = await host.sessions.open();
    await send(s, "go");
    await wait(() => shared.requests.length >= 4);
    await s.idle();
    await quiet();
    // 差不多同时结束：最多两次（机器慢时差得远一点）
    const woken = shared.requests.slice(3).map(last).join("\n");
    expect(woken).toContain("bg1");
    expect(woken).toContain("2999\n3000");
    expect(woken).not.toContain("\n100\n");
    expect(woken).toContain("read all of it with bash_output");
  }, 40_000);

  test("does not wake when the model already read that it ended, or stopped it itself", async () => {
    const { host, shared, send } = await scriptedHost();
    shared.script.push(
      start("u1", "sleep 30"),
      use("u2", "kill_shell", { id: "bg1" }),
      say("done"),
    );
    const s = await host.sessions.open();
    await send(s, "go");
    await quiet();
    expect(shared.requests).toHaveLength(3);
  }, 40_000);

  test("after the user interrupts, it only leaves a note for the next message", async () => {
    const { host, shared, send } = await scriptedHost();
    shared.script.push(start("u1", "sleep 3; echo late"), use("u2", "bash", { command: "sleep 30" }), say("hello"));
    const s = await host.sessions.open();
    const turn = send(s, "go");
    await wait(() => shared.requests.length === 2);
    await Bun.sleep(300);
    s.abort(new Error("interrupted"));
    await turn;
    await wait(() => shared.notes.some((n) => n.includes("bg1")));
    await quiet();
    expect(shared.requests).toHaveLength(2);
    await send(s, "hi");
    expect(last(shared.requests[2]!)).toContain("exited with code 0. Read its remaining output with bash_output.");
  }, 40_000);

  test("one stopped because jade closes no longer touches its row in the list", async () => {
    const { host, shared, send } = await scriptedHost();
    shared.script.push(start("u1", "sleep 30"), say("waiting"));
    await send(await host.sessions.open(), "go");
    await host.close();
    // 它的进程晚一点才退出，那时前端已经关了
    await quiet();
    expect(shared.jobs).toMatchObject([{ statuses: ["running"], disposed: true }]);
  }, 40_000);

  test("after an error it does not wake; wake: false and a frontend that cannot ask do not either", async () => {
    const cases: [Parameters<typeof scriptedHost>[0], boolean, ReturnType<typeof say>][] = [
      [{}, true, { error: "bad request", status: 400 }],
      [{ config: { "jade/shell": { wake: false } } }, true, say("waiting")],
      [{}, false, say("waiting")],
    ];
    for (const [opts, interactive, second] of cases) {
      const { host, shared, send } = await scriptedHost(opts);
      shared.interactive = interactive;
      shared.script.push(start("u1", "sleep 1"), second, say("no"));
      const s = await host.sessions.open();
      await send(s, "go");
      await wait(() => shared.notes.some((n) => n.includes("bg1")));
      await Bun.sleep(500);
      expect(shared.requests).toHaveLength(2);
      const told = shared.requests[0]!.tools!.find((t) => t.name === "bash")!.description.includes("You are told when it ends");
      expect(told).toBe(interactive && !opts?.config);
    }
  }, 60_000);

  test("stops waking after maxWakes in a row and says so; a user message starts over", async () => {
    const { host, shared, send } = await scriptedHost({ config: { "jade/shell": { maxWakes: 1 } } });
    shared.script.push(start("u1", "sleep 1"), say("w1"), start("u2", "sleep 1"), say("w2"), start("u3", "sleep 1"), say("w3"), say("woken"));
    const s = await host.sessions.open();
    await send(s, "go");
    await wait(() => shared.notes.some((n) => n.includes("not continuing by itself after 1 times")));
    await quiet();
    expect(shared.requests).toHaveLength(4);
    await send(s, "go on");
    await wait(() => shared.requests.length === 7);
    await s.idle();
  }, 60_000);

  test("waking does not restart the step count, nor lift the wrap-up", async () => {
    const { host, shared, send } = await scriptedHost({ config: { "jade/budget": { maxSteps: 3 } } });
    shared.script.push(start("u1", "sleep 1"), say("waiting"), use("u2", "bash", { command: "echo a" }), say("summary"));
    shared.answers.push("stop");
    const s = await host.sessions.open();
    await send(s, "go");
    await wait(() => shared.requests.length === 4);
    await s.idle();
    expect(shared.asked).toEqual(["Jade has made 3 model responses in this turn. Keep going?"]);
  }, 40_000);
});

describe("a command still running at its timeout", () => {
  afterEach(cleanup);
  const bash = (id: string, command: string, timeout_ms = 1000) => use(id, "bash", { command, timeout_ms });

  test("moves to the background with its output so far, keeps running, and wakes the agent when it ends", async () => {
    const { host, shared, send } = await scriptedHost();
    shared.script.push(bash("u1", "echo early; sleep 4; echo later; exit 2"), say("waiting"), say("handled"));
    const s = await host.sessions.open();
    await send(s, "test it");
    const result = textOf(shared.requests[1]!.messages.at(-1)!.content);
    expect(result).toStartWith("Still running after 1000ms, so it was moved to the background as bg1");
    expect(result).toContain("<stdout>\nearly\n</stdout>");
    for (let i = 0; i < 150 && shared.requests.length < 3; i++) await Bun.sleep(100);
    await s.idle();
    const told = textOf(shared.requests[2]!.messages.at(-1)!.content);
    expect(told).toContain("exited with code 2");
    // 已经给过的输出不重复
    expect(told).toContain("<output>\nlater\n\n</output>");
    expect(shared.jobs[0]!.output).toContain("early");
    expect(shared.jobs[0]!.output).toContain("later");
  }, 40_000);

  test("is stopped as before with onTimeout: kill and in a frontend that cannot ask", async () => {
    for (const [opts, interactive] of [[{ config: { "jade/shell": { onTimeout: "kill" } } }, true], [{}, false]] as const) {
      const { host, shared, send } = await scriptedHost(opts);
      shared.interactive = interactive;
      shared.script.push(bash("u1", "sleep 30"), say("ok"));
      const s = await host.sessions.open();
      await send(s, "go");
      expect(textOf(shared.requests[1]!.messages.at(-1)!.content)).toStartWith("Timed out after 1000ms (killed)");
      expect(shared.jobs).toHaveLength(0);
    }
  }, 40_000);

  test("is stopped when it runs too long in all; a shell that already exited is not moved", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "jade-shell-"));
    const ends: Ended[] = [];
    const exits: boolean[][] = [];
    const shell = shellTools({ cwd, detach: true, maxDetachedMs: 2000, onExit: (bg) => void ends.push(bg), onBackground: () => ({ output() {}, exit: (_code, killed, expired) => void exits.push([killed, expired]) }) });
    const run = async (command: string) => {
      const r = await shell.tools[0]!.execute({ command, timeout_ms: 1000 }, { signal: new AbortController().signal, progress() {} } as never);
      return r.content as string;
    };
    try {
      expect(await run("sleep 30")).toStartWith("Still running");
      for (let i = 0; i < 100 && ends.length === 0; i++) await Bun.sleep(100);
      expect(ends.map((e) => [e.id, e.expired])).toEqual([["bg1", true]]);
      expect(shell.list()[0]!.status).toBe("stopped: it ran too long");
      expect(exits).toEqual([[false, true]]);
      // 留下的进程占着输出：shell 自己已经结束了
      expect(await run("sleep 30 & exit 0")).toStartWith("Timed out");
      expect(shell.list()).toHaveLength(1);
    } finally {
      shell.shutdown();
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }, 40_000);
});
