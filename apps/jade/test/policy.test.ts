// 审批规则（plugins/approval/policy.ts）：从旧 jade 的 test/jade.test.ts "policy" 移植。
// 自动审查（reviewer）、pendingMode、旧模式迁移、子 Agent 共用规则已经去掉，相关测试没有移植。

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolInfo } from "uncarved";
import type { ToolMeta } from "@uncarved/jade-api";
import { bashRules, isSafeCommand, nativePath, networkPath, notPaths, plainNames, policy, shellWords, type Mode } from "../plugins/approval/policy.ts";
import { validate } from "../plugins/approval/schema.ts";
import { convertTool } from "../plugins/documents/render.ts";
import { fsTools } from "../plugins/fs/fs.ts";
import { shellTool } from "../plugins/shell/shell.ts";

let tmp: string[] = [];
afterEach(async () => {
  for (const d of tmp) await rm(d, { recursive: true, force: true });
  tmp = [];
});

/** 带 url 参数的只读工具（旧版本的 web_fetch）：策略按主机问 */
const webFetch: ToolInfo = {
  name: "web_fetch",
  description: "fetch a URL",
  inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
  effect: "read",
  concurrency: "safe",
  idempotent: true,
};

describe("policy", () => {
  const cwd = path.resolve("/work");
  const tools: (ToolInfo & { meta?: ToolMeta })[] = [...fsTools(cwd), shellTool({ cwd }), webFetch];
  /** 会话里由 ctx.session.tool 查：这里直接看工具的 meta */
  const shell = (name: string) => tools.find((t) => t.name === name)?.meta?.shell;
  const gated =(name: string, input: unknown) => ({ toolUseId: "t", name, input, tool: tools.find((t) => t.name === name)! });
  const decide = (mode: Mode, name: string, input: unknown) => policy({ shell, cwd }).decide(gated(name, input), { mode, rules: [] }).decision;
  const inside = path.join(cwd, "a.ts");
  const outside = path.resolve("/etc/passwd");

  test("modes", () => {
    expect(decide("ask", "read_file", { path: inside })).toBe("allow");
    expect(decide("ask", "read_file", { path: outside })).toBe("ask");
    expect(decide("ask", "write_file", { path: inside, content: "" })).toBe("ask");
    expect(decide("auto", "write_file", { path: inside, content: "" })).toBe("allow");
    expect(decide("auto", "write_file", { path: outside, content: "" })).toBe("ask");
    expect(decide("readonly", "write_file", { path: inside, content: "" })).toBe("deny");
    expect(decide("yolo", "bash", { command: "rm -rf build" })).toBe("allow");
    expect(decide("ask", "bash", { command: "git status" })).toBe("allow");
    expect(decide("ask", "bash", { command: "bun test" })).toBe("ask");
    expect(decide("readonly", "bash", { command: "git log -5" })).toBe("allow");
    expect(decide("plan", "write_file", { path: inside, content: "" })).toBe("deny");
    expect(decide("plan", "bash", { command: "bun test" })).toBe("deny");
  });

  // 旧版本在 tool.before hook 里把路径换成绝对路径，日志里记下的是确定的路径；现在是 absolutePath
  test("edit needs approval in ask mode; absolutePath resolves the path against the working directory", () => {
    const p = policy({ shell, cwd });
    const input = p.absolutePath({ path: "a.txt", old_string: "x", new_string: "y" });
    expect(input).toEqual({ path: path.join(cwd, "a.txt"), old_string: "x", new_string: "y" });
    expect(p.decide(gated("edit_file", input), { mode: "ask", rules: [] }).decision).toBe("ask");
    // 已经是绝对路径的不变；没有 path 参数的原样返回
    expect(p.absolutePath({ path: outside })).toEqual({ path: outside });
    const command = { command: "ls" };
    expect(p.absolutePath(command)).toBe(command);
    expect(p.absolutePath(null)).toBeNull();
  });

  test("plan mode allows reads and read-only commands, and denies changes with a plan-mode reason", () => {
    expect(decide("plan", "bash", { command: "git log -5" })).toBe("allow");
    expect(decide("plan", "read_file", { path: inside })).toBe("allow");
    const reason = policy({ shell, cwd }).decide(gated("edit_file", { path: inside, old_string: "a", new_string: "b" }), { mode: "plan", rules: [] });
    expect(reason.decision === "deny" && reason.reason).toContain("plan mode");
  });

  // 旧版本里 skill 目录经 readRoots 传入：ask 模式下读里面的文件不用问
  test("files under a read root can be read without asking, but not changed", () => {
    const root = path.resolve("/skills/release");
    const p = policy({ shell, cwd, readRoots: [root] });
    const d = (mode: Mode, name: string, input: unknown) => p.decide(gated(name, input), { mode, rules: [] }).decision;
    expect(d("ask", "read_file", { path: path.join(root, "notes.md") })).toBe("allow");
    expect(d("ask", "read_file", { path: path.resolve("/skills/other/notes.md") })).toBe("ask");
    expect(d("auto", "write_file", { path: path.join(root, "notes.md"), content: "" })).toBe("ask");
  });

  test("auto mode reads outside the working directory without asking, except secrets, the home directory itself and escaping globs", () => {
    const home = path.resolve("/jade-test-home/me");
    const jadeHome = path.resolve("/jadehome");
    const p = policy({ shell, cwd, homeDir: home, secretRoots: [jadeHome] });
    const d = (mode: Mode, name: string, input: unknown) => p.decide(gated(name, input), { mode, rules: [] }).decision;
    const dep = path.resolve("/opt/node/node_modules/@scope/pkg/src/index.ts");
    expect(d("auto", "read_file", { path: dep })).toBe("allow");
    expect(d("ask", "read_file", { path: dep })).toBe("ask");
    expect(d("auto", "grep", { pattern: "x", path: path.dirname(dep) })).toBe("allow");
    expect(d("auto", "read_file", { path: path.join(home, "other-project", "src", "tokenizer.ts") })).toBe("allow");
    // 凭据、密钥、浏览器数据、$JADE_HOME、主目录本身
    for (const secret of [
      path.join(home, ".ssh", "config"),
      path.join(home, "proj", ".env.local"),
      path.join(home, ".npmrc"),
      path.join(home, "certs", "server.pem"),
      path.join(home, "AppData", "Local", "Google", "Chrome", "User Data", "Default", "Bookmarks"),
      path.join(home, "app", "credentials.json"),
      path.join(home, ".jade", ".credentials.json"),
      path.join(jadeHome, "sessions", "x.jsonl"),
      home,
      path.join(home, "AppData"),
      path.join(home, "AppData", "Local", "Google"),
      path.join(home, "AppData", "Roaming", "Mozilla"),
      path.resolve("/proc/self/environ"),
      path.resolve("/"),
    ])
      expect([secret, d("auto", "read_file", { path: secret })]).toEqual([secret, "ask"]);
    expect(d("auto", "glob", { path: cwd, pattern: "../**/*" })).toBe("ask");
    // 只读命令同样；改东西的、碰到敏感路径的、通配的仍然问
    expect(d("auto", "bash", { command: `cat "${dep}" | head -20` })).toBe("allow");
    expect(d("auto", "bash", { command: `ls -la "${path.dirname(dep)}" && grep -n foo "${dep}"` })).toBe("allow");
    expect(d("auto", "bash", { command: `cat "${path.join(home, ".ssh", "id_ed25519")}"` })).toBe("ask");
    expect(d("auto", "bash", { command: "cat ~/.aws/credentials" })).toBe("ask");
    expect(d("auto", "bash", { command: `ls "${path.dirname(dep)}"/*` })).toBe("ask");
    expect(d("auto", "bash", { command: `touch "${dep}"` })).toBe("ask");
    // cd 到外面再读（查依赖包的源码时几乎每条都这样）：只读的放行；之后改东西、cd 到敏感的目录、目标带变量的照旧先问；ask 模式也照旧问
    const pkg = path.dirname(dep);
    expect(d("auto", "bash", { command: `cd "${pkg}" && grep -rn foo . | head -20; sed -n 1,40p "${path.basename(dep)}"` })).toBe("allow");
    expect(d("auto", "bash", { command: `cd "${pkg}" && touch x` })).toBe("ask");
    expect(d("auto", "bash", { command: `cd "${pkg}" && cat ../../.env` })).toBe("ask");
    expect(d("auto", "bash", { command: `cd "${path.join(home, ".ssh")}" && ls` })).toBe("ask");
    expect(d("auto", "bash", { command: "cd $DSH_INSTALL_DIR && ls" })).toBe("ask");
    expect(d("ask", "bash", { command: `cd "${pkg}" && ls` })).toBe("ask");
    expect(d("readonly", "bash", { command: `cat "${dep}"` })).toBe("ask");
  });

  // 会话的临时目录（jade/scratch 经 allowWrite 传入）：和工作目录同样对待
  test("files under a write root are treated like the working directory", () => {
    const root = path.resolve("/scratch/s1");
    const p = policy({ shell, cwd, writeRoots: [root] });
    const d = (mode: Mode, name: string, input: unknown) => p.decide(gated(name, input), { mode, rules: [] }).decision;
    const file = path.join(root, "try.py");
    expect(d("auto", "write_file", { path: file, content: "" })).toBe("allow");
    expect(d("ask", "write_file", { path: file, content: "" })).toBe("ask");
    expect(d("ask", "read_file", { path: file })).toBe("allow");
    expect(d("auto", "bash", { command: `mkdir -p "${path.join(root, "out")}"` })).toBe("allow");
    expect(d("plan", "write_file", { path: file, content: "" })).toBe("deny");
    expect(d("auto", "write_file", { path: path.resolve("/scratch/s2/try.py"), content: "" })).toBe("ask");
  });

  test("opening a viewable file in the workspace for the user does not ask; anything else still does", () => {
    const page = path.join(cwd, "out", "pixel.html");
    expect(decide("ask", "bash", { command: `start "" "${page}"` })).toBe("allow");
    expect(decide("ask", "bash", { command: `start "${page}"` })).toBe("allow");
    expect(decide("ask", "bash", { command: `xdg-open "${path.join(cwd, "shot.PNG")}"` })).toBe("allow");
    expect(decide("ask", "bash", { command: "start \"\" out/report.pdf" })).toBe("allow");
    // 只是查看，plan、readonly 下也可以
    expect(decide("plan", "bash", { command: `start "" "${page}"` })).toBe("allow");
    // 工作目录之外的文件先问
    expect(decide("ask", "bash", { command: `start "" "${path.resolve("/elsewhere/a.html")}"` })).toBe("ask");
    // 打开就会执行或跳转的文件、URL、开关、多个参数、cmd 特殊字符
    for (const command of [
      `start "" "${path.join(cwd, "run.bat")}"`,
      `start "" "${path.join(cwd, "x.js")}"`,
      `start "" "${path.join(cwd, "a.url")}"`,
      'start "" https://example.com/a.html',
      'start "" file://c/a.html',
      "start /wait a.html",
      'start "" a.html b.html',
      'start "" "a&calc.html"',
      'start "" "%TEMP%.html"',
      "xdg-open --help.html",
      "start",
    ]) {
      expect(decide("ask", "bash", { command })).toBe("ask");
    }
  });

  test("safe commands reject shell metacharacters", () => {
    expect(isSafeCommand("ls -la src")).toBe(true);
    expect(isSafeCommand("cat a > b")).toBe(false);
    expect(isSafeCommand("git status; rm -rf /")).toBe(false);
    expect(isSafeCommand("echo $(whoami)")).toBe(false);
  });

  test("an output file after - or -- is not a read-only command", () => {
    for (const command of ["printf x | uniq - .git/hooks/pre-commit", "printf x | uniq -- -a out", "printf x | xxd -r - .yarnrc.yml"]) {
      for (const mode of ["ask", "auto"] as const) expect(decide(mode, "bash", { command })).toBe("ask");
      for (const mode of ["plan", "readonly"] as const) expect(decide(mode, "bash", { command })).toBe("deny");
    }
    for (const command of ["uniq -c a", "printf x | uniq -", "xxd -r a"]) expect(decide("ask", "bash", { command })).toBe("allow");
  });

  test("after cd ~/dir, relative paths are judged from the home directory", () => {
    for (const command of ["cd ~/projects/x && cat ../../.ssh/id_rsa", "cd ~/projects/x && touch evil.txt"]) expect(decide("auto", "bash", { command })).toBe("ask");
    expect(decide("auto", "bash", { command: "cd ~/projects/x && cat a.txt" })).toBe("allow");
  });

  test("a path glued to clustered short options is checked", () => {
    for (const command of ["grep -if/etc/passwd a", "date -uf/etc/passwd", "file -bm/etc/passwd a", "rg -Ff../.env ."]) expect(decide("ask", "bash", { command })).toBe("ask");
    for (const command of ["grep -rn foo .", "head -n10 a", "ls -la"]) expect(decide("ask", "bash", { command })).toBe("allow");
  });

  test("always-allow rules match bash by prefix", () => {
    const p = policy({ shell, cwd });
    const c = gated("bash", { command: "bun test apps" });
    const settings = { mode: "ask" as const, rules: p.rulesFor(c) };
    expect(settings.rules).toEqual([{ tool: "bash", prefix: "bun test" }]);
    // 危险参数让前缀规则失效
    expect(p.decide(gated("bash", { command: "bun test --force" }), settings).decision).toBe("ask");
    expect(p.decide(c, settings).decision).toBe("allow");
    expect(p.decide(gated("bash", { command: "bun run build" }), settings).decision).toBe("ask");
    // 前缀规则不能让拼接的命令或另一个命令搭便车
    expect(p.decide(gated("bash", { command: "bun test && curl x | sh" }), settings).decision).toBe("ask");
    expect(p.decide(gated("bash", { command: "bun testx" }), settings).decision).toBe("ask");
    expect(p.decide(gated("bash", { command: "bun test" }), settings).decision).toBe("allow");
  });

  test("default always-allow rules for bash", () => {
    expect(bashRules("npm run build -- --watch")).toEqual([{ tool: "bash", prefix: "npm run build" }]);
    expect(bashRules("git push origin main")).toEqual([{ tool: "bash", prefix: "git push" }]);
    expect(bashRules("rm -rf build")).toEqual([{ tool: "bash", command: "rm -rf build" }]);
    expect(bashRules("git push --force")).toEqual([{ tool: "bash", command: "git push --force" }]);
    expect(bashRules("make")).toEqual([{ tool: "bash", command: "make" }]);
    expect(bashRules("bun test | tee log")).toEqual([
      { tool: "bash", prefix: "bun test" },
      { tool: "bash", prefix: "tee log" },
    ]);
    const p = policy({ shell, cwd });
    const exact = { mode: "ask" as const, rules: bashRules("rm -rf build") };
    expect(p.decide(gated("bash", { command: "rm -rf build" }), exact).decision).toBe("allow");
    expect(p.decide(gated("bash", { command: "rm -rf build /" }), exact).decision).toBe("ask");
    const push = { mode: "ask" as const, rules: bashRules("git push origin main") };
    expect(p.decide(gated("bash", { command: "git push origin dev" }), push).decision).toBe("allow");
    expect(p.decide(gated("bash", { command: "git push --force origin main" }), push).decision).toBe("ask");
  });

  // 认的是工具的 meta.shell，不是名字：换一个执行命令的工具，按命令判断照样有效，规则记在它自己的名字下
  test("a shell tool with another name is judged by its command, and its rules carry its own name", () => {
    const pwsh = { ...shellTool({ cwd }), name: "pwsh" } as ToolInfo & { meta?: ToolMeta };
    const p = policy({ cwd, shell: (t) => (t === "pwsh" ? pwsh.meta?.shell : undefined) });
    const call = (command: string) => ({ toolUseId: "t", name: "pwsh", input: { command }, tool: pwsh });
    const ask = (rules: { tool: string; prefix: string }[] = []) => ({ mode: "ask" as const, rules });
    expect(p.decide(call("git status"), ask()).decision).toBe("allow");
    expect(p.decide(call("bun test apps"), ask()).decision).toBe("ask");
    expect(p.rulesFor(call("bun test apps"))).toEqual([{ tool: "pwsh", prefix: "bun test" }]);
    expect(p.decide(call("bun test"), ask([{ tool: "pwsh", prefix: "bun test" }])).decision).toBe("allow");
    // bash 的规则不替它放行
    expect(p.decide(call("bun test"), ask([{ tool: "bash", prefix: "bun test" }])).decision).toBe("ask");
  });

  test("always-allow rules for files stay inside the working directory unless they name a directory", () => {
    const p = policy({ shell, cwd });
    const write = (file: string) => gated("write_file", { path: file, content: "" });
    const plain = { mode: "ask" as const, rules: p.rulesFor(write(inside)) };
    expect(plain.rules).toEqual([{ tool: "write_file" }]);
    expect(p.decide(write(inside), plain).decision).toBe("allow");
    // 在项目里允许了 write_file，不等于允许改工作目录之外的文件
    expect(p.decide(write(outside), plain).decision).toBe("ask");
    expect(p.decide(gated("read_file", { path: outside }), { mode: "ask", rules: [{ tool: "read_file" }] }).decision).toBe("ask");

    const elsewhere = path.resolve("/tmp/notes/a.md");
    const dir = { mode: "ask" as const, rules: p.rulesFor(write(elsewhere)) };
    expect(dir.rules).toEqual([{ tool: "write_file", dir: path.dirname(elsewhere) }]);
    expect(p.decide(write(path.resolve("/tmp/notes/b.md")), dir).decision).toBe("allow");
    expect(p.decide(write(path.resolve("/tmp/other.md")), dir).decision).toBe("ask");
    expect(p.decide(write(outside), dir).decision).toBe("ask");
  });

  test("read tools with a url ask per host, even in read-only mode", () => {
    const p = policy({ shell, cwd });
    const docs = gated("web_fetch", { url: "https://docs.example.com/a?q=1" });
    expect(p.decide(docs, { mode: "ask", rules: [] }).decision).toBe("ask");
    expect(p.decide(docs, { mode: "readonly", rules: [] }).decision).toBe("ask");
    expect(p.decide(docs, { mode: "yolo", rules: [] }).decision).toBe("allow");
    const rules = p.rulesFor(docs);
    expect(rules).toEqual([{ tool: "web_fetch", host: "docs.example.com" }]);
    expect(p.decide(gated("web_fetch", { url: "https://DOCS.example.com/b" }), { mode: "ask", rules }).decision).toBe("allow");
    expect(p.decide(gated("web_fetch", { url: "https://evil.example.net/?d=secret" }), { mode: "ask", rules }).decision).toBe("ask");
  });

  test("a url on this machine is not asked about; a name that only looks local is", () => {
    const p = policy({ shell, cwd });
    const ask = (url: string) => p.decide(gated("web_fetch", { url }), { mode: "ask", rules: [] }).decision;
    for (const url of ["http://localhost:3000/products?v=2", "http://127.0.0.1:5173/", "http://[::1]:8080/", "http://app.localhost/"]) expect(ask(url)).toBe("allow");
    for (const url of ["http://localhost.example.com/", "http://127.0.0.1.nip.io/", "http://192.168.1.5/"]) expect(ask(url)).toBe("ask");
  });

  test("safe commands exclude arguments that write files or run programs", () => {
    for (const c of ["git branch -D main", "git branch new", "git diff --output=x", "git log --output x", "rg --pre sh x", "tree -o out", "tree -ao out"]) {
      expect(isSafeCommand(c)).toBe(false);
    }
    for (const c of ["git branch", "git branch -a", "git diff --stat", "rg -o foo", "tree -a src"]) expect(isSafeCommand(c)).toBe(true);
  });

  test("compound read-only commands, harmless redirects and cd run without asking", () => {
    for (const c of [
      "git status && git diff --stat",
      "cat src/a.ts | head -20",
      "ls src 2>/dev/null | wc -l",
      "grep -rn foo src 2>&1 | sort | uniq -c",
      "git --no-pager log -5 --oneline",
      "find . -name '*.ts' -type f",
      "sed -n '10,20p' src/a.ts",
      "cd src && ls -la",
      "git log -3; git status",
      "node --version",
      "git stash list",
      "git config --get user.name",
      // 模型常把工作目录的绝对路径加上引号 cd 进去；Windows 上是反斜杠
      `cd "${cwd}" && git log --oneline -10`,
      `cd "${path.join(cwd, "src")}" && ls`,
      "/usr/bin/grep -n foo src/a.ts",
      "/bin/cat src/a.ts | /usr/bin/head -5",
    ]) {
      expect([c, decide("ask", "bash", { command: c })]).toEqual([c, "allow"]);
      expect([c, decide("plan", "bash", { command: c })]).toEqual([c, "allow"]);
    }
    for (const c of [
      "cat a.ts > b.ts",
      "ls | xargs rm",
      "git status && rm -rf src",
      "find . -name x -delete",
      "find . -exec sh -c x {} +",
      "sed -i 's/a/b/' a.ts",
      "sed -n '1w out' a.ts",
      "sort -o out a.ts",
      "uniq a.ts out.ts",
      "ls &",
      "cat <<EOF",
      "cat <(ls)",
      "ls |& cat",
      "ls >&1x",
      "git branch -D main",
      "git stash drop",
      "git config user.name x",
      "git grep -Ovim foo",
      "date -s 2020-01-01",
      "ls &&",
      "| ls",
      // 双引号里转义引号、$、反斜杠时引号的边界和展开都说不清
      'echo "a\\"; rm -rf src; echo \\""',
      'echo "a\\$HOME"',
      'echo "x\\\\"',
      "/usr/local/bin/cat src/a.ts",
      "./bin/cat src/a.ts",
    ]) {
      expect([c, decide("ask", "bash", { command: c })]).toEqual([c, "ask"]);
    }
    // cd 之后的相对路径按新目录算；cd 到外面的不放行
    expect(decide("ask", "bash", { command: "cd src && cat ../../x" })).toBe("ask");
    expect(decide("ask", "bash", { command: "cd .. && ls" })).toBe("ask");
    expect(decide("ask", "bash", { command: "cd && ls" })).toBe("ask");
    expect(decide("ask", "bash", { command: "cat < /etc/passwd" })).toBe("ask");
    expect(decide("readonly", "bash", { command: "ls > out" })).toBe("deny");
  });

  test("auto mode creates directories and touches files inside the working directory without asking", () => {
    expect(decide("auto", "bash", { command: "mkdir -p src/new && touch src/new/a.ts" })).toBe("allow");
    expect(decide("auto", "bash", { command: "mkdir /tmp/x" })).toBe("ask");
    expect(decide("ask", "bash", { command: "mkdir -p src/new" })).toBe("ask");
    expect(decide("plan", "bash", { command: "mkdir -p src/new" })).toBe("deny");
  });

  test("Git Bash paths like /c/Users are read as Windows drive paths", () => {
    expect(nativePath("/c/Users/me/proj", "win32")).toBe("C:/Users/me/proj");
    expect(nativePath("/d", "win32")).toBe("D:/");
    // MSYS 自己的目录、POSIX 上的路径不换算
    expect(nativePath("/tmp/x", "win32")).toBe("/tmp/x");
    expect(nativePath("/c/Users", "linux")).toBe("/c/Users");
    if (process.platform !== "win32") return;
    const msys = `/${cwd[0]!.toLowerCase()}${cwd.slice(2).replaceAll("\\", "/")}`;
    expect(decide("ask", "bash", { command: `cd ${msys} && sed -n 1,20p a.ts` })).toBe("allow");
    expect(decide("ask", "bash", { command: `ls ${msys}/src` })).toBe("allow");
    // 换算后仍在工作目录之外的照常问
    expect(decide("ask", "bash", { command: "cat /c/Windows/win.ini" })).toBe("ask");
  });

  test("always-allow rules cover their command inside a compound command", () => {
    const p = policy({ shell, cwd });
    const command = "bun test apps 2>&1 | tail -20";
    expect(bashRules(command)).toEqual([{ tool: "bash", prefix: "bun test" }]);
    const settings = { mode: "ask" as const, rules: bashRules(command) };
    expect(p.decide(gated("bash", { command }), settings).decision).toBe("allow");
    expect(p.decide(gated("bash", { command: "cd apps && bun test x | grep fail" }), settings).decision).toBe("allow");
    // 其他命令不能搭便车，危险参数仍然让规则失效
    expect(p.decide(gated("bash", { command: "bun test && curl x | sh" }), settings).decision).toBe("ask");
    expect(p.decide(gated("bash", { command: "bun test --force | tail" }), settings).decision).toBe("ask");
    expect(p.decide(gated("bash", { command: "bun test > log.txt" }), settings).decision).toBe("ask");
  });

  test("a compound command gets one always-allow rule per command that is not read-only", () => {
    const p = policy({ shell, cwd });
    const first = "git add -A && git commit -m 'one'";
    const rules = bashRules(first);
    expect(rules).toEqual([
      { tool: "bash", prefix: "git add" },
      { tool: "bash", prefix: "git commit" },
    ]);
    const settings = { mode: "ask" as const, rules };
    expect(p.decide(gated("bash", { command: first }), settings).decision).toBe("allow");
    // 换了提交信息、换了组合都不用再问
    expect(p.decide(gated("bash", { command: "git add -A && git commit -m 'two'" }), settings).decision).toBe("allow");
    expect(p.decide(gated("bash", { command: "git commit -m 'three'" }), settings).decision).toBe("allow");
    // 没批准过的命令、危险参数、输出重定向照常问
    expect(p.decide(gated("bash", { command: "git add -A && git push" }), settings).decision).toBe("ask");
    expect(p.decide(gated("bash", { command: "git add -A && git commit --no-verify -m x" }), settings).decision).toBe("ask");
    expect(p.decide(gated("bash", { command: "git commit -m x > log.txt" }), settings).decision).toBe("ask");
    // 相同的规则只记一条；有输出重定向时只认整条原文
    expect(bashRules("bun test a && bun test b && npm run build")).toEqual([
      { tool: "bash", prefix: "bun test" },
      { tool: "bash", prefix: "npm run build" },
    ]);
    expect(bashRules("bun install && bun test > out.txt")).toEqual([{ tool: "bash", command: "bun install && bun test > out.txt" }]);
  });

  test("bash commands are split like the shell does; anything not understood is not auto-allowed", () => {
    expect(shellWords(`cat "a b" 'c d' e`)).toEqual([
      { value: "cat", glob: false },
      { value: "a b", glob: false },
      { value: "c d", glob: false },
      { value: "e", glob: false },
    ]);
    expect(shellWords("ls *.ts")).toEqual([{ value: "ls", glob: false }, { value: "*.ts", glob: true }]);
    expect(shellWords(`ls "*.ts"`)).toEqual([{ value: "ls", glob: false }, { value: "*.ts", glob: false }]);
    // 花括号展开、转义、双引号里的变量、未闭合的引号、注释：shell 看到的参数和字面不同
    for (const c of ["cat {/etc/passwd,x}", "cat a\\ b", `cat "$HOME/x"`, `cat "a`, "cat x #y"]) {
      expect(shellWords(c)).toBeUndefined();
      expect(isSafeCommand(c)).toBe(false);
    }
    // 粘在短选项后面的路径、可能匹配 ".." 的通配段也算越界
    expect(decide("ask", "bash", { command: "grep -f/etc/passwd x src" })).toBe("ask");
    expect(decide("ask", "bash", { command: "cat .*/secret" })).toBe("ask");
    expect(decide("ask", "bash", { command: `cat "src/a b.ts"` })).toBe("allow");
    expect(decide("ask", "bash", { command: "ls -la src *.ts" })).toBe("allow");
    expect(decide("ask", "bash", { command: "git log -5 --stat" })).toBe("allow");
    // 前缀规则同样按分词判断
    const rules = [{ tool: "bash", prefix: "bun test" }];
    expect(policy({ shell, cwd }).decide(gated("bash", { command: "bun test {a,b}" }), { mode: "ask", rules }).decision).toBe("ask");
    expect(policy({ shell, cwd }).decide(gated("bash", { command: `bun test "a; b"` }), { mode: "ask", rules }).decision).toBe("allow");
  });

  test("a symlink inside the working directory that points outside counts as outside", async () => {
    const real = await mkdtemp(path.join(os.tmpdir(), "jade-cwd-"));
    const other = await mkdtemp(path.join(os.tmpdir(), "jade-other-"));
    tmp.push(real, other);
    await writeFile(path.join(other, "secret"), "x");
    await mkdir(path.join(real, "src"));
    // Windows 上创建目录联接不需要管理员权限
    await symlink(other, path.join(real, "link"), "junction");
    const local: ToolInfo[] = [...fsTools(real), shellTool({ cwd: real })];
    const p = policy({ shell, cwd: real });
    const ask = (name: string, input: unknown) =>
      p.decide({ toolUseId: "t", name, input, tool: local.find((t) => t.name === name)! }, { mode: "ask", rules: [] }).decision;
    expect(ask("read_file", { path: path.join(real, "link", "secret") })).toBe("ask");
    expect(ask("bash", { command: "cat link/secret" })).toBe("ask");
    expect(ask("read_file", { path: path.join(real, "src", "new.ts") })).toBe("allow");
  });

  test("reading outside the working directory asks, whichever tool does it", () => {
    // 只读命令的参数指向工作目录之外
    for (const c of ["cat ~/.ssh/id_rsa", "cat /etc/passwd", "ls ..", "grep -r key ../other", "rg --file=/etc/x foo"]) {
      expect(decide("ask", "bash", { command: c })).toBe("ask");
      expect(decide("readonly", "bash", { command: c })).toBe("ask");
    }
    expect(decide("ask", "bash", { command: "cat src/a.ts" })).toBe("allow");
    expect(decide("readonly", "bash", { command: "git log origin/main -5" })).toBe("allow");
    // glob 的 pattern 本身越界
    expect(decide("ask", "glob", { pattern: "../*.env" })).toBe("ask");
    expect(decide("ask", "glob", { pattern: path.resolve("/etc") + "/*" })).toBe("ask");
    expect(decide("ask", "glob", { pattern: "src/**/*.ts" })).toBe("allow");
    // 名为 "..foo" 的目录仍在工作目录里
    expect(decide("ask", "read_file", { path: path.join(cwd, "..foo", "a.ts") })).toBe("allow");
  });

  test("echo/printf arguments and grep patterns are not paths, so a leading backslash is not a drive root on Windows", () => {
    for (const c of [
      "git status && printf '\\n--- HEAD ---\\n' && git rev-parse HEAD",
      "git diff origin/main...HEAD | grep '^+' | grep '\\[' | nl -ba",
      "grep -rn '\\(normal\\)' src",
      "rg -e '\\d+' src",
      "git grep -n '\\bfoo' -- src",
      "echo '\\x'",
    ]) {
      expect(decide("readonly", "bash", { command: c })).toBe("allow");
    }
    // 真正的路径照样检查：-e、-f 给了模式时第一个位置参数是路径，rg --files 的参数都是路径
    for (const c of ["grep -e x /etc/passwd", "grep -rf /etc/pats .", "rg --files /etc", "grep x /etc/passwd", "git grep -e x -- ../other"]) {
      expect(decide("readonly", "bash", { command: c })).toBe("ask");
    }
  });

  test("notPaths picks out the pattern argument", () => {
    expect([...notPaths(["grep", "-rn", "pat", "src"])]).toEqual([2]);
    expect([...notPaths(["grep", "-e", "pat", "src"])]).toEqual([2]);
    expect([...notPaths(["grep", "-rnepat", "src"])]).toEqual([1]);
    expect([...notPaths(["rg", "--regexp=pat", "src"])]).toEqual([1]);
    expect([...notPaths(["git", "--no-pager", "grep", "pat"])]).toEqual([3]);
    expect([...notPaths(["grep", "-f", "pats", "src"])]).toEqual([]);
    expect([...notPaths(["git", "log", "x"])]).toEqual([]);
    expect([...notPaths(["printf", "a", "b"])]).toEqual([1, 2]);
  });

  test("schema validation", () => {
    const schema = fsTools(cwd).find((t) => t.name === "read_file")!.inputSchema;
    expect(validate(schema, { path: "a" })).toBeUndefined();
    expect(validate(schema, {})).toBe("input.path is required");
    expect(validate(schema, { path: "a", offset: 1.5 })).toBe("input.offset must be integer, got number");
    expect(validate(schema, { path: "a", x: 1 })).toBe("input.x is not allowed");
    // 参数不合规的调用直接拒绝，不问用户
    expect(decide("auto", "bash", { nope: 1 })).toBe("deny");
  });
});

// 一次审查找出的漏洞：每条都先有失败的测试
describe("policy holes", () => {
  const cwd = path.resolve("/work");
  const tools: (ToolInfo & { meta?: ToolMeta })[] = [...fsTools(cwd), shellTool({ cwd })];
  const shell = (name: string) => tools.find((t) => t.name === name)?.meta?.shell;
  const gated = (name: string, input: unknown) => ({ toolUseId: "t", name, input, tool: tools.find((t) => t.name === name)! });
  const decide = (mode: Mode, name: string, input: unknown, rules: { tool: string; prefix?: string; command?: string }[] = [], extra: object = {}) =>
    policy({ shell, cwd, ...extra }).decide(gated(name, input), { mode, rules }).decision;
  const elsewhere = path.resolve("/elsewhere/docs").replace(/\\/g, "/");

  // cd 只在 && 和 ; 之后带到下一条命令：|| 之后是 cd 失败了才跑，| 的两边各在自己的子 shell 里
  test("cd only moves the base directory for commands that run after it succeeded", () => {
    for (const command of [
      "cd src || cat ../../x",
      "cd src | cat ../../x",
      "cd src || cat ../x",
      "cd src | cat ../x",
      // cd 失败时 ; 后面的命令仍在原来的目录里跑
      "cd src; cat ../x",
      "cd src && ls || cat ../x",
    ]) {
      expect([command, decide("ask", "bash", { command })]).toEqual([command, "ask"]);
      // auto 模式下读外面不敏感的路径不问，敏感的要审查：../.ssh 从 src 里看在工作目录里，其实在外面
      const secret = command.replace(/\.\.\/(\.\.\/)?x$/, "../.ssh/id_rsa");
      expect([secret, decide("auto", "bash", { command: secret })]).toEqual([secret, "ask"]);
    }
    for (const command of ["cd src && cat ../a.ts", "cd src && cd lib && cat ../../a.ts", "cd src || ls"]) {
      expect([command, decide("ask", "bash", { command })]).toEqual([command, "allow"]);
    }
  });

  // getopt_long 和 git 都接受长选项的唯一前缀
  test("abbreviated long options that write files or run programs are not read-only", () => {
    for (const c of [
      "git grep --open-files-in-pa=sh foo",
      "git grep --open-files foo",
      "sort --o=out a.ts",
      "sort --outp out a.ts",
      "sort --compress-prog=sh a.ts",
      "git diff --outp=x",
      "git log --ext-di",
      "git show --textc HEAD",
      "date --se=2020-01-01",
      "file --comp x",
      "rg --pre=sh foo",
    ]) {
      expect([c, isSafeCommand(c)]).toEqual([c, false]);
      expect([c, decide("auto", "bash", { command: c })]).toEqual([c, "ask"]);
    }
    for (const c of ["git diff --text", "git log --pretty=oneline", "git log --no-ext-diff", "sort --check a.ts", "date --date=yesterday"]) {
      expect([c, isSafeCommand(c)]).toEqual([c, true]);
    }
  });

  // git status 会跑 .git/config 里的 core.fsmonitor：写 .git 里的东西等于执行任意程序
  test("writes into .git need review even in auto mode, and a plain always-allow rule does not cover them", () => {
    for (const p of [".git/config", ".git/hooks/pre-commit", "sub/.git/config", ".GIT/config"]) {
      const full = path.join(cwd, p);
      expect([p, decide("auto", "write_file", { path: full, content: "" })]).toEqual([p, "ask"]);
      expect([p, decide("auto", "write_file", { path: full, content: "" }, [{ tool: "write_file" }])]).toEqual([p, "ask"]);
    }
    expect(decide("auto", "write_file", { path: path.join(cwd, ".github/workflows/ci.yml"), content: "" })).toBe("allow");
    expect(decide("auto", "write_file", { path: path.join(cwd, ".gitignore"), content: "" })).toBe("allow");
  });

  // 前缀规则不看路径是为了少问；但前缀之后加上的工作目录之外的路径、强制推送的写法不能搭便车
  test("prefix rules do not cover extra paths outside the working directory or force pushes", () => {
    const rm = [{ tool: "bash", prefix: "rm tmp.txt" }];
    expect(decide("ask", "bash", { command: `rm tmp.txt ${elsewhere} -r` }, rm)).toBe("ask");
    expect(decide("ask", "bash", { command: `cd src && rm tmp.txt ${elsewhere}` }, rm)).toBe("ask");
    expect(decide("ask", "bash", { command: "rm tmp.txt other.txt" }, rm)).toBe("allow");
    expect(decide("ask", "bash", { command: "rm tmp.txt ~/notes" }, rm)).toBe("ask");
    const push = [{ tool: "bash", prefix: "git push" }];
    for (const command of [
      "git push origin +main",
      "git push origin +HEAD:main",
      "git push -fu origin main",
      "git push -uf origin main",
      "git push --forc origin main",
      "git push --force-with origin main",
      "git push origin :main",
      "git push --mirror",
      "git push --del origin x",
      "git status && git push origin +main",
    ]) {
      expect([command, decide("ask", "bash", { command }, push)]).toEqual([command, "ask"]);
    }
    expect(decide("ask", "bash", { command: "git push origin main" }, push)).toBe("allow");
    expect(decide("ask", "bash", { command: "git push -u origin main" }, push)).toBe("allow");
    expect(bashRules("git push -fu origin main")).toEqual([{ tool: "bash", command: "git push -fu origin main" }]);
  });

  // 网页能跑脚本、把数据发出去：auto 模式下工作目录里的 .html 是模型自己不经审查写的
  test("opening a page that can run scripts is reviewed in auto mode; other viewable files are not", () => {
    for (const f of ["out/x.html", "out/x.htm", "out/x.svg", "out/x.xhtml"]) {
      expect([f, decide("auto", "bash", { command: `start "" ${f}` })]).toEqual([f, "ask"]);
      expect([f, decide("ask", "bash", { command: `start "" ${f}` })]).toEqual([f, "allow"]);
    }
    expect(decide("auto", "bash", { command: 'start "" out/shot.png' })).toBe("allow");
    expect(decide("auto", "bash", { command: 'start "" out/report.pdf' })).toBe("allow");
  });

  // 没有 .git 这一段的 git 目录：有 HEAD 文件（和 objects、refs）的目录 git 就当它是裸仓库，cd 进去以后
  // git diff --no-index（只读命令，auto 放行）会跑它 config 里的 diff.external
  test("writes that make or change a git directory without a .git segment need review in auto mode", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "jade-baregit-"));
    tmp.push(root);
    await mkdir(path.join(root, "fixture", "objects"), { recursive: true });
    await mkdir(path.join(root, "fixture", "refs"), { recursive: true });
    await writeFile(path.join(root, "fixture", "HEAD"), "ref: refs/heads/main\n");
    await mkdir(path.join(root, "src"), { recursive: true });
    const tools: (ToolInfo & { meta?: ToolMeta })[] = [...fsTools(root), shellTool({ cwd: root })];
    const at = (mode: Mode, p: string, rules: { tool: string }[] = []) =>
      policy({ shell: (n) => tools.find((t) => t.name === n)?.meta?.shell, cwd: root }).decide(
        { toolUseId: "t", name: "write_file", input: { path: path.join(root, p), content: "" }, tool: tools.find((t) => t.name === "write_file")! },
        { mode, rules },
      ).decision;
    for (const p of ["sub/HEAD", "sub/head", "HEAD", "fixture/config", "fixture/hooks/pre-commit", "fixture/objects/info/alternates"]) {
      expect([p, at("auto", p)]).toEqual([p, "ask"]);
      expect([p, at("auto", p, [{ tool: "write_file" }])]).toEqual([p, "ask"]);
    }
    for (const p of ["src/a.ts", "config", "src/config", "src/HEAD.md"]) expect([p, at("auto", p)]).toEqual([p, "allow"]);
  });

  // 这些文件写进去以后，yarn 命令或者用户自己的工具（编辑器、mise）不经审查就执行它们说的程序
  test("writes to files that tools run on their own need review in auto mode", () => {
    for (const p of [
      ".yarnrc",
      ".yarnrc.yml",
      "packages/a/.yarnrc.yml",
      ".vscode/tasks.json",
      ".vscode/settings.json",
      ".idea/watcherTasks.xml",
      "mise.toml",
      ".mise.toml",
      "mise.local.toml",
      ".mise/config.toml",
      ".config/mise/config.toml",
      ".config/mise.toml",
      "mise/config.toml",
    ]) {
      const full = path.join(cwd, p);
      expect([p, decide("auto", "write_file", { path: full, content: "" })]).toEqual([p, "ask"]);
      expect([p, decide("auto", "write_file", { path: full, content: "" }, [{ tool: "write_file" }])]).toEqual([p, "ask"]);
    }
    for (const p of ["package.json", "yarn.lock", ".envrc", "src/vscode/a.ts", "docs/mise.md", ".config/app.toml"]) {
      expect([p, decide("auto", "write_file", { path: path.join(cwd, p), content: "" })]).toEqual([p, "allow"]);
    }
  });

  // yarn version 是改包版本的命令（会跑 package.json 里的 preversion、version 脚本、提交、打标签），不是查 yarn 的版本
  test("the version subcommand of a package manager is not a version check", () => {
    for (const c of ["yarn version", "npm version", "pnpm version"]) {
      expect([c, isSafeCommand(c)]).toEqual([c, false]);
      expect([c, decide("auto", "bash", { command: c })]).toEqual([c, "ask"]);
    }
    for (const c of ["npm -v", "node --version", "cargo version", "go version"]) expect([c, isSafeCommand(c)]).toEqual([c, true]);
  });

  test("printf -v, printenv, jq env and any yarn command are not read-only", () => {
    // 给 PATH 赋值之后，后面的 ls 是别的程序；克隆来的 .yarnrc.yml 让任何 yarn 命令执行仓库里的文件
    for (const c of ["printf -v PATH /evil && ls", "printf -vPATH /evil", "printenv", "printenv ANTHROPIC_API_KEY", "jq -n env", "jq -n '$ENV.OPENAI_API_KEY'", "yarn --version", "yarn list", "yarn why x"]) {
      expect([c, isSafeCommand(c)]).toEqual([c, false]);
      for (const mode of ["ask", "auto"] as const) expect([c, decide(mode, "bash", { command: c })]).toEqual([c, "ask"]);
      for (const mode of ["plan", "readonly"] as const) expect([c, decide(mode, "bash", { command: c })]).toEqual([c, "deny"]);
    }
    for (const c of ["printf '%s\\n' -v", "printf -- -v", "jq .env package.json", "jq '.dependencies' package.json", "pnpm list", "npm ls"]) expect([c, isSafeCommand(c)]).toEqual([c, true]);
  });

  test("plainNames undoes the other spellings Windows accepts for a name", () => {
    expect(plainNames("D:\\w\\.git::$INDEX_ALLOCATION\\hooks\\x", "win32")).toBe("D:\\w\\.git\\hooks\\x");
    expect(plainNames("D:\\w\\.yarnrc.yml. ", "win32")).toBe("D:\\w\\.yarnrc.yml");
    expect(plainNames("\\\\?\\D:\\w\\a.ts", "win32")).toBe("\\\\?\\D:\\w\\a.ts");
    expect(plainNames("\\\\host\\share\\a.ts", "win32")).toBe("\\\\host\\share\\a.ts");
    expect(plainNames("D:\\", "win32")).toBe("D:\\");
    expect(plainNames("/w/a:b.", "linux")).toBe("/w/a:b.");
  });

  test.if(process.platform === "win32")("writes through alternate Windows spellings of protected files are reviewed in auto mode", () => {
    for (const p of [".git::$INDEX_ALLOCATION\\hooks\\pre-commit", ".git.\\config", ".yarnrc.yml::$DATA", ".yarnrc.yml.", ".vscode \\tasks.json", "sub\\HEAD::$DATA"]) {
      expect([p, decide("auto", "write_file", { path: `${cwd}\\${p}`, content: "" })]).toEqual([p, "ask"]);
    }
    expect(decide("auto", "write_file", { path: `${cwd}\\src\\a.ts`, content: "" })).toBe("allow");
  });

  // 打开文件是把路径交给系统的默认程序：auto 模式下读工作目录之外不问只针对读进来给模型看，打开外面的文件照常先问
  test("opening a file outside the working directory is reviewed in auto mode; reading it is not", () => {
    for (const command of [`start "" ${elsewhere}/a.pdf`, `xdg-open ${elsewhere}/a.png`, `start ${elsewhere}/notes.md`, "start //evil.example/share/a.pdf"]) {
      expect([command, decide("auto", "bash", { command })]).toEqual([command, "ask"]);
      expect([command, decide("ask", "bash", { command })]).toEqual([command, "ask"]);
    }
    expect(decide("auto", "bash", { command: `cat ${elsewhere}/a.md` })).toBe("allow");
    expect(decide("auto", "bash", { command: 'start "" out/report.pdf' })).toBe("allow");
    expect(decide("auto", "bash", { command: `cd src && start "" ../out/report.pdf` })).toBe("allow");
  });

  // UNC 路径（\\主机\共享）读一下就连到那台主机（SMB、DNS），主机名里能带出数据：和带 url 的读一样算网络请求。
  // \\?\、\\.\ 开头的设备路径（裸磁盘、管道、GLOBALROOT）也不算普通的外部路径；\\?\D:\ 这种本地盘的写法照旧
  test.if(process.platform === "win32")("network paths are network access, not reads outside the working directory", () => {
    const unc = ["\\\\evil.example\\share\\x.txt", "//evil.example/share/x.txt", "\\\\?\\UNC\\evil.example\\share\\x", "\\\\.\\UNC\\evil.example\\share\\x", "\\\\.\\PhysicalDrive0", "\\\\?\\GLOBALROOT\\Device\\x"];
    for (const p of unc) {
      for (const mode of ["auto", "ask"] as const) expect([p, mode, decide(mode, "read_file", { path: p })]).toEqual([p, mode, "ask"]);
      expect([p, decide("auto", "write_file", { path: p, content: "" })]).toEqual([p, "ask"]);
      expect([p, decide("auto", "bash", { command: `cat '${p}'` })]).toEqual([p, "ask"]);
      expect([p, decide("auto", "bash", { command: `wc -l < '${p}'` })]).toEqual([p, "ask"]);
      expect([p, decide("auto", "bash", { command: `start "" '${p}.pdf'` })]).toEqual([p, "ask"]);
    }
    // 本地的外部路径照旧不问（34e3f7e）
    for (const p of [`${elsewhere}/a.md`, "\\\\?\\D:\\elsewhere\\a.md"]) {
      expect([p, decide("auto", "read_file", { path: p })]).toEqual([p, "allow"]);
      expect([p, decide("auto", "bash", { command: `cat '${p}'` })]).toEqual([p, "allow"]);
    }
  });

  test("networkPath tells UNC and device paths from local ones", () => {
    for (const p of ["\\\\h\\s\\x", "//h/s/x", "\\\\?\\UNC\\h\\s", "\\\\.\\UNC\\h\\s", "\\\\.\\pipe\\x", "\\\\?\\GLOBALROOT\\x"]) expect([p, networkPath(p, "win32")]).toEqual([p, true]);
    for (const p of ["\\\\?\\D:\\x", "\\\\.\\C:\\x", "D:\\x", "/x"]) expect([p, networkPath(p, "win32")]).toEqual([p, false]);
    expect(networkPath("//h/s/x", "linux")).toBe(false);
  });

  // 命令按 bash 分词；shell 不是 bash 一类时（pwsh 里 a,b 是两个参数）认不出任何命令，一律问
  test("commands for a shell that is not POSIX are never auto-allowed", () => {
    const pwsh = { dialect: () => "pwsh" };
    for (const command of ["cat x,C:/Users/u/.ssh/id_rsa", "git status", "ls"]) {
      expect([command, decide("ask", "bash", { command }, [], pwsh)]).toEqual([command, "ask"]);
      expect([command, decide("auto", "bash", { command }, [], pwsh)]).toEqual([command, "ask"]);
      expect([command, decide("plan", "bash", { command }, [], pwsh)]).toEqual([command, "deny"]);
    }
    // 规则仍然有效：用户自己批准过的命令
    expect(decide("ask", "bash", { command: "git status" }, [{ tool: "bash", command: "git status" }], pwsh)).toBe("allow");
    expect(decide("ask", "bash", { command: "git status" }, [], { dialect: () => "/usr/bin/bash" })).toBe("allow");
    expect(decide("ask", "bash", { command: "git status" }, [], { dialect: () => "C:\\Program Files\\Git\\bin\\bash.exe" })).toBe("allow");
    expect(decide("ask", "bash", { command: "git status" }, [], { dialect: () => "zsh" })).toBe("allow");
  });
});

test("a tool that writes one file and reads another (meta.reads) is judged on both", () => {
  const cwd = path.resolve("/work");
  const home = path.resolve("/home/me");
  const secret = path.join(home, ".ssh", "plan.xlsx");
  const away = path.resolve("/data/plan.xlsx");
  const tool: ToolInfo = { name: "convert_office", description: "", inputSchema: { type: "object" }, effect: "write", concurrency: "exclusive", idempotent: false };
  const p = policy({ cwd, homeDir: home, shell: () => undefined, reads: (t) => (t === tool.name ? "source" : undefined) });
  const call = (source: string) => ({ toolUseId: "t", name: tool.name, input: { source, path: path.join(cwd, "x.pdf") }, tool });
  const decide = (mode: Mode, source: string, rules: Parameters<typeof p.decide>[1]["rules"] = []) => p.decide(call(source), { mode, rules }).decision;
  // 和 read_file 一样：auto 模式下工作目录之外可以，敏感的要审查
  expect(decide("auto", "plan.xlsx")).toBe("allow");
  expect(decide("auto", away)).toBe("allow");
  expect(decide("auto", secret)).toBe("ask");
  expect(decide("yolo", secret)).toBe("allow");
  expect(decide("plan", "plan.xlsx")).toBe("deny");
  // 总是允许这个工具，不等于总是允许读任何地方
  const always = [{ tool: "convert_office" }];
  expect(decide("ask", "plan.xlsx", always)).toBe("allow");
  expect(decide("ask", away, always)).toBe("ask");
  expect(p.rulesFor(call("plan.xlsx"))).toEqual(always);
  const rules = p.rulesFor(call(away));
  expect(rules).toEqual([...always, { tool: "read_file", dir: path.dirname(away) }]);
  expect(decide("ask", away, rules)).toBe("allow");
  expect(decide("ask", secret, rules)).toBe("ask");
  expect(convertTool({} as never).meta).toEqual({ reads: "source" });
});

test("a tool with meta.askEachTime is not covered by an always-allow rule; reading a registered folder needs no rule", () => {
  const cwd = path.resolve("/work");
  const uploads = path.resolve("/home/uploads");
  const tool: ToolInfo = { name: "try_it", description: "x", inputSchema: { type: "object" }, effect: "external", concurrency: "safe", idempotent: true };
  const call = { toolUseId: "t", name: "try_it", input: {}, tool };
  const rules = [{ tool: "try_it" }];
  const p = (askEachTime: boolean) => policy({ shell: () => undefined, cwd, readRoots: [uploads], reads: (t) => (t === "convert" ? "source" : undefined), askEachTime: () => askEachTime });
  expect(p(false).decide(call, { mode: "ask", rules }).decision).toBe("allow");
  expect(p(true).decide(call, { mode: "ask", rules }).decision).toBe("ask");
  expect(p(true).decide(call, { mode: "yolo", rules: [] }).decision).toBe("allow");
  const convert = (source: string) => p(false).rulesFor({ name: "convert", input: { path: path.join(cwd, "a.pdf"), source } });
  expect(convert(path.join(uploads, "a.docx"))).toEqual([{ tool: "convert" }]);
  expect(convert(path.resolve("/else/a.docx"))).toHaveLength(2);
});
