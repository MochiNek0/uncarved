// 写插件的评测：同样的需求（bench-create/tasks.ts），带着 jade/create（skill 和试运行工具）和停用它各跑几次，
// 比较成功率、轮数、token、用时。它决定 skill 有没有用、改 skill 有没有变好。
//
//   bun scripts/bench-create.ts [--tasks command,page] [--runs 1] [--arms skill,none] [--timeout <minutes>] [--label <name>] [--list]
//
// 用真的模型，花它的钱：临时 JADE_HOME，从 ~/.jade（或 $JADE_HOME）复制 .env、.credentials.json、models.json、config.json。
// 先 bun run build:web：page 要打开构建好的界面，旧的打不开，模型会花几十轮去查 jade 自己。
// 权限是 yolo，模型写的代码直接运行；工作目录是新的空目录。一次一个，免得撞上服务的限流。
// 结果写到 <JADE_HOME>/bench/create/<时间>-<label>/：report.json，和每次运行的会话日志、写出来的插件。

import { spawn } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { judge, TASKS, type Task } from "./bench-create/tasks.ts";

const BIN = path.resolve(import.meta.dir, "../bin/jade.js");
const ARMS = ["skill", "none"] as const;
type Arm = (typeof ARMS)[number];

const ask = (task: Task) =>
  `Write a plugin for jade, the agent you are running in. Put it in ./plugin (plugin.json directly in that folder). Do not install it, and do not ask me anything: decide yourself.\n\n${task.prompt}`;

interface Result {
  task: string;
  arm: Arm;
  run: number;
  ok: boolean;
  detail: string;
  seconds: number;
  rounds: number;
  tools: number;
  inputTokens: number;
  outputTokens: number;
  model?: string;
}

function args() {
  const a = process.argv.slice(2);
  const get = (name: string) => {
    const i = a.indexOf(name);
    if (i < 0) return undefined;
    const v = a[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a value`);
    return v;
  };
  const pick = <T extends string>(name: string, all: readonly T[]): T[] => {
    const given = get(name)?.split(",");
    const unknown = given?.filter((x) => !(all as readonly string[]).includes(x));
    if (unknown?.length) throw new Error(`${name}: unknown ${unknown.join(", ")} (have ${all.join(", ")})`);
    return given ? all.filter((x) => given.includes(x)) : [...all];
  };
  const runs = Number(get("--runs") ?? 1);
  const minutes = Number(get("--timeout") ?? 10);
  if (!Number.isInteger(runs) || runs < 1 || !(minutes > 0)) throw new Error("--runs and --timeout must be positive numbers");
  return { tasks: pick("--tasks", TASKS.map((t) => t.id)), arms: pick("--arms", ARMS), runs, timeoutMs: minutes * 60_000, label: get("--label") ?? "run", list: a.includes("--list") };
}

function runJade(prompt: string, cwd: string, home: string, timeoutMs: number): Promise<{ stdout: string; stderr: string; timedOut: boolean }> {
  const child = spawn(process.execPath, [BIN, "-p", "--json", prompt], { cwd, env: { ...process.env, JADE_HOME: home, JADE_UPDATE_CHECK: "off", JADE_AUTO_UPDATE: "off" }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    // 连同它起的命令一起结束
    if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
    else child.kill("SIGKILL");
  }, timeoutMs);
  return new Promise((resolve) =>
    child.on("close", () => {
      clearTimeout(timer);
      resolve({ stdout, stderr, timedOut });
    }),
  );
}

async function runOnce(task: Task, arm: Arm, run: number, realHome: string, out: string, timeoutMs: number): Promise<Result> {
  // 每次一个新的 JADE_HOME：上一次写的东西、记忆都不带过来
  const home = mkdtempSync(path.join(os.tmpdir(), "jade-bench-home-"));
  const dir = mkdtempSync(path.join(os.tmpdir(), `jade-bench-${task.id}-`));
  const base = { task: task.id, arm, run };
  // 里面有复制来的密钥：按 ctrl+c 也要删掉
  const interrupted = () => {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } finally {
      process.exit(130);
    }
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    for (const f of [".env", ".credentials.json", "models.json", "config.json"]) if (existsSync(path.join(realHome, f))) copyFileSync(path.join(realHome, f), path.join(home, f));
    const file = path.join(home, "config.json");
    const config = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>) : {};
    config["jade/approval"] = { ...config["jade/approval"], mode: "yolo" };
    writeFileSync(file, JSON.stringify(config));
    if (arm === "none") writeFileSync(path.join(home, "plugins.json"), JSON.stringify({ disabled: ["jade/create"] }));
    await task.setup?.(dir);
    const started = Date.now();
    const res = await runJade(ask(task), dir, home, timeoutMs);
    const seconds = Math.round((Date.now() - started) / 1000);
    const name = `${task.id}-${arm}-${run}`;
    let json: { session?: string; reason?: string; error?: string; usage?: { inputTokens?: number; outputTokens?: number } } = {};
    try {
      json = JSON.parse(res.stdout.trim().split("\n").at(-1) ?? "") as typeof json;
    } catch {
      // 超时被结束：没有输出
    }
    let rounds = 0;
    let tools = 0;
    let model: string | undefined;
    const log = json.session ? path.join(home, "sessions", `${json.session}.jsonl`) : undefined;
    if (log && existsSync(log)) {
      copyFileSync(log, path.join(out, `${name}.jsonl`));
      for (const line of readFileSync(log, "utf8").split("\n").filter(Boolean)) {
        const e = JSON.parse(line) as { type: string; origin?: { model?: string } };
        if (e.type === "model.responded") {
          rounds++;
          model ??= e.origin?.model;
        } else if (e.type === "tool.completed") tools++;
      }
    }
    if (existsSync(path.join(dir, "plugin"))) cpSync(path.join(dir, "plugin"), path.join(out, name), { recursive: true, filter: (f) => !f.includes("node_modules") });
    const verdict = await judge(task, dir, { command: process.execPath, args: [BIN] });
    // 服务出错、没连上不是插件写得不好：说清楚，别算进成功率里去比
    const why = res.timedOut ? `timed out after ${timeoutMs / 60_000} min; ` : json.reason && json.reason !== "end" ? `turn ended: ${json.error ?? json.reason}; ` : !json.session ? `${res.stderr.trim().split("\n").at(-1)}; ` : "";
    return { ...base, ok: verdict.ok, detail: why + verdict.detail, seconds, rounds, tools, inputTokens: json.usage?.inputTokens ?? 0, outputTokens: json.usage?.outputTokens ?? 0, ...(model ? { model } : {}) };
  } finally {
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

async function main() {
  const o = args();
  if (o.list) return void console.log(TASKS.map((t) => `${t.id}\t${t.prompt}`).join("\n"));
  const realHome = process.env.JADE_HOME || path.join(os.homedir(), ".jade");
  const out = path.join(realHome, "bench", "create", `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${o.label.replace(/[^\w.-]/g, "_")}`);
  mkdirSync(out, { recursive: true });
  const results: Result[] = [];
  for (const id of o.tasks)
    for (let run = 1; run <= o.runs; run++)
      for (const arm of o.arms) {
        const r = await runOnce(TASKS.find((t) => t.id === id)!, arm, run, realHome, out, o.timeoutMs);
        results.push(r);
        console.log(`${r.ok ? "PASS" : "FAIL"} ${id} (${arm}) #${run} · ${r.seconds}s · ${r.rounds} rounds · ${r.tools} tools · ${r.inputTokens} in / ${r.outputTokens} out · ${r.detail}`);
        writeFileSync(path.join(out, "report.json"), JSON.stringify({ label: o.label, results }, null, 2));
      }
  const mean = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) / (xs.length || 1));
  console.log("");
  for (const arm of o.arms) {
    const mine = results.filter((r) => r.arm === arm);
    console.log(`${arm}: ${mine.filter((r) => r.ok).length}/${mine.length} passed · mean ${mean(mine.map((r) => r.seconds))}s, ${mean(mine.map((r) => r.rounds))} rounds, ${mean(mine.map((r) => r.inputTokens))} in, ${mean(mine.map((r) => r.outputTokens))} out`);
  }
  console.log(`\n${out}`);
}

if (import.meta.main) await main();
