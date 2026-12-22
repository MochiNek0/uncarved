import { expect, test } from "bun:test";
import { PassThrough, Writable } from "node:stream";
import { tuiScreen } from "../plugins/tui/tui.ts";

/**
 * 分成每次 15 ms 的小段等：机器忙时事件循环卡住一下，单独一个 80 ms 的定时器一恢复就到点，界面自己的定时器还没轮到，断言就看到旧画面；
 * 分段等时卡住的只算掉一段，后面每段都给界面留出处理按键、画下一帧的机会
 */
const sleep = async (ms: number) => {
  for (let left = ms; left > 0; left -= 15) await new Promise((r) => setTimeout(r, Math.min(15, left)));
};

/** 反复试一个条件直到成立或者超时：后台分批做的事（重新折行）在负载下不一定按固定的时间做完 */
async function until(check: () => boolean, ms = 20_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting for a condition");
    await sleep(25);
  }
}

/** 极简终端：只跟踪光标行列和每行文字，够判断光标落在哪一行 */
class Vt {
  lines: string[];
  row = 0;
  col = 0;
  visible = true;
  cols: number;
  rows: number;
  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.lines = Array.from({ length: rows }, () => "");
  }
  resize(cols: number, rows: number) {
    // 像大多数终端：变矮时从顶部丢行（光标跟着上移），变高时在底部加空行
    while (this.lines.length > rows) {
      if (this.row > 0 && this.lines.length - 1 > this.row) this.lines.pop();
      else {
        this.lines.shift();
        this.row = Math.max(0, this.row - 1);
      }
    }
    while (this.lines.length < rows) this.lines.push("");
    this.cols = cols;
    this.rows = rows;
    this.row = Math.min(this.row, rows - 1);
    this.col = Math.min(this.col, cols - 1);
  }
  #put(ch: string) {
    let l = this.lines[this.row]!.padEnd(this.col, " ");
    l = l.slice(0, this.col) + ch + l.slice(this.col + 1);
    this.lines[this.row] = l;
    this.col = Math.min(this.col + 1, this.cols - 1);
  }
  #lf() {
    if (this.row === this.rows - 1) {
      this.lines.shift();
      this.lines.push("");
    } else this.row++;
  }
  write(s: string) {
    const re = /\x1b\[([?0-9;]*)([A-Za-z])|\x1b\][^\x07]*\x07|\x1b([78c])|([\s\S])/g;
    for (const m of s.matchAll(re)) {
      if (m[4] !== undefined) {
        const ch = m[4];
        if (ch === "\n") {
          this.#lf();
          this.col = 0;
        }
        else if (ch === "\r") this.col = 0;
        else if (ch >= " ") this.#put(ch);
        continue;
      }
      if (m[2] === undefined) continue;
      const p = m[1]!;
      const n = p === "" ? 1 : Number(p.split(";")[0]);
      switch (m[2]) {
        case "A":
          this.row = Math.max(0, this.row - n);
          break;
        case "B":
          this.row = Math.min(this.rows - 1, this.row + n);
          break;
        case "E":
          this.col = 0;
          this.row = Math.min(this.rows - 1, this.row + n);
          break;
        case "G":
          this.col = n - 1;
          break;
        case "H": {
          const [r, c] = p.split(";").map((x) => Number(x || 1));
          this.row = (r ?? 1) - 1;
          this.col = (c ?? 1) - 1;
          break;
        }
        case "J":
          if (p === "2" || p === "3") this.lines = this.lines.map(() => "");
          break;
        case "K":
          if (p === "2") this.lines[this.row] = "";
          else this.lines[this.row] = this.lines[this.row]!.slice(0, this.col);
          break;
        case "h":
        case "l":
          if (p === "?25") this.visible = m[2] === "h";
          break;
      }
    }
  }
}

// 窗口尺寸变化后（切到别的终端标签页再切回来常常会这样）有一帧整帧重画，上下各垫一行；
// 下一帧去掉垫行时光标曾经用的还是重画那一帧的布局，停在输入行下面一行
test("the terminal cursor stays on the input line after the window is resized", async () => {
  const vt = new Vt(100, 40);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const stdout = Object.assign(
    new Writable({
      write(chunk, _e, done) {
        vt.write(chunk.toString());
        done();
      },
    }),
    { isTTY: true, columns: 100, rows: 40 },
  );
  const screen = tuiScreen({
    status: { cwd: "~/p", model: "m", session: "s" },
    version: "1",
    commands: [],
    handlers: { submit() {}, interrupt() {}, exit() {} },
    io: { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream },
  });
  try {
    const at = () => ({ input: vt.lines.findIndex((l) => l.includes("› hello")), cursor: vt.row, col: vt.col, shown: vt.visible });
    stdin.write("hello");
    // 启动后 100ms 也有一帧整帧重画
    await sleep(400);
    await until(() => at().input === 36 && at().cursor === 36).catch(() => {});
    expect(at()).toEqual({ input: 36, cursor: 36, col: 9, shown: true });
    for (const [c, r] of [
      [100, 30],
      [100, 40],
      [80, 40],
      [100, 40],
    ] as const) {
      vt.resize(c, r);
      Object.assign(stdout, { columns: c, rows: r });
      stdout.emit("resize");
      await sleep(30);
    }
    await sleep(400);
    await until(() => at().input === 36 && at().cursor === 36).catch(() => {});
    expect(at()).toEqual({ input: 36, cursor: 36, col: 9, shown: true });
  } finally {
    await screen.close();
  }
});

/** 接上 Vt 的界面；writes 记下每次写进终端的内容 */
function mountVt(cols: number, rows: number) {
  const vt = new Vt(cols, rows);
  const writes: string[] = [];
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const stdout = Object.assign(
    new Writable({
      write(chunk, _e, done) {
        writes.push(chunk.toString());
        vt.write(chunk.toString());
        done();
      },
    }),
    { isTTY: true, columns: cols, rows },
  );
  const screen = tuiScreen({
    status: { cwd: "~/p", model: "m", session: "s" },
    version: "1",
    commands: [],
    handlers: { submit() {}, interrupt() {}, exit() {} },
    io: { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream },
  });
  const resize = (c: number, r: number) => {
    vt.resize(c, r);
    Object.assign(stdout, { columns: c, rows: r });
    stdout.emit("resize");
  };
  return { vt, writes, stdin, screen, resize };
}

// 拖动窗口时一连串的 resize 事件：Ink 每个事件都按旧布局画一帧，Windows 上每帧还清屏，画面一直闪
// 拖动时终端会按新宽度把旧的一帧重新折行（边框断开、错位）：每隔一段按新尺寸整帧重画，但不是每个事件都画（Windows 上每帧清屏）
test("dragging the window repaints at the new size now and then, not on every event", async () => {
  const { vt, writes, stdin, screen, resize } = mountVt(100, 40);
  try {
    stdin.write("hello");
    // 运行中每 50ms 本来就要重画一帧
    screen.busy("Working");
    await sleep(300);
    writes.length = 0;
    // 20 个事件、每 10ms 一个
    const t0 = Date.now();
    for (let i = 0; i < 20; i++) {
      resize(100 - i, 40 - Math.floor(i / 2));
      await sleep(10);
    }
    const during = writes.join("").split("\x1b[2J").length - 1;
    expect(during).toBeGreaterThan(0);
    // 每次整帧重画最多两次清屏（重画那帧和恢复那帧）；正常时远少于事件数。
    // 重画按时间来（每 200ms 一次，停 100ms 也算停下）：机器忙、这一串拖得更久时，该画的次数跟着变多
    expect(during).toBeLessThanOrEqual(Math.max(8, 2 * Math.ceil((Date.now() - t0) / 100)));
    await sleep(400);
    const input = vt.lines.findIndex((l) => l.includes("› hello"));
    expect(input).toBeGreaterThan(-1);
    expect({ cursor: vt.row, col: vt.col }).toEqual({ cursor: input, col: 9 });
    // 停下之后恢复正常：运行中的帧不再每帧清屏
    writes.length = 0;
    await sleep(300);
    expect(writes.join("")).not.toContain("\x1b[2J");
  } finally {
    await screen.close();
  }
});

// 运行中每 50ms 一帧：重画那次提交要是被节流推迟，就会和下一次合并掉（没有重画），或者连画几帧比终端高的（每帧清屏）
// 不按固定时间等：机器很忙的时候（加压时见过按键 400ms 后才处理）要么重画还没开始就检查了，
// 要么上一次的恢复帧还没写出去，落到下一次里多算一次清屏。所以等到这次清屏之后又画出一帧不清屏的普通帧，才算这次重画做完
const CLEAR = "\x1b[2J";
const settled = (writes: string[]) => {
  const last = writes.findLastIndex((w) => w.includes(CLEAR));
  return last >= 0 && writes.slice(last + 1).some((w) => w.length > 50 && !w.includes(CLEAR));
};
test("ctrl+l repaints the whole screen once, also while busy", async () => {
  const { writes, stdin, screen } = mountVt(100, 40);
  try {
    screen.busy("Working");
    // 启动时那次清屏之后，运行中的帧已经在正常画了
    await until(() => settled(writes), 10_000);
    for (let i = 0; i < 3; i++) {
      writes.length = 0;
      stdin.write("\x0c");
      await until(() => settled(writes), 10_000);
      const clears = writes.join("").split(CLEAR).length - 1;
      expect(clears).toBeGreaterThan(0);
      expect(clears).toBeLessThanOrEqual(2);
    }
  } finally {
    await screen.close();
  }
  // 每次都等重画做完，机器很忙时一轮可能要好几秒，四轮加起来会远超默认的 5 秒
}, 45_000);

// 宽度变了先折看得见的最后一段，前面的在后台补上：底部马上画出来，翻到最上面也还是完整的
test("after a width change the whole long transcript is still there", async () => {
  const { vt, stdin, screen, resize } = mountVt(100, 40);
  try {
    for (let i = 0; i < 3000; i++) screen.log(`row ${i} ${"x".repeat(i % 120)}`);
    await sleep(300);
    resize(70, 40);
    // 宽度变了先折看得见的最后一段：底部马上画出来
    await until(() => vt.lines.some((l) => l.includes("row 2999 ")));
    // 最前面的是最后一批折的，而且每补一批都会把 scroll 当成"离底部的距离"保持不动，
    // 所以跳到最上面要等整份都折完才真的到顶：反复跳，跳到 row 1/row 2 出现为止
    await until(() => {
      stdin.write("\x1b[1;5H"); // ctrl+home
      return vt.lines.some((l) => /\brow 1\b/.test(l)) && vt.lines.some((l) => /\brow 2\b/.test(l));
    });
  } finally {
    await screen.close();
  }
});

// 翻上去之后最后一行用来提示，能看见的少一行：最上面那行也要能翻到
test("ctrl+home shows the very first line", async () => {
  const { vt, stdin, screen } = mountVt(100, 40);
  try {
    for (let i = 0; i < 200; i++) screen.log(`row ${i}`);
    await sleep(300);
    stdin.write("\x1b[1;5H"); // ctrl+home
    await sleep(300);
    expect(vt.lines.some((l) => /\brow 0\b/.test(l))).toBe(true);
    expect(vt.lines.some((l) => l.includes("more lines"))).toBe(true);
  } finally {
    await screen.close();
  }
});

// 运行中只有转圈的 Spinner 自己每 100ms 重画；输入框没有跟着提交时 Ink 认为没人要光标，把它藏起来
test("the terminal cursor stays visible while the spinner ticks", async () => {
  const vt = new Vt(100, 40);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const stdout = Object.assign(
    new Writable({
      write(chunk, _e, done) {
        vt.write(chunk.toString());
        done();
      },
    }),
    { isTTY: true, columns: 100, rows: 40 },
  );
  const screen = tuiScreen({
    status: { cwd: "~/p", model: "m", session: "s" },
    version: "1",
    commands: [],
    handlers: { submit() {}, interrupt() {}, exit() {} },
    io: { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream },
  });
  try {
    stdin.write("hello");
    screen.busy("Working");
    await sleep(400);
    const input = vt.lines.findIndex((l) => l.includes("› hello"));
    expect({ cursor: vt.row, col: vt.col, shown: vt.visible }).toEqual({ cursor: input, col: 9, shown: true });
  } finally {
    await screen.close();
  }
});

// 弹出输入框时下面的主输入框还在，也用着 useCursor；它没有焦点，每次提交都会把光标位置设成"不显示"，盖掉输入框设的位置
test("the terminal cursor sits in an input dialog while it is open", async () => {
  const vt = new Vt(100, 40);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const stdout = Object.assign(
    new Writable({
      write(chunk, _e, done) {
        vt.write(chunk.toString());
        done();
      },
    }),
    { isTTY: true, columns: 100, rows: 40 },
  );
  const screen = tuiScreen({
    status: { cwd: "~/p", model: "m", session: "s" },
    version: "1",
    commands: [],
    handlers: { submit() {}, interrupt() {}, exit() {} },
    io: { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream },
  });
  try {
    await sleep(200);
    const answer = screen.input("Model name", { initial: "abc" });
    await sleep(400);
    const line = vt.lines.findIndex((l) => l.includes("› abc"));
    expect(line).toBeGreaterThan(-1);
    expect({ cursor: vt.row, col: vt.col, shown: vt.visible }).toEqual({ cursor: line, col: vt.lines[line]!.indexOf("› abc") + 5, shown: true });
    // 打字之后（只有输入框重画）光标也跟着走
    stdin.write("d");
    await sleep(200);
    expect({ cursor: vt.row, col: vt.col, shown: vt.visible }).toEqual({ cursor: line, col: vt.lines[line]!.indexOf("› abcd") + 6, shown: true });
    stdin.write("\r");
    expect(await answer).toBe("abcd");
    // 关掉之后回到主输入框
    stdin.write("hi");
    await sleep(300);
    const input = vt.lines.findIndex((l) => l.includes("› hi"));
    expect({ cursor: vt.row, col: vt.col, shown: vt.visible }).toEqual({ cursor: input, col: vt.lines[input]!.indexOf("› hi") + 4, shown: true });
  } finally {
    await screen.close();
  }
});
