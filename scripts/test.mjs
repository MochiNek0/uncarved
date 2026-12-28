// 并行跑全部测试：bun test 在一个进程里一个文件接一个文件地跑，多核用不上。这里把测试文件按上次的用时
// （scripts/test-times.json）分成几份，每份起一个 bun test 同时跑；每份跑完把它的输出整段打印，最后汇总。
//
//   node scripts/test.mjs                 并行跑全部（bun run test）
//   node scripts/test.mjs --record        跑完把每个文件的用时写回 scripts/test-times.json
//   node scripts/test.mjs <bun test 参数>  有别的参数（文件、-t 过滤）时不分片，原样交给一个 bun test
//
// JADE_TEST_SHARD=2/4：只跑四份里的第二份（CI 上分给几台机器）。JADE_TEST_RETRY=1：失败的文件再跑一次，过了算过，但会列出来。
// 份数：JADE_TEST_JOBS（1 到 8，1 就是一个进程跑完），默认 CPU 数的一半（很多测试自己还会起 jade 子进程），至少 2。
// 每个测试默认最多 30 秒（bun 默认 5 秒）：只能用命令行的 --timeout，bunfig 的 [test] timeout 不认。

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TIMES = path.join(repo, "scripts", "test-times.json");
const BUN = process.versions.bun ? process.execPath : "bun";
const BASE = ["test", "--timeout", "30000"];

// 旧的 Bun 自己有 bug（node:http 断不开没传完的请求、.cmd 的参数拆错），有几个测试一定失败：先说清楚，不让人去查测试。
// 和 apps/jade/bin/jade.js、.github/workflows/ci.yml 里写的一样
const MIN_BUN = "1.4.4";
const bunVersion = process.versions.bun ?? spawnSync(BUN, ["--version"], { encoding: "utf8" }).stdout?.trim();
if (!bunVersion || bunVersion.localeCompare(MIN_BUN, "en", { numeric: true }) < 0) {
  console.error(bunVersion ? `the tests need Bun ${MIN_BUN} or newer (found ${bunVersion}); run: bun upgrade` : `the tests need Bun ${MIN_BUN} or newer, and bun was not found`);
  process.exit(1);
}

const args = process.argv.slice(2);
const record = args.includes("--record");
const rest = args.filter((a) => a !== "--record");

if (rest.length > 0) {
  const r = spawnSync(BUN, [...BASE, ...rest], { cwd: repo, stdio: "inherit" });
  process.exit(r.status ?? 1);
}

const allFiles = spawnSync("git", ["ls-files", "*.test.ts", "*.test.tsx"], { cwd: repo, encoding: "utf8" })
  .stdout.split("\n")
  .map((f) => f.trim())
  .filter(Boolean);
let times = {};
try {
  times = JSON.parse(readFileSync(TIMES, "utf8"));
} catch {}
/** 没记过的文件按 2 秒算 */
const weight = (f) => times[f] ?? 2;

/** 按用时分成 n 份：最长的先分，每次给当前最轻的那份。结果只取决于文件和用时，几台 CI 机器各自算出来的一样 */
function split(files, n) {
  const shards = Array.from({ length: n }, () => ({ files: [], load: 0 }));
  for (const f of [...files].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : 1))) {
    const s = shards.reduce((a, b) => (b.load < a.load ? b : a));
    s.files.push(f);
    s.load += weight(f);
  }
  return shards.map((s) => s.files).filter((f) => f.length > 0);
}

let files = allFiles;
const shard = process.env.JADE_TEST_SHARD;
if (shard) {
  const [k, n] = shard.split("/").map(Number);
  if (!(Number.isInteger(k) && Number.isInteger(n) && k >= 1 && k <= n && n <= allFiles.length)) {
    console.error(`JADE_TEST_SHARD must look like 1/3, got ${JSON.stringify(shard)}`);
    process.exit(1);
  }
  files = split(allFiles, n)[k - 1];
}

const jobs = Math.min(files.length, Math.max(1, Math.min(8, Number(process.env.JADE_TEST_JOBS) || Math.max(2, Math.floor(availableParallelism() / 2)))));

/**
 * 真的打开 Chrome 的测试。macOS 的 CI 上最后单独跑：几次很慢的 CI 都是从 screenshot.test.ts 打开 Chrome 那时起，
 * 后面凡是起子进程的测试慢 5 到 40 倍（原因没有确认）；放到最后就拖不到别的测试
 */
const CHROME = ["apps/jade/test/screenshot.test.ts", "apps/jade/test/computer-browser.test.ts"];
const last = process.platform === "darwin" ? files.filter((f) => CHROME.includes(f)) : [];
const groups = [split(files.filter((f) => !last.includes(f)), jobs), last.length > 0 ? [last] : []].filter((g) => g.length > 0);

const out = mkdtempSync(path.join(tmpdir(), "jade-test-"));
const started = Date.now();
const elapsed = () => ((Date.now() - started) / 1000).toFixed(1);
console.log(`bun test: ${files.length} files${shard ? ` (shard ${shard} of ${allFiles.length})` : ""} in ${jobs} parallel runs`);

let runs = 0;
/** 起一个 bun test 跑这些文件。live：边跑边打印（只跑一份时，不能到最后才看到）；否则跑完整段打印 */
function bunTest(list, live) {
  const n = ++runs;
  return new Promise((resolve) => {
    const junit = path.join(out, `${n}.xml`);
    const extra = record ? ["--reporter=junit", `--reporter-outfile=${junit}`] : [];
    const child = spawn(BUN, [...BASE, ...extra, ...list], { cwd: repo, env: { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? "0" } });
    let text = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (d) => {
        text += d;
        if (live) process.stdout.write(d);
      });
    }
    child.on("close", (code, signal) => {
      console.log(`\n===== run ${n} (${list.length} files) finished after ${elapsed()}s, exit ${code ?? signal} =====`);
      if (!live) process.stdout.write(text);
      resolve({ files: list, code: code ?? 1, junit, ...parse(text, list, code ?? 1) });
    });
  });
}

/** 从输出里看出哪些测试失败、哪些文件要重跑 */
function parse(text, list, code) {
  const lines = text.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/);
  const count = (re) => Number(lines.map((l) => re.exec(l)?.[1]).filter(Boolean).at(-1) ?? 0);
  const finished = lines.some((l) => /^Ran \d+ tests? across /.test(l));
  const failed = [];
  const again = new Set();
  const seen = new Set();
  let file;
  for (const l of lines) {
    // 每个文件的结果前有一行"路径:"（GitHub Actions 里带 ::group::）
    const head = /^(?:::group::|##\[group\])?(\S+\.test\.tsx?):$/.exec(l)?.[1].replaceAll("\\", "/");
    if (head && list.includes(head)) seen.add((file = head));
    // 末尾会把失败的再列一遍，文件已经对不上
    else if (/^\d+ tests? failed:$/.test(l)) break;
    else if (l.startsWith("(fail)")) {
      failed.push({ file, line: l });
      if (file) again.add(file);
    }
  }
  if (!finished) {
    // 整个崩了（bun panic）：崩的时候在跑的和还没跑的
    if (file) again.add(file);
    for (const f of list) if (!seen.has(f)) again.add(f);
  } else if (code !== 0 && (again.size === 0 || failed.some((f) => !f.file))) {
    // 失败了但看不出是哪个文件（例如测试之间没接住的错误）：这一份都重跑
    for (const f of list) again.add(f);
  }
  return { finished, failed, again: [...again], pass: count(/^\s*(\d+) pass$/), fail: count(/^\s*(\d+) fail$/), skip: count(/^\s*(\d+) skip$/) };
}

const results = [];
for (const g of groups) results.push(...(await Promise.all(g.map((list) => bunTest(list, g.length === 1)))));

const sum = (k) => results.reduce((n, r) => n + r[k], 0);
const failed = results.flatMap((r) => r.failed);
const name = (f) => `${f.file ? `${f.file}: ` : ""}${f.line}`;
console.log(`\n===== ${sum("pass")} pass, ${sum("skip")} skip, ${sum("fail")} fail, ${files.length} files, ${elapsed()}s =====`);
for (const f of failed) console.log(name(f));
for (const r of results) if (!r.finished) console.log(`a run of ${r.files.length} files ended without a summary (bun crashed?)`);

let ok = results.every((r) => r.code === 0);
// 只重跑失败的文件（JADE_TEST_RETRY=1，CI 上用）；重跑过了也要让人看到，不悄悄放过
if (!ok && process.env.JADE_TEST_RETRY === "1") {
  const again = [...new Set(results.filter((r) => r.code !== 0).flatMap((r) => r.again))];
  console.log(`\n===== running ${again.length} files again: ${again.join(" ")} =====`);
  const retry = await bunTest(again, true);
  ok = retry.code === 0;
  const what = [...failed.map(name), ...results.filter((r) => r.code !== 0 && (!r.finished || r.failed.length === 0)).map((r) => `bun ${r.finished ? "exited with an error outside a test" : "crashed"} (exit ${r.code})`)];
  if (ok) {
    console.log(`\n===== passed on the second run (${elapsed()}s); failed on the first: =====`);
    for (const w of what) console.log(process.env.GITHUB_ACTIONS ? `::warning title=flaky test::${w}` : w);
  }
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${ok ? "Flaky: failed, then passed" : "Failed twice"} (${process.platform}${shard ? `, ${shard}` : ""})\n\n${(ok ? what : retry.failed.map(name)).map((w) => `- ${w}`).join("\n")}\n`);
}

if (record) {
  const next = {};
  for (const r of results) {
    let xml = "";
    try {
      xml = readFileSync(r.junit, "utf8");
    } catch {
      continue;
    }
    // 每个文件一个顶层 <testsuite name="文件">，describe 是套在里面的 <testsuite>；testcase 记到它前面最近的那个文件上
    let file;
    for (const suite of xml.split(/<testsuite name="/).slice(1)) {
      const name = suite.slice(0, suite.indexOf('"')).replaceAll("\\", "/");
      if (files.includes(name)) file = name;
      if (!file) continue;
      const secs = [...suite.matchAll(/<testcase [^>]*time="([\d.]+)"/g)].reduce((n, m) => n + Number(m[1]), 0);
      next[file] = Math.round(((next[file] ?? 0) + secs) * 10) / 10;
    }
  }
  const sorted = Object.fromEntries(Object.entries({ ...times, ...next }).filter(([f]) => allFiles.includes(f)).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(TIMES, JSON.stringify(sorted, null, 1) + "\n");
  console.log(`wrote ${Object.keys(next).length} file timings to scripts/test-times.json`);
}
rmSync(out, { recursive: true, force: true });

process.exit(ok ? 0 : 1);
