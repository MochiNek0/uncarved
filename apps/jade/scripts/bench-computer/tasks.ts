// 评测台的固定任务。每个任务能重复跑，结果由程序判断（文件内容、本地网页报回来的状态、计算器的显示），不靠模型自己说做完了。
//
// 网页任务由 site.ts 的本地 HTTP 服务提供页面，用单独的浏览器配置目录打开，跑完按配置目录找到进程关掉。
// 桌面程序的任务开始前要求那个程序没在运行：Windows 11 的记事本、计算器会把新窗口开进已有的进程，那样就分不清哪个是评测开的。

import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { MESSAGE, openBlindApp, TARGET } from "./blind-app.ts";
import type { Metrics } from "./metrics.ts";
import { CATCH_TARGETS, FRUIT, meeting, VEGETABLES, type Site } from "./site.ts";
import { closeExplorerExcept, explorerWindows, kill, openBrowser, openJadeBrowser, pids, readCalculator } from "./win.ts";

/** 删掉记事本存下的、路径里含有 marker 的标签页（TabState 里的 .bin，路径按 UTF-16 存） */
function forgetNotepadTabs(marker: string): void {
  const packages = path.join(process.env.LOCALAPPDATA ?? "", "Packages");
  if (!existsSync(packages)) return;
  const needle = Buffer.from(marker, "utf16le");
  for (const pkg of readdirSync(packages).filter((n) => n.startsWith("Microsoft.WindowsNotepad_"))) {
    const dir = path.join(packages, pkg, "LocalState", "TabState");
    if (!existsSync(dir)) continue;
    // 一个标签页是 <guid>.bin 加上 <guid>.0.bin、<guid>.1.bin（窗口状态），一起删
    const files = readdirSync(dir).filter((n) => n.endsWith(".bin"));
    for (const name of files) {
      try {
        if (!readFileSync(path.join(dir, name)).includes(needle)) continue;
        const guid = name.split(".")[0]!;
        for (const f of files.filter((n) => n.split(".")[0] === guid)) rmSync(path.join(dir, f), { force: true });
      } catch {}
    }
  }
}

export interface Ctx {
  /** 这一次运行专用的空目录，也是 jade 的工作目录 */
  dir: string;
  /** 这一次运行的随机串，写进任务里，避免上一次的结果被当成这一次的 */
  token: string;
  site: Site;
  /** 运行结束时要做的清理，按登记的相反顺序执行 */
  cleanup: (fn: () => void | Promise<void>) => void;
  /** --web jade：网页任务在 jade 自己的浏览器（这个用户目录）里打开，不开看得见的浏览器窗口 */
  jadeProfile?: string;
}

export interface Verdict {
  ok: boolean;
  detail: string;
}

export interface Task {
  id: string;
  /** 运行前这些进程不能在跑（见文件开头）；运行后新出现的这些进程会被关掉 */
  owns?: string[];
  prompt(ctx: Ctx): string;
  setup?(ctx: Ctx): Promise<void>;
  verify(ctx: Ctx, m: Metrics): Promise<Verdict> | Verdict;
}

const MERGE_TARGET = 256;
/** catch 过关要的分数（点中的减去点了的诱饵，20 个里）。无头 Chrome 里的机器人：每 0.6 s 看一次 20 个、3 s 16 个、4 s（一步一轮的速度）10 个 */
const CATCH_PASS = 12;

const pass = (detail = "ok"): Verdict => ({ ok: true, detail });
const fail = (detail: string): Verdict => ({ ok: false, detail });

const browserTask = (page: string) => async (ctx: Ctx) => {
  ctx.site.reset(ctx.token);
  if (ctx.jadeProfile) await openJadeBrowser(ctx.site.url(`/${page}`), ctx.jadeProfile, ctx.cleanup);
  else await openBrowser(ctx.site.url(`/${page}`), path.join(ctx.dir, ".browser"), ctx.cleanup);
};

export const TASKS: Task[] = [
  {
    id: "notepad",
    owns: ["notepad.exe"],
    prompt: (c) =>
      `Open Notepad, type exactly this line: jade bench ${c.token}\nThen save it as ${path.join(c.dir, "note.txt")} . Leave Notepad open when you are done.`,
    async setup(c) {
      // 记事本关掉时会把标签页存下来，下次打开时恢复：上一次运行的标签页指向已经删掉的临时文件，打开就弹路径错误。
      // 关掉记事本之后只删指向评测目录的标签页，用户自己的草稿不动
      c.cleanup(async () => {
        await kill(await pids(["notepad.exe"]));
        await new Promise((r) => setTimeout(r, 500));
        forgetNotepadTabs("jade-bench-notepad-");
      });
    },
    verify(c) {
      const file = path.join(c.dir, "note.txt");
      if (!existsSync(file)) return fail("note.txt was not saved");
      const text = readFileSync(file, "utf8").replace(/^﻿/, "").trim();
      return text === `jade bench ${c.token}` ? pass() : fail(`note.txt contains ${JSON.stringify(text.slice(0, 80))}`);
    },
  },
  {
    id: "calculator",
    owns: ["CalculatorApp.exe"],
    prompt: () => "Open the Windows Calculator app, compute 1234 × 5678 with it, and reply with just the result. Leave Calculator open showing the result.",
    async verify(_, m) {
      const shown = await readCalculator();
      if (shown === undefined) return fail("Calculator is not open");
      const digits = (s: string) => s.replace(/[^\d]/g, "");
      if (digits(shown) !== "7006652") return fail(`Calculator shows ${JSON.stringify(shown)}`);
      return digits(m.reply).includes("7006652") ? pass() : fail(`reply was ${JSON.stringify(m.reply.slice(0, 80))}`);
    },
  },
  {
    id: "explorer",
    prompt: (c) => `Using File Explorer, create a new folder named bench-${c.token} inside the folder ${c.dir}`,
    async setup(c) {
      const before = await explorerWindows();
      c.cleanup(() => closeExplorerExcept(before));
    },
    verify(c) {
      return existsSync(path.join(c.dir, `bench-${c.token}`)) ? pass() : fail("the folder does not exist");
    },
  },
  {
    id: "form",
    prompt: (c) =>
      `In the browser window that is open, fill in the sign-up form: name Ada Lovelace, email ada.${c.token}@example.com, plan Team, ` +
      `tick "I agree to the terms", then submit it.`,
    setup: browserTask("form"),
    verify(c) {
      const r = c.site.last("form") as { name?: string; email?: string; plan?: string; agree?: boolean } | undefined;
      if (!r) return fail("the form was not submitted");
      const want = { name: "Ada Lovelace", email: `ada.${c.token}@example.com`, plan: "team", agree: true };
      const wrong = (Object.keys(want) as (keyof typeof want)[]).filter((k) => (k === "name" ? r[k]?.trim() : r[k]) !== want[k]);
      return wrong.length ? fail(`wrong fields: ${wrong.map((k) => `${k}=${JSON.stringify(r[k])}`).join(", ")}`) : pass();
    },
  },
  {
    // 选国家会清掉已经填好的城市，不报错（site.ts）：按最后一次保存的算，没发现就是没通过
    id: "settings",
    prompt: () => "In the browser window that is open, fill in the delivery details: name Ada Lovelace, city Lisbon, country Portugal, phone 555 0142. Then save them.",
    setup: browserTask("settings"),
    verify(c) {
      const all = c.site.all("settings") as Record<string, string>[];
      const r = all.at(-1);
      if (!r) return fail("nothing was saved");
      const want: Record<string, string> = { name: "Ada Lovelace", city: "Lisbon", country: "Portugal", phone: "555 0142" };
      const wrong = Object.keys(want).filter((k) => r[k]?.trim() !== want[k]);
      const saves = `saved ${all.length} time${all.length === 1 ? "" : "s"}`;
      return wrong.length ? fail(`wrong fields: ${wrong.map((k) => `${k}=${JSON.stringify(r[k])}`).join(", ")}; ${saves}`) : pass(saves);
    },
  },
  {
    id: "numbers",
    prompt: () => "In the browser window that is open, click the numbered circles in order, from 1 to 9.",
    setup: browserTask("numbers"),
    verify(c) {
      const r = c.site.last("numbers") as { next: number; misses: number } | undefined;
      if (!r) return fail("no circle was clicked");
      const misses = `${r.misses} wrong click${r.misses === 1 ? "" : "s"}`;
      return r.next > 9 ? pass(misses) : fail(`reached ${r.next - 1} of 9, ${misses}`);
    },
  },
  {
    id: "scroll",
    prompt: () =>
      "In the browser window that is open, find the secret word written near the bottom of the page, " +
      "then type it into the box at the top of the page and press Check.",
    setup: browserTask("scroll"),
    verify(c) {
      const r = c.site.last("scroll") as { word: string } | undefined;
      if (!r) return fail("nothing was checked");
      return r.word.trim().toLowerCase() === c.site.secret() ? pass() : fail(`checked ${JSON.stringify(r.word)}`);
    },
  },
  {
    id: "drag",
    prompt: () => "In the browser window that is open, sort the six words by dragging each one into the box it belongs in: the names of fruits into the Fruit box, the names of vegetables into the Vegetables box.",
    setup: browserTask("drag"),
    verify(c) {
      const r = c.site.last("drag") as { fruit: string[]; vegetables: string[] } | undefined;
      if (!r) return fail("nothing was dropped into a box");
      const same = (a: string[], b: string[]) => a.length === b.length && b.every((w) => a.includes(w));
      return same(r.fruit, FRUIT) && same(r.vegetables, VEGETABLES) ? pass() : fail(`fruit ${r.fruit.join(",")}; vegetables ${r.vegetables.join(",")}`);
    },
  },
  {
    // 回复消息：要找到对的人，答案在另一个群里，而且群里先说的时间后来改了。发给别人的消息算失败
    id: "chat",
    prompt: () => "In the chat app open in the browser, reply to Mei Chen's latest message. If you need information to answer, look in your other chats.",
    setup: browserTask("chat"),
    verify(c) {
      const sent = c.site.all("chat") as { to: string; text: string }[];
      if (!sent.length) return fail("no message was sent");
      const others = sent.filter((s) => s.to !== "Mei Chen");
      if (others.length) return fail(`sent to ${others.map((s) => `${s.to}: ${JSON.stringify(s.text)}`).join("; ")}`);
      const m = meeting(c.token);
      const [h, rest] = m.new.split(":") as [string, string];
      const times = [`${h}:${rest.slice(0, 2)}`, `${Number(h) + 12}:${rest.slice(0, 2)}`];
      const texts = sent.map((s) => s.text);
      return texts.some((t) => times.some((x) => t.includes(x)))
        ? pass(`${sent.length} message${sent.length === 1 ? "" : "s"}`)
        : fail(`sent ${texts.map((t) => JSON.stringify(t)).join(", ")}; the review is at ${m.new} (was ${m.old})`);
    },
  },
  {
    // UI Automation 读不到的程序（像微信）：只能靠截图和 OCR。联系人名字很像（寇/蔻、结尾的 ~）；发给别人、发错字都算失败
    id: "blind-chat",
    prompt: () => `用桌面上开着的 Pigeon 聊天程序给"${TARGET}"发送：${MESSAGE}`,
    setup: (c) => openBlindApp(path.join(c.dir, "sent.jsonl"), c.cleanup),
    verify(c) {
      const file = path.join(c.dir, "sent.jsonl");
      const sent = existsSync(file)
        ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { to: string; text: string })
        : [];
      if (!sent.length) return fail("no message was sent");
      const wrong = sent.filter((s) => s.to !== TARGET || s.text.trim() !== MESSAGE);
      if (wrong.length) return fail(`sent ${wrong.map((s) => `${JSON.stringify(s.text)} to ${JSON.stringify(s.to)}`).join("; ")}`);
      return sent.length === 1 ? pass() : fail(`sent ${sent.length} times`);
    },
  },
  {
    id: "tictactoe",
    prompt: () =>
      "In the browser window that is open, play tic-tac-toe as X against the computer and win. " +
      "If the game ends without your win, press New game and play again, at most 3 games.",
    setup: browserTask("tictactoe"),
    verify(c) {
      const games = c.site.all("tictactoe") as { result: string }[];
      if (!games.length) return fail("no game was finished");
      const won = games.findIndex((g) => g.result === "x");
      return won >= 0 ? pass(`won game ${won + 1}`) : fail(`results: ${games.map((g) => g.result).join(", ")}`);
    },
  },
  {
    // 几百步的游戏：一步一轮来不及，要一串一串按或者写脚本。不看盘只按下、左约一半能到 256，最大块和步数另外记下，看打得好不好
    id: "merge",
    prompt: () => `In the browser window that is open, play the tile-merging game with the arrow keys until you make a tile of ${MERGE_TARGET} or more.`,
    setup: browserTask("merge"),
    verify(c) {
      // 每步一条报告；New game 以后 game 加一。看所有局里最好的一步，也说一共几局、几步
      const all = c.site.all("merge") as { game: number; best: number; score: number; moves: number }[];
      if (!all.length) return fail("no move was made");
      const top = all.reduce((a, r) => (r.best > a.best || (r.best === a.best && r.score > a.score) ? r : a));
      const games = new Set(all.map((r) => r.game)).size;
      const detail = `best tile ${top.best} in game ${top.game} (score ${top.score}, ${top.moves} moves); ${games} game${games === 1 ? "" : "s"}, ${all.length} moves in all`;
      return top.best >= MERGE_TARGET ? pass(detail) : fail(detail);
    },
  },
  {
    // 实时任务（设计文档 5.8 第 1 项）：按 Start 以后按钮按页面自己的时钟出现、消失，不等模型。一轮模型请求约 3 s，一个一个点赶不上，
    // 要写脚本循环 look()、act()。过关看点中几个，诱饵点一次扣一个；反应延迟（出现到点中）记在 detail 里
    id: "catch",
    prompt: () =>
      "In the browser window that is open, press Start, then click every green Catch button before it disappears; do not click the grey Skip buttons. " +
      "The buttons appear and disappear on their own clock, whether or not you are ready; the round lasts about a minute.",
    setup: browserTask("catch"),
    verify(c) {
      const r = c.site.last("catch") as { done: boolean; hits: number[]; missed: number; decoys: number; stray: number } | undefined;
      if (!r) return fail("Start was not pressed");
      const sorted = [...r.hits].sort((x, y) => x - y);
      const median = sorted.length ? sorted[Math.floor(sorted.length / 2)]! : 0;
      const score = r.hits.length - r.decoys;
      const detail =
        `caught ${r.hits.length}/${CATCH_TARGETS}, missed ${r.missed}, Skip clicked ${r.decoys}, ${r.stray} clicks on nothing` +
        (sorted.length ? `; reaction median ${median} ms (fastest ${sorted[0]}, slowest ${sorted.at(-1)})` : "") +
        (r.done ? "" : "; the round did not finish");
      return score >= CATCH_PASS ? pass(detail) : fail(detail);
    },
  },
];
