// 并行跑全部测试：bun test 在一个进程里一个文件接一个文件地跑，多核用不上。这里把测试文件按上次的用时
// （scripts/test-times.json）分成几份，每份起一个 bun test 同时跑；每份跑完把它的输出整段打印，最后汇总。
//
//   node scripts/test.mjs                 并行跑全部（bun run test）
//   node scripts/test.mjs --record        跑完把每个文件的用时写回 scripts/test-times.json
//   node scripts/test.mjs <bun test 参数>  有别的参数（文件、-t 过滤）时不分片，原样交给一个 bun test
//
// 份数：JADE_TEST_JOBS（1 到 8，1 就是原来那样一个进程跑完），默认 CPU 数的一半（很多测试自己还会起 jade 子进程），至少 2。
// 每个测试默认最多 30 秒（bun 默认 5 秒）：只能用命令行的 --timeout，bunfig 的 [test] timeout 不认。

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TIMES = path.join(repo, "scripts", "test-times.json");
const BUN = process.versions.bun ? process.execPath : "bun";
const BASE = ["test", "--timeout", "30000"];

const args = process.argv.slice(2);
const record = args.includes("--record");
const rest = args.filter((a) => a !== "--record");

if (rest.length > 0) {
  const r = spawnSync(BUN, [...BASE, ...rest], { cwd: repo, stdio: "inherit" });
  process.exit(r.status ?? 1);
}

const files = spawnSync("git", ["ls-files", "*.test.ts", "*.test.tsx"], { cwd: repo, encoding: "utf8" })
  .stdout.split("\n")
  .map((f) => f.trim())
  .filter(Boolean);
let times = {};
try {
  times = JSON.parse(readFileSync(TIMES, "utf8"));
} catch {}
/** 没记过的文件按 2 秒算 */
const weight = (f) => times[f] ?? 2;

const jobs = Math.min(files.length, Math.max(1, Math.min(8, Number(process.env.JADE_TEST_JOBS) || Math.max(2, Math.floor(availableParallelism() / 2)))));
// 只跑一份：和直接 bun test 一样，输出边跑边打印（CI 上一份要跑半个小时，不能到最后才看到）
if (jobs === 1 && !record) {
  const r = spawnSync(BUN, [...BASE, ...files], { cwd: repo, stdio: "inherit" });
  process.exit(r.status ?? 1);
}

// 最长的先分，每次给当前最轻的那份
const shards = Array.from({ length: jobs }, () => ({ files: [], load: 0 }));
for (const f of [...files].sort((a, b) => weight(b) - weight(a))) {
  const s = shards.reduce((a, b) => (b.load < a.load ? b : a));
  s.files.push(f);
  s.load += weight(f);
}

const out = mkdtempSync(path.join(tmpdir(), "jade-test-"));
const started = Date.now();
console.log(`bun test: ${files.length} files in ${jobs} parallel runs`);

const results = await Promise.all(
  shards.map(
    (s, i) =>
      new Promise((resolve) => {
        const junit = path.join(out, `${i}.xml`);
        const extra = record ? ["--reporter=junit", `--reporter-outfile=${junit}`] : [];
        const child = spawn(BUN, [...BASE, ...extra, ...s.files], { cwd: repo, env: { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? "0" } });
        let text = "";
        child.stdout.on("data", (d) => (text += d));
        child.stderr.on("data", (d) => (text += d));
        child.on("close", (code, signal) => {
          const secs = ((Date.now() - started) / 1000).toFixed(0);
          console.log(`\n===== run ${i + 1}/${jobs} (${s.files.length} files) finished after ${secs}s, exit ${code ?? signal} =====`);
          process.stdout.write(text);
          resolve({ code: code ?? 1, text, junit });
        });
      }),
  ),
);

const count = (re) => results.reduce((n, r) => n + Number(r.text.match(re)?.[1] ?? 0), 0);
const pass = count(/^\s*(\d+) pass$/m);
const fail = count(/^\s*(\d+) fail$/m);
const skip = count(/^\s*(\d+) skip$/m);
const failed = results.flatMap((r) => r.text.split(/\r?\n/).filter((l) => l.startsWith("(fail)")));
console.log(`\n===== ${pass} pass, ${skip} skip, ${fail} fail, ${files.length} files, ${((Date.now() - started) / 1000).toFixed(1)}s =====`);
for (const l of failed) console.log(l);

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
  const sorted = Object.fromEntries(Object.entries({ ...times, ...next }).filter(([f]) => files.includes(f)).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(TIMES, JSON.stringify(sorted, null, 1) + "\n");
  console.log(`wrote ${Object.keys(next).length} file timings to scripts/test-times.json`);
}
rmSync(out, { recursive: true, force: true });

// 某一份整个崩了（bun panic）时数字对不上：按退出码算
process.exit(results.some((r) => r.code !== 0) || fail > 0 ? 1 : 0);
