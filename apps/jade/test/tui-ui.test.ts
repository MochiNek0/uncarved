import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { InputHistory } from "../plugins/tui/history.ts";
import { edit, layout, moveRow, offsetAt } from "../plugins/tui/editor.ts";
import type { Screen } from "../plugins/tui/screen.ts";
import { useNoDesktop } from "./no-desktop.ts";
import { fitSegments, statusSegments, Store, tail, tuiScreen, type TuiHandlers } from "../plugins/tui/tui.ts";
import { visibleWidth } from "../plugins/tui/width.ts";

useNoDesktop();

/**
 * 分成每次 15 ms 的小段等：机器忙时事件循环卡住一下，单独一个 80 ms 的定时器一恢复就到点，界面自己的定时器还没轮到，断言就看到旧画面；
 * 分段等时卡住的只算掉一段，后面每段都给界面留出处理按键、画下一帧的机会
 */
const sleep = async (ms: number) => {
  for (let left = ms; left > 0; left -= 15) await new Promise((r) => setTimeout(r, Math.min(15, left)));
};
/** 等到输出里出现 text（或匹配正则），最多 ms 毫秒：界面按定时器刷新，机器忙时固定等一小段时间不一定够 */
async function until(output: () => string, text: string | RegExp, ms = 10_000) {
  const found = () => (typeof text === "string" ? output().includes(text) : text.test(output()));
  for (const end = Date.now() + ms; !found() && Date.now() < end; ) await sleep(10);
  if (typeof text === "string") expect(output()).toContain(text);
  else expect(output()).toMatch(text);
}
const strip = (s: string) =>
  s.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[78]/g, "");

describe("editor", () => {
  test("edits by code point and keeps surrogate pairs intact", () => {
    let s = edit.insert({ value: "", cursor: 0 }, "a😀中");
    expect(s).toEqual({ value: "a😀中", cursor: 4 });
    s = edit.left(s);
    expect(s.cursor).toBe(3);
    s = edit.backspace(s);
    expect(s).toEqual({ value: "a中", cursor: 1 });
    expect(
      edit.deleteWord({ value: "git status --short", cursor: 18 }),
    ).toEqual({ value: "git status ", cursor: 11 });
    expect(edit.deleteWord({ value: "git status  ", cursor: 12 })).toEqual({
      value: "git ",
      cursor: 4,
    });
  });

  test("alt+f / alt+b move by words", () => {
    const value = "git  status --short";
    expect(edit.wordRight({ value, cursor: 0 }).cursor).toBe(3);
    expect(edit.wordRight({ value, cursor: 3 }).cursor).toBe(11);
    expect(edit.wordRight({ value, cursor: 19 }).cursor).toBe(19);
    expect(edit.wordLeft({ value, cursor: 19 }).cursor).toBe(12);
    expect(edit.wordLeft({ value, cursor: 12 }).cursor).toBe(5);
    expect(edit.wordLeft({ value, cursor: 0 }).cursor).toBe(0);
  });

  test("moves between lines and to line ends", () => {
    const s = { value: "first\nsecond line", cursor: 9 };
    expect(edit.home(s).cursor).toBe(6);
    expect(edit.end(s).cursor).toBe(17);
    expect(edit.up(s).cursor).toBe(3);
    expect(edit.down({ value: "first\nsecond line", cursor: 2 }).cursor).toBe(
      8,
    );
    expect(edit.onFirstLine(s)).toBe(false);
    expect(edit.onLastLine(s)).toBe(true);
    expect(edit.killBefore(s)).toEqual({ value: "first\nond line", cursor: 6 });
  });

  test("wraps by display width and locates the cursor", () => {
    // 中文占两列
    expect(layout("中文abc", 2, 4)).toEqual({
      rows: ["中文", "abc"],
      starts: [0, 2],
      row: 1,
      col: 0,
    });
    expect(layout("ab\ncd", 5, 10)).toEqual({
      rows: ["ab", "cd"],
      starts: [0, 3],
      row: 1,
      col: 2,
    });
    expect(layout("abcd", 4, 4)).toEqual({
      rows: ["abcd", ""],
      starts: [0, 4],
      row: 1,
      col: 0,
    });
    expect(layout("", 0, 4)).toEqual({ rows: [""], starts: [0], row: 0, col: 0 });
  });

  test("up and down move by wrapped screen rows and keep the display column", () => {
    // 中文占两列：从 abcd 末尾（第 4 列）往上是第二个字之后，不是第四个字之后
    expect(moveRow({ value: "中文中文\nabcd", cursor: 9 }, 20, -1)).toEqual({ value: "中文中文\nabcd", cursor: 2 });
    expect(moveRow({ value: "中文中文\nabcd", cursor: 2 }, 20, 1)?.cursor).toBe(9);
    // 没有换行的长文字折成几行，也能上下移动；到第一行、最后一行时交给调用方翻历史
    const long = { value: "abcdefghij", cursor: 7 };
    expect(moveRow(long, 4, -1)?.cursor).toBe(3);
    expect(moveRow({ ...long, cursor: 3 }, 4, -1)).toBeUndefined();
    expect(moveRow(long, 4, 1)?.cursor).toBe(10);
    expect(moveRow({ ...long, cursor: 10 }, 4, 1)).toBeUndefined();
    expect(offsetAt("ab\ncd", 10, 1, 1)).toBe(4);
    expect(offsetAt("ab\ncd", 10, 1, 9)).toBe(5);
    expect(offsetAt("ab\ncd", 10, 2, 0)).toBeUndefined();
  });
});

describe("transcript rows", () => {
  test("blocks are one blank row apart; steps in a row, notes in a row and a command with its output stay together", () => {
    const store = new Store({ cwd: "~", model: "m", session: "s" } as never, { columns: 80, rows: 24 });
    const add = (kind: Parameters<Store["begin"]>[0], text: string) => {
      store.begin(kind);
      store.append([text]);
    };
    add("note", "Type / for commands");
    add("command", "› /model");
    add("note", "current model: m");
    add("note", "switched");
    add("message", "› hi");
    add("step", "● Thought for 1s");
    add("text", "Let me look.");
    // 正文末尾已经有空行时不再空一行
    store.append([""]);
    add("step", "● bash(ls)");
    add("step", "● read(a)");
    add("text", "Done.");
    add("note", "[interrupted]");
    add("note", "[send /retry]");
    add("message", "› thanks");
    expect(store.lines(80).join("\n")).toBe(
      [
        "Type / for commands",
        "",
        "› /model",
        "current model: m",
        "switched",
        "",
        "› hi",
        "",
        "● Thought for 1s",
        "",
        "Let me look.",
        "",
        "● bash(ls)",
        "● read(a)",
        "",
        "Done.",
        "",
        "[interrupted]",
        "[send /retry]",
        "",
        "› thanks",
      ].join("\n"),
    );
    // 清空之后从头开始，开头不空行
    store.clear();
    add("message", "› again");
    expect(store.lines(80)).toEqual(["› again"]);
  });

  test("amend replaces every row of its item, wherever it is, and leaves the others alone", () => {
    const store = new Store({ cwd: "~", model: "m", session: "s" } as never, { columns: 80, rows: 24 });
    store.lines(10);
    store.append(["first item here"], { id: "a" });
    store.append(["same"]);
    store.append(["b"], { id: "b" });
    store.append(["same"]);
    expect(store.amend("a", (l) => void (l.text = "x"))).toBe(true);
    expect(store.lines(10)).toEqual(["x", "same", "b", "same"]);
    store.amend("b", (l) => void (l.text = "one\ntwo\nthree"));
    expect(store.lines(10)).toEqual(["x", "same", "one", "two", "three", "same"]);
    store.amend("b", (l) => void (l.text = "b"));
    expect(store.lines(10)).toEqual(["x", "same", "b", "same"]);
    expect(store.amend("missing", () => {})).toBe(false);
  });

  test("rows wrapped later in front shift row numbers by Store.front, so a remembered row still finds its line; a trim starts a new generation", async () => {
    const store = new Store({ cwd: "~", model: "m", session: "s" } as never, { columns: 80, rows: 24 });
    store.append(Array.from({ length: 3000 }, (_, i) => `line-${i}`));
    store.lines(40);
    // 宽度变了：只先折末尾的一段，前面的在后台分批补上
    store.lines(50, 30);
    const generation = store.generation;
    const before = store.lines(50, 30);
    expect(before.length).toBeLessThan(3000);
    const row = before.length - 5;
    const text = before[row];
    const stable = row - store.front;
    for (const end = Date.now() + 10_000; store.lines(50, 30).length < 3000 && Date.now() < end; ) await sleep(10);
    const after = store.lines(50, 30);
    expect(after.length).toBe(3000);
    expect(after[stable + store.front]).toBe(text);
    expect(store.generation).toBe(generation);
    // 超过上限裁掉最早的行：行号整体重来
    store.append(Array.from({ length: 8000 }, (_, i) => `more-${i}`));
    expect(store.generation).toBe(generation + 1);
  });
});

describe("input history", () => {
  test("keeps each directory's own inputs across sessions, latest copy of repeats", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "jade-history-"));
    const file = path.join(dir, "history.jsonl");
    const a = new InputHistory(file, path.join(dir, "a"));
    const b = new InputHistory(file, path.join(dir, "b"));
    expect(await a.load()).toEqual([]);
    await a.add("one");
    await b.add("elsewhere");
    await a.add("two\nlines");
    await a.add("one");
    expect(await new InputHistory(file, path.join(dir, "a")).load()).toEqual([
      "two\nlines",
      "one",
    ]);
    expect(await b.load()).toEqual(["elsewhere"]);
  });

  test("keeps the newest 500 different inputs, each at the place of its last use", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "jade-history-"));
    const file = path.join(cwd, "history.jsonl");
    const texts = Array.from({ length: 1500 }, (_, i) => `t${(i * 7) % 700}`);
    await writeFile(file, texts.map((text) => JSON.stringify({ text, cwd }) + "\n").join(""));
    const expected = texts.filter((t, i) => texts.lastIndexOf(t) === i).slice(-500);
    expect(await new InputHistory(file, cwd).load()).toEqual(expected);
  });
});

describe("terminal UI", () => {
  let screen: Screen | undefined;
  afterEach(async () => {
    await screen?.close();
    screen = undefined;
  });

  function setup(history?: string[], commands?: () => { name: string; args?: string; about: string }[]) {
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => {},
      ref: () => {},
      unref: () => {},
    });
    let out = "";
    const stdout = Object.assign(
      new Writable({
        write(chunk, _enc, done) {
          out += chunk.toString();
          done();
        },
      }),
      { isTTY: true, columns: 100, rows: 40 },
    );
    const calls = { submit: [] as string[], interrupt: 0, exit: 0, keys: [] as string[] };
    const handlers: TuiHandlers = {
      submit: (t) => void calls.submit.push(t),
      interrupt: () => void calls.interrupt++,
      exit: () => void calls.exit++,
      // 只有 ctrl+y、alt+v、shift+tab 有插件处理
      key: (spec) => (spec === "ctrl+y" || spec === "alt+v" || spec === "shift+tab") && calls.keys.push(spec) > 0,
      completions: () => [{ trigger: "@", label: "files", hint: "the file's content is sent with the message" }],
      // 工作目录外的路径：现列 dir 下一层
      complete: async (_trigger, dir) => dir ? (dir === "../" ? ["../lib/", "../notes.md"] : dir === "../lib/" ? ["../lib/x.ts"] : []) : [
        "src/",
        "src/main.ts",
        "src/ui/",
        "src/ui/tui.tsx",
        "docs/my notes.md",
      ],
    };
    screen = tuiScreen({
      status: {
        cwd: "~/proj",
        branch: "main",
        model: "test-model",
        session: "s-123",
        // jade/modes 的段落
        plugins: [{ plugin: "jade/modes", text: { text: "ask (shift+tab)", short: "ask", tone: "ok", keep: true } }],
      },
      version: "9.9.9",
      commands: commands ?? [
        { name: "help", about: "list the commands" },
        { name: "mode", args: "[ask|yolo]", about: "change the mode" },
        { name: "model", about: "configure the model" },
      ],
      handlers,
      history,
      io: {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
      },
    });
    const type = async (s: string) => {
      stdin.write(s);
      await sleep(80);
    };
    return {
      screen,
      calls,
      type,
      output: () => strip(out),
      raw: () => out,
      clear: () => void (out = ""),
      resize: (columns: number, rows: number) => {
        Object.assign(stdout, { columns, rows });
        stdout.emit("resize");
      },
    };
  }

  test("shows the status bar and submits typed messages", async () => {
    const { calls, type, output } = setup();
    await sleep(80);
    expect(output()).toContain("~/proj");
    expect(output()).toContain("(main)");
    expect(output()).toContain("test-model");
    await type("你好 jade");
    await type("\r");
    expect(calls.submit).toEqual(["你好 jade"]);
  });

  test("ctrl+left / ctrl+right move by words", async () => {
    const { calls, type } = setup();
    await type("git status");
    await type("\x1b[1;5D"); // ctrl+left
    await type("X");
    await type("\x1b[1;5D");
    await type("\x1b[1;5D");
    await type("\x1b[1;5C"); // ctrl+right
    await type("Y");
    await type("\r");
    expect(calls.submit).toEqual(["gitY Xstatus"]);
  });

  test("plugin keys reach the handler, and plugins can read and change the input", async () => {
    const { screen, calls, type } = setup();
    await type("ab");
    await type("\x19"); // ctrl+y
    await type("\x1bv"); // alt+v
    await type("\x01"); // ctrl+a：jade 自己的键，不交给插件
    expect(calls.keys).toEqual(["ctrl+y", "alt+v"]);
    // 插件的键没有插入文字；ctrl+a 把光标移到了开头
    expect(screen.draft!.text()).toBe("ab");
    screen.draft!.insert("说 ");
    await sleep(80);
    expect(screen.draft!.text()).toBe("说 ab");
    screen.draft!.set("hello\r\nworld");
    await type("\r");
    expect(calls.submit).toEqual(["hello\nworld"]);
    expect(screen.draft!.text()).toBe("");
  });

  test("a plugin's hint shows in the empty input; tab or → takes it, typing or taking hides it until the input is empty again, sending or a new session drops it", async () => {
    const { screen, calls, type, output, clear } = setup();
    screen.draft!.hint("run the tests\nand fix what fails");
    await sleep(80);
    // 只显示第一行
    expect(output()).toContain("run the tests …");
    await type("\t");
    expect(screen.draft!.text()).toBe("run the tests\nand fix what fails");
    await type("\r");
    expect(calls.submit).toEqual(["run the tests\nand fix what fails"]);

    // 发出去之后提示没了，再按 Tab 什么也不做
    await type("\t");
    expect(screen.draft!.text()).toBe("");

    // → 也能接受；接受之后删回空的，提示又出现，还能再接受
    screen.draft!.hint("next");
    await sleep(80);
    await type("\x1b[C");
    expect(screen.draft!.text()).toBe("next");
    await type("\x7f\x7f\x7f\x7f");
    clear();
    await sleep(80);
    expect(screen.draft!.text()).toBe("");
    await type("\t");
    expect(screen.draft!.text()).toBe("next");
    screen.draft!.set("");
    await sleep(80);

    // 打字时不显示，删回空的又出现，还能接受
    screen.draft!.hint("later");
    await sleep(80);
    await type("x");
    clear();
    await sleep(80);
    expect(output()).not.toContain("later");
    await type("\x7f");
    await sleep(80);
    expect(output()).toContain("later");
    await type("\t");
    expect(screen.draft!.text()).toBe("later");
    screen.draft!.set("");
    await sleep(80);

    // Shift+Tab 仍然切换模式，不接受提示
    screen.draft!.hint("again");
    await sleep(80);
    await type("\x1b[Z");
    expect(calls.keys).toEqual(["shift+tab"]);
    expect(screen.draft!.text()).toBe("");

    // 换会话时去掉
    screen.clear();
    await sleep(80);
    await type("\t");
    expect(screen.draft!.text()).toBe("");
  });

  test("applies every key that arrives in the same chunk", async () => {
    const { calls, type } = setup();
    await type("abcdef");
    // 按住退格、界面忙时终端会把多个按键合成一块送来，每个都要生效
    await type("\x7f\x7f\x7f");
    await type("\x1b[D\x1b[Dz");
    await type("\r");
    expect(calls.submit).toEqual(["azbc"]);
  });

  test("moves the terminal cursor in the same frame as the arrow key", async () => {
    const { type, raw } = setup();
    // Ink 用 ESC[nG 把光标放到第 n 列
    const column = () => Number([...raw().matchAll(/\x1b\[(\d+)G/g)].at(-1)?.[1]);
    await type("abc");
    const end = column();
    await type("\x1b[D");
    expect(column()).toBe(end - 1);
    await type("\x1b[D");
    expect(column()).toBe(end - 2);
    await type("\x1b[C");
    expect(column()).toBe(end - 1);
  });

  test("typing / lists matching commands; arrows select and enter runs the selection", async () => {
    const { calls, type, output } = setup();
    await type("/mo");
    await until(output, "/mode [ask|yolo]");
    expect(output()).toContain("/model");
    await type("\x1b[B");
    await type("\r");
    expect(calls.submit).toEqual(["/model"]);
    // Tab 补全，带参数的命令补上空格
    await type("/m");
    await type("\t");
    await type("yolo");
    await type("\r");
    expect(calls.submit).toEqual(["/model", "/mode yolo"]);
    // 文字和回车合在一块到达
    await type("fast typing\r");
    expect(calls.submit).toEqual(["/model", "/mode yolo", "fast typing"]);
  });

  test("commands given as a function are read again each time the menu is shown", async () => {
    let list = [{ name: "help", about: "list the commands" }];
    const { calls, type, output, clear } = setup(undefined, () => list);
    await type("/de");
    expect(output()).not.toContain("/deploy");
    // 插件在会话中途登记了命令
    list = [...list, { name: "deploy", about: "ship it" }];
    await type("\x7f\x7f\x7f");
    clear();
    await type("/de");
    expect(output()).toContain("/deploy");
    await type("\r");
    expect(calls.submit).toEqual(["/deploy"]);
  });

  test("typing @ lists matching paths; enter or tab inserts the selection", async () => {
    const { calls, type, output } = setup();
    await type("fix @tu");
    expect(output()).toContain("src/ui/tui.tsx");
    await type("\r");
    await type("now\r");
    expect(calls.submit).toEqual(["fix @src/ui/tui.tsx now"]);
    // 目录补全后接着补里面的文件；含空格的路径加引号
    await type("@src/u");
    await type("\t");
    await type("\x1b[B");
    await type("\t");
    await type("and @notes");
    await type("\t");
    await type("\r");
    expect(calls.submit.at(-1)).toBe('@src/ui/tui.tsx and @"docs/my notes.md"');
  });

  test("@../ lists the parent directory and follows into subdirectories", async () => {
    const { calls, type, output } = setup();
    await type("see @../");
    // 列目录是异步的：机器忙（几个测试同时跑）时要等一会儿才出来
    await until(output, "../notes.md");
    await type("li");
    await type("\t");
    await until(output, "../lib/x.ts");
    await type("\t");
    await type("\r");
    expect(calls.submit).toEqual(["see @../lib/x.ts"]);
  });

  test("up recalls earlier input, including history from previous sessions", async () => {
    const { calls, type } = setup(["old one", "old two"]);
    await type("new");
    await type("\r");
    await type("\x1b[A");
    await type("\x1b[A");
    await type("\r");
    expect(calls.submit).toEqual(["new", "old two"]);
  });

  test("recalled text with tabs and control characters is drawn one column each, not raw", async () => {
    // 粘贴的长文本在输入框里是占位符，历史里存的是原文；按 ↑ 翻出来时原样输出的制表符会让行撑出输入框，整个框画乱
    const pasted = Array.from({ length: 30 }, (_, i) => `row\t${i}\t` + "x\t".repeat(30) + "\x1b[31m").join("\n");
    const { calls, type, raw } = setup([pasted, "newest"]);
    for (let i = 0; i < 40; i++) await type("\x1b[A");
    await until(raw, "row 29 x x");
    expect(raw()).not.toContain("\t");
    expect(raw()).not.toContain("\x1b[31m");
    // 发出去的还是原文
    await type("\r");
    expect(calls.submit).toEqual([pasted]);
  });

  test("C1 control characters in recalled text (NEL, 8-bit CSI) are drawn one column each, not raw", async () => {
    // U+0085（NEL）有的终端当换行，U+009B 是 8 位的 CSI：原样输出会把输入框画乱
    const pasted = "before\u0085after \u009b31m red";
    const { calls, type, raw } = setup([pasted]);
    await type("\x1b[A");
    expect(raw()).toContain("before�after");
    expect(raw()).not.toContain("\u0085");
    expect(raw()).not.toContain("\u009b");
    await type("\r");
    expect(calls.submit).toEqual([pasted]);
  });

  test("up and down move past /commands and @ mentions in the history instead of their menus", async () => {
    const { calls, type } = setup(["oldest", "/mo", "fix @src/u", "newest"]);
    for (let i = 0; i < 4; i++) await type("\x1b[A");
    await type("\r");
    expect(calls.submit).toEqual(["oldest"]);
    for (let i = 0; i < 4; i++) await type("\x1b[A");
    await type("\x1b[B");
    await type("\r");
    expect(calls.submit).toEqual(["oldest", "fix @src/u"]);
    // 改动翻出来的命令后，菜单照常出现
    for (let i = 0; i < 4; i++) await type("\x1b[A");
    await type("d");
    await type("\r");
    expect(calls.submit.at(-1)).toBe("/mode");
  });

  test("ctrl+r searches the history and puts the pick in the input to edit", async () => {
    const { calls, type, output } = setup([
      "fix the login bug",
      "run the tests",
      "fix the build",
    ]);
    await type("\x12");
    await type("fix");
    expect(output()).toContain("fix the build");
    expect(output()).toContain("fix the login bug");
    // 再按 Ctrl+R 换到更早的一条，回车放进输入框，接着改再发送
    await type("\x12");
    await type("\r");
    expect(calls.submit).toEqual([]);
    await type(" again\r");
    expect(calls.submit).toEqual(["fix the login bug again"]);
    // Esc 退出搜索，输入框里原来的内容不变
    await type("draft");
    await type("\x12");
    await type("zzz");
    expect(output()).toContain("no match");
    await type("\x1b");
    await sleep(50);
    await type("\r");
    expect(calls.submit.at(-1)).toBe("draft");
  });

  test("select and input dialogs take the keyboard and return the answer", async () => {
    const { screen, type, output } = setup();
    const picked = screen.select("Allow bash(ls)?", [
      { label: "Yes", value: "yes" },
      { label: "No", value: "no" },
    ]);
    await sleep(80);
    expect(output()).toContain("Allow bash(ls)?");
    await type("\x1b[B");
    await type("\r");
    expect(await picked).toBe("no");

    const key = screen.input("API key", { mask: true });
    await sleep(80);
    await type("sk-secret");
    await type("\r");
    expect(await key).toBe("sk-secret");
    expect(output()).not.toContain("sk-secret");
    expect(output()).toContain("•••••••••");
  });

  test("pasting into an input dialog drops line breaks the terminal sent as CR and other control characters", async () => {
    const { screen, type } = setup();
    // 终端粘贴时多把换行发成 CR；复制来的 key 末尾常带着换行，中间也可能夹着制表符
    const key = screen.input("API key", { mask: true });
    await sleep(80);
    await type("\x1b[200~sk-\tabc\rdef\r\n\x1b[201~");
    await type("\r");
    expect(await key).toBe("sk-abcdef");
  });

  test("the status bar animates its dots by what is going on, the conversation marks thinking with a ●", async () => {
    const { screen, output, clear } = setup();
    screen.busy("Thinking");
    screen.stream("thinking", "pondering");
    await until(output, /● Thinking \ds/);
    await until(output, /[⠀-⣿] Thinking… \(\ds · esc to interrupt\)/);
    // 写：点按阅读顺序写满，写满之后有一步是空的（⠀）
    clear();
    screen.busy("Writing");
    await until(output, /⠀ Writing…/, 3000);
    // 运行工具：外圈上总是三个点亮着在转
    clear();
    screen.busy("Running bash");
    await until(output, /[⠀-⣿] Running bash…/);
    const frames = [...output().matchAll(/([⠀-⣿]) Running bash…/g)];
    const dots = (ch: string) => [...(ch.codePointAt(0)! - 0x2800).toString(2)].filter((b) => b === "1").length;
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every(([, a]) => dots(a!) === 3)).toBe(true);
  });

  test("ctrl+t lists background jobs: view one's output, stop it, esc goes back without interrupting", async () => {
    const { screen, calls, type, output, clear } = setup();
    const stopped: number[] = [];
    screen.busy("Thinking");
    screen.jobs!([
      { id: 1, kind: "agent", title: "find the parser", status: "read_file(src/a.ts)", done: false, output: "● grep(parse)\n  ⎿ 3 matches\n", stop: () => void stopped.push(1) },
      { id: 2, kind: "shell", title: "bg1 npm run dev", status: "running", done: false, output: "ready on :3000\n", stop: () => void stopped.push(2) },
      { id: 3, kind: "shell", title: "bg2 make", status: "exited with code 0", done: true, output: "" },
    ]);
    await until(output, "1 agent · 1 shell");
    expect(output()).not.toContain("click or ctrl+t to view");
    await type("\x14"); // ctrl+t
    await until(output, "Background tasks");
    expect(output()).toContain("agent · find the parser · read_file(src/a.ts)");
    expect(output()).toContain("shell · bg2 make · exited with code 0");
    // 第二项：看输出，在里面按 x 停掉它
    await type("\x1b[B");
    clear();
    await type("\r");
    expect(output()).toContain("ready on :3000");
    await type("x");
    expect(stopped).toEqual([2]);
    // 已经结束的不能停
    await type("\x1b");
    await type("\x1b[B");
    await type("x");
    expect(stopped).toEqual([2]);
    // esc 关掉列表，不打断正在进行的这一轮；之后打字回到输入框
    await type("\x1b");
    expect(calls.interrupt).toBe(0);
    screen.busy(undefined);
    await type("hi\r");
    expect(calls.submit).toEqual(["hi"]);
  });

  test("clicking the background jobs in the status bar opens the list, for terminals that take ctrl+t; hovering shows how", async () => {
    const { screen, type, output, clear } = setup();
    screen.jobs!([{ id: 1, kind: "shell", title: "bg1 npm run dev", status: "running", done: false, output: "" }]);
    await until(output, "ask (shift+tab) · 1 shell");
    // 状态栏是最后一行（终端 40 行，界面占 39 行），"1 shell" 在第 20–26 列；鼠标停在上面、移开都不改文字（反色见下一条）
    clear();
    await type("\x1b[<35;22;39M");
    await type("\x1b[<35;60;30M");
    await sleep(50);
    expect(output()).not.toContain("click");
    // 点在这一段外面不打开
    await type("\x1b[<0;60;39M\x1b[<0;60;39m");
    await sleep(50);
    expect(output()).not.toContain("Background tasks");
    await type("\x1b[<0;22;39M\x1b[<0;22;39m");
    await until(output, "Background tasks");
    await type("\x1b");
    screen.showJobs!();
    await until(output, "bg1 npm run dev");
  });

  test("background jobs: the wheel scrolls the output, not the conversation; clicking a ▸ line shows what it carries", async () => {
    const { screen, type, output, clear } = setup();
    const lines = Array.from({ length: 60 }, (_, i) => `out ${i}`);
    lines[58] = "  ⎿ first (+2 lines)";
    screen.jobs!([
      { id: 1, kind: "agent", title: "look", status: "thinking", done: false, output: `${lines.join("\n")}\n`, details: [{ line: 58, text: "first\nsecond detail\nthird detail" }] },
    ]);
    await type("\x14");
    await until(output, "Background tasks");
    // 列表里点那一项就打开它的输出
    clear();
    for (let y = 38; y >= 1 && !output().includes("out 59"); y--) {
      await type(`\x1b[<0;10;${y}M\x1b[<0;10;${y}m`);
      await sleep(20);
    }
    await until(output, "out 59");
    expect(output()).toContain("click ▸ to expand");
    // 滚轮往上翻输出
    clear();
    await type("\x1b[<64;10;20M");
    await until(output, "↓ 3 more lines");
    await type("\x1b[<65;10;20M");
    await sleep(50);
    // 点带 ▸ 的那一行展开，再点收起；点别的行没反应
    clear();
    let at = 0;
    for (let y = 38; y >= 1 && !output().includes("second detail"); y--) {
      at = y;
      await type(`\x1b[<0;10;${y}M\x1b[<0;10;${y}m`);
      await sleep(20);
    }
    await until(output, "third detail");
    expect(output()).toContain("▾");
    clear();
    await type(`\x1b[<0;10;${at}M\x1b[<0;10;${at}m`);
    await until(output, "▸");
  });

  test("ctrl+j starts a new line; enter sends", async () => {
    const { calls, type } = setup();
    await type("one");
    await type("\n"); // ctrl+j（Windows Terminal 里 ctrl+enter 发的也是它）
    await type("two");
    expect(calls.submit).toEqual([]);
    // 终端单独报上来的 Shift+Enter（kitty 键盘协议的写法）
    await type("\x1b[13;2u");
    await type("three");
    await type("\r");
    expect(calls.submit).toEqual(["one\ntwo\nthree"]);
  });

  test("a dialog that pops up while the user is typing ignores the keys typed through it", async () => {
    const { screen, type, output, clear } = setup();
    let answer: string | undefined;
    // 两次按键隔了半秒（TYPING_GRACE）以上就算"停一下之后"：机器卡住时测试自己会超过它，这一遍不算，重来
    for (let attempt = 0; ; attempt++) {
      clear();
      answer = "pending";
      const ac = new AbortController();
      let last = Date.now();
      let gap = 0;
      const step = async (done: Promise<unknown>) => {
        await done;
        gap = Math.max(gap, Date.now() - last);
        last = Date.now();
      };
      await step(type("fix 2 thin"));
      void screen.select("Allow bash(rm x)?", [
        { label: "Yes", value: "yes" },
        { label: "No", value: "no" },
      ], { signal: ac.signal }).then((v) => (answer = v));
      await sleep(80);
      const shown = output().includes("Allow bash(rm x)?");
      // 接着打出来的数字和回车不算回答
      await step(type("2"));
      await step(type("\r"));
      if (attempt < 5 && (gap >= 400 || !shown)) {
        ac.abort();
        await sleep(80);
        continue;
      }
      expect(shown).toBe(true);
      expect(answer).toBe("pending");
      break;
    }
    // 停一下之后才算
    await sleep(700);
    await type("\r");
    expect(answer).toBe("yes");
  });

  test("aborting a dialog's signal closes it and returns undefined", async () => {
    const { screen, type, output } = setup();
    const ac = new AbortController();
    const picked = screen.select("Allow bash(rm x)?", [{ label: "Yes", value: "yes" }], { signal: ac.signal });
    await sleep(80);
    expect(output()).toContain("Allow bash(rm x)?");
    ac.abort();
    expect(await picked).toBeUndefined();
    // 对话框关掉之后键盘回到输入框
    const key = screen.input("Name", { signal: AbortSignal.abort() });
    expect(await key).toBeUndefined();
    await type("hi");
    await sleep(50);
    expect(output()).toContain("hi");
  });

  test("closing while the terminal is lent out (suspend) does not take it back when the borrower returns", async () => {
    const { screen: ui, raw, clear } = setup();
    await sleep(80);
    let back!: () => void;
    const lent = ui.suspend!(() => new Promise<void>((r) => (back = r)));
    await sleep(80);
    // 例如 $EDITOR 开着的时候 jade 收到 SIGTERM 要退出
    await ui.close();
    screen = undefined;
    clear();
    back();
    await lent;
    await sleep(100);
    // 不再切回备用屏幕、不再打开鼠标上报：终端留给 shell
    expect(raw()).not.toContain("\x1b[?1049h");
    expect(raw()).not.toContain("\x1b[?1000h");
  });

  test("dialogs still open when the screen closes return undefined, and later ones are not shown", async () => {
    const { screen: ui } = setup();
    const picked = ui.select("Continue with the new plugins?", [{ label: "Yes", value: true }]);
    const typed = ui.input("Name");
    await sleep(80);
    await ui.close();
    screen = undefined;
    const pending = sleep(300).then(() => "still waiting");
    expect(await Promise.race([picked, pending])).toBeUndefined();
    expect(await Promise.race([typed, pending])).toBeUndefined();
    expect(await Promise.race([ui.select("Again?", [{ label: "Yes", value: true }]), pending])).toBeUndefined();
  });

  test("plugins' status bar segments are shown", async () => {
    const { screen, output } = setup();
    screen.status({ plugins: [{ plugin: "ci", text: "CI passing" }] });
    await until(output, "CI passing");
  });

  test("the cache hit rate shows this request's and the average, at most one decimal", async () => {
    const { screen, output } = setup();
    screen.status({ cache: { last: 0.98765, avg: 0.5 } });
    await until(output, "cache 98.8% (avg 50%)");
  });

  test("plugins' panels are shown above the input", async () => {
    const { screen, output } = setup();
    screen.status({ panels: [{ plugin: "todo", text: "Todos 1/2\n  [x] read\n  [~] edit" }] });
    await until(output, "[~] edit");
    expect(output()).toContain("[x] read");
  });

  test("long choice lists scroll with the selection", async () => {
    const { screen, type, output, clear } = setup();
    const picked = screen.select(
      "Choose a model",
      Array.from({ length: 30 }, (_, i) => ({ label: `model-${i}`, value: i })),
    );
    await until(output, "model-9");
    expect(output()).not.toContain("model-10");
    expect(output()).toContain("↓ 20 more");
    clear();
    await type("\x1b[6~");
    await until(output, "model-10");
    expect(output()).toContain("↑");
    await type("\r");
    expect(await picked).toBe(10);
  });

  test("the current choice is marked and selected when the list opens; the wheel moves the selection", async () => {
    const { screen, type, output, clear } = setup();
    const picked = screen.select(
      "Switch model",
      Array.from({ length: 30 }, (_, i) => ({ label: `model-${i}`, value: i, ...(i === 20 ? { current: true } : {}) })),
    );
    await sleep(80);
    expect(output()).toContain("❯ model-20 ● current");
    clear();
    await type("\x1b[<65;10;10M");
    await type("\x1b[<65;10;10M");
    await type("\x1b[<64;10;10M");
    expect(output()).toContain("❯ model-21");
    await type("\r");
    expect(await picked).toBe(21);
  });

  test("grouped choices show each group's title above its first choice; titles take rows from the list", async () => {
    const { screen, type, output, clear } = setup();
    const picked = screen.select("Switch model", [
      ...Array.from({ length: 6 }, (_, i) => ({ label: `a-${i}`, value: `a${i}`, group: "Alpha" })),
      ...Array.from({ length: 6 }, (_, i) => ({ label: `b-${i}`, value: `b${i}`, group: "Beta" })),
      { label: "Add a model…", value: "add" },
    ]);
    await sleep(80);
    expect(output()).toContain(" Alpha");
    expect(output()).toContain(" Beta");
    // 两个标题各占一行：一屏十行里只放得下 8 项
    expect(output()).toContain("b-1");
    expect(output()).not.toContain("b-2");
    expect(output()).toContain("↓ 5 more");
    clear();
    await type("\x1b[6~");
    expect(output()).toContain("❯ b-4");
    // 打字筛选也看组名（选项的名字里没有 beta）
    await type("beta");
    await until(output, "filter› beta");
    await type("\r");
    expect(await picked).toBe("b0");
  });

  test("esc interrupts while busy; ctrl+c twice exits while idle", async () => {
    const { screen, calls, type } = setup();
    screen.busy("Thinking");
    await sleep(50);
    await type("\x1b");
    await sleep(100);
    expect(calls.interrupt).toBe(1);
    screen.busy(undefined);
    await sleep(50);
    await type("\x03");
    expect(calls.exit).toBe(0);
    await type("\x03");
    expect(calls.exit).toBe(1);
  });

  test("shift+tab goes to the plugin key; the status bar shows plugin segments, context and session usage", async () => {
    const { screen, calls, type, output } = setup();
    await type("ab");
    await type("\x1b[Z");
    expect(calls.keys).toEqual(["shift+tab"]);
    screen.status({
      plugins: [
        { plugin: "jade/modes", text: { text: "plan (shift+tab)", short: "plan", tone: "accent", keep: true } },
        { plugin: "jade/compact", text: { text: "compacts at 136k" } },
      ],
      context: { used: 50_000, limit: 200_000 },
      spent: { input: 1_250_000, output: 40_000 },
    });
    await until(output, "plan (shift+tab)");
    expect(output()).toContain("ctx 50k/200k (25%)");
    expect(output()).toContain("compacts at 136k");
    expect(output()).toContain("session 1.3M in / 40k out");
    // shift+tab 不改输入框
    await type("\r");
    expect(calls.submit).toEqual(["ab"]);
  });

  test("streamed output and logs are printed above the input", async () => {
    const { screen, output } = setup();
    screen.stream("thinking", "pondering\n");
    screen.stream("text", "\n\nfirst line\nsecond");
    screen.endStream();
    screen.log("done");
    await sleep(80);
    const out = output();
    expect(out).toContain("● Thought for 0s ▸");
    expect(out.indexOf("first line")).toBeLessThan(out.indexOf("second"));
    expect(out).toContain("done");
  });

  test("thinking shows where the model is in one row and can be expanded while it is still thinking", async () => {
    const { screen, type, output, clear } = setup();
    screen.stream("thinking", "step one\nstep two\nstep th");
    await until(output, /● Thinking \ds · step th ▸/);
    expect(output()).not.toContain("step one");
    // 很长的一行只显示末尾，跟着模型往前走
    screen.stream("thinking", `ree ${"x".repeat(200)} latest words`);
    await until(output, "latest words ▸");
    // 思考中就能点开：对话区第 1 行在屏幕第 6 行
    clear();
    await type("\x1b[<0;5;6M");
    await type("\x1b[<0;5;6m");
    await until(output, /● Thinking \ds ▾/);
    expect(output()).toContain("step one");
    // 展开着的时候新内容接着出现
    clear();
    screen.stream("thinking", "\nstep four");
    await until(output, "step four");
    screen.endStream();
    await until(output, /● Thought for \ds ▾/);
    clear();
    await type("\x1b[<0;5;6M");
    await type("\x1b[<0;5;6m");
    await until(output, /● Thought for \ds ▸/);
    expect(output()).not.toContain("step one");
  });

  test("the status bar shows the output speed and drops the least useful parts in a narrow window", () => {
    const all = [
      { text: "ask (shift+tab)", short: "ask", shortAt: 6 },
      { text: "ctx 50k/200k (25%)", short: "ctx 25%", shortAt: 4 },
      { text: "42 tok/s", dropAt: 3 },
      { text: "PgUp/PgDn scroll", dropAt: 9 },
    ];
    expect(fitSegments(all, 200).map((s) => s.text)).toEqual(["ask (shift+tab)", "ctx 50k/200k (25%)", "42 tok/s", "PgUp/PgDn scroll"]);
    expect(fitSegments(all, 45).map((s) => s.text)).toEqual(["ask", "ctx 50k/200k (25%)", "42 tok/s"]);
    expect(fitSegments(all, 20).map((s) => s.text)).toEqual(["ask", "ctx 25%"]);
    expect(tail("abcdefghij", 5)).toBe("…ghij");
    expect(tail("中文中文", 5)).toBe("…中文");
  });

  test("hovering the background jobs in the status bar only inverts them: same text, nothing else moves", () => {
    const status = { cwd: "/p", model: "m", context: { used: 50_000, limit: 200_000 } };
    const jobs = [{ id: 1, kind: "agent", title: "look", status: "", done: false, output: "" }];
    const plain = statusSegments(status, jobs, 100);
    const hovered = statusSegments(status, jobs, 100, true);
    expect(hovered.map((s) => s.text)).toEqual(plain.map((s) => s.text));
    expect(plain.find((s) => s.jobs)).toMatchObject({ text: "1 agent", inverse: false });
    expect(hovered.find((s) => s.jobs)).toMatchObject({ text: "1 agent", inverse: true });
  });

  test("a short terminal keeps the input box and status bar on screen while the command menu is open", async () => {
    const { type, output, resize } = setup();
    resize(60, 16);
    await sleep(250);
    await type("/");
    const out = output();
    const lastFrame = out.slice(out.lastIndexOf("jade ·"));
    expect(lastFrame).toContain("╰");
    expect(lastFrame).toContain("ask");
  });

  test("a tool call and its result share one row; progress shows only the latest line", async () => {
    const { screen, type, output, clear } = setup();
    screen.log("● bash(npm test)", { id: "t1" });
    screen.progress("t1", "  │ running 1");
    screen.progress("t1", "  │ running 2");
    await until(output, "running 2");
    expect(output()).not.toContain("running 1");
    clear();
    screen.progress("t1", undefined);
    screen.amend("t1", "⎿ ok (+2 lines)", { details: "    out-1\n    out-2" });
    await until(output, "● bash(npm test) ⎿ ok (+2 lines) ▸");
    expect(output()).not.toContain("running 2");
    expect(output()).not.toContain("out-1");
    clear();
    await type("\x1b[<0;5;6M");
    await type("\x1b[<0;5;6m");
    await until(output, "out-1");
    // 找不到那一项时另起一行
    screen.amend("missing", "⎿ orphan");
    await until(output, "  ⎿ orphan");
  });

  test("a note is rewritten in place, even after later lines", async () => {
    const { screen, output, clear } = setup();
    screen.note!("n1", "retrying in 3s (retry 1)");
    screen.log("after");
    await until(output, "after");
    clear();
    screen.note!("n1", "retrying in 2s (retry 2)");
    await until(output, "retrying in 2s (retry 2)");
    expect(output()).not.toContain("retrying in 3s");
  });

  test("runs fullscreen with a header showing the version, model and directory", async () => {
    const { output, raw } = setup();
    await sleep(80);
    // 第一帧之前先清屏并把光标移到左上角，否则从原来的光标位置画起，整个界面错位
    expect(raw().startsWith("\x1b[?1049h\x1b[2J\x1b[H")).toBe(true);
    const out = output();
    expect(out).toContain("jade v9.9.9");
    expect(out).toContain("session s-123");
    expect(out).toContain("test-model · ~/proj (main)");
  });

  test("the conversation scrolls by itself with PgUp/PgDn and the mouse wheel; typing is unaffected", async () => {
    const { screen, calls, type, output, clear } = setup();
    screen.log(Array.from({ length: 100 }, (_, i) => `line-${i}`).join("\n"));
    await sleep(80);
    expect(output()).toContain("line-99");
    expect(output()).not.toContain("line-50");
    clear();
    await type("\x1b[5~");
    await type("\x1b[5~");
    expect(output()).toContain("line-50");
    expect(output()).toContain("more lines");
    // 往上翻看时来了新输出，看的地方不动
    clear();
    screen.log("newest");
    await sleep(80);
    expect(output()).not.toContain("newest");
    // 滚轮向下，Ctrl+End 回到底部
    clear();
    await type("\x1b[<65;10;10M");
    expect(output()).not.toContain("<65");
    await type("\x1b[1;5F");
    expect(output()).toContain("newest");
    // 鼠标事件不会进输入框
    await type("\x1b[<64;10;10M");
    await type("hi\r");
    expect(calls.submit).toEqual(["hi"]);
  });

  test("clicking a folded line expands and collapses its details", async () => {
    const { screen, type, output, clear } = setup();
    screen.log("first");
    screen.log("  ⎿ summary (+2 lines)", {
      details: "    hidden-1\n    hidden-2",
    });
    screen.log("after");
    await sleep(80);
    expect(output()).toContain("summary (+2 lines) ▸");
    expect(output()).not.toContain("hidden-1");
    // 标题占 5 行（边框和三行：机器人与文字并排），对话区第 2 行在屏幕第 7 行
    clear();
    await type("\x1b[<0;5;7M");
    await type("\x1b[<0;5;7m");
    expect(output()).toContain("hidden-1");
    expect(output()).toContain("▾");
    // 点击展开的内容也能收起；点普通的行没有反应
    clear();
    await type("\x1b[<0;5;8M");
    await type("\x1b[<0;5;8m");
    expect(output()).not.toContain("hidden-1");
    expect(output()).toContain("▸");
    clear();
    await type("\x1b[<0;5;6M");
    await type("\x1b[<0;5;6m");
    expect(output()).not.toContain("hidden-1");
  });

  test("dragging selects text without shift and copies it; a click or ctrl+c clears it without side effects", async () => {
    const { screen, type, raw, calls, clear } = setup();
    screen.log("hello world");
    screen.log("second line", { details: "    hidden-1" });
    await sleep(80);
    const copied = () => [...raw().matchAll(/\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/g)].map((m) => Buffer.from(m[1]!, "base64").toString("utf8"));
    // 对话区第 1 行在屏幕第 6 行，左边空一列：从 "world" 拖到下一行的 "second" 末尾
    await type("\x1b[<0;8;6M");
    await type("\x1b[<32;10;7M");
    await type("\x1b[<32;7;7M");
    expect(raw()).toContain("\x1b[7m");
    await type("\x1b[<0;7;7m");
    expect(copied()).toEqual(["world\nsecond"]);
    expect(raw()).toContain("Copied 12 characters to the clipboard");
    // 拖动结束时不展开那一项
    expect(raw()).not.toContain("hidden-1");
    // 有选中的文字时 Ctrl+C 只取消选中：不中断、不提示退出
    await type("\x03");
    await type("\x03");
    expect(calls.interrupt).toBe(0);
    expect(calls.exit).toBe(0);
    // 再点一下（没有拖动）照常展开
    clear();
    await type("\x1b[<0;5;7M");
    await type("\x1b[<0;5;7m");
    expect(raw()).toContain("hidden-1");
    expect(copied()).toEqual([]);
  });

  test("clicking the session, model, directory or branch in the header copies it", async () => {
    const { type, raw, output } = setup();
    await sleep(80);
    const copied = () => [...raw().matchAll(/\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/g)].map((m) => Buffer.from(m[1]!, "base64").toString("utf8"));
    const lines = output().split("\n");
    // 鼠标的行列从 1 开始：点在字段的第二个字上
    const click = async (text: string) => {
      const y = lines.findIndex((l) => l.includes(text));
      const x = visibleWidth(lines[y]!.slice(0, lines[y]!.indexOf(text))) + 2;
      await type(`\x1b[<0;${x};${y + 1}M`);
      await type(`\x1b[<0;${x};${y + 1}m`);
    };
    await click("s-123");
    await click("test-model");
    await click("~/proj");
    await click("main)");
    expect(copied()).toEqual(["s-123", "test-model", "~/proj", "main"]);
    // 点在字段之间的分隔上不复制
    const y = lines.findIndex((l) => l.includes("test-model"));
    const x = visibleWidth(lines[y]!.slice(0, lines[y]!.indexOf(" · ~/proj"))) + 2;
    await type(`\x1b[<0;${x};${y + 1}M`);
    expect(copied()).toHaveLength(4);
  });

  test("dragging above or below the conversation keeps scrolling and extends the selection until released", async () => {
    const { screen, type, raw, output, clear } = setup();
    screen.log(Array.from({ length: 200 }, (_, i) => `line-${i}`).join("\n"));
    await sleep(80);
    const copied = () => [...raw().matchAll(/\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/g)].map((m) => Buffer.from(m[1]!, "base64").toString("utf8"));
    const numbers = (text: string) => text.split("\n").map((l) => Number(/^line-(\d+)$/.exec(l)?.[1]));
    // 屏幕上出现过的 line-N：自动滚动靠定时器，机器忙时滚得慢，等滚够了再松开，而不是只等固定的时间
    const seen = () => [...output().matchAll(/line-(\d+)/g)].map((m) => Number(m[1]));
    const hold = async (enough: () => boolean) => {
      await sleep(600);
      for (const end = Date.now() + 10_000; !enough() && Date.now() < end; ) await sleep(20);
    };
    // 往上：按在对话区第 5 行，拖到标题上停住不动，终端不再发事件也要接着滚
    const top = Math.min(...seen());
    await type("\x1b[<0;80;10M");
    await type("\x1b[<32;2;2M");
    await hold(() => Math.min(...seen()) <= top - 50);
    await type("\x1b[<0;2;2m");
    const up = numbers(copied()[0]!);
    expect(up.every((n, i) => i === 0 || n === up[i - 1]! + 1)).toBe(true);
    // 一屏大约 30 行；停住不动时也一直在滚，选中的超过一屏
    expect(up.length).toBeGreaterThan(40);
    // 往下：现在翻在上面，按在对话区第 1 行，拖到输入框上
    clear();
    await type("\x1b[<0;2;6M");
    await type("\x1b[<32;80;39M");
    await hold(() => Math.max(...seen()) >= up[0]! + 50);
    await type("\x1b[<0;80;39m");
    const down = numbers(copied()[0]!);
    expect(down[0]).toBe(up[0]);
    expect(down.every((n, i) => i === 0 || n === down[i - 1]! + 1)).toBe(true);
    expect(down.length).toBeGreaterThan(40);
    // 松开之后不再滚（标题里的吉祥物还会眨眼，只看对话区）
    clear();
    await sleep(200);
    expect(output()).not.toMatch(/line-\d+/);
  });

  test("clicks still land on the right line during the full repaint after startup", async () => {
    const { screen, type, output } = setup();
    screen.log("head", { details: "    hidden-1" });
    // 启动后 100ms 起有一帧整帧重画（上下各垫一行），这时候点击换算的行号曾经差一行
    await sleep(120);
    await type("\x1b[<0;5;6M");
    await type("\x1b[<0;5;6m");
    await sleep(100);
    expect(output()).toContain("hidden-1");
  });

  test("clear empties the conversation", async () => {
    const { screen, output, clear } = setup();
    screen.log("old stuff");
    await sleep(80);
    expect(output()).toContain("old stuff");
    clear();
    screen.clear();
    screen.log("fresh");
    await sleep(80);
    expect(output()).toContain("fresh");
    expect(output()).not.toContain("old stuff");
  });

  test("a long preview in an approval dialog is cut by screen rows, so the choices and key hints stay visible", async () => {
    const { screen, type, output, resize, clear } = setup();
    resize(80, 30);
    await sleep(250);
    clear();
    // 每行折成两行屏幕行：按逻辑行截断时底部的选项和提示被裁掉了
    const body = Array.from({ length: 14 }, (_, i) => `${i} ${"x".repeat(105)}`).join("\n");
    const picked = screen.select(
      "Allow edit_file(a.ts)?",
      [
        { label: "Yes", value: 1 },
        { label: "Yes, and always allow", value: 2 },
        { label: "No", value: 3 },
      ],
      { body },
    );
    await until(output, "enter confirm");
    expect(output()).toContain("3. No");
    expect(output()).toContain("more lines · PgDn/PgUp to scroll");
    // PgDn 翻到预览的末尾，批准之前能看完
    for (let i = 0; i < 20 && !output().includes("end of"); i++) await type("\x1b[6~");
    expect(output()).toContain("PgUp to scroll back");
    await type("\r");
    expect(await picked).toBe(1);
  });

  test("clicking in the input moves the cursor there", async () => {
    const { type, calls } = setup();
    await type("hello world");
    // 100×40：输入框的文字在第 37 行，"› " 之后从第 5 列开始；点第 7 列是第 3 个字符前
    await type("\x1b[<0;7;37M");
    await type("\x1b[<0;7;37m");
    await type("X");
    await type("\r");
    expect(calls.submit).toEqual(["heXllo world"]);
  });

  test("dragging in the input selects text without shift and copies it; the cursor stays where the drag ended", async () => {
    const { type, raw, calls } = setup();
    await type("hello world");
    const copied = () => [...raw().matchAll(/\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/g)].map((m) => Buffer.from(m[1]!, "base64").toString("utf8"));
    // 文字从第 5 列开始：从第 1 个字符前拖到第 6 个字符前
    await type("\x1b[<0;5;37M");
    await type("\x1b[<32;8;37M");
    await type("\x1b[<32;10;37M");
    expect(raw()).toContain("\x1b[7m");
    await type("\x1b[<0;10;37m");
    expect(copied()).toEqual(["hello"]);
    expect(raw()).toContain("Copied 5 characters to the clipboard");
    // 有选中时 Ctrl+C 只取消选中，不清空输入
    await type("\x03");
    await type("!");
    await type("\r");
    expect(calls.submit).toEqual(["hello! world"]);
  });

  test("the mouse wheel scrolls a long input instead of the conversation; typing goes back to the cursor", async () => {
    const { screen, type, output, clear } = setup();
    screen.log("conversation-line");
    await sleep(80);
    // 100×40 时输入框最多 10 行。分两次粘贴：一次超过 10 行会折成占位符
    await type(`\x1b[200~${Array.from({ length: 10 }, (_, i) => `row-${i}`).join("\n")}\n\x1b[201~`);
    await type(`\x1b[200~${Array.from({ length: 10 }, (_, i) => `row-${i + 10}`).join("\n")}\x1b[201~`);
    await until(output, "row-19");
    expect(output()).not.toContain("row-5\n");
    clear();
    // 输入框文字占第 28 到 37 行
    await type("\x1b[<64;10;30M");
    await type("\x1b[<64;10;30M");
    await until(output, "row-4");
    expect(output()).not.toContain("more lines");
    clear();
    await type("X");
    await until(output, "row-19X");
  });

  test("a long paste is one placeholder in the input and is sent in full", async () => {
    const { type, output, calls, clear } = setup();
    const log = Array.from({ length: 30 }, (_, i) => `log-${i}`).join("\r\n");
    await type("see ");
    await type(`\x1b[200~${log}\x1b[201~`);
    await type(" and ");
    await type(`\x1b[200~${"x".repeat(3000)}\x1b[201~`);
    await sleep(50);
    expect(output()).toContain("see [Pasted text #1 +30 lines] and [Pasted text #2 3000 chars]");
    expect(output()).not.toContain("log-29");
    await type("\r");
    expect(calls.submit).toEqual([`see ${log.replaceAll("\r\n", "\n")} and ${"x".repeat(3000)}`]);

    // 发出去之后不再留着原文：下一段粘贴从 #1 重新编号，照样发送全文
    clear();
    await type(`\x1b[200~${"y".repeat(3000)}\x1b[201~`);
    await sleep(50);
    expect(output()).toContain("[Pasted text #1 3000 chars]");
    await type("\r");
    expect(calls.submit.at(-1)).toBe("y".repeat(3000));
  });

  test("ctrl+o expands and collapses the latest foldable item", async () => {
    const { screen, type, output, clear } = setup();
    screen.log("● bash(ls)", { id: "t1", details: "    hidden-1" });
    screen.log("plain line");
    await sleep(80);
    expect(output()).not.toContain("hidden-1");
    await type("\x0f");
    expect(output()).toContain("hidden-1");
    clear();
    await type("\x0f");
    expect(output()).not.toContain("hidden-1");
  });

  test("esc clears the input only when pressed twice, and the cleared text can be recalled", async () => {
    const { type, output, calls } = setup();
    await type("a long draft");
    // 两次 esc 隔了 1.5 秒以上就不算连按：机器卡住时测试自己会超过它，这时后一次算新的第一次，再按
    for (let attempt = 0; attempt < 5; attempt++) {
      await type("\x1b");
      await until(output, "Press Esc again to clear");
      const first = Date.now();
      await type("\x1b");
      if (Date.now() - first < 1000) break;
    }
    await type("\r");
    expect(calls.submit).toEqual([]);
    await type("\x1b[A");
    await type("\r");
    expect(calls.submit).toEqual(["a long draft"]);
  });
});
