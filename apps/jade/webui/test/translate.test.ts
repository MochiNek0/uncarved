// jade 送来的英文在中文界面里的译文：按原文查得到、原文还在源码里、要批准的内容一个字不动

import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { MODELS_ZH, modelsError } from "../../plugins/models/zh.ts";
import { DESCRIPTIONS } from "../../plugins/modes/index.ts";
import { SCHEDULE_ZH, scheduleError } from "../../plugins/schedule/zh.ts";
import { settingField, settingText, SETTINGS_ZH } from "../../plugins/settings/zh.ts";
import { HOST_ZH, hostDetail, hostLine, hostText, optionText, translate } from "../src/host-text.ts";
import { prefs } from "../src/prefs.ts";

const was = prefs.language();
afterEach(() => prefs.setLanguage(was));

const TABLES = { HOST_ZH, SETTINGS_ZH, MODELS_ZH, SCHEDULE_ZH };
const plugins = path.join(import.meta.dir, "../../plugins");

/** 内置插件跑在 jade 进程里的源码。\${…} 换成 \\0；两个结果都是字符串的条件式两种都留一份 */
function corpus(): string {
  const text = readdirSync(plugins, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !/(^|[\\/])(client|zh|vendor)\.ts$/.test(f) && !f.includes("node_modules"))
    .map((f) => readFileSync(path.join(plugins, f), "utf8"))
    .join("\n")
    .replaceAll('\\"', '"');
  const pick = (n: 1 | 2) => text.replace(/\$\{[^{}]*\? "([^"]*)" : "([^"]*)"\}/g, (...m) => m[n] as string).replace(/\$\{[^{}]*\}/g, "\0");
  return `${pick(1)}\n${pick(2)}`;
}

/** 原文的固定部分在源码里：条件式的几种组合不一定连在一起，所以可以由几段拼成，每段至少 5 个字符 */
function inSource(source: string, part: string): boolean {
  let rest = part;
  while (/[A-Za-z]{2}/.test(rest)) {
    let n = rest.length;
    while (n >= 5 && !source.includes(rest.slice(0, n))) n--;
    if (n < Math.min(5, rest.length)) return false;
    rest = rest.slice(n);
  }
  return true;
}

describe("Chinese for text jade sends", () => {
  test("every original is still in the source of a bundled plugin, and every placeholder is in its translation", () => {
    const source = corpus();
    expect(inSource(source, "Allow this imaginary thing forever")).toBe(false);
    const gone: string[] = [];
    for (const [name, table] of Object.entries(TABLES))
      for (const [key, to] of Object.entries(table)) {
        if (!key.split(/\{\d\}/).every((p) => inSource(source, p))) gone.push(`${name}: ${key}`);
        expect([key, to.match(/\{\d\}/g)?.sort() ?? []]).toEqual([key, key.match(/\{\d\}/g)?.sort() ?? []]);
      }
    expect(gone).toEqual([]);
  });

  test("templates put the changing parts back as they are; unknown text and other languages stay", () => {
    prefs.setLanguage("zh");
    expect(hostText("Allow bash?")).toBe("允许 bash？");
    expect(hostText('MCP server "a$1" from .mcp.json is new or changed. Start it?')).toBe(".mcp.json 里的 MCP 服务器“a$1”是新的或者改过。启动它？");
    expect(hostText("Something a plugin says")).toBe("Something a plugin says");
    expect(translate(HOST_ZH, "constructor")).toBe("constructor");
    expect(modelsError("zh", 'm1: context window must be a number of tokens such as 32000, 512K or 1M, got "lots"')).toContain("上下文窗口");
    expect(scheduleError("zh", 'minute field "99" is out of range 0-59')).toBe("minute 字段“99”超出范围 0-59");
    expect(settingText("zh", "Web search is on with Tavily, Exa.")).toBe("网页搜索已打开，用 Tavily, Exa。");
    prefs.setLanguage("en");
    expect(hostText("Allow bash?")).toBe("Allow bash?");
    expect(modelsError("en", "a base URL is required")).toBe("a base URL is required");
  });

  test("event lines keep their style; each styled part is translated on its own", () => {
    prefs.setLanguage("zh");
    expect(hostLine({ text: "[withdrawn: the model will not see this message]", style: "dim" })).toEqual({ text: "[已撤回：模型不会看到这条消息]", style: "dim" });
    expect(hostLine([{ text: "[@a.txt not attached: too large]", style: "warn" }, "\n", { text: "[attached @b.txt, @c.txt]", style: "dim" }])).toEqual([
      { text: "[@a.txt 没有附上：too large]", style: "warn" },
      "\n",
      { text: "[已附上 @b.txt, @c.txt]", style: "dim" },
    ]);
    expect(hostLine({ text: "[compacted 12 messages, ~34000 tokens before]", style: "dim" })).toEqual({ text: "[压缩了 12 条消息，压缩前约 34000 token]", style: "dim" });
    expect(hostText("compacts at 120k")).toBe("到 120k 时压缩");
    prefs.setLanguage("en");
    expect(hostLine({ text: "[attached @b.txt]", style: "dim" })).toEqual({ text: "[attached @b.txt]", style: "dim" });
  });

  test("the user's own titles, messages and memories in a list of options are not translated", () => {
    prefs.setLanguage("zh");
    expect(optionText("Rewind to before which message?", "No")).toBe("No");
    expect(optionText("Resume which session?", "files")).toBe("files");
    expect(optionText("Resume which session?", "(untitled)")).toBe("（没有标题）");
    const memory = "Memory: choose an entry to remove or restore it, or add one";
    expect([optionText(memory, "Deny"), optionText(memory, "Add a memory…")]).toEqual(["Deny", "添加一条记忆…"]);
    expect(optionText("Allow bash?", "Deny")).toBe("拒绝");
    // 标题要和插件里的一样，不然认不出来
    const source = corpus();
    for (const t of ["Rewind to before which message?", "Resume which session?", memory]) expect([t, source.includes(t)]).toEqual([t, true]);
  });

  test("of an approval's detail only the leading note on what is covered changes, never what is being approved", () => {
    prefs.setLanguage("zh");
    const command = 'echo "Allow once"\n\nDeny';
    expect(hostDetail(`"Always allow" covers: bash, this exact command only\n\n${command}`)).toBe(`“总是允许”的范围：bash，只限这一条命令\n\n${command}`);
    const diff = { text: "+ No", style: "add" };
    expect(hostDetail(['"Always allow" covers: write_file in /a\n\n', diff] as never)).toEqual(["“总是允许”的范围：write_file in /a\n\n", diff] as never);
    expect(hostDetail(command)).toBe(command);
    expect(hostDetail(["No", '"Always allow" covers: x\n\n'] as never)).toEqual(["No", '"Always allow" covers: x\n\n'] as never);
  });

  test("a setting keeps its key, value and option values", () => {
    const f = { kind: "choice", key: "channel", label: "Release channel", value: "stable", options: [{ label: "Stable", value: "stable" }] } as const;
    expect(settingField("zh", { ...f, options: [...f.options] })).toEqual({ ...f, label: "更新通道", options: [{ label: "稳定版", value: "stable" }] });
    expect(settingField("en", { ...f, options: [...f.options] })).toEqual({ ...f, options: [...f.options] });
  });

  test("every built-in permission mode has a Chinese description", () => {
    const src = readFileSync(path.join(plugins, "modes/client.ts"), "utf8");
    for (const about of Object.values(DESCRIPTIONS)) expect(src).toContain(`"${about}": "`);
  });
});
