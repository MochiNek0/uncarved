// computer-use 的评测台：固定任务（bench-computer/tasks.ts）各跑几次，记成功与否、轮数、token、耗时、日志大小，
// 和上一次的结果比较。设计和要比较的东西见 docs/design/computer-use.md 第 5 节。
//
//   bun scripts/bench-computer.ts [--tasks notepad,form] [--runs 3] [--mode yolo|auto] [--label <name>]
//                                 [--timeout <minutes>] [--baseline <report.json>] [--keep] [--list]
//                                 [--computer labels=false,ring=false] [--web window|jade]
//
// 它真的会操作这台电脑：运行期间别碰键鼠，鼠标移到屏幕左上角能停下当前任务（computer 工具的急停）。
// 每次运行用 jade -p --json，JADE_COMPUTER=1，临时 JADE_HOME（从 ~/.jade 或 $JADE_HOME 复制 .env、.credentials.json、models.json、config.json，
// 审批模式由 --mode 决定），工作目录是一个新的空目录。模型就是 models.json 里当前的那个。
// 结果写到 <JADE_HOME>/bench/computer/<时间>-<label>/：report.json 和每次运行的会话日志。

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { childSessions, metrics, parseLog, summarize, table, timeTable, type Report, type RunResult } from "./bench-computer/metrics.ts";
import { startSite } from "./bench-computer/site.ts";
import { TASKS, type Ctx, type Task } from "./bench-computer/tasks.ts";
import { kill, killTree, pids } from "./bench-computer/win.ts";
import { browserProfile } from "../plugins/computer/jade-browser.ts";

const SUFFIX = "\n\nUse the use_computer tool for this task, and no other tool.";

function args() {
  const a = process.argv.slice(2);
  const get = (name: string) => {
    const i = a.indexOf(name);
    if (i < 0) return undefined;
    const v = a[i + 1];
    // 漏写了值（例如 --baseline 后面没给文件）时报错，不悄悄当作没给
    if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a value`);
    return v;
  };
  const mode = get("--mode") ?? "yolo";
  if (mode !== "yolo" && mode !== "auto") throw new Error("--mode must be yolo or auto");
  const ids = get("--tasks")?.split(",");
  const unknown = ids?.filter((id) => !TASKS.some((t) => t.id === id));
  if (unknown?.length) throw new Error(`unknown tasks: ${unknown.join(", ")} (have ${TASKS.map((t) => t.id).join(", ")})`);
  return {
    tasks: ids ? TASKS.filter((t) => ids.includes(t.id)) : TASKS,
    runs: Number(get("--runs") ?? 1),
    mode,
    label: get("--label") ?? mode,
    timeoutMs: Number(get("--timeout") ?? 5) * 60_000,
    baseline: get("--baseline"),
    // 合进这次的 config.json 的 "jade/computer"，例如 labels=false,ring=false（比较截图上画不画编号、红圈）
    computer: Object.fromEntries(
      (get("--computer")?.split(",") ?? []).map((kv) => {
        const [k, v] = kv.split("=");
        if (!k || v === undefined) throw new Error("--computer takes key=value,key=value");
        return [k, v === "true" ? true : v === "false" ? false : v];
      }),
    ) as Record<string, unknown>,
    keep: a.includes("--keep"),
    list: a.includes("--list"),
    // 网页任务在哪里开：window 是一个看得见的浏览器窗口（以前的做法），jade 是 jade 自己的无头浏览器（jade-browser.ts）
    web: web(get("--web") ?? "window"),
  };
}

function web(v: string): "window" | "jade" {
  if (v !== "window" && v !== "jade") throw new Error("--web must be window or jade");
  return v;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 删目录：浏览器、记事本刚关掉时文件可能还被占着，多试几次，删不掉就留着 */
async function remove(dir: string): Promise<void> {
  for (let i = 0; i < 5; i++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await sleep(1000);
    }
  }
}

/** 跑一次 jade -p --json；超时就连同子进程一起结束 */
function runJade(prompt: string, cwd: string, home: string, timeoutMs: number): Promise<{ stdout: string; stderr: string; timedOut: boolean }> {
  const bin = path.resolve(import.meta.dir, "../bin/jade.js");
  const child = spawn(process.execPath, [bin, "-p", "--json", prompt], {
    cwd,
    env: { ...process.env, JADE_HOME: home, JADE_COMPUTER: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => {
    stderr += d;
    process.stderr.write(`    ${String(d).trimEnd().replace(/\n/g, "\n    ")}\n`);
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid) void killTree(child.pid);
  }, timeoutMs);
  return new Promise((resolve) =>
    child.on("close", () => {
      clearTimeout(timer);
      resolve({ stdout, stderr, timedOut });
    }),
  );
}

/** 这次运行的会话日志：优先用 --json 给的会话 ID，被杀掉时取 since 之后最新的那份 */
function findLog(home: string, stdout: string, since: number): string | undefined {
  const dir = path.join(home, "sessions");
  try {
    const id = (JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as { session?: string }).session;
    if (id && existsSync(path.join(dir, `${id}.jsonl`))) return path.join(dir, `${id}.jsonl`);
  } catch {
    // 没有输出 JSON（超时被杀）
  }
  if (!existsSync(dir)) return undefined;
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => path.join(dir, f))
    .filter((f) => statSync(f).mtimeMs >= since && parentOf(f) === undefined)
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

/** 会话日志第一行 session.started 里的父会话 id；超时被杀时最新的日志常常是子会话的，不能当成主会话 */
function parentOf(file: string): string | undefined {
  const first = readFileSync(file, "utf8").split("\n", 1)[0] ?? "";
  try {
    return (JSON.parse(first) as { data?: { parent?: { sessionId?: string } } }).data?.parent?.sessionId;
  } catch {
    return undefined;
  }
}

/** 主会话开的子会话：跑完的从 tool.completed 里找，超时没跑完的按日志里记的父会话找 */
function childLogs(home: string, mainId: string, main: ReturnType<typeof parseLog>): string[] {
  const dir = path.join(home, "sessions");
  const done = childSessions(main).map((id) => path.join(dir, `${id}.jsonl`)).filter((f) => existsSync(f));
  const orphans = readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => path.join(dir, f))
    .filter((f) => !done.includes(f) && parentOf(f) === mainId)
    .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);
  return [...done, ...orphans];
}

/**
 * 日志引用的单独存放的内容（截图）拷到 out/blobs，返回这些文件的字节数。拷过去的目录和日志放在一起，
 * 用 JsonlLogStore(out) 读得出完整的事件
 */
function copyBlobs(home: string, text: string, out: string): number {
  const names = new Set([...text.matchAll(/"\$blob":"([0-9a-f]{64}\.[a-z0-9]+)"/g)].map((m) => m[1]!));
  if (!names.size) return 0;
  mkdirSync(path.join(out, "blobs"), { recursive: true });
  let bytes = 0;
  for (const name of names) {
    const from = path.join(home, "sessions", "blobs", name);
    if (!existsSync(from)) continue;
    bytes += statSync(from).size;
    const to = path.join(out, "blobs", name);
    if (!existsSync(to)) copyFileSync(from, to);
  }
  return bytes;
}

async function runOnce(task: Task, run: number, o: ReturnType<typeof args>, home: string, out: string, site: Awaited<ReturnType<typeof startSite>>): Promise<RunResult & { model?: string }> {
  const base = { task: task.id, run, seconds: 0, logBytes: 0 };
  const owned = task.owns ?? [];
  if ((await pids(owned)).length) return { ...base, ok: false, detail: `close ${owned.join(", ")} before running this task` };

  const dir = mkdtempSync(path.join(os.tmpdir(), `jade-bench-${task.id}-`));
  const cleanups: (() => void | Promise<void>)[] = [];
  const ctx: Ctx = { dir, token: randomBytes(3).toString("hex"), site, cleanup: (fn) => cleanups.push(fn), ...(o.web === "jade" ? { jadeProfile: browserProfile(home) } : {}) };
  try {
    await task.setup?.(ctx);
    const started = Date.now();
    const res = await runJade(task.prompt(ctx) + SUFFIX, dir, home, o.timeoutMs);
    const seconds = (Date.now() - started) / 1000;
    const log = findLog(home, res.stdout, started);
    if (!log) return { ...base, seconds, ok: false, detail: res.timedOut ? "timed out before the session started" : `no session log; ${res.stderr.trim().split("\n").at(-1)}` };
    const text = readFileSync(log, "utf8");
    copyFileSync(log, path.join(out, `${task.id}-${run}.jsonl`));
    const blobDir = path.join(home, "sessions", "blobs");
    const main = parseLog(text, blobDir);
    // use_computer 开的子会话：日志一起拷走、一起算（子会话的在前，回复取主会话的）。
    // 截图存在 sessions/blobs 下（行里只有文件名），也拷走、算进日志大小
    let logBytes = Buffer.byteLength(text) + copyBlobs(home, text, out);
    const children = childLogs(home, path.basename(log, ".jsonl"), main).flatMap((file, i) => {
      const t = readFileSync(file, "utf8");
      logBytes += Buffer.byteLength(t) + copyBlobs(home, t, out);
      copyFileSync(file, path.join(out, `${task.id}-${run}.child${i + 1}.jsonl`));
      return parseLog(t, blobDir);
    });
    const events = [...children, ...main];
    const m = metrics(events);
    const model = events.flatMap((e) => (e.type === "model.responded" && e.origin.by === "model" ? [e.origin.model] : []))[0];
    const result = { ...base, seconds, logBytes, session: path.basename(log, ".jsonl"), metrics: m, ...(model ? { model } : {}) };
    // 先判断再清理：计算器的显示要在关掉之前读
    const v = await task.verify(ctx, m);
    if (res.timedOut) return { ...result, ok: false, detail: `timed out after ${o.timeoutMs / 60_000} min; ${v.detail}` };
    if (m.otherTools.length) return { ...result, ok: false, detail: `used other tools: ${m.otherTools.join(", ")}; ${v.detail}` };
    if (m.ended !== "end" && !v.ok) return { ...result, ok: false, detail: `turn ended: ${m.ended ?? "never"};${v.detail}` };
    return { ...result, ...v };
  } catch (e) {
    return { ...base, ok: false, detail: `bench error: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    for (const fn of cleanups.reverse()) await Promise.resolve(fn()).catch(() => {});
    await kill(await pids(owned));
    await sleep(1000);
    await remove(dir);
  }
}

async function main() {
  const o = args();
  if (o.list) {
    for (const t of TASKS) console.log(t.id);
    return;
  }
  if (process.platform !== "win32") throw new Error("the computer plugin only runs on Windows");
  // 先读 baseline：路径写错了（例如 shell 吃掉了反斜杠）要在开始操作屏幕之前就报错，不是跑完一小时才报
  // 只取这次跑的任务：只跑几个任务时，合计一行要和基线里同样几个任务的合计比
  const baseline = o.baseline
    ? summarize((JSON.parse(readFileSync(o.baseline, "utf8")) as Report).runs.filter((r) => o.tasks.some((t) => t.id === r.task)))
    : undefined;

  const realHome = process.env.JADE_HOME || path.join(os.homedir(), ".jade");
  const home = mkdtempSync(path.join(os.tmpdir(), "jade-bench-home-"));
  for (const f of [".env", ".credentials.json", "models.json", "config.json"]) if (existsSync(path.join(realHome, f))) copyFileSync(path.join(realHome, f), path.join(home, f));
  const configFile = path.join(home, "config.json");
  const config = existsSync(configFile) ? (JSON.parse(readFileSync(configFile, "utf8")) as Record<string, Record<string, unknown>>) : {};
  config["jade/approval"] = { ...config["jade/approval"], mode: o.mode };
  // --web jade：网页在评测台先起的 jade 的浏览器里；用户自己的 Chrome 里装着扩展时也不去用它
  config["jade/computer"] = { ...config["jade/computer"], ...(o.web === "jade" ? { userChrome: false } : {}), ...o.computer };
  writeFileSync(configFile, JSON.stringify(config, null, 2));

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const out = path.join(realHome, "bench", "computer", `${stamp}-${o.label.replace(/[^\w.-]/g, "_")}`);
  mkdirSync(out, { recursive: true });

  console.log(`${o.tasks.length} tasks × ${o.runs} runs, mode ${o.mode}. This takes over the mouse and keyboard;`);
  console.log("move the mouse to the top-left corner of the screen to stop the current task. Starting in 5 seconds…");
  await sleep(5000);

  const site = await startSite();
  const report: Report = { label: o.label, startedAt: new Date().toISOString(), mode: o.mode, ...(Object.keys(o.computer).length ? { computer: o.computer } : {}), runs: [] };
  try {
    for (const task of o.tasks) {
      for (let run = 1; run <= o.runs; run++) {
        console.log(`\n${task.id} #${run}`);
        const { model, ...r } = await runOnce(task, run, o, home, out, site);
        if (model) report.model ??= model;
        report.runs.push(r);
        const m = r.metrics;
        console.log(
          `  ${r.ok ? "PASS" : "FAIL"} ${r.detail} · ${r.seconds.toFixed(0)}s` +
            (m ? ` · ${m.rounds} rounds · ${m.model.input} in / ${m.model.output} out / ${m.model.cacheRead} cached · ${m.screenshots} shots` : ""),
        );
        writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 2));
      }
    }
  } finally {
    await site.close();
    if (!o.keep) await remove(home);
  }

  console.log(`\nmodel ${report.model ?? "?"} · mode ${o.mode}${o.baseline ? ` · compared with ${o.baseline}` : ""}\n`);
  console.log(table(summarize(report.runs), baseline));
  console.log(`\nwhere the time went (seconds):\n`);
  console.log(timeTable(summarize(report.runs), baseline));
  console.log(`\nreport: ${path.join(out, "report.json")}${o.keep ? `\nJADE_HOME kept at ${home}` : ""}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
