// bash 等工具的显示（plugins/shell/renderers.ts）：从旧 jade 的 test/transcript.test.ts 移植。

import { describe, expect, test } from "bun:test";
import type { ToolRenderer } from "../plugins/renderers/types.ts";
import { shellRenderers } from "../plugins/shell/renderers.ts";

// 插件给的是带样式的文字（Text）：只比文字
import { plain } from "../plugins/tui/screen.ts";
const r = (tool: string): ToolRenderer => shellRenderers.find((x) => x.tool === tool)!;

describe("bash", () => {
  test("a short command is the whole summary and has no details", () => {
    expect(r("bash").summary!({ command: "ls" })).toBe("ls");
    expect(r("bash").details!({ command: "ls" })).toBeUndefined();
  });

  test("a multi-line or long command shows its first line, the whole command when expanded", () => {
    const command = "cd src\nbun test";
    expect(r("bash").summary!({ command })).toBe("cd src");
    expect(plain(r("bash").details!({ command })!)).toBe("$ cd src\n  bun test");
    const long = "echo " + "x".repeat(200);
    expect(r("bash").summary!({ command: long })).toBe(`${long.slice(0, 120)}…`);
    expect(plain(r("bash").details!({ command: long })!)).toBe(`$ ${long}`);
  });

  test("the approval preview marks every line of the command", async () => {
    expect(plain((await r("bash").preview!({ command: "a\nb" }))!)).toBe("$ a\n$ b");
    const many = Array.from({ length: 40 }, (_, i) => `echo ${i}`).join("\n");
    expect(plain((await r("bash").preview!({ command: many }))!)).toContain("… 10 more lines");
  });

  test("no progress renderer: the frontend shows { text } output line by line", () => {
    expect(r("bash").progress).toBeUndefined();
  });

  test("odd input does not throw", () => {
    expect(r("bash").summary!(null)).toBe("");
  });

  test("the desktop app gets the output as a terminal block; the terminal keeps the default line", () => {
    const result = (text: string) => r("bash").result!({ toolUseId: "b1", input: { command: "make" }, text, isError: false });
    expect(result("Exit code 2\n<stdout>\nbuilding\n</stdout>\n<stderr>\nfailed\n</stderr>")).toEqual({
      card: [{ type: "terminal", command: "make", output: "building\nfailed", exitCode: 2 }],
    });
    expect(result("Exit code 0")).toEqual({ card: [{ type: "terminal", command: "make", output: "", exitCode: 0 }] });
    expect(result("Timed out after 1000ms (killed).\n<stdout>\npartial\n</stdout>")).toEqual({ card: [{ type: "terminal", command: "make", output: "partial" }] });
    expect(result("Still running after 1000ms, so it was moved to the background as bg1.\n<stdout>\npartial\n</stdout>")).toEqual({ card: [{ type: "terminal", command: "make", output: "partial" }] });
    // 放到后台的：只是一句说明
    expect(result("Started background shell bg1. Read its output with bash_output, stop it with kill_shell.")).toBeUndefined();
  });
});

test("bash_output and kill_shell show the shell id", () => {
  expect(r("bash_output").summary!({ id: "bg1" })).toBe("bg1");
  expect(r("kill_shell").summary!({ id: "bg1" })).toBe("bg1");
});
