// jade/scratch：会话的临时目录，经插件宿主的端到端测试。

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { featureHost, msg, reply, results, textOf, use } from "./feature-host.ts";

describe("scratch", () => {
  test("tells the model about a per-session scratch directory and lets auto mode write there without asking", async () => {
    const { host, state } = await featureHost({ config: { "jade/approval": { mode: "auto", review: false } } });
    let dir: string | undefined;
    try {
      const s = await host.sessions.open();
      state.script.push(reply("noted"));
      await s.send(msg("hi"));
      const line = state.requests[0]!.system.find((x) => x.text.includes("Scratch directory for this session"))!;
      expect(line.trust).toBe("trusted");
      dir = /Scratch directory for this session: (.+)/.exec(line.text)![1]!;
      expect(path.basename(dir)).toBe(s.id);

      const file = path.join(dir, "try.py");
      state.script.push({ content: [use("w", "write_file", { path: file, content: "print(1)\n" })], stopReason: "tool_use" }, reply("done"));
      await s.send(msg("try something"));
      expect(textOf(results(state.requests[2]!)[0]!.content)).toContain("Wrote");
      expect(await readFile(file, "utf8")).toBe("print(1)\n");
      expect(state.selects).toEqual([]);
    } finally {
      await host.close();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("files the user sent from a phone or a browser ($JADE_HOME/uploads) are read without asking; the rest of $JADE_HOME is not", async () => {
    const { host, state, home } = await featureHost();
    try {
      const file = path.join(home, "uploads", "2026-01-01-ab", "notes.txt");
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "from the phone\n");
      await writeFile(path.join(home, "other.txt"), "private\n");
      const s = await host.sessions.open();
      state.script.push({ content: [use("r", "read_file", { path: file })], stopReason: "tool_use" }, reply("done"));
      await s.send(msg("read it"));
      expect(textOf(results(state.requests[1]!)[0]!.content)).toContain("from the phone");
      expect(state.selects).toEqual([]);
      state.script.push({ content: [use("o", "read_file", { path: path.join(home, "other.txt") })], stopReason: "tool_use" }, reply("done"));
      await s.send(msg("read the other one"));
      expect(state.selects).toHaveLength(1);
    } finally {
      await host.close();
    }
  }, 30_000);

  test("a session id that is not a plain name (an unchecked --resume argument) gets no scratch directory", async () => {
    const { host } = await featureHost();
    const outside = path.join(os.tmpdir(), `jade-escape-${process.pid}`);
    try {
      await expect(host.sessions.open({ resume: path.join("..", path.basename(outside)) })).rejects.toThrow();
      expect(existsSync(outside)).toBe(false);
    } finally {
      await host.close();
      await rm(outside, { recursive: true, force: true });
    }
  }, 30_000);
});
