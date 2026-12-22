// 树外插件验收（docs/design/decoupling.md 第 3 节）：内置的 jade/schedule、jade/todo 搬到仓库外，
// 只用打包出来的 uncarved、@uncarved/jade-api、@uncarved/jade（和发布到 npm 的是同一份内容，只走 exports，不走工作区链接）
// 装依赖、做类型检查，再用 jade plugins add 装进 jade、经协议跑端到端测试（apps/jade/test/out-of-tree.test.ts）。
//
// 先 bun run build，再 node scripts/out-of-tree.mjs。做不了的功能说明缺一个扩展点，记进 decoupling.md 第 7 节。
//
// --npm：发版之后的验收。三个包都从 npm 取仓库里写的这个版本（要已经发布），端到端也用从 npm 装的 jade，
// 不打包、不用仓库里的 jade；检查的东西不变。CI 每次提交跑的是默认的本地打包，检查的是将要发布的代码。

import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PLUGINS = ["schedule", "todo"];
const PACKAGES = { uncarved: "packages/kernel", "@uncarved/jade-api": "packages/jade-api", "@uncarved/jade": "apps/jade" };
const NPM = process.argv.includes("--npm");

function run(cmd, args, cwd, env = {}) {
  console.log(`$ ${cmd} ${args.join(" ")}   (${path.relative(repo, cwd) || "."})`);
  // Windows 上 npm 是 npm.cmd，要经 shell
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", env: { ...process.env, ...env }, shell: process.platform === "win32" && cmd === "npm" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.status ?? r.signal ?? r.error?.message})`);
}

const work = await mkdtemp(path.join(tmpdir(), "jade-out-of-tree-"));
let ok = false;
try {
  // 1. 打包：bun pm pack 把 workspace:* 换成真实版本，内容和 bun publish 发的一样。
  //    --npm 时只从 npm 下载 @uncarved/jade 的包（给类型用），另外两个直接按版本号装
  const packs = path.join(work, "packs");
  await mkdir(packs);
  const tarball = {};
  /** 插件 package.json 里写的依赖：本地打包时是 file:，--npm 时是 npm 上的确切版本 */
  const dep = {};
  for (const [name, dir] of Object.entries(PACKAGES)) {
    const before = new Set(await readdir(packs));
    if (NPM) {
      const { version } = JSON.parse(await readFile(path.join(repo, dir, "package.json"), "utf8"));
      dep[name] = version;
      if (name !== "@uncarved/jade") continue;
      run("npm", ["pack", `${name}@${version}`, "--pack-destination", packs, "--loglevel=error"], packs);
    } else {
      run(process.versions.bun ? process.execPath : "bun", ["pm", "pack", "--destination", packs, "--ignore-scripts", "--quiet"], path.join(repo, dir));
    }
    const made = (await readdir(packs)).filter((f) => !before.has(f) && f.endsWith(".tgz"));
    if (made.length !== 1) throw new Error(`packing ${name} made ${made.join(", ") || "nothing"}`);
    tarball[name] = path.join(packs, made[0]);
    dep[name] ??= `file:${tarball[name]}`;
  }

  // @types/node：仓库里经 @types/bun → bun-types 装着，第三方插件的作者自己会有一份
  const req = createRequire(createRequire(path.join(repo, "package.json")).resolve("@types/bun/package.json"));
  const nodeTypes = path.dirname(createRequire(req.resolve("bun-types/package.json")).resolve("@types/node/package.json"));
  const tsPkg = createRequire(path.join(repo, "package.json")).resolve("typescript/package.json");
  const tsc = path.join(path.dirname(tsPkg), JSON.parse(await readFile(tsPkg, "utf8")).bin.tsc);

  for (const name of PLUGINS) {
    // 2. 复制到仓库外，换个 id，用 replaces 顶替内置的那个
    const dir = path.join(work, name);
    await cp(path.join(repo, "apps/jade/plugins", name), dir, { recursive: true, filter: (src) => !src.includes("node_modules") });
    const manifest = JSON.parse(await readFile(path.join(dir, "plugin.json"), "utf8"));
    manifest.id = `oot/${name}`;
    manifest.replaces = [`jade/${name}`];
    await writeFile(path.join(dir, "plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
    await writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ name: `oot-${name}`, private: true, type: "module", dependencies: { "@uncarved/jade-api": dep["@uncarved/jade-api"], uncarved: dep.uncarved } }, null, 2) + "\n",
    );

    // 3. 装依赖：只有打出来的包，不碰工作区
    // 不写 lock 文件：里面的 file: 是相对路径，jade plugins add 复制到暂存目录后对不上，按冻结的 lock 文件装就会失败
    run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", "--loglevel=error"], dir);
    // 别家插件的服务类型（@uncarved/jade/plugins/<name>/types）：只要类型，相当于 npm i -D @uncarved/jade，不装它的运行依赖
    const jadeDir = path.join(dir, "node_modules", "@uncarved", "jade");
    await mkdir(jadeDir, { recursive: true });
    // 相对路径：GNU tar 把 "C:\\..." 的 "C:" 当成远程主机
    run("tar", ["-xzf", path.relative(jadeDir, tarball["@uncarved/jade"]), "--strip-components=1"], jadeDir);

    // 4. 仓库外的类型检查：解析不到工作区，只能用 exports 里给的
    await writeFile(
      path.join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2023",
            lib: ["ES2023", "DOM"],
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            verbatimModuleSyntax: true,
            noUncheckedIndexedAccess: true,
            // 发布出去的 .d.ts 也检查：types.d.ts 里有解析不到的 import 时不能悄悄变成 any
            skipLibCheck: false,
            typeRoots: [path.dirname(nodeTypes)],
            types: ["node"],
          },
          include: ["*.ts"],
        },
        null,
        2,
      ) + "\n",
    );
    run(process.execPath, [tsc, "-p", dir], dir);
  }

  // 5. 端到端：jade plugins add 装进一个 JADE_HOME，经 jade --desktop 的协议用。--npm 时用从 npm 装的 jade
  const env = { JADE_OUT_OF_TREE: work };
  if (NPM) {
    const host = path.join(work, "jade");
    await mkdir(host);
    await writeFile(path.join(host, "package.json"), JSON.stringify({ name: "oot-host", private: true }) + "\n");
    run("npm", ["install", "--no-audit", "--no-fund", "--no-package-lock", "--loglevel=error", `@uncarved/jade@${dep["@uncarved/jade"]}`], host);
    env.JADE_TEST_BIN = path.join(host, "node_modules", "@uncarved", "jade", "bin", "jade.js");
  }
  run(process.versions.bun ? process.execPath : "bun", ["test", "--timeout", "60000", "apps/jade/test/out-of-tree.test.ts"], repo, env);
  ok = true;
  console.log(`out-of-tree plugins OK${NPM ? ` (from npm: ${Object.entries(dep).map(([n, v]) => `${n}@${v}`).join(", ")})` : ""}: ${PLUGINS.map((n) => `oot/${n}`).join(", ")}`);
} finally {
  if (ok || !process.env.KEEP) await rm(work, { recursive: true, force: true });
  else console.log(`kept ${work}`);
}
